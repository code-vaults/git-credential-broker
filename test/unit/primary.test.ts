/**
 * The primary adapter is the one dispatch seam: catalogued subcommands go through it, and only a
 * selected primary decides how the action runs.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { runClient } from '../../packages/client/src/index.ts'
import {
  GH_PRIMARY,
  primaryCatalogDomains,
  primaryFromEnv,
  type Primary,
} from '../../packages/client/src/primary.ts'
import { runCli } from '../../packages/core/src/index.ts'
import { clientEnv, tryRunAsync } from '../common/run.ts'

const CLIENT_BIN = fileURLToPath(new URL('../../packages/client/bin/gcb.js', import.meta.url))

function recorder(): { primary: Primary; calls: { argv: readonly string[]; identity?: string }[] } {
  const calls: { argv: readonly string[]; identity?: string }[] = []
  return {
    calls,
    primary: {
      name: 'fake',
      run: async (argv, options) => {
        calls.push({ argv, identity: options?.identity })
        return 7
      },
    },
  }
}

describe('the primary dispatch seam', () => {
  it('sends pr catalogue actions through the selected primary', async () => {
    const pr = recorder()
    assert.equal(await runClient(['pr', 'view', '1', '--repo', 'acme/widget'], pr.primary), 7)
    assert.deepEqual(pr.calls[0]?.argv, ['pr', 'view', '1', '--repo', 'acme/widget'])
  })

  it('sends issue catalogue actions through the selected primary', async () => {
    const issue = recorder()
    assert.equal(
      await runClient(
        ['issue', 'edit', '7', '--title', 't', '--repo', 'acme/widget'],
        issue.primary,
      ),
      7,
    )
    assert.deepEqual(issue.calls[0]?.argv, [
      'issue',
      'edit',
      '7',
      '--title',
      't',
      '--repo',
      'acme/widget',
    ])
  })

  it('sends catalogued action domains through the selected primary', async () => {
    const search = recorder()
    assert.equal(
      await runClient(['search', 'code', 'deque', '--repo', 'acme/widget'], search.primary),
      7,
    )
    assert.deepEqual(search.calls[0]?.argv, ['search', 'code', 'deque', '--repo', 'acme/widget'])
  })

  it('sends catalogued subcommands of native domains through the selected primary', async () => {
    const repo = recorder()
    assert.equal(
      await runClient(
        ['repo', 'file', '--ref', 'a'.repeat(40), '--path', 'README.md', '--repo', 'acme/widget'],
        repo.primary,
      ),
      7,
    )
    assert.deepEqual(repo.calls[0]?.argv, [
      'repo',
      'file',
      '--ref',
      'a'.repeat(40),
      '--path',
      'README.md',
      '--repo',
      'acme/widget',
    ])
  })

  it('rejects an unknown catalog subcommand before the selected primary', async () => {
    const result = await tryRunAsync(
      process.execPath,
      ['--conditions=development', CLIENT_BIN, 'search', 'nonesuch'],
      { env: clientEnv({ GCB_PRIMARY: 'glab' }), timeoutMs: 5_000 },
    )
    assert.equal(result.status, 1)
    assert.match(result.stderr, /unknown gh action "search:nonesuch"/u)
    assert.doesNotMatch(result.stderr, /unsupported primary/u)
  })

  it('keeps catalog domains behind each backend command declaration', async () => {
    const calls: string[][] = []
    const result = await runCli(['search', 'code', 'deque'], {
      role: 'client',
      commands: ['gh'],
      help: '',
      run: async argv => {
        calls.push([...argv])
        return 0
      },
    })
    assert.equal(result, 1)
    assert.deepEqual(calls, [])
  })

  it('derives catalog domains from the selected primary', () => {
    const custom: Primary = {
      name: 'custom',
      catalog: { domains: new Set(['widgets']) },
      run: async () => 0,
    }
    assert.deepEqual(primaryCatalogDomains({ GCB_PRIMARY: 'custom' }, { gh: GH_PRIMARY, custom }), [
      'widgets',
    ])
    assert.ok(
      primaryCatalogDomains({ GCB_PRIMARY: 'missing' }, { gh: GH_PRIMARY }).includes('search'),
    )
    const bare: Primary = { name: 'bare', run: async () => 0 }
    assert.deepEqual(primaryCatalogDomains({ GCB_PRIMARY: 'bare' }, { bare, gh: GH_PRIMARY }), [])
  })

  it('sends another primary catalog domain through that primary', async () => {
    const calls: string[][] = []
    const custom: Primary = {
      name: 'custom',
      catalog: { domains: new Set(['widgets']) },
      run: async argv => {
        calls.push([...argv])
        return 7
      },
    }
    assert.equal(await runClient(['widgets', 'list'], custom), 7)
    assert.equal(await runClient(['widgets', 'nonesuch'], custom), 7)
    assert.deepEqual(calls, [
      ['widgets', 'list'],
      ['widgets', 'nonesuch'],
    ])
  })

  it('uses the selected catalog for GitHub-domain shorthands', async () => {
    const calls: string[][] = []
    const custom: Primary = {
      name: 'custom',
      catalog: { domains: new Set(['search']) },
      run: async argv => {
        calls.push([...argv])
        return 7
      },
    }
    assert.equal(await runClient(['search', 'widgets'], custom), 7)
    assert.equal(await runClient(['search', 'code'], custom), 7)
    assert.deepEqual(calls, [
      ['search', 'widgets'],
      ['search', 'code'],
    ])
  })

  it('keeps repo on the native handler even when a custom catalog claims it', async () => {
    const calls: string[][] = []
    const custom: Primary = {
      name: 'custom',
      catalog: { domains: new Set(['repo']) },
      run: async argv => {
        calls.push([...argv])
        return 7
      },
    }
    assert.equal(await runClient(['repo', 'fork', '--help'], custom), 0)
    assert.equal(await runClient(['repo', '--help'], custom), 0)
    assert.deepEqual(calls, [])
  })

  it('runs a flag-first repo fork natively even when a custom catalog claims repo', async () => {
    const calls: string[][] = []
    const custom: Primary = {
      name: 'custom',
      catalog: { domains: new Set(['repo']) },
      run: async argv => {
        calls.push([...argv])
        return 7
      },
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gcb-primary-fork-'))
    const socketPath = path.join(root, 'broker.sock')
    let seen: Record<string, unknown> = {}
    const server = net.createServer(socket => {
      socket.once('data', chunk => {
        seen = JSON.parse(chunk.toString().split('\n')[0] ?? '{}') as Record<string, unknown>
        socket.end(JSON.stringify({ ok: true, prUrl: 'https://github.com/me/widget' }) + '\n')
      })
    })
    await new Promise<void>(resolve => server.listen(socketPath, resolve))
    try {
      assert.equal(
        await runClient(
          ['repo', '--no-proxy', 'fork', 'acme/widget', '--as-user', '--socket', socketPath],
          custom,
        ),
        0,
      )
      assert.equal(seen['action'], 'fork')
      assert.equal(seen['identity'], 'user')
      assert.equal(seen['path'], 'acme/widget')
      assert.deepEqual(calls, [])
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('forwards custom primary arguments without validating its grammar', async () => {
    const calls: string[][] = []
    const custom: Primary = {
      name: 'custom',
      catalog: { domains: new Set(['widgets']) },
      run: async argv => {
        calls.push([...argv])
        return 7
      },
    }
    assert.equal(await runClient(['widgets', 'nonesuch', '--help'], custom), 7)
    assert.equal(await runClient(['widgets', '--repo', 'acme/x', 'nonesuch'], custom), 7)
    assert.deepEqual(calls, [
      ['widgets', 'nonesuch', '--help'],
      ['widgets', '--repo', 'acme/x', 'nonesuch'],
    ])
  })

  it('selects the configured primary from a registry', () => {
    const fake = recorder().primary
    assert.equal(primaryFromEnv({ GCB_PRIMARY: 'fake' }, { gh: fake, fake }), fake)
  })

  it('leaves built-in routes independent of the primary', async () => {
    for (const args of [
      ['pr', '--help'],
      ['pr', 'view', '--help'],
      ['pr', 'review', '--comment', '-h'],
      ['pr', 'list', '--label', '-h'],
      ['issue', '--help'],
      ['issue', 'create', '--label', '-h', '--title', 't', '--body', 'b'],
      ['issue', 'edit', '--help'],
      ['issue', 'view', '--help'],
      ['run', '--help'],
      ['search', '--help'],
      ['search', 'code', '--help'],
      ['repo', 'file', '--help'],
    ]) {
      const result = await tryRunAsync(
        process.execPath,
        ['--conditions=development', CLIENT_BIN, ...args],
        { env: clientEnv({ GCB_PRIMARY: 'glab' }), timeoutMs: 5_000 },
      )
      assert.equal(result.status, 0, args.join(' '))
    }
  })

  it('does not treat --body --help as help', async () => {
    const result = await tryRunAsync(
      process.execPath,
      [
        '--conditions=development',
        CLIENT_BIN,
        'pr',
        'comment',
        '7',
        '--body',
        '--help',
        '--repo',
        'acme/widget',
      ],
      { env: clientEnv({ GCB_PRIMARY: 'glab' }), timeoutMs: 5_000 },
    )
    assert.match(result.stderr, /unsupported primary/u)
  })

  it('does not let a bad primary block person or host routes', async () => {
    for (const args of [
      ['pr', '--number', '1', '--approve', '--repo', 'acme/widget'],
      [
        'pr',
        'create',
        '--as-user',
        'alice',
        '--head',
        'h',
        '--title',
        't',
        '--body',
        'b',
        '--repo',
        'acme/widget',
      ],
    ]) {
      const result = await tryRunAsync(
        process.execPath,
        ['--conditions=development', CLIENT_BIN, ...args],
        { env: clientEnv({ GCB_PRIMARY: 'glab' }), timeoutMs: 5_000 },
      )
      assert.doesNotMatch(result.stderr, /unsupported primary/u, args.join(' '))
    }
  })

  it('reports an unknown run action without a stack', async () => {
    const unknown = await tryRunAsync(
      process.execPath,
      ['--conditions=development', CLIENT_BIN, 'run', 'foo'],
      { env: clientEnv({ GCB_PRIMARY: 'gh' }), timeoutMs: 5_000 },
    )
    assert.equal(unknown.status, 1)
    assert.match(unknown.stderr, /unknown gh action "run:foo"/u)
    assert.doesNotMatch(unknown.stderr, /ActionError/u)

    const help = await tryRunAsync(
      process.execPath,
      ['--conditions=development', CLIENT_BIN, 'run', 'foo', '--help'],
      { env: clientEnv({ GCB_PRIMARY: 'gh' }), timeoutMs: 5_000 },
    )
    assert.equal(help.status, 0)
    assert.match(help.stdout, /Usage: gcb gh/u)
  })

  it('applies the primary to executable issue actions', async () => {
    const result = await tryRunAsync(
      process.execPath,
      [
        '--conditions=development',
        CLIENT_BIN,
        'issue',
        'create',
        '--title',
        't',
        '--body',
        'b',
        '--repo',
        'acme/widget',
      ],
      { env: clientEnv({ GCB_PRIMARY: 'glab' }), timeoutMs: 5_000 },
    )
    assert.equal(result.status, 1)
    assert.match(result.stderr, /unsupported primary "glab"/u)
  })

  it('does not treat an -as-user title as the create identity', async () => {
    const result = await tryRunAsync(
      process.execPath,
      [
        '--conditions=development',
        CLIENT_BIN,
        'pr',
        'create',
        '--title',
        '-as-user',
        '--body',
        'b',
        '--head',
        'h',
        '--repo',
        'acme/widget',
      ],
      { env: clientEnv({ GCB_PRIMARY: 'glab' }), timeoutMs: 5_000 },
    )
    assert.equal(result.status, 1)
    assert.match(result.stderr, /unsupported primary "glab"/u)
  })

  it('fails closed for an unsupported configured primary', async () => {
    const result = await tryRunAsync(
      process.execPath,
      ['--conditions=development', CLIENT_BIN, 'pr', 'view', '1', '--repo', 'acme/widget'],
      { env: clientEnv({ GCB_PRIMARY: 'glab' }), timeoutMs: 5_000 },
    )
    assert.equal(result.status, 1)
    assert.match(result.stderr, /unsupported primary "glab"/u)
  })
})
