/** The client-side identity flags for catalogued pull-request actions. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  channelDir,
  listRequests,
  readRequest,
  writeHostBroker,
  writeResult,
} from '../../packages/core/src/host-request.ts'
import { clientEnv, sleep, tryRunAsync } from '../common/run.ts'

const CLIENT_BIN = fileURLToPath(new URL('../../packages/client/bin/gcb.js', import.meta.url))

async function listen(
  socketPath: string,
  onRequest: (request: Record<string, unknown>) => void,
  extra: Record<string, unknown> = {},
): Promise<net.Server> {
  const server = net.createServer(socket => {
    socket.once('data', chunk => {
      onRequest(JSON.parse(chunk.toString().split('\n')[0] ?? '{}') as Record<string, unknown>)
      socket.end(
        JSON.stringify({
          ok: true,
          stdout: '',
          exitCode: 0,
          prNumber: 7,
          prUrl: 'https://example.test/pull/7',
          prStatus: 'resolved',
          ...extra,
        }) + '\n',
      )
    })
  })
  await new Promise<void>(resolve => server.listen(socketPath, resolve))
  return server
}

function checkout(): { root: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gcb-pr-identity-'))
  fs.mkdirSync(path.join(root, '.git'), { recursive: true })
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  return { root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

describe('gcb gh pr identity flags', () => {
  it('refuses a bare --as-user together with a login, in every spelling', async () => {
    const repo = checkout()
    try {
      const spellings: readonly string[][] = [
        ['--as-user', '--as-user', 'alice'],
        ['--as-user', 'alice', '--as-user'],
        ['--as-user=alice', '--as-user'],
        ['--as-user', '--as-user=alice'],
      ]
      for (const spelling of spellings) {
        const result = await tryRunAsync(
          process.execPath,
          [
            '--conditions=development',
            CLIENT_BIN,
            'gh',
            'pr',
            'create',
            '--repo',
            'acme/widget',
            '--head',
            'feat/x',
            '--title',
            't',
            '--body',
            'b',
            ...spelling,
          ],
          { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
        )
        assert.equal(result.status, 1, spelling.join(' '))
        assert.match(result.stderr, /--as-user may be given once/u)
        assert.equal(
          fs.existsSync(path.join(repo.root, '.git', 'gcb', 'host-broker')),
          false,
          spelling.join(' '),
        )
      }
    } finally {
      repo.cleanup()
    }
  })

  it('sends the identity the selected route implies', async () => {
    const repo = checkout()
    const socketPath = path.join(repo.root, 'broker.sock')
    try {
      const create = [
        'pr',
        'create',
        '--repo',
        'acme/widget',
        '--head',
        'feat/x',
        '--title',
        't',
        '--body',
        'b',
      ]
      const cases: [readonly string[], string | undefined][] = [
        [create, undefined],
        [[...create, '--as-user'], 'user'],
        [['pr', 'resolve', 'T1', '--as-user', '--repo', 'acme/widget'], 'user'],
      ]
      for (const [args, expected] of cases) {
        let seen: unknown
        const server = await listen(socketPath, request => {
          seen = request['identity']
        })
        const result = await tryRunAsync(
          process.execPath,
          ['--conditions=development', CLIENT_BIN, 'gh', ...args, '--socket', socketPath],
          { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
        )
        await new Promise<void>(resolve => server.close(() => resolve()))
        assert.equal(result.status, 0, args.join(' ') + '\n' + result.stderr)
        assert.equal(seen, expected, args.join(' '))
      }
    } finally {
      repo.cleanup()
    }
  })

  it('routes pr create as-user=login spellings to the host broker', async () => {
    const repo = checkout()
    try {
      for (const spelling of ['--as-user=alice', '-as-user=alice']) {
        const result = await tryRunAsync(
          process.execPath,
          [
            '--conditions=development',
            CLIENT_BIN,
            'gh',
            'pr',
            'create',
            spelling,
            '--repo',
            'acme/widget',
            '--head',
            'feat/x',
            '--title',
            't',
            '--body',
            'b',
          ],
          { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
        )
        assert.equal(result.status, 1, spelling)
        assert.match(result.stderr, /no host broker is watching/, spelling)
      }
    } finally {
      repo.cleanup()
    }
  })

  it('creates a pull request with the app identity', async () => {
    const repo = checkout()
    const socketPath = path.join(repo.root, 'broker.sock')
    try {
      let seen: Record<string, unknown> = {}
      const server = await listen(
        socketPath,
        request => {
          seen = request
        },
        { exitCode: 0 },
      )
      const result = await tryRunAsync(
        process.execPath,
        [
          '--conditions=development',
          CLIENT_BIN,
          'gh',
          'pr',
          'create',
          '--repo',
          'acme/widget',
          '--head',
          'feat/x',
          '--base',
          'main',
          '--title',
          't',
          '--body',
          'b',
          '--socket',
          socketPath,
        ],
        { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
      )
      await new Promise<void>(resolve => server.close(() => resolve()))
      assert.equal(result.status, 0)
      assert.equal(seen['ghAction'], 'pr:create')
      assert.equal(seen['identity'], undefined)
    } finally {
      repo.cleanup()
    }
  })

  it('sends the user identity for as-user edit and comment', async () => {
    const repo = checkout()
    const socketPath = path.join(repo.root, 'broker.sock')
    try {
      const cases: readonly {
        readonly args: readonly string[]
        readonly action: string
        readonly values: Record<string, unknown>
      }[] = [
        {
          args: ['pr', 'review-comment-edit', '123', '--body', 'fixed'],
          action: 'pr:review-comment-edit',
          values: { comment: '123', body: 'fixed' },
        },
        {
          args: [
            'pr',
            'review-comment',
            '7',
            '--file',
            'a.ts',
            '--line',
            '1',
            '--side',
            'RIGHT',
            '--body',
            'note',
          ],
          action: 'pr:review-comment',
          values: { number: '7', file: 'a.ts', line: '1', side: 'RIGHT', body: 'note' },
        },
        {
          args: ['pr', 'review', '7', '--approve'],
          action: 'pr:review',
          values: { number: '7', approve: true },
        },
        {
          args: ['pr', 'review', '7', '--comment', '--body=--approve'],
          action: 'pr:review',
          values: { number: '7', comment: true, body: '--approve' },
        },
        {
          args: ['pr', 'review', '7', '--comment', '--body', '--help'],
          action: 'pr:review',
          values: { number: '7', comment: true, body: '--help' },
        },
        {
          args: ['pr', 'edit', '7', '--title', 'fixed'],
          action: 'pr:edit',
          values: { number: '7', title: 'fixed' },
        },
      ]
      for (const testCase of cases) {
        let seen: Record<string, unknown> = {}
        const server = await listen(
          socketPath,
          request => {
            seen = request
          },
          { exitCode: 0 },
        )
        const result = await tryRunAsync(
          process.execPath,
          [
            '--conditions=development',
            CLIENT_BIN,
            'gh',
            ...testCase.args,
            '--as-user',
            '--repo',
            'acme/widget',
            '--socket',
            socketPath,
          ],
          { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
        )
        await new Promise<void>(resolve => server.close(() => resolve()))
        assert.equal(result.status, 0, testCase.args.join(' '))
        assert.equal(seen['identity'], 'user', testCase.args.join(' '))
        assert.equal(seen['ghAction'], testCase.action, testCase.args.join(' '))
        assert.deepEqual(seen['values'], testCase.values, testCase.args.join(' '))
      }
    } finally {
      repo.cleanup()
    }
  })

  it('sends a login reply through the host broker', async () => {
    const repo = checkout()
    const dir = channelDir(path.join(repo.root, '.git'))
    try {
      writeHostBroker(dir, { pid: process.pid, kinds: ['action'] })
      const pending = tryRunAsync(
        process.execPath,
        [
          '--conditions=development',
          CLIENT_BIN,
          'gh',
          'pr',
          'reply',
          '7',
          '123',
          '--body',
          'a reply',
          '--as-user',
          'alice',
          '--repo',
          'acme/widget',
        ],
        { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
      )
      let request
      for (let attempt = 0; attempt < 400 && request == null; attempt += 1) {
        const [id] = listRequests(dir)
        request = id == null ? undefined : readRequest(dir, id)
        if (request == null) {
          await sleep(10)
        }
      }
      assert.ok(request, 'the request reached the host broker')
      assert.equal(request?.kind, 'action')
      assert.equal(request?.kind === 'action' ? request.action : undefined, 'pr:reply')
      assert.equal(request?.account, 'alice')
      assert.equal(request?.repo, 'acme/widget')
      assert.deepEqual(request?.kind === 'action' ? request.values : undefined, {
        number: '7',
        comment: '123',
        body: 'a reply',
      })
      const [id] = listRequests(dir)
      writeResult(dir, id as string, { stdout: 'replied\n', stderr: '', code: 0 })
      const result = await pending
      assert.equal(result.status, 0)
      assert.equal(result.stdout, 'replied\n')
    } finally {
      repo.cleanup()
    }
  })

  it('sends an explicit repo on a host-broker create', async () => {
    const repo = checkout()
    const dir = channelDir(path.join(repo.root, '.git'))
    try {
      writeHostBroker(dir, { pid: process.pid, kinds: ['action'] })
      const pending = tryRunAsync(
        process.execPath,
        [
          '--conditions=development',
          CLIENT_BIN,
          'gh',
          'pr',
          'create',
          '--as-user',
          'alice',
          '--repo',
          'acme/widget',
          '--head',
          'feat/x',
          '--title',
          'a title',
          '--body',
          'a body',
        ],
        { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
      )
      let id: string | undefined
      let request
      for (let attempt = 0; attempt < 400 && request == null; attempt += 1) {
        ;[id] = listRequests(dir)
        request = id == null ? undefined : readRequest(dir, id)
        if (request == null) {
          await sleep(10)
        }
      }
      assert.ok(request, 'the request reached the host broker')
      assert.equal(request?.kind, 'action')
      assert.equal(request?.kind === 'action' ? request.action : undefined, 'pr:create')
      assert.equal(request?.repo, 'acme/widget')
      assert.deepEqual(request?.kind === 'action' ? request.values : undefined, {
        head: 'feat/x',
        title: 'a title',
        body: 'a body',
      })
      writeResult(dir, id as string, { stdout: '', stderr: '', code: 0 })
      const result = await pending
      assert.equal(result.status, 0)
    } finally {
      repo.cleanup()
    }
  })

  it('sends the checkout-derived repo with a host action', async () => {
    const repo = checkout()
    execFileSync('git', ['init', '-q'], { cwd: repo.root })
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/widget.git'], {
      cwd: repo.root,
    })
    const dir = channelDir(path.join(repo.root, '.git'))
    try {
      writeHostBroker(dir, { pid: process.pid, kinds: ['action'] })
      const pending = tryRunAsync(
        process.execPath,
        [
          '--conditions=development',
          CLIENT_BIN,
          'gh',
          'pr',
          'create',
          '--as-user',
          'alice',
          '--head',
          'feat/x',
          '--title',
          'a title',
          '--body',
          'a body',
        ],
        { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
      )
      let id: string | undefined
      let request
      for (let attempt = 0; attempt < 400 && request == null; attempt += 1) {
        ;[id] = listRequests(dir)
        request = id == null ? undefined : readRequest(dir, id)
        if (request == null) {
          await sleep(10)
        }
      }
      assert.ok(request, 'the request reached the host broker')
      assert.equal(request?.kind, 'action')
      assert.equal(request?.repo, 'acme/widget')
      writeResult(dir, id as string, { stdout: '', stderr: '', code: 0 })
      const result = await pending
      assert.equal(result.status, 0)
    } finally {
      repo.cleanup()
    }
  })

  it('sends a host review with the selected event and body', async () => {
    const repo = checkout()
    const dir = channelDir(path.join(repo.root, '.git'))
    try {
      writeHostBroker(dir, { pid: process.pid, kinds: ['action'] })
      const pending = tryRunAsync(
        process.execPath,
        [
          '--conditions=development',
          CLIENT_BIN,
          'gh',
          'pr',
          'review',
          '7',
          '--comment',
          '--body',
          'looks good',
          '--as-user',
          'alice',
          '--repo',
          'acme/widget',
        ],
        { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
      )
      let id: string | undefined
      let request
      for (let attempt = 0; attempt < 400 && request == null; attempt += 1) {
        ;[id] = listRequests(dir)
        request = id == null ? undefined : readRequest(dir, id)
        if (request == null) {
          await sleep(10)
        }
      }
      assert.ok(request, 'the review reached the host broker')
      assert.equal(request?.kind, 'action')
      assert.equal(request?.kind === 'action' ? request.action : undefined, 'pr:review')
      assert.equal(request?.repo, 'acme/widget')
      assert.deepEqual(request?.kind === 'action' ? request.values : undefined, {
        number: '7',
        comment: true,
        body: 'looks good',
      })
      writeResult(dir, id as string, { stdout: 'reviewed\n', stderr: '', code: 0 })
      const result = await pending
      assert.equal(result.status, 0)
      assert.equal(result.stdout, 'reviewed\n')
    } finally {
      repo.cleanup()
    }
  })

  it('sends an edit with the login through the host broker', async () => {
    const repo = checkout()
    const dir = channelDir(path.join(repo.root, '.git'))
    try {
      writeHostBroker(dir, { pid: process.pid, kinds: ['action'] })
      const pending = tryRunAsync(
        process.execPath,
        [
          '--conditions=development',
          CLIENT_BIN,
          'gh',
          'pr',
          'edit',
          '7',
          '--title',
          'fixed',
          '--as-user',
          'alice',
          '--repo',
          'acme/widget',
        ],
        { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
      )
      let id: string | undefined
      let request
      for (let attempt = 0; attempt < 400 && request == null; attempt += 1) {
        ;[id] = listRequests(dir)
        request = id == null ? undefined : readRequest(dir, id)
        if (request == null) {
          await sleep(10)
        }
      }
      assert.ok(request, 'the edit reached the host broker')
      assert.equal(request?.kind, 'action')
      assert.equal(request?.kind === 'action' ? request.action : undefined, 'pr:edit')
      assert.deepEqual(request?.kind === 'action' ? request.values : undefined, {
        number: '7',
        title: 'fixed',
      })
      writeResult(dir, id as string, { stdout: 'edited\n', stderr: '', code: 0 })
      const result = await pending
      assert.equal(result.status, 0)
      assert.equal(result.stdout, 'edited\n')
    } finally {
      repo.cleanup()
    }
  })

  it('treats -h in a title or body-file position as help', async () => {
    const repo = checkout()
    try {
      for (const args of [
        ['pr', 'edit', '7', '--as-user', 'alice', '--title', '-h', '--repo', 'acme/widget'],
        [
          'pr',
          'review',
          '7',
          '--as-user',
          'alice',
          '--comment',
          '--body-file',
          '-h',
          '--repo',
          'acme/widget',
        ],
      ]) {
        const result = await tryRunAsync(
          process.execPath,
          ['--conditions=development', CLIENT_BIN, 'gh', ...args],
          { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
        )
        assert.equal(result.status, 0, args.join(' '))
        assert.match(result.stdout, /Usage: gcb gh/u)
      }
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a review body with no value', async () => {
    const repo = checkout()
    try {
      const result = await tryRunAsync(
        process.execPath,
        [
          '--conditions=development',
          CLIENT_BIN,
          'gh',
          'pr',
          'review',
          '7',
          '--as-user',
          '--approve',
          '--body',
          '--repo',
          'acme/widget',
        ],
        { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
      )
      assert.equal(result.status, 1)
      assert.match(result.stderr, /--body needs a value/u)

      const base = await tryRunAsync(
        process.execPath,
        [
          '--conditions=development',
          CLIENT_BIN,
          'gh',
          'pr',
          'create',
          '--as-user',
          'alice',
          '--head',
          'feat/x',
          '--title',
          't',
          '--body',
          'b',
          '--base',
          '--repo',
          'acme/widget',
        ],
        { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
      )
      assert.equal(base.status, 1)
      assert.match(base.stderr, /--base needs a value/u)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses a review comment without a body', async () => {
    const repo = checkout()
    try {
      const result = await tryRunAsync(
        process.execPath,
        [
          '--conditions=development',
          CLIENT_BIN,
          'gh',
          'pr',
          'review-comment',
          '7',
          '--as-user',
          '--file',
          'a.ts',
          '--line',
          '1',
          '--side',
          'RIGHT',
          '--repo',
          'acme/widget',
        ],
        { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
      )
      assert.equal(result.status, 1)
      assert.match(result.stderr, /gcb gh pr review-comment needs --body/u)
    } finally {
      repo.cleanup()
    }
  })

  it('sends a plain reply on the app identity', async () => {
    const repo = checkout()
    const socketPath = path.join(repo.root, 'broker.sock')
    try {
      let seen: Record<string, unknown> = {}
      const server = await listen(socketPath, request => {
        seen = request
      })
      const result = await tryRunAsync(
        process.execPath,
        [
          '--conditions=development',
          CLIENT_BIN,
          'gh',
          'pr',
          'reply',
          '7',
          '123',
          '--body',
          'a reply',
          '--repo',
          'acme/widget',
          '--socket',
          socketPath,
        ],
        { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
      )
      await new Promise<void>(resolve => server.close(() => resolve()))
      assert.equal(result.status, 0)
      assert.equal(seen['identity'], undefined)
    } finally {
      repo.cleanup()
    }
  })

  it('sends the user identity for an as-user reply', async () => {
    const repo = checkout()
    const socketPath = path.join(repo.root, 'broker.sock')
    try {
      let seen: Record<string, unknown> = {}
      const server = await listen(socketPath, request => {
        seen = request
      })
      const result = await tryRunAsync(
        process.execPath,
        [
          '--conditions=development',
          CLIENT_BIN,
          'gh',
          'pr',
          'reply',
          '7',
          '123',
          '--body',
          'a reply',
          '--as-user',
          '--repo',
          'acme/widget',
          '--socket',
          socketPath,
        ],
        { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
      )
      await new Promise<void>(resolve => server.close(() => resolve()))
      assert.equal(result.status, 0)
      assert.equal(seen['identity'], 'user')
    } finally {
      repo.cleanup()
    }
  })

  it('does not accept the removed flat lifecycle flags', async () => {
    const repo = checkout()
    try {
      for (const args of [
        ['--as-user', '--repo', 'acme/widget', '--head', 'feat/x', '--title', 't', '--body', 'b'],
        ['--number', '1', '--approve', '--repo', 'acme/widget'],
      ]) {
        const result = await tryRunAsync(
          process.execPath,
          ['--conditions=development', CLIENT_BIN, 'gh', 'pr', ...args],
          { cwd: repo.root, env: clientEnv(), timeoutMs: 5_000 },
        )
        assert.equal(result.status, 1, args.join(' '))
        assert.match(result.stderr, /unknown gh action "pr:--/u, args.join(' '))
      }
    } finally {
      repo.cleanup()
    }
  })
})
