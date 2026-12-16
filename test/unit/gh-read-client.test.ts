/** The client routes and validate the read-only actions, including the repository-less auth status. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import { requestOverSocket } from '../../packages/client/src/helper.ts'
import {
  channelDir,
  listRequests,
  readRequest,
  writeHostBroker,
  writeResult,
} from '../../packages/core/src/host-request.ts'
import type {
  AuditSink,
  BrokerConfig,
  Provider,
  StaticHostConfig,
} from '../../packages/core/src/types.ts'
import { startBroker } from '../../packages/host/src/broker.ts'
import { clientEnv, sleep, tryRunAsync, type RunResult } from '../common/run.ts'

const CLIENT_BIN = fileURLToPath(new URL('../../packages/client/bin/gcb.js', import.meta.url))

function runClient(args: readonly string[], cwd?: string): Promise<RunResult> {
  return tryRunAsync(process.execPath, ['--conditions=development', CLIENT_BIN, ...args], {
    cwd,
    env: clientEnv(),
    timeoutMs: 5_000,
  })
}

function checkout(): { readonly root: string; readonly cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gcb-read-client-'))
  fs.mkdirSync(path.join(root, '.git'), { recursive: true })
  fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  return {
    root,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
}

async function waitForRequest(
  dir: string,
): Promise<{ id: string; request: ReturnType<typeof readRequest> }> {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const [id] = listRequests(dir)
    if (id !== undefined) {
      const request = readRequest(dir, id)
      if (request !== undefined) {
        return { id, request }
      }
    }
    await sleep(10)
  }
  throw new Error('the client did not write a request')
}

describe('gcb gh auth status identity and host selection', () => {
  it('sends a repository-less auth:status to the host account with --as-user <login>', async () => {
    const repo = checkout()
    const dir = channelDir(path.join(repo.root, '.git'))
    try {
      writeHostBroker(dir, { pid: process.pid, kinds: ['action'] })
      const pending = runClient(
        ['gh', 'auth', 'status', '--hostname', 'github.com', '--as-user', 'alice'],
        repo.root,
      )
      const { id, request } = await waitForRequest(dir)
      assert.equal(request?.kind, 'action')
      if (request?.kind !== 'action') {
        return
      }
      assert.equal(request.action, 'auth:status')
      assert.equal(request.repo, undefined)
      assert.equal(request.host, 'github.com')
      assert.deepEqual(request.values, { hostname: 'github.com' })
      assert.equal(request.account, 'alice')
      writeResult(dir, id, { stdout: 'Logged in\n', stderr: '', code: 0 })
      const result = await pending
      assert.equal(result.status, 0)
      assert.equal(result.stdout, 'Logged in\n')
      assert.equal(result.stderr, '')
    } finally {
      repo.cleanup()
    }
  })

  it('runs auth:status with bare --as-user through the app broker as a person and without a path', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gcb-read-app-'))
    const socketPath = path.join(root, 'broker.sock')
    const block: StaticHostConfig = { provider: 'static', allow: ['acme/widget'] }
    const config: BrokerConfig = {
      socketPath,
      socketMode: 0o600,
      auditPath: null,
      tokenCacheSkewSeconds: 300,
      hosts: { 'github.com': block },
    }
    const audit: AuditSink = { path: null, record: () => {}, close: () => Promise.resolve() }
    const seen: Record<string, unknown>[] = []
    const provider: Provider = {
      name: 'static',
      getCredential: async () => ({ username: 'u', password: 'p', expiresAt: Date.now() + 1000 }),
      runAction: async request => {
        seen.push(request as unknown as Record<string, unknown>)
        return {
          stdout: 'Logged in\n',
          stderr: '',
          code: 0,
          signal: null,
          truncated: false,
          timedOut: false,
        }
      },
    }
    const broker = await startBroker({
      config,
      audit,
      providers: new Map([['github.com', provider]]),
    })
    try {
      const result = await runClient([
        'gh',
        'auth',
        'status',
        '--hostname',
        'github.com',
        '--as-user',
        '--socket',
        socketPath,
      ])
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, 'Logged in\n')
      assert.equal(seen.length, 1)
      assert.equal(seen[0]?.['action'], 'auth:status')
      assert.equal(seen[0]?.['identity'], 'user')
      assert.equal(seen[0]?.['owner'], '')
      assert.equal(seen[0]?.['repo'], '')
      assert.deepEqual(seen[0]?.['values'], { hostname: 'github.com' })
    } finally {
      await broker.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('uses --hostname as the host when --host is absent and refuses a mismatch', async () => {
    const repo = checkout()
    const dir = channelDir(path.join(repo.root, '.git'))
    try {
      writeHostBroker(dir, { pid: process.pid, kinds: ['action'] })
      const pending = runClient(
        ['gh', 'auth', 'status', '--hostname', 'ghe.example.com', '--as-user', 'alice'],
        repo.root,
      )
      const { id, request } = await waitForRequest(dir)
      assert.equal(request?.kind === 'action' ? request.host : undefined, 'ghe.example.com')
      writeResult(dir, id, { stdout: '', stderr: '', code: 0 })
      assert.equal((await pending).status, 0)

      const mismatch = await runClient(
        [
          'gh',
          'auth',
          'status',
          '--hostname',
          'ghe.example.com',
          '--host',
          'github.com',
          '--as-user',
          'alice',
        ],
        repo.root,
      )
      assert.equal(mismatch.status, 1)
      assert.match(mismatch.stderr, /different hosts/u)
    } finally {
      repo.cleanup()
    }
  })

  it('refuses auth status without --as-user and refuses --repo for it', async () => {
    const anonymous = await runClient(['gh', 'auth', 'status', '--hostname', 'github.com'])
    assert.equal(anonymous.status, 1)
    assert.match(anonymous.stderr, /auth:status requires --as-user/u)

    const withRepo = await runClient([
      'gh',
      'auth',
      'status',
      '--hostname',
      'github.com',
      '--as-user',
      '--repo',
      'acme/widget',
    ])
    assert.equal(withRepo.status, 1)
    assert.match(withRepo.stderr, /does not take --repo/u)

    const login = await runClient(['gh', 'auth', 'login', '--hostname', 'github.com'])
    assert.equal(login.status, 1)
    assert.match(login.stderr, /unknown gh action "auth:login"/u)
  })

  it('passes a repository action and its values to the host broker', async () => {
    const repo = checkout()
    const dir = channelDir(path.join(repo.root, '.git'))
    try {
      writeHostBroker(dir, { pid: process.pid, kinds: ['action'] })
      const pending = runClient(
        ['gh', 'pr', 'inspect', '7', '--repo', 'acme/widget', '--as-user', 'alice'],
        repo.root,
      )
      const { id, request } = await waitForRequest(dir)
      assert.equal(request?.kind, 'action')
      if (request?.kind !== 'action') {
        return
      }
      assert.equal(request.action, 'pr:inspect')
      assert.equal(request.repo, 'acme/widget')
      assert.deepEqual(request.values, { number: '7' })
      writeResult(dir, id, {
        stdout: '{"number":7}\n',
        stderr: '',
        code: 0,
      })
      const result = await pending
      assert.equal(result.status, 0)
      assert.equal(result.stdout, '{"number":7}\n')
    } finally {
      repo.cleanup()
    }
  })

  it('passes repo compare commits as full ids and rejects a moving ref', async () => {
    const base = 'a'.repeat(40)
    const head = 'b'.repeat(40)
    const repo = checkout()
    const dir = channelDir(path.join(repo.root, '.git'))
    try {
      writeHostBroker(dir, { pid: process.pid, kinds: ['action'] })
      const pending = runClient(
        [
          'gh',
          'repo',
          'compare',
          '--repo',
          'acme/widget',
          '--as-user',
          'alice',
          '--base',
          base,
          '--head',
          head,
        ],
        repo.root,
      )
      const { id, request } = await waitForRequest(dir)
      assert.equal(request?.kind, 'action')
      if (request?.kind !== 'action') {
        return
      }
      assert.equal(request.action, 'repo:compare')
      assert.equal(request.repo, 'acme/widget')
      assert.deepEqual(request.values, { base, head })
      writeResult(dir, id, {
        stdout: 'diff --git a/a b/a\n',
        stderr: '',
        code: 0,
      })
      const result = await pending
      assert.equal(result.status, 0)
      assert.equal(result.stdout, 'diff --git a/a b/a\n')

      const invalid = await runClient(
        [
          'gh',
          'repo',
          'compare',
          '--repo',
          'acme/widget',
          '--as-user',
          'alice',
          '--base',
          'main',
          '--head',
          head,
        ],
        repo.root,
      )
      assert.equal(invalid.status, 1)
      assert.match(invalid.stderr, /--base must be a full commit id/u)
    } finally {
      repo.cleanup()
    }
  })

  it('binds the auth status hostname to the authorized host on the direct socket route', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gcb-read-socket-'))
    const socketPath = path.join(root, 'broker.sock')
    const block: StaticHostConfig = { provider: 'static', allow: ['acme/widget'] }
    const config: BrokerConfig = {
      socketPath,
      socketMode: 0o600,
      auditPath: null,
      tokenCacheSkewSeconds: 300,
      hosts: { 'github.com': block },
    }
    const audit: AuditSink = { path: null, record: () => {}, close: () => Promise.resolve() }
    let calls = 0
    const provider: Provider = {
      name: 'static',
      getCredential: async () => ({ username: 'u', password: 'p', expiresAt: Date.now() + 1000 }),
      runAction: async () => {
        calls += 1
        return {
          stdout: '',
          stderr: '',
          code: 0,
          signal: null,
          truncated: false,
          timedOut: false,
        }
      },
    }
    const broker = await startBroker({
      config,
      audit,
      providers: new Map([['github.com', provider]]),
    })
    try {
      const allowed = await requestOverSocket(socketPath, {
        v: 1,
        op: 'action',
        host: 'github.com',
        ghAction: 'auth:status',
        values: { hostname: 'GitHub.com' },
        identity: 'user',
        session: 'test',
        pid: process.pid,
      })
      assert.equal(allowed.ok, true)
      assert.equal(calls, 1)

      const mismatched = await requestOverSocket(socketPath, {
        v: 1,
        op: 'action',
        host: 'github.com',
        ghAction: 'auth:status',
        values: { hostname: 'other.example' },
        identity: 'user',
        session: 'test',
        pid: process.pid,
      })
      assert.equal(mismatched.ok, false)
      assert.match(mismatched.reason ?? '', /does not match host github\.com/u)
      assert.equal(calls, 1)
    } finally {
      await broker.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
