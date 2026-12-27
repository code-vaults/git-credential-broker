/**
 * The primary adapter is the one dispatch seam: catalogued subcommands go through it, and only a
 * selected primary decides how the action runs.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { clientHelp, runClient } from '../../packages/client/src/index.ts'
import {
  GH_CATALOG,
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
      catalog: GH_CATALOG,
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

  it('sends catalogued subcommands through the selected primary', async () => {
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

  it('builds top-level help from the selected primary catalog', () => {
    const ghHelp = clientHelp(GH_CATALOG)
    assert.match(ghHelp, /Catalogued gh actions \(shorthands for gcb gh\)/u)
    assert.match(ghHelp, /repo\s+file\|compare\|fork/u)
    assert.match(ghHelp, /issue\s+create\|edit\|/u)

    const custom = clientHelp({ domains: new Set(['widgets']) })
    assert.match(custom, /Catalogued domains declared by the selected primary/u)
    assert.match(custom, /\n {2}widgets\n/u)
    assert.doesNotMatch(custom, /Catalogued gh actions/u)
    assert.doesNotMatch(custom, /repo\s+file\|compare\|fork/u)

    const bare = clientHelp(undefined)
    assert.match(bare, /declares no catalogued domains/u)
  })

  it('shows the gh catalog in top-level help when the configured primary is unknown', async () => {
    const result = await tryRunAsync(
      process.execPath,
      ['--conditions=development', CLIENT_BIN, '--help'],
      { env: clientEnv({ GCB_PRIMARY: 'glab' }), timeoutMs: 5_000 },
    )
    assert.equal(result.status, 0)
    assert.match(result.stdout, /Catalogued gh actions/u)
    assert.match(result.stdout, /issue\s+create\|edit\|/u)
  })

  it('sends repo through the selected primary when its catalog claims repo', async () => {
    const calls: string[][] = []
    const custom: Primary = {
      name: 'custom',
      catalog: { domains: new Set(['repo']) },
      run: async argv => {
        calls.push([...argv])
        return 7
      },
    }
    assert.equal(await runClient(['repo', 'fork', '--help'], custom), 7)
    assert.equal(await runClient(['repo', '--help'], custom), 7)
    assert.equal(await runClient(['repo', 'fork', 'acme/widget', '--as-user'], custom), 7)
    assert.equal(
      await runClient(['repo', '--no-proxy', 'fork', 'acme/widget', '--as-user'], custom),
      7,
    )
    assert.deepEqual(calls, [
      ['repo', 'fork', '--help'],
      ['repo', '--help'],
      ['repo', 'fork', 'acme/widget', '--as-user'],
      ['repo', '--no-proxy', 'fork', 'acme/widget', '--as-user'],
    ])
  })

  it('normalizes the legacy flag-first repo invocation for the built-in gh catalog', async () => {
    const noProxy = recorder()
    assert.equal(
      await runClient(['repo', '--no-proxy', 'fork', 'acme/widget', '--as-user'], noProxy.primary),
      7,
    )
    assert.deepEqual(noProxy.calls[0]?.argv, [
      'repo',
      'fork',
      '--no-proxy',
      'acme/widget',
      '--as-user',
    ])

    const host = recorder()
    assert.equal(
      await runClient(
        ['repo', '--host', 'github.com', 'fork', '--as-user', 'acme/widget'],
        host.primary,
      ),
      7,
    )
    assert.deepEqual(host.calls[0]?.argv, [
      'repo',
      'fork',
      '--host',
      'github.com',
      '--as-user',
      'acme/widget',
    ])
  })

  it('does not forward a catalog domain the selected primary does not declare', async () => {
    const calls: string[][] = []
    const custom: Primary = {
      name: 'custom',
      catalog: { domains: new Set(['widgets']) },
      run: async argv => {
        calls.push([...argv])
        return 7
      },
    }
    assert.equal(await runClient(['issue', 'edit', '7', '--title', 't'], custom), 1)
    assert.equal(await runClient(['run', 'list'], custom), 1)
    assert.equal(await runClient(['discussion', 'list'], custom), 1)
    assert.equal(await runClient(['repo', 'fork', 'acme/widget'], custom), 1)
    assert.deepEqual(calls, [])

    const bareCalls: string[][] = []
    const bare: Primary = {
      name: 'bare',
      run: async argv => {
        bareCalls.push([...argv])
        return 7
      },
    }
    assert.equal(await runClient(['issue', 'edit', '7', '--title', 't'], bare), 1)
    assert.deepEqual(bareCalls, [])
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
      ['repo', 'fork', '--help'],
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
