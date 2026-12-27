/** The client half of `repo fork`: identity, catalog dispatch, origin default and the host route. */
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
import { clientEnv, tryRunAsync, type RunResult } from '../common/run.ts'

const CLIENT_BIN = fileURLToPath(new URL('../../packages/client/bin/gcb.js', import.meta.url))

function runClient(args: readonly string[], cwd: string): Promise<RunResult> {
  return tryRunAsync(process.execPath, ['--conditions=development', CLIENT_BIN, ...args], {
    cwd,
    env: clientEnv(),
    timeoutMs: 5_000,
  })
}

function checkout(origin?: string): { root: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gcb-repo-fork-'))
  execFileSync('git', ['init', '--quiet'], { cwd: root })
  if (origin !== undefined) {
    execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: root })
  }
  return { root, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

async function answerSocket(
  socketPath: string,
  answer: Record<string, unknown>,
): Promise<{ seen: Record<string, unknown>[]; close: () => Promise<void> }> {
  const seen: Record<string, unknown>[] = []
  const server = net.createServer(socket => {
    socket.once('data', chunk => {
      seen.push(JSON.parse(chunk.toString().split('\n')[0] ?? '{}') as Record<string, unknown>)
      socket.end(JSON.stringify(answer) + '\n')
    })
  })
  await new Promise<void>(resolve => server.listen(socketPath, resolve))
  return {
    seen,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}

describe('gcb repo fork', () => {
  it('uses the catalog help for repo and repo fork', async () => {
    const repo = checkout()
    try {
      const repoHelp = await runClient(['repo', '--help'], repo.root)
      assert.equal(repoHelp.status, 0)
      assert.match(repoHelp.stdout, /Usage: gcb gh <domain> <command>/u)

      const bare = await runClient(['repo'], repo.root)
      assert.equal(bare.status, 1)
      assert.match(bare.stdout, /Usage: gcb gh <domain> <command>/u)

      const forkHelp = await runClient(['repo', 'fork', '--help'], repo.root)
      assert.equal(forkHelp.status, 0)
      assert.match(forkHelp.stdout, /repo fork \[repository\]/u)
    } finally {
      repo.cleanup()
    }
  })

  it('requires --as-user for both the shorthand and the explicit gh form', async () => {
    const repo = checkout()
    try {
      for (const args of [
        ['repo', 'fork', 'acme/widget'],
        ['gh', 'repo', 'fork', 'acme/widget'],
      ]) {
        const result = await runClient(args, repo.root)
        assert.equal(result.status, 1, args.join(' '))
        assert.match(result.stderr, /repo:fork requires --as-user/u)
      }
    } finally {
      repo.cleanup()
    }
  })

  it('refuses bare --as-user together with a login', async () => {
    const repo = checkout()
    try {
      const result = await runClient(
        ['repo', 'fork', 'acme/widget', '--as-user', '--as-user', 'alice'],
        repo.root,
      )
      assert.equal(result.status, 1)
      assert.match(result.stderr, /--as-user may be given once/u)
    } finally {
      repo.cleanup()
    }
  })

  it('does not read a --as-user value as a repository', async () => {
    const repo = checkout()
    try {
      const result = await runClient(['repo', 'fork', '--as-user', 'acme/widget'], repo.root)
      assert.equal(result.status, 1)
      assert.match(result.stderr, /--as-user must be a GitHub login/u)
    } finally {
      repo.cleanup()
    }
  })

  it('sends a catalog action with the user identity and the repository positional', async () => {
    const repo = checkout()
    const socketPath = path.join(repo.root, 'broker.sock')
    const server = await answerSocket(socketPath, {
      ok: true,
      stdout: 'https://github.com/me/widget\n',
      stderr: '',
      exitCode: 0,
    })
    try {
      const result = await runClient(
        ['repo', 'fork', 'acme/widget', '--as-user', '--socket', socketPath],
        repo.root,
      )
      assert.equal(result.status, 0)
      assert.equal(result.stdout, 'https://github.com/me/widget\n')
      assert.equal(server.seen[0]?.['op'], 'action')
      assert.equal(server.seen[0]?.['ghAction'], 'repo:fork')
      assert.equal(server.seen[0]?.['identity'], 'user')
      assert.equal(server.seen[0]?.['path'], 'acme/widget')
      assert.equal(server.seen[0]?.['host'], 'github.com')
      assert.deepEqual(server.seen[0]?.['values'], { repository: 'acme/widget' })
    } finally {
      await server.close()
      repo.cleanup()
    }
  })

  it('defaults the repository and host from origin, while --host still selects the host', async () => {
    const repo = checkout('https://ghe.example/Acme/Widget.git')
    const socketPath = path.join(repo.root, 'broker.sock')
    const server = await answerSocket(socketPath, {
      ok: true,
      stdout: 'https://ghe.example/me/widget\n',
      stderr: '',
      exitCode: 0,
    })
    try {
      const fromOrigin = await runClient(
        ['repo', 'fork', '--as-user', '--socket', socketPath],
        repo.root,
      )
      assert.equal(fromOrigin.status, 0)
      assert.equal(server.seen[0]?.['path'], 'Acme/Widget')
      assert.equal(server.seen[0]?.['host'], 'ghe.example')
      assert.deepEqual(server.seen[0]?.['values'], {})

      const explicitHost = await runClient(
        ['repo', 'fork', '--as-user', '--host', 'github.com', '--socket', socketPath],
        repo.root,
      )
      assert.equal(explicitHost.status, 0)
      assert.equal(server.seen[1]?.['path'], 'Acme/Widget')
      assert.equal(server.seen[1]?.['host'], 'github.com')
    } finally {
      await server.close()
      repo.cleanup()
    }
  })

  it('keeps the origin and host mismatch refusal for other actions', async () => {
    const repo = checkout('https://ghe.example/Acme/Widget.git')
    try {
      const result = await runClient(['gh', 'pr', 'view', '1', '--host', 'github.com'], repo.root)
      assert.equal(result.status, 1)
      assert.match(result.stderr, /remote is on ghe\.example, but --host is github\.com/u)
    } finally {
      repo.cleanup()
    }
  })

  it('keeps the legacy flag-first repo fork invocation', async () => {
    const repo = checkout()
    const socketPath = path.join(repo.root, 'broker.sock')
    const server = await answerSocket(socketPath, {
      ok: true,
      stdout: 'https://github.com/me/widget\n',
      stderr: '',
      exitCode: 0,
    })
    try {
      const result = await runClient(
        ['repo', '--no-proxy', 'fork', 'acme/widget', '--as-user', '--socket', socketPath],
        repo.root,
      )
      assert.equal(result.status, 0)
      assert.equal(server.seen[0]?.['op'], 'action')
      assert.equal(server.seen[0]?.['ghAction'], 'repo:fork')
      assert.equal(server.seen[0]?.['path'], 'acme/widget')
      assert.equal(server.seen[0]?.['identity'], 'user')
    } finally {
      await server.close()
      repo.cleanup()
    }
  })

  it('sends the host route a named-account catalog action', async () => {
    const repo = checkout()
    const dir = channelDir(path.join(repo.root, '.git'))
    writeHostBroker(dir, { pid: process.pid, kinds: ['action'] })
    try {
      const pending = runClient(['repo', 'fork', 'acme/widget', '--as-user', 'alice'], repo.root)
      let id: string | undefined
      let request
      for (let attempt = 0; attempt < 400 && request === undefined; attempt += 1) {
        ;[id] = listRequests(dir)
        request = id === undefined ? undefined : readRequest(dir, id)
        if (request === undefined) {
          await new Promise(resolve => setTimeout(resolve, 10))
        }
      }
      assert.ok(request, 'the fork action reached the host broker')
      assert.equal(request?.kind, 'action')
      assert.equal(request?.kind === 'action' ? request.action : undefined, 'repo:fork')
      assert.equal(request?.repo, 'acme/widget')
      assert.equal(request?.account, 'alice')
      assert.deepEqual(request?.kind === 'action' ? request.values : undefined, {
        repository: 'acme/widget',
      })
      writeResult(dir, id as string, {
        stdout: 'https://github.com/me/widget\n',
        stderr: '',
        code: 0,
      })
      const result = await pending
      assert.equal(result.status, 0)
      assert.equal(result.stdout, 'https://github.com/me/widget\n')
    } finally {
      repo.cleanup()
    }
  })
})
