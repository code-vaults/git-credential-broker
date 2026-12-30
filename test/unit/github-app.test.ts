/**
 * Tests for the GitHub App provider.
 *
 * These cover exactly the details that make `POST /app/installations/{id}/access_tokens` fail in
 * practice — JWT claims, installation resolution across owners, single-repository scoping,
 * permission narrowing and token reuse — with a stubbed transport, so they run offline and never
 * touch a real credential.
 */
/**
 * The body of a recorded call, as an object when it is JSON.
 *
 * The OAuth endpoints take a form, and a form is not JSON. Swallowing the failure is the point: a
 * stub that throws while recording is a stub that fails the test it was meant to explain.
 *
 * @param body - The raw body, if the call had one.
 * @returns The parsed object, or null.
 */
function recordedBody(body: string | undefined): Record<string, unknown> | null {
  if (!body) {
    return null
  }
  try {
    return JSON.parse(body) as Record<string, unknown>
  } catch {
    return null
  }
}

import assert from 'node:assert/strict'
import { createVerify, generateKeyPairSync } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { ProviderConfigError } from '../../packages/core/src/errors.ts'
import { tokenFingerprint } from '../../packages/core/src/fingerprint.ts'
import type {
  FetchLike,
  FetchResponseLike,
  GithubAppHostConfig,
} from '../../packages/core/src/types.ts'
import {
  createGithubAppProvider,
  nextLink,
  signAppJwt,
} from '../../packages/host/src/providers/github-app.ts'
import { createProvider } from '../../packages/host/src/providers/index.ts'

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const PRIVATE_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()

/**
 * Build a minimal fetch Response stand-in.
 *
 * @param body - JSON body.
 * @param status - HTTP status.
 * @param headers - Response headers.
 * @returns A Response-like object.
 */
function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): FetchResponseLike {
  const map = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => map.get(name.toLowerCase()) ?? null },
    text: () => Promise.resolve(JSON.stringify(body)),
  }
}

/** One recorded call to the stubbed transport. */
interface RecordedCall {
  /** The body as sent, since the OAuth endpoints take a form rather than JSON. */
  raw?: string
  readonly url: string
  readonly method: string
  readonly body: Record<string, unknown> | null
  readonly authorization: string | undefined
  readonly signal?: AbortSignal
  readonly redirect?: string
}

describe('signAppJwt', () => {
  const nowMs = Date.UTC(2026, 8, 30, 12, 0, 0)

  it('produces a verifiable RS256 JWT with the claims GitHub requires', () => {
    const jwt = signAppJwt({ privateKeyPem: PRIVATE_PEM, iss: 'Iv1.clientid', nowMs })
    const parts = jwt.split('.')
    const header = parts[0]
    const payload = parts[1]
    const signature = parts[2]
    assert.ok(header && payload && signature, 'a JWT has three dot-separated segments')

    assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url').toString('utf8')), {
      typ: 'JWT',
      alg: 'RS256',
    })

    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >
    const nowSeconds = Math.floor(nowMs / 1000)
    assert.equal(
      claims['iat'],
      nowSeconds - 60,
      'iat must be 60s in the past to absorb clock drift',
    )
    assert.equal(claims['exp'], nowSeconds + 600, 'exp must be at most 10 minutes after iat')
    assert.equal((claims['exp'] as number) - (claims['iat'] as number), 660)
    assert.equal(claims['iss'], 'Iv1.clientid')

    const verified = createVerify('RSA-SHA256')
      .update(`${header}.${payload}`)
      .verify(publicKey, Buffer.from(signature, 'base64url'))
    assert.equal(verified, true, 'the signature must verify against the app public key')
  })

  it('refuses a lifetime GitHub would reject', () => {
    assert.throws(
      () => signAppJwt({ privateKeyPem: PRIVATE_PEM, iss: 'x', nowMs, lifetimeSeconds: 601 }),
      /at most 600/,
    )
  })

  it('refuses to sign without a key or an issuer', () => {
    assert.throws(
      () => signAppJwt({ privateKeyPem: '', iss: 'x', nowMs }),
      /privateKeyPem is required/,
    )
    assert.throws(
      () => signAppJwt({ privateKeyPem: PRIVATE_PEM, iss: '', nowMs }),
      /iss .* is required/,
    )
  })
})

describe('nextLink', () => {
  it('extracts the next page and tolerates absence', () => {
    const header =
      '<https://api.github.com/app/installations?page=2>; rel="next", <https://api.github.com/app/installations?page=5>; rel="last"'
    assert.equal(nextLink(header), 'https://api.github.com/app/installations?page=2')
    assert.equal(nextLink('<https://api.github.com/x>; rel="last"'), null)
    assert.equal(nextLink(null), null)
  })
})

/**
 * Build a recording fetch stub for the GitHub endpoints the provider uses.
 *
 * @param options - Stub options.
 * @returns The stub.
 */
/** A plain-text response, which is what the job log endpoint returns. */
function textResponse(body: string, status = 200) {
  return {
    ok: status < 400,
    status,
    headers: { get: (): string | null => null },
    text: () => Promise.resolve(body),
  }
}

function createStubFetch(options: {
  installations: unknown
  /** What the GraphQL scope check is told the thread belongs to. */
  threadRepo?: string
  /** Which pull request the stubbed review comment belongs to. */
  commentPr?: number
  nowMs: number
  token?: string
  tokenStatus?: number
  revokeStatus?: number
  revokeReject?: boolean
  revokeHang?: boolean
  appPermissions?: Record<string, string>
  installationPermissions?: Record<string, string>
  logText?: string
  jobMissing?: boolean
  jobStatus?: number
  fork?: { full_name: string; html_url: string }
  repoInstalled?: boolean
  threadsResponse?: unknown
}): { calls: RecordedCall[]; fetchImpl: FetchLike } {
  const {
    installations,
    nowMs,
    token = 'ghs_stub_token_value',
    tokenStatus = 201,
    revokeStatus = 204,
    revokeReject = false,
    revokeHang = false,
    appPermissions = { contents: 'write', pull_requests: 'write' },
    installationPermissions = appPermissions,
    logText = 'stub log\n',
    jobMissing = false,
    jobStatus = 200,
    commentPr = 7,
  } = options
  const calls: RecordedCall[] = []
  const fetchImpl: FetchLike = (url, init) => {
    calls.push({
      url,
      method: init.method,
      body: recordedBody(init.body),
      authorization: init.headers['authorization'],
      raw: init.body ?? '',
    })
    if (url.includes('/login/oauth/access_token')) {
      return Promise.resolve(
        jsonResponse({ access_token: 'person-token', refresh_token: 'rotated', expires_in: 28800 }),
      )
    }
    if (url.endsWith('/app')) {
      return Promise.resolve(jsonResponse({ permissions: appPermissions }))
    }
    if (/\/repos\/[^/]+\/[^/]+\/installation$/.test(url)) {
      return Promise.resolve(
        jsonResponse(
          options.repoInstalled === false ? { message: 'Not Found' } : { id: 42 },
          options.repoInstalled === false ? 404 : 200,
        ),
      )
    }
    if (url.includes('/app/installations?')) {
      return Promise.resolve(jsonResponse(installations))
    }
    if (url.endsWith('/forks')) {
      return Promise.resolve(
        jsonResponse(
          options.fork ?? { full_name: 'me/widget', html_url: 'https://github.com/me/widget' },
        ),
      )
    }
    if (url.endsWith('/merge')) {
      return Promise.resolve(
        jsonResponse({ merged: true, message: 'Pull Request successfully merged' }),
      )
    }
    if (url.includes('/actions/runs?head_sha=')) {
      return Promise.resolve(
        jsonResponse({
          workflow_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }],
        }),
      )
    }
    if (/\/pulls\/\d+$/.test(url)) {
      return Promise.resolve(
        jsonResponse({
          number: 42,
          html_url: 'https://github.com/acme/widget/pull/42',
          state: 'closed',
          merged: true,
          mergeable_state: 'blocked',
          head: { sha: 'cafebabe' },
        }),
      )
    }
    // A review: what the comment path posts, with or without inline comments on it.
    // GraphQL: the scope check asks whose thread it is before resolving it, so both shapes answer.
    if (url.endsWith('/graphql')) {
      const body = init.body ?? ''
      if (body.includes('resolveReviewThread')) {
        return Promise.resolve(
          jsonResponse({ data: { resolveReviewThread: { thread: { isResolved: true } } } }),
        )
      }
      if (body.includes('reviewThreads')) {
        return Promise.resolve(
          jsonResponse(
            options.threadsResponse ?? {
              data: {
                repository: { pullRequest: { reviewThreads: { totalCount: 0, nodes: [] } } },
              },
            },
          ),
        )
      }
      return Promise.resolve(
        jsonResponse({
          data: {
            node: {
              pullRequest: { repository: { nameWithOwner: options.threadRepo ?? 'acme/widget' } },
            },
          },
        }),
      )
    }
    if (/\/pulls\/\d+\/comments\/\d+\/replies$/.test(url)) {
      return Promise.resolve(jsonResponse({ id: 55 }, 201))
    }
    if (url.endsWith('/reviews')) {
      return Promise.resolve(jsonResponse({}))
    }
    if (/\/pulls\/comments\/\d+$/.test(url)) {
      return Promise.resolve(
        jsonResponse({
          id: 99,
          html_url: `https://github.com/acme/widget/pull/${commentPr}#discussion_r99`,
          pull_request_url: `https://api.github.com/repos/acme/widget/pulls/${commentPr}`,
          body: 'a corrected note',
        }),
      )
    }
    if (url.endsWith('/pulls')) {
      return Promise.resolve(
        jsonResponse({ number: 42, html_url: 'https://github.com/acme/widget/pull/42' }, 201),
      )
    }
    if (url.includes('/actions/jobs/') && url.endsWith('/logs')) {
      if (jobMissing) {
        return Promise.resolve(jsonResponse({ message: 'Not Found' }, 404))
      }
      return jobStatus === 200
        ? Promise.resolve(textResponse(logText))
        : Promise.resolve(jsonResponse({ message: 'nope' }, jobStatus))
    }
    if (url.includes('/actions/jobs/')) {
      return jobMissing
        ? Promise.resolve(jsonResponse({ message: 'Not Found' }, 404))
        : Promise.resolve(jsonResponse({ id: 7 }))
    }
    if (/\/app\/installations\/\d+$/.test(url)) {
      return Promise.resolve(jsonResponse({ permissions: installationPermissions }))
    }
    if (url.endsWith('/installation/token')) {
      if (revokeHang) {
        return new Promise((_resolve, reject) => {
          const signal = init.signal
          if (signal == null) {
            reject(new Error('missing revoke abort signal'))
            return
          }
          if (signal.aborted) {
            reject(new Error('revoke aborted by signal'))
            return
          }
          signal.addEventListener('abort', () => reject(new Error('revoke aborted by signal')), {
            once: true,
          })
        })
      }
      return revokeReject
        ? Promise.reject(new Error('network down'))
        : Promise.resolve(jsonResponse({}, revokeStatus))
    }
    if (url.includes('/access_tokens')) {
      if (tokenStatus !== 201) {
        return Promise.resolve(jsonResponse({ message: 'Bad credentials' }, tokenStatus))
      }
      return Promise.resolve(
        jsonResponse({ token, expires_at: new Date(nowMs + 3_600_000).toISOString() }, tokenStatus),
      )
    }
    return Promise.resolve(jsonResponse({ message: 'unexpected url' }, 404))
  }
  return { calls, fetchImpl }
}

describe('createGithubAppProvider', () => {
  const nowMs = Date.UTC(2026, 8, 30, 12, 0, 0)

  /**
   * Build a provider wired to a stub transport.
   *
   * @param stub - The stub from createStubFetch.
   * @param overrides - Configuration overrides.
   * @returns The provider.
   */
  function providerFor(
    stub: { calls: RecordedCall[]; fetchImpl: FetchLike },
    overrides: Partial<GithubAppHostConfig> = {},
    ghPath?: string,
    log?: (message: string) => void,
    revokeTimeoutMs?: number,
  ) {
    const cfg: GithubAppHostConfig = {
      provider: 'github-app',
      allow: ['acme/widget'],
      clientId: 'Iv1.clientid',
      privateKeyPem: PRIVATE_PEM,
      permissions: { contents: 'write', pull_requests: 'write' },
      ...overrides,
    }
    return createGithubAppProvider({
      host: 'github.com',
      cfg,
      fetchImpl: stub.fetchImpl,
      now: () => nowMs,
      ghPath,
      log,
      revokeTimeoutMs,
    })
  }

  it('logs a failed action-token revoke', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gcb-action-revoke-'))
    const gh = join(dir, 'gh')
    writeFileSync(gh, '#!/bin/sh\nexit 0\n')
    chmodSync(gh, 0o755)
    const permissions = {
      pull_requests: 'read',
      contents: 'read',
      checks: 'read',
      statuses: 'read',
    }
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'Acme' } }],
      nowMs,
      appPermissions: permissions,
      installationPermissions: permissions,
      revokeStatus: 500,
    })
    const logs: string[] = []
    const cfg: GithubAppHostConfig = {
      provider: 'github-app',
      allow: ['acme/widget'],
      clientId: 'Iv1.clientid',
      privateKeyPem: PRIVATE_PEM,
      permissions,
    }
    const provider = createProvider('github.com', cfg, {
      fetchImpl: stub.fetchImpl,
      now: () => nowMs,
      ghPath: gh,
      log: message => logs.push(message),
    })
    try {
      const result = await provider.runAction?.({
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        full: 'acme/widget',
        action: 'pr:view',
        values: { number: 7 },
      })
      assert.equal(result?.code, 0)
      assert.ok(logs.some(line => line.includes('could not revoke the action token')))
      assert.ok(logs.some(line => line.includes('500')))
      assert.match(result?.warning ?? '', /expires on its own/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes the configured apiBaseUrl api_host into the action host config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gcb-action-api-base-'))
    const gh = join(dir, 'gh')
    writeFileSync(
      gh,
      '#!/bin/sh\nprintf "HOST=%s\\nCONFIG=[%s]\\n" "$GH_HOST" "$(cat "$GH_CONFIG_DIR/hosts.yml")"\n',
    )
    chmodSync(gh, 0o755)
    const permissions = {
      pull_requests: 'read',
      contents: 'read',
      checks: 'read',
      statuses: 'read',
    }
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'Acme' } }],
      nowMs,
      appPermissions: permissions,
      installationPermissions: permissions,
    })
    const provider = providerFor(stub, { apiBaseUrl: 'https://gh-gateway.example.com' }, gh)
    try {
      const result = await provider.runAction?.({
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        full: 'acme/widget',
        action: 'pr:view',
        values: { number: 7 },
      })
      assert.equal(result?.code, 0)
      assert.match(result?.stdout ?? '', /HOST=github\.com/u)
      assert.match(
        result?.stdout ?? '',
        /CONFIG=\["github\.com":\n {4}api_host: "gh-gateway\.example\.com"\]/u,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses an apiBaseUrl gh cannot represent before minting a token', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'Acme' } }],
      nowMs,
    })
    const provider = providerFor(stub, { apiBaseUrl: 'https://ghe.example/custom/api/v3' })
    await assert.rejects(
      provider.runAction?.({
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        full: 'acme/widget',
        action: 'pr:view',
        values: { number: 7 },
      }) ?? Promise.resolve(null),
      /cannot run gh actions/u,
    )
    assert.equal(stub.calls.length, 0)
  })

  it('reports a rejected action-token revoke', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gcb-action-revoke-reject-'))
    const gh = join(dir, 'gh')
    writeFileSync(gh, '#!/bin/sh\nexit 0\n')
    chmodSync(gh, 0o755)
    const permissions = {
      pull_requests: 'read',
      contents: 'read',
      checks: 'read',
      statuses: 'read',
    }
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'Acme' } }],
      nowMs,
      appPermissions: permissions,
      installationPermissions: permissions,
      revokeReject: true,
    })
    const logs: string[] = []
    const provider = providerFor(stub, {}, gh, message => logs.push(message))
    try {
      const result = await provider.runAction?.({
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        full: 'acme/widget',
        action: 'pr:view',
        values: { number: 7 },
      })
      assert.match(result?.warning ?? '', /expires on its own/)
      assert.ok(logs.some(line => line.includes('network down')))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('bounds a slow action-token revoke before returning the result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gcb-action-revoke-slow-'))
    const gh = join(dir, 'gh')
    writeFileSync(gh, '#!/bin/sh\nexit 0\n')
    chmodSync(gh, 0o755)
    const permissions = {
      pull_requests: 'read',
      contents: 'read',
      checks: 'read',
      statuses: 'read',
    }
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'Acme' } }],
      nowMs,
      appPermissions: permissions,
      installationPermissions: permissions,
      revokeHang: true,
    })
    const logs: string[] = []
    const provider = providerFor(stub, {}, gh, message => logs.push(message), 25)
    try {
      const started = Date.now()
      const result = await provider.runAction?.({
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        full: 'acme/widget',
        action: 'pr:view',
        values: { number: 7 },
      })
      const elapsed = Date.now() - started
      assert.equal(result?.code, 0)
      assert.match(result?.warning ?? '', /expires on its own/)
      assert.ok(logs.some(line => line.includes('revoke aborted by signal')))
      assert.ok(elapsed < 2_000)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns setup failures and a failed-revoke warning together', async () => {
    const permissions = {
      pull_requests: 'read',
      contents: 'read',
      checks: 'read',
      statuses: 'read',
    }
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'Acme' } }],
      nowMs,
      appPermissions: permissions,
      installationPermissions: permissions,
      revokeStatus: 500,
    })
    const logs: string[] = []
    // A NUL makes spawn throw synchronously; an ordinary bad path would be returned as result.error.
    const provider = providerFor(stub, {}, '\0', message => logs.push(message))
    const result = await provider.runAction?.({
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      full: 'acme/widget',
      action: 'pr:view',
      values: { number: 7 },
    })
    assert.ok(result?.error)
    assert.match(result?.warning ?? '', /expires on its own/)
    assert.ok(logs.some(line => line.includes('could not revoke the action token')))
  })

  it('refuses an app action when the app is not installed on the repository', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gcb-action-not-installed-'))
    const gh = join(dir, 'gh')
    writeFileSync(gh, '#!/bin/sh\nexit 0\n')
    chmodSync(gh, 0o755)
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'Acme' } }],
      nowMs,
      repoInstalled: false,
    })
    try {
      await assert.rejects(
        providerFor(stub, { privateKeyPath: join(dir, 'app.pem') }, gh).runAction?.({
          host: 'github.com',
          owner: 'acme',
          repo: 'widget',
          full: 'acme/widget',
          action: 'issue:create',
          values: { title: 't', body: 'b' },
        }) ?? Promise.resolve(undefined),
        /not installed/u,
      )
      assert.equal(
        stub.calls.some(call => call.url.includes('/access_tokens')),
        false,
        'no installation token is minted when the app is not installed',
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs an action with the authorized user token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gcb-action-user-'))
    const gh = join(dir, 'gh')
    writeFileSync(gh, '#!/bin/sh\nprintf "TOKEN=%s\\n" "$GH_TOKEN"\n')
    chmodSync(gh, 0o755)
    writeFileSync(join(dir, 'user.refresh'), 'refresh-from-authorize\n', 'utf8')
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      repoInstalled: false,
    })
    try {
      const result = await providerFor(
        stub,
        { privateKeyPath: join(dir, 'app.pem') },
        gh,
      ).runAction?.({
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        full: 'acme/widget',
        action: 'issue:create',
        values: { title: 't', body: 'b' },
        identity: 'user',
      })
      assert.match(result?.stdout ?? '', /TOKEN=person-token/)
      assert.equal(
        stub.calls.some(call => call.url.includes('/access_tokens')),
        false,
        'no installation token is minted for a person',
      )
      assert.equal(
        stub.calls.some(call => call.url.endsWith('/installation/token')),
        false,
        'the personal token is not revoked',
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('runs an action with an action token and revokes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gcb-action-'))
    const gh = join(dir, 'gh')
    writeFileSync(gh, '#!/bin/sh\nprintf "ARGV=%s\\nTOKEN=%s\\n" "$*" "$GH_TOKEN"\n')
    chmodSync(gh, 0o755)
    const permissions = {
      pull_requests: 'read',
      contents: 'read',
      checks: 'read',
      statuses: 'read',
    }
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'Acme' } }],
      nowMs,
      appPermissions: permissions,
      installationPermissions: permissions,
    })
    const provider = providerFor(stub, {}, gh)
    try {
      const result = await provider.runAction?.({
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        full: 'acme/widget',
        action: 'pr:view',
        values: { number: 7 },
      })
      assert.ok(result)
      assert.equal(result.code, 0)
      assert.equal(result.tokenFingerprint, tokenFingerprint('ghs_stub_token_value'))
      assert.match(result.stdout, /ARGV=pr view 7 --repo acme\/widget/)
      assert.match(result.stdout, /TOKEN=ghs_stub_token_value/)
      const minted = stub.calls.find(
        call => call.method === 'POST' && call.url.includes('/access_tokens'),
      )
      assert.deepEqual(minted?.body?.permissions, permissions)
      assert.ok(
        stub.calls.some(
          call => call.method === 'DELETE' && call.url.endsWith('/installation/token'),
        ),
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('authenticates the fork lookup and passes the deadline and redirect policy', async () => {
    const calls: RecordedCall[] = []
    const provider = providerFor({
      calls,
      fetchImpl: async (url, init) => {
        calls.push({
          url,
          method: init.method,
          body: recordedBody(init.body),
          authorization: init.headers['authorization'],
          raw: init.body ?? '',
          signal: init.signal,
          redirect: init.redirect,
        })
        if (url.endsWith('/repos/alice/widget/installation')) {
          return jsonResponse({ id: 42 })
        }
        if (url.includes('/access_tokens')) {
          return jsonResponse({ token: 'ghs_fork_token' }, 201)
        }
        return jsonResponse({
          fork: true,
          private: false,
          visibility: 'public',
          parent: { full_name: 'acme/widget', private: false, visibility: 'public' },
        })
      },
    })
    assert.equal(await provider.isForkOf!('alice', 'widget', ['acme/widget']), true)
    const forkCall = calls.find(call => call.url.endsWith('/repos/alice/widget'))
    assert.ok(forkCall?.signal instanceof AbortSignal, 'the fork check must carry the abort signal')
    assert.ok(
      calls.find(call => call.url.endsWith('/installation'))?.signal instanceof AbortSignal,
      'the installation lookup shares the deadline',
    )
    assert.ok(
      calls.find(call => call.url.includes('/access_tokens'))?.signal instanceof AbortSignal,
      'the token mint shares the deadline',
    )
    assert.equal(forkCall?.redirect, 'error', 'the fork check must refuse redirects')
    assert.equal(forkCall?.authorization, 'Bearer ghs_fork_token')
  })

  it('returns false when the caller aborts the fork lookup', async () => {
    const controller = new AbortController()
    controller.abort()
    const signals: (AbortSignal | undefined)[] = []
    const provider = providerFor({
      calls: [],
      fetchImpl: async (_url, init) => {
        signals.push(init.signal)
        if (init.signal?.aborted === true) {
          throw new DOMException('The operation was aborted', 'AbortError')
        }
        throw new Error('the aborted lookup must not reach the transport')
      },
    })
    assert.equal(
      await provider.isForkOf!('alice', 'widget', ['acme/widget'], { signal: controller.signal }),
      false,
    )
    assert.equal(signals.length, 1, 'the aborted lookup must reach the transport exactly once')
    assert.equal(
      signals[0]?.aborted,
      true,
      'the transport request must be aborted when the caller aborts the lookup',
    )
  })

  it('classifies public lookups without credentials', async () => {
    const response = (status: number, body: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      text: async () => JSON.stringify(body),
    })
    const provider = (status: number, body: unknown) =>
      providerFor({ calls: [], fetchImpl: async () => response(status, body) }, {}, undefined)
    assert.equal(
      await provider(200, { private: false }).isPublicRepository!('acme', 'widget'),
      true,
    )
    assert.equal(
      await provider(200, { private: true }).isPublicRepository!('acme', 'widget'),
      false,
    )
    assert.equal(await provider(404, {}).isPublicRepository!('acme', 'widget'), false)
    await assert.rejects(
      provider(503, {}).isPublicRepository!('acme', 'widget'),
      /answered 503.*public-repository check/u,
    )
    await assert.rejects(provider(429, {}).isPublicRepository!('acme', 'widget'), /rate-limited/u)
    await assert.rejects(provider(403, {}).isPublicRepository!('acme', 'widget'), /refused/u)
  })

  it('checks forks through the installation and requires public metadata', async () => {
    const response = (status: number, body: unknown) => ({
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      text: async () => JSON.stringify(body),
    })
    const check = async (
      status: number,
      body: unknown,
      installed = true,
      tokenStatus = 201,
    ): Promise<{ result?: boolean; error?: Error }> => {
      const calls: RecordedCall[] = []
      const provider = providerFor({
        calls,
        fetchImpl: async (url, init) => {
          calls.push({
            url,
            method: init.method,
            body: recordedBody(init.body),
            authorization: init.headers['authorization'],
            raw: init.body ?? '',
          })
          if (url.endsWith('/repos/alice/widget/installation')) {
            return installed ? jsonResponse({ id: 42 }) : jsonResponse({}, 404)
          }
          if (url.includes('/access_tokens')) {
            return tokenStatus === 201
              ? jsonResponse({ token: 'ghs_fork_token' }, 201)
              : jsonResponse({ message: 'rate limited' }, tokenStatus)
          }
          return response(status, body)
        },
      })
      try {
        return { result: await provider.isForkOf!('alice', 'widget', ['acme/widget']) }
      } catch (error) {
        return { error: error as Error }
      }
    }
    const parent = { full_name: 'acme/widget', private: false, visibility: 'public' }
    assert.equal(
      (await check(200, { fork: true, private: false, visibility: 'public', parent })).result,
      true,
    )
    assert.equal(
      (await check(200, { fork: true, private: false, visibility: 'public', source: parent }))
        .result,
      true,
    )
    assert.equal(
      (await check(200, { fork: true, private: true, visibility: 'private', parent })).result,
      false,
    )
    assert.equal(
      (
        await check(200, {
          fork: true,
          private: false,
          visibility: 'public',
          parent: { ...parent, private: true, visibility: 'private' },
        })
      ).result,
      false,
    )
    assert.equal((await check(200, {}, false)).result, false)
    assert.match((await check(503, {})).error?.message ?? '', /answered 503.*fork check/u)
    assert.match((await check(429, {})).error?.message ?? '', /rate-limited/u)
    assert.match(
      (await check(200, { fork: true }, true, 403)).error?.message ?? '',
      /rate-limited|refused/u,
    )
    await assert.rejects(
      providerFor({
        calls: [],
        fetchImpl: async () => {
          throw new Error('ECONNRESET')
        },
      }).isForkOf!('alice', 'widget', ['acme/widget']),
      /could not verify the fork relationship/u,
    )
  })

  it('mints a metadata-only token for a verified public read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gcb-public-read-'))
    const gh = join(dir, 'gh')
    writeFileSync(gh, '#!/bin/sh\nprintf "TOKEN=%s\\n" "$GH_TOKEN"\n')
    chmodSync(gh, 0o755)
    const permissions = { metadata: 'read' }
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'Acme' } }],
      nowMs,
      appPermissions: permissions,
      installationPermissions: permissions,
    })
    const provider = providerFor(stub, { permissions }, gh)
    try {
      const result = await provider.runAction?.({
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        full: 'acme/widget',
        action: 'pr:view',
        values: { number: 7 },
        publicRead: true,
      })
      assert.equal(result?.code, 0)
      assert.match(result?.stdout ?? '', /TOKEN=ghs_stub_token_value/u)
      const mint = stub.calls.find(
        call => call.method === 'POST' && call.url.includes('/access_tokens'),
      )
      assert.deepEqual(mint?.body, { repositories: ['widget'], permissions: { metadata: 'read' } })
      assert.ok(
        stub.calls.some(
          call => call.method === 'DELETE' && call.url.endsWith('/installation/token'),
        ),
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses the person identity for a public read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gcb-public-user-'))
    writeFileSync(join(dir, 'user.refresh'), 'refresh-from-authorize\n', 'utf8')
    const gh = join(dir, 'gh')
    writeFileSync(gh, '#!/bin/sh\necho SHOULD_NOT_RUN\n')
    chmodSync(gh, 0o755)
    const stub = createStubFetch({ installations: [{ id: 42, account: { login: 'Acme' } }], nowMs })
    const provider = providerFor(stub, { privateKeyPath: join(dir, 'app.pem') }, gh)
    try {
      await assert.rejects(
        provider.runAction?.({
          host: 'github.com',
          owner: 'acme',
          repo: 'widget',
          full: 'acme/widget',
          action: 'pr:view',
          values: { number: 7 },
          identity: 'user',
          publicRead: true,
        }) ?? Promise.resolve(undefined),
        /public reads outside the allowlist cannot use --as-user/u,
      )
      assert.equal(stub.calls.length, 0, 'the refusal must happen before any network request')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('prefers the public OAuth token for an app-identity public read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gcb-public-oauth-'))
    writeFileSync(join(dir, 'user.refresh'), 'refresh-from-authorize\n', 'utf8')
    writeFileSync(join(dir, 'public.refresh'), 'public-refresh-1\n', 'utf8')
    writeFileSync(join(dir, 'app.pem'), 'not-a-real-key', 'utf8')
    const gh = join(dir, 'gh')
    writeFileSync(gh, '#!/bin/sh\nprintf "TOKEN=%s\\n" "$GH_TOKEN"\n')
    chmodSync(gh, 0o755)
    const stub = createStubFetch({ installations: [{ id: 42, account: { login: 'Acme' } }], nowMs })
    let publicExchange = ''
    const fetchImpl: FetchLike = (url, init) => {
      if (
        url.includes('/login/oauth/access_token') &&
        String(init.body).includes('client_id=Ov23li-public')
      ) {
        publicExchange = String(init.body)
        return Promise.resolve(
          jsonResponse({
            access_token: 'public-token',
            refresh_token: 'public-rotated',
            expires_in: 28_800,
          }),
        )
      }
      return stub.fetchImpl(url, init)
    }
    const provider = providerFor(
      { calls: stub.calls, fetchImpl },
      {
        privateKeyPath: join(dir, 'app.pem'),
        publicClientId: 'Ov23li-public',
      },
      gh,
    )
    try {
      const result = await provider.runAction?.({
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        full: 'acme/widget',
        action: 'pr:view',
        values: { number: 7 },
        publicRead: true,
      })
      assert.equal(result?.code, 0)
      assert.match(result?.stdout ?? '', /TOKEN=public-token/u)
      assert.equal(
        stub.calls.some(call => call.url.includes('/access_tokens')),
        false,
        'a public read must prefer the public OAuth token over an installation token',
      )
      assert.match(publicExchange, /refresh_token=public-refresh-1/u)
      assert.match(publicExchange, /client_id=Ov23li-public/u)
      assert.equal(readFileSync(join(dir, 'public.refresh'), 'utf8').trim(), 'public-rotated')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses a public OAuth token whose response reports scopes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gcb-public-scoped-'))
    writeFileSync(join(dir, 'public.refresh'), 'public-refresh-1\n', 'utf8')
    writeFileSync(join(dir, 'app.pem'), 'not-a-real-key', 'utf8')
    const gh = join(dir, 'gh')
    writeFileSync(gh, '#!/bin/sh\necho SHOULD_NOT_RUN\n')
    chmodSync(gh, 0o755)
    const stub = createStubFetch({ installations: [{ id: 42, account: { login: 'Acme' } }], nowMs })
    const fetchImpl: FetchLike = (url, init) => {
      if (url.includes('/login/oauth/access_token')) {
        return Promise.resolve(
          jsonResponse({
            access_token: 'public-token',
            refresh_token: 'public-rotated',
            expires_in: 28_800,
            scope: 'repo',
          }),
        )
      }
      return stub.fetchImpl(url, init)
    }
    const provider = providerFor(
      { calls: stub.calls, fetchImpl },
      { privateKeyPath: join(dir, 'app.pem'), publicClientId: 'Ov23li-public' },
      gh,
    )
    try {
      await assert.rejects(
        provider.runAction?.({
          host: 'github.com',
          owner: 'acme',
          repo: 'widget',
          full: 'acme/widget',
          action: 'pr:view',
          values: { number: 7 },
          publicRead: true,
        }) ?? Promise.resolve(undefined),
        /public OAuth token for github\.com has scopes \(repo\)/u,
      )
      assert.equal(readFileSync(join(dir, 'public.refresh'), 'utf8').trim(), 'public-refresh-1')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses a global public search requested with the person identity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gcb-public-global-user-'))
    writeFileSync(join(dir, 'user.refresh'), 'refresh-from-authorize\n', 'utf8')
    writeFileSync(join(dir, 'public.refresh'), 'public-refresh-1\n', 'utf8')
    writeFileSync(join(dir, 'app.pem'), 'not-a-real-key', 'utf8')
    const gh = join(dir, 'gh')
    writeFileSync(gh, '#!/bin/sh\nexit 0\n')
    chmodSync(gh, 0o755)
    const stub = createStubFetch({ installations: [{ id: 42, account: { login: 'Acme' } }], nowMs })
    let publicExchange = false
    const fetchImpl: FetchLike = (url, init) => {
      if (
        url.includes('/login/oauth/access_token') &&
        String(init.body).includes('client_id=Ov23li-public')
      ) {
        publicExchange = true
      }
      return stub.fetchImpl(url, init)
    }
    const provider = providerFor(
      { calls: stub.calls, fetchImpl },
      {
        privateKeyPath: join(dir, 'app.pem'),
        publicClientId: 'Ov23li-public',
      },
      gh,
    )
    try {
      await assert.rejects(
        provider.runAction?.({
          host: 'github.com',
          owner: '',
          repo: '',
          full: '',
          action: 'search:code',
          values: { query: ['deque'] },
          identity: 'user',
          publicRead: true,
        }) ?? Promise.resolve(undefined),
        /public reads outside the allowlist cannot use --as-user/u,
      )
      assert.equal(publicExchange, false, 'the refusal must happen before any token exchange')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('resolves the installation by account login and scopes the token to one named repository', async () => {
    const stub = createStubFetch({ installations: [{ id: 42, account: { login: 'Acme' } }], nowMs })
    const provider = providerFor(stub)

    const credential = await provider.getCredential({
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      full: 'acme/widget',
    })

    assert.equal(credential.username, 'x-access-token')
    assert.equal(credential.password, 'ghs_stub_token_value')

    const appCall = stub.calls.find(call => call.url.endsWith('/app'))
    const lookup = stub.calls.find(call => call.url.includes('/app/installations?'))
    const mint = stub.calls.find(call => call.method === 'POST')
    assert.ok(appCall && lookup && mint, 'the pre-flight, the lookup and the mint must all happen')
    assert.match(lookup.url, /\/app\/installations\?per_page=100$/)
    assert.match(lookup.authorization ?? '', /^Bearer eyJ/, 'the app JWT authenticates the lookup')

    assert.match(mint.url, /\/app\/installations\/42\/access_tokens$/)
    assert.deepEqual(
      mint.body,
      { repositories: ['widget'], permissions: { contents: 'write', pull_requests: 'write' } },
      'the token must be scoped to one repository *name* with narrowed permissions',
    )
  })

  it('reuses a cached token instead of minting one per helper invocation', async () => {
    const stub = createStubFetch({ installations: [{ id: 42, account: { login: 'acme' } }], nowMs })
    const provider = providerFor(stub)

    await provider.getCredential({
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      full: 'acme/widget',
    })
    const callsAfterFirst = stub.calls.length
    const second = await provider.getCredential({
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      full: 'acme/widget',
    })

    assert.equal(second.cached, true)
    assert.equal(
      stub.calls.length,
      callsAfterFirst,
      'a second call must not hit the network at all',
    )
  })

  it('re-mints before expiry rather than handing out a token that is about to die', async () => {
    const stub = createStubFetch({ installations: [{ id: 42, account: { login: 'acme' } }], nowMs })
    let clock = nowMs
    const provider = createGithubAppProvider({
      host: 'github.com',
      cfg: {
        provider: 'github-app',
        allow: ['acme/widget'],
        clientId: 'Iv1.clientid',
        privateKeyPem: PRIVATE_PEM,
      },
      fetchImpl: stub.fetchImpl,
      now: () => clock,
      skewSeconds: 300,
    })

    await provider.getCredential({
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      full: 'acme/widget',
    })
    clock = nowMs + 3_600_000 - 299_000 // inside the skew window
    await provider.getCredential({
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      full: 'acme/widget',
    })

    assert.equal(
      stub.calls.filter(call => call.method === 'POST').length,
      2,
      'a token inside the skew window must be replaced',
    )
    assert.equal(
      stub.calls.filter(call => call.url.endsWith('/app')).length,
      1,
      'the permission pre-flight must run once per process, not per mint',
    )
  })

  it('supports multiple owners by resolving a different installation per account', async () => {
    const stub = createStubFetch({
      installations: [
        { id: 42, account: { login: 'Acme' } },
        { id: 43, account: { login: 'Other' } },
      ],
      nowMs,
    })
    const provider = providerFor(stub)

    await provider.getCredential({
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      full: 'acme/widget',
    })
    await provider.getCredential({
      host: 'github.com',
      owner: 'other',
      repo: 'thing',
      full: 'other/thing',
    })

    const posts = stub.calls.filter(call => call.method === 'POST').map(call => call.url)
    assert.deepEqual(posts, [
      'https://api.github.com/app/installations/42/access_tokens',
      'https://api.github.com/app/installations/43/access_tokens',
    ])
  })

  it('fails loudly when the app is not installed for the owner', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'someone-else' } }],
      nowMs,
    })
    const provider = providerFor(stub)
    await assert.rejects(
      () =>
        provider.getCredential({
          host: 'github.com',
          owner: 'acme',
          repo: 'widget',
          full: 'acme/widget',
        }),
      /no installation.*acme/,
    )
  })

  it('fails before minting when the app is not granted a configured permission, and names it', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      appPermissions: { contents: 'write', metadata: 'read' },
    })
    const provider = providerFor(stub)
    const error = await provider
      .getCredential({ host: 'github.com', owner: 'acme', repo: 'widget', full: 'acme/widget' })
      .then(() => null)
      .catch((error_: unknown) => error_ as Error)

    assert.ok(error, 'the call must fail')
    assert.match(error.message, /pull_requests/, 'the message must name the missing permission')
    assert.match(error.message, /not granted/)
    assert.equal(
      stub.calls.some(call => call.method === 'POST'),
      false,
      'it must fail before asking GitHub for a token that could never be granted',
    )
  })

  it('re-checks after a failure, so fixing the app settings needs no broker restart', async () => {
    let appPermissions: Record<string, string> = { contents: 'write' }
    const calls: RecordedCall[] = []
    const fetchImpl: FetchLike = (url, init) => {
      calls.push({
        url,
        method: init.method,
        body: recordedBody(init.body),
        authorization: init.headers['authorization'],
        raw: init.body ?? '',
      })
      if (url.endsWith('/app')) {
        return Promise.resolve(jsonResponse({ permissions: appPermissions }))
      }
      if (url.includes('/app/installations?')) {
        return Promise.resolve(jsonResponse([{ id: 42, account: { login: 'acme' } }]))
      }
      if (/\/app\/installations\/\d+$/.test(url)) {
        return Promise.resolve(jsonResponse({ permissions: appPermissions }))
      }
      if (url.includes('/access_tokens')) {
        return Promise.resolve(
          jsonResponse(
            { token: 'ghs_after_fix', expires_at: new Date(nowMs + 3_600_000).toISOString() },
            201,
          ),
        )
      }
      return Promise.resolve(jsonResponse({}, 404))
    }
    const provider = createGithubAppProvider({
      host: 'github.com',
      cfg: {
        provider: 'github-app',
        allow: ['acme/widget'],
        clientId: 'Iv1.clientid',
        privateKeyPem: PRIVATE_PEM,
        permissions: { pull_requests: 'write' },
      },
      fetchImpl,
      now: () => nowMs,
    })

    await assert.rejects(
      () =>
        provider.getCredential({
          host: 'github.com',
          owner: 'acme',
          repo: 'widget',
          full: 'acme/widget',
        }),
      /pull_requests/,
    )

    appPermissions = { contents: 'write', pull_requests: 'write' }
    const credential = await provider.getCredential({
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      full: 'acme/widget',
    })
    assert.equal(credential.password, 'ghs_after_fix')
  })

  it('fails when the app has a permission but the installation has not approved it', async () => {
    // /app is the app's ceiling; the installation is the actual grant. Checking only the former passes
    // here and then fails at the token request, where the message is GitHub's and cannot be handed to
    // the container — so the operator gets "see the broker log" instead of a permission name.
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      appPermissions: { contents: 'write', pull_requests: 'write', workflows: 'write' },
      installationPermissions: { contents: 'write', pull_requests: 'write' },
    })
    const provider = providerFor(stub, { permissions: { contents: 'write', workflows: 'write' } })
    const error = await provider
      .getCredential({ host: 'github.com', owner: 'acme', repo: 'widget', full: 'acme/widget' })
      .then(() => null)
      .catch((error_: unknown) => error_ as Error)

    assert.ok(error, 'the call must fail')
    assert.ok(error instanceof ProviderConfigError, 'and be marked as ours, so it can be shown')
    assert.match(error.message, /workflows/, 'naming the permission')
    assert.match(error.message, /installation/, 'and which grant is short of it')
    assert.equal(
      stub.calls.some(call => call.method === 'POST'),
      false,
      'still before a token',
    )
  })

  it('reads a job log with a token narrowed to actions: read', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      appPermissions: { contents: 'write', actions: 'read' },
      installationPermissions: { contents: 'write', actions: 'read' },
      logText: 'line one\nline two\n',
    })
    const log = await providerFor(stub).getJobLog!({
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      jobId: 7,
    })

    assert.equal(log.text, 'line one\nline two\n')
    assert.equal(log.truncated, false)
    const mint = stub.calls.find(call => call.url.includes('/access_tokens'))
    assert.deepEqual(
      mint?.body?.['permissions'],
      { actions: 'read' },
      'the log token must ask for nothing but the log',
    )
    assert.ok(
      stub.calls.some(call => call.url.endsWith('/repos/acme/widget/actions/jobs/7/logs')),
      'the log is read through the repository route, which is what binds it to the allowlist',
    )
  })

  it('does not split a surrogate pair when truncating a log', async () => {
    const logger = 'a'.repeat(199_999) + '😀'
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      appPermissions: { actions: 'read' },
      installationPermissions: { actions: 'read' },
      logText: logger,
    })
    const log = await providerFor(stub).getJobLog!({
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      jobId: 7,
    })
    assert.equal(log.truncated, true)
    assert.ok(!log.text.includes('\ud83d'), 'the high surrogate must not survive alone')
    assert.match(log.text, /truncated at 199999 characters/u)
  })

  it('refuses a job the allowlisted repository does not have', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      appPermissions: { actions: 'read' },
      installationPermissions: { actions: 'read' },
      jobMissing: true,
    })
    const error = await providerFor(stub).getJobLog!({
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      jobId: 7,
    })
      .then(() => null)
      .catch((error_: unknown) => error_ as Error)

    assert.ok(error, 'it must fail')
    assert.match(error.message, /actions\/jobs\/7/)
    assert.match(error.message, /has no log yet/, 'and say why a 404 there is ordinary')
    assert.equal(
      stub.calls.some(
        call => call.url.endsWith('/logs') && !call.url.includes('/repos/acme/widget/'),
      ),
      false,
      'a log must never be requested without the repository in the path',
    )
  })

  it('does not suggest a running job for a non-404 log failure', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      appPermissions: { actions: 'read' },
      installationPermissions: { actions: 'read' },
      jobStatus: 500,
    })
    const error = await providerFor(stub).getJobLog!({
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      jobId: 7,
    })
      .then(() => null)
      .catch((error_: unknown) => error_ as Error)
    assert.ok(error, 'it must fail')
    assert.match(error.message, /answered 500/u)
    assert.doesNotMatch(error.message, /has no log yet/u)
  })

  it('opens a pull request with a token narrowed to pull_requests: write', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      appPermissions: { pull_requests: 'write', contents: 'read' },
      installationPermissions: { pull_requests: 'write', contents: 'read' },
    })
    const pr = await providerFor(stub).pullRequest!({
      action: 'open',
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      head: 'feature',
      base: 'main',
      title: 'a title',
      body: 'a body',
    })

    assert.equal(pr.number, 42)
    assert.equal(pr.url, 'https://github.com/acme/widget/pull/42')
    const mint = stub.calls.find(call => call.url.includes('/access_tokens'))
    assert.deepEqual(
      mint?.body?.['permissions'],
      { pull_requests: 'write', contents: 'read' },
      'the token must ask for what the pull request needs',
    )
    const posted = stub.calls.find(call => call.url.endsWith('/pulls'))
    assert.equal(posted?.method, 'POST')
    assert.equal(
      posted?.url,
      'https://api.github.com/repos/acme/widget/pulls',
      'through the repository route',
    )
    assert.equal(posted?.body?.['head'], 'feature')
    assert.equal(posted?.body?.['draft'], false)
  })

  it('reports a pull request, and how its commit is doing', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      appPermissions: { actions: 'read', pull_requests: 'write', contents: 'read' },
      installationPermissions: { actions: 'read', pull_requests: 'write', contents: 'read' },
    })

    it('refuses to report the runs when the grant for them is missing', async () => {
      // The pre-flight exists to name the permission that is missing, and status reads /actions/runs as
      // well as the pull request. Without this case the pre-flight could be reverted to asking for
      // pull_requests alone and every test would still pass, which is how the gap was found.
      const stub = createStubFetch({
        installations: [{ id: 42, account: { login: 'acme' } }],
        nowMs,
        appPermissions: { pull_requests: 'write', contents: 'read' },
        installationPermissions: { pull_requests: 'write', contents: 'read' },
      })

      await assert.rejects(
        providerFor(stub).pullRequest!({
          action: 'status',
          host: 'github.com',
          owner: 'acme',
          repo: 'widget',
          number: 42,
        }),
        (error: unknown) => {
          assert.match(
            String((error as Error).message),
            /actions/,
            'and it names the permission that is missing',
          )
          return true
        },
      )
    })
    const pr = await providerFor(stub).pullRequest!({
      action: 'status',
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      number: 42,
    })

    assert.equal(pr.state, 'closed')
    assert.match(pr.status ?? '', /mergeable: blocked/)
    assert.match(pr.status ?? '', /run CI: success/, 'and the runs for that exact commit')
    assert.ok(
      stub.calls.some(call => call.url.includes('/actions/runs?head_sha=cafebabe')),
      'read through the repository route, pinned to the head commit',
    )
  })

  it('does not turn a missing reviewThreads shape into an empty list', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      threadsResponse: { data: { repository: { pullRequest: {} } } },
    })
    await assert.rejects(
      providerFor(stub).pullRequest!({
        action: 'threads',
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        number: 42,
      }),
      /reviewThreads/u,
    )
  })

  it('rejects a review-thread body that is not JSON data', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      threadsResponse: 'not an object',
    })
    await assert.rejects(
      providerFor(stub).pullRequest!({
        action: 'threads',
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        number: 42,
      }),
      /review-thread JSON/u,
    )
  })

  it('rejects a thread without a comments connection', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      threadsResponse: {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                totalCount: 1,
                nodes: [{ id: 'PRRT_x', isResolved: false, path: 'a.ts', line: 1 }],
              },
            },
          },
        },
      },
    })
    await assert.rejects(
      providerFor(stub).pullRequest!({
        action: 'threads',
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        number: 42,
      }),
      /review-thread comments/u,
    )
  })

  it('rejects a thread list without totalCount', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      threadsResponse: { data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } },
    })
    await assert.rejects(
      providerFor(stub).pullRequest!({
        action: 'threads',
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        number: 42,
      }),
      /totalCount/u,
    )
  })

  it('rejects a thread without an id', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      threadsResponse: {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                totalCount: 1,
                nodes: [{ isResolved: false, path: 'a.ts', line: 1, comments: { nodes: [] } }],
              },
            },
          },
        },
      },
    })
    await assert.rejects(
      providerFor(stub).pullRequest!({
        action: 'threads',
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        number: 42,
      }),
      /review-thread id/u,
    )
  })

  it('rejects a comment without a body', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      threadsResponse: {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                totalCount: 1,
                nodes: [
                  {
                    id: 'PRRT_x',
                    isResolved: false,
                    path: 'a.ts',
                    line: 1,
                    comments: { nodes: [{ databaseId: 1, author: { login: 'acme' } }] },
                  },
                ],
              },
            },
          },
        },
      },
    })
    await assert.rejects(
      providerFor(stub).pullRequest!({
        action: 'threads',
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        number: 42,
      }),
      /review-comment body/u,
    )
  })

  it('rejects a positive thread count with an empty page', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      threadsResponse: {
        data: { repository: { pullRequest: { reviewThreads: { totalCount: 1, nodes: [] } } } },
      },
    })
    await assert.rejects(
      providerFor(stub).pullRequest!({
        action: 'threads',
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        number: 42,
      }),
      /thread count but no threads/u,
    )
  })

  it('does not count an empty comment body as omitted lines', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      threadsResponse: {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                totalCount: 1,
                nodes: [
                  {
                    id: 'PRRT_x',
                    isResolved: false,
                    path: 'a.ts',
                    line: 1,
                    comments: { nodes: [{ databaseId: 1, author: { login: 'acme' }, body: '' }] },
                  },
                ],
              },
            },
          },
        },
      },
    })
    const listed = await providerFor(stub).pullRequest!({
      action: 'threads',
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      number: 42,
    })
    assert.doesNotMatch(listed.status ?? '', /\(\+1 more lines\)/u)
  })

  it('preserves Markdown and angle brackets in review comments', async () => {
    const body = ['<div>1 < 2 > 0</div>', '<!-- hidden -->', '<https://example.com>', '<a <script']
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      threadsResponse: {
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                totalCount: 1,
                nodes: [
                  {
                    id: 'PRRT_x',
                    isResolved: false,
                    path: 'a.ts',
                    line: 1,
                    comments: {
                      nodes: [
                        {
                          databaseId: 1,
                          author: { login: 'acme' },
                          body: body.join('\n'),
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      },
    })
    const listed = await providerFor(stub).pullRequest!({
      action: 'threads',
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      number: 42,
    })
    for (const line of body) {
      assert.ok(listed.status?.includes(line), `expected report to include ${line}`)
    }
    assert.doesNotMatch(listed.status ?? '', /&lt;|&gt;/u)
  })

  it('reports an explicit empty reviewThreads list as no threads', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      threadsResponse: {
        data: { repository: { pullRequest: { reviewThreads: { totalCount: 0, nodes: [] } } } },
      },
    })
    const listed = await providerFor(stub).pullRequest!({
      action: 'threads',
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      number: 42,
    })
    assert.equal(listed.status, 'no review threads on this pull request')
  })

  it('skips the pre-flight when the operator turns it off', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      appPermissions: {},
    })
    const provider = providerFor(stub, { verifyAppPermissions: false })
    const credential = await provider.getCredential({
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      full: 'acme/widget',
    })
    assert.equal(credential.password, 'ghs_stub_token_value')
    assert.equal(
      stub.calls.some(call => call.url.endsWith('/app')),
      false,
    )
  })

  it('surfaces an API failure without leaking the private key or the client ID', async () => {
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      tokenStatus: 403,
    })
    const provider = providerFor(stub)
    const error = await provider
      .getCredential({ host: 'github.com', owner: 'acme', repo: 'widget', full: 'acme/widget' })
      .then(() => null)
      .catch((error_: unknown) => error_ as Error)
    assert.ok(error, 'the call must fail')
    assert.match(error.message, /403/)
    assert.doesNotMatch(error.message, /PRIVATE KEY/)
    assert.doesNotMatch(error.message, /clientid/)
  })

  describe("the authorized person's token", () => {
    it('is renewed from beside the key, used for the pull request, and rotated back to disk', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'personal-token-'))
      const refreshPath = join(dir, 'user.refresh')
      writeFileSync(refreshPath, 'refresh-from-authorize\n', 'utf8')

      const stub = createStubFetch({
        installations: [{ id: 42, account: { login: 'acme' } }],
        nowMs,
        appPermissions: { pull_requests: 'write', contents: 'read' },
        installationPermissions: { pull_requests: 'write', contents: 'read' },
      })

      const pr = await providerFor(stub, { privateKeyPath: join(dir, 'app.pem') }).pullRequest!({
        action: 'open',
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        head: 'feat/thing',
        base: 'main',
        title: 'a title',
        body: 'a body',
      })

      assert.equal(pr.number, 42)

      const exchange = stub.calls.find(call => call.url.includes('/login/oauth/access_token'))
      assert.ok(exchange, 'the refresh token was exchanged')
      assert.match(String(exchange?.raw), /grant_type=refresh_token/)
      assert.match(String(exchange?.raw), /refresh_token=refresh-from-authorize/)

      const created = stub.calls.find(call => call.url.endsWith('/pulls'))
      assert.equal(created?.authorization, 'Bearer person-token', 'and it was created as them')

      assert.equal(
        readFileSync(refreshPath, 'utf8').trim(),
        'rotated',
        'the rotated refresh token is written back: keeping the old one would work exactly once',
      )

      rmSync(dir, { recursive: true, force: true })
    })

    it('treats an empty pre-created token file as absent', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'personal-token-empty-'))
      writeFileSync(join(dir, 'user.refresh'), '', 'utf8')
      const stub = createStubFetch({
        installations: [{ id: 42, account: { login: 'acme' } }],
        nowMs,
        appPermissions: { pull_requests: 'write', contents: 'read' },
        installationPermissions: { pull_requests: 'write', contents: 'read' },
      })

      const pr = await providerFor(stub, { privateKeyPath: join(dir, 'app.pem') }).pullRequest!({
        action: 'open',
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        head: 'feat/thing',
        base: 'main',
        title: 'a title',
        body: 'a body',
      })

      assert.equal(pr.number, 42)
      assert.equal(
        stub.calls.some(call => call.url.includes('/login/oauth/access_token')),
        false,
        'an empty placeholder must not be exchanged as a refresh token',
      )
      rmSync(dir, { recursive: true, force: true })
    })
    it('does not reuse a cached personal token after the file is emptied', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'personal-token-empty-cache-'))
      const refreshPath = join(dir, 'user.refresh')
      writeFileSync(refreshPath, 'refresh-from-authorize\n', 'utf8')
      const stub = createStubFetch({
        installations: [{ id: 42, account: { login: 'acme' } }],
        nowMs,
        appPermissions: { pull_requests: 'write', contents: 'read' },
        installationPermissions: { pull_requests: 'write', contents: 'read' },
      })
      const provider = providerFor(stub, { privateKeyPath: join(dir, 'app.pem') })
      const open = () =>
        provider.pullRequest!({
          action: 'open',
          host: 'github.com',
          owner: 'acme',
          repo: 'widget',
          head: 'feat/thing',
          base: 'main',
          title: 'a title',
          body: 'a body',
        })

      await open()
      writeFileSync(refreshPath, '', 'utf8')
      await open()

      const created = stub.calls.filter(call => call.url.endsWith('/pulls'))
      assert.equal(created[0]?.authorization, 'Bearer person-token')
      assert.equal(
        created[1]?.authorization,
        'Bearer ghs_stub_token_value',
        'an empty file must not reuse the cached personal token',
      )
      rmSync(dir, { recursive: true, force: true })
    })
  })

  it('replies with the authorized user token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reply-user-'))
    writeFileSync(join(dir, 'user.refresh'), 'refresh-from-authorize\n', 'utf8')
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      appPermissions: { pull_requests: 'write', contents: 'read' },
      installationPermissions: { pull_requests: 'write', contents: 'read' },
    })
    await providerFor(stub, { privateKeyPath: join(dir, 'app.pem') }).pullRequest!({
      action: 'reply',
      identity: 'user',
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      number: 4,
      commentId: 123,
      body: 'a reply',
    })
    const request = stub.calls.find(call => call.url.endsWith('/comments/123/replies'))
    assert.equal(request?.authorization, 'Bearer person-token')
    assert.equal(request?.method, 'POST')
    assert.match(String(request?.raw), /a reply/)
    rmSync(dir, { recursive: true, force: true })
  })

  it('keeps an omitted identity on the app for comment and edit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'comment-app-'))
    writeFileSync(join(dir, 'user.refresh'), 'refresh-from-authorize\n', 'utf8')
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
    })
    const provider = providerFor(stub, { privateKeyPath: join(dir, 'app.pem') })
    await provider.pullRequest!({
      action: 'edit',
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      commentId: 99,
      body: 'fixed',
    })
    await provider.pullRequest!({
      action: 'comment',
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      number: 4,
      body: 'note',
    })
    const edited = stub.calls.find(call => call.url.endsWith('/pulls/comments/99'))
    const commented = stub.calls.find(call => call.url.endsWith('/pulls/4/reviews'))
    assert.equal(edited?.authorization, 'Bearer ghs_stub_token_value')
    assert.equal(commented?.authorization, 'Bearer ghs_stub_token_value')
    rmSync(dir, { recursive: true, force: true })
  })

  it('edits a comment and posts a review with the authorized user token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'user-comment-'))
    writeFileSync(join(dir, 'user.refresh'), 'refresh-from-authorize\n', 'utf8')
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
    })
    const provider = providerFor(stub, { privateKeyPath: join(dir, 'app.pem') })
    await provider.pullRequest!({
      action: 'edit',
      identity: 'user',
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      commentId: 99,
      body: 'fixed',
    })
    await provider.pullRequest!({
      action: 'comment',
      identity: 'user',
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      number: 4,
      body: 'note',
    })
    const edited = stub.calls.find(call => call.url.endsWith('/pulls/comments/99'))
    const commented = stub.calls.find(call => call.url.endsWith('/pulls/4/reviews'))
    assert.equal(edited?.authorization, 'Bearer person-token')
    assert.equal(edited?.method, 'PATCH')
    assert.equal(commented?.authorization, 'Bearer person-token')
    assert.equal(commented?.method, 'POST')
    rmSync(dir, { recursive: true, force: true })
  })

  it('runs repo:fork through gh with the authorized user token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fork-user-'))
    writeFileSync(join(dir, 'user.refresh'), 'refresh-from-authorize\n', 'utf8')
    const argvFile = join(dir, 'argv')
    const envFile = join(dir, 'env')
    const gh = join(dir, 'gh')
    writeFileSync(
      gh,
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${argvFile}\nprintf '%s|%s' "$GH_TOKEN" "$GH_HOST" > ${envFile}\nexit 0\n`,
      'utf8',
    )
    chmodSync(gh, 0o755)
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
    })
    try {
      const result = await providerFor(
        stub,
        { privateKeyPath: join(dir, 'app.pem') },
        gh,
      ).runAction?.({
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        full: 'acme/widget',
        action: 'repo:fork',
        values: { repository: 'acme/widget' },
        identity: 'user',
      })
      assert.equal(result?.code, 0)
      assert.deepEqual(readFileSync(argvFile, 'utf8').trim().split('\n'), [
        'repo',
        'fork',
        '--',
        'acme/widget',
      ])
      assert.equal(readFileSync(envFile, 'utf8'), 'person-token|github.com')
      assert.equal(
        stub.calls.some(call => call.url.endsWith('/forks')),
        false,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('forces the app identity when asked, even with a user token on disk', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'identity-app-'))
    writeFileSync(join(dir, 'user.refresh'), 'refresh-from-authorize\n', 'utf8')
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      appPermissions: { pull_requests: 'write', contents: 'read' },
      installationPermissions: { pull_requests: 'write', contents: 'read' },
    })
    await providerFor(stub, { privateKeyPath: join(dir, 'app.pem') }).pullRequest!({
      identity: 'app',
      action: 'open',
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      head: 'feat/thing',
      base: 'main',
      title: 'a title',
      body: 'a body',
    })
    assert.equal(
      stub.calls.some(call => call.url.includes('/login/oauth/access_token')),
      false,
      'the user refresh token is not exchanged',
    )
    const created = stub.calls.find(call => call.url.endsWith('/pulls'))
    assert.equal(created?.authorization, 'Bearer ghs_stub_token_value')
    rmSync(dir, { recursive: true, force: true })
  })

  it('refuses the user identity when no user token is configured', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'identity-user-missing-'))
    const stub = createStubFetch({ installations: [{ id: 42, account: { login: 'acme' } }], nowMs })
    await assert.rejects(
      providerFor(stub, { privateKeyPath: join(dir, 'app.pem') }).pullRequest!({
        identity: 'user',
        action: 'open',
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        head: 'feat/thing',
        base: 'main',
        title: 'a title',
        body: 'a body',
      }),
      /no authorized user token/,
    )
    rmSync(dir, { recursive: true, force: true })
  })

  it('creates the pull request without an installation when a person has authorized one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'no-installation-'))
    writeFileSync(join(dir, 'user.refresh'), 'refresh-from-authorize\n', 'utf8')

    // An upstream the app was never installed on: the installation lookup finds nothing at all.
    const stub = createStubFetch({ installations: [], nowMs })

    const pr = await providerFor(stub, { privateKeyPath: join(dir, 'app.pem') }).pullRequest!({
      action: 'open',
      host: 'github.com',
      owner: 'upstream',
      repo: 'upstream',
      head: 'feat/thing',
      base: 'main',
      title: 'a title',
      body: 'a body',
    })

    assert.equal(pr.number, 42)
    assert.ok(
      !stub.calls.some(call => call.url.includes('/access_tokens')),
      'and never mints an installation token it does not have',
    )

    rmSync(dir, { recursive: true, force: true })
  })

  it('posts an anchored comment on the line it was given, on the same review it already posts', async () => {
    const stub = createStubFetch({ installations: [{ id: 42, account: { login: 'acme' } }], nowMs })
    await providerFor(stub).pullRequest!({
      action: 'comment',
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      number: 7,
      body: 'why this marker exists',
      filePath: 'Dockerfile',
      line: 4,
    })

    const review = stub.calls.find(call => call.url.endsWith('/reviews'))
    assert.ok(review, 'the review endpoint is the one used')
    assert.deepEqual((review?.body as Record<string, unknown>)?.['comments'], [
      { path: 'Dockerfile', line: 4, side: 'RIGHT', body: 'why this marker exists' },
    ])
    assert.equal((review?.body as Record<string, unknown>)?.['event'], 'COMMENT')
  })

  it('posts a body-only comment the way it always has', async () => {
    const stub = createStubFetch({ installations: [{ id: 42, account: { login: 'acme' } }], nowMs })
    await providerFor(stub).pullRequest!({
      action: 'comment',
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      number: 7,
      body: 'a general remark',
    })

    const review = stub.calls.find(call => call.url.endsWith('/reviews'))
    assert.deepEqual(
      review?.body,
      { body: 'a general remark', event: 'COMMENT' },
      'nothing new in the payload',
    )
  })

  it('changes a review comment by its id, and reports the comment it changed', async () => {
    const stub = createStubFetch({ installations: [{ id: 42, account: { login: 'acme' } }], nowMs })
    const changed = await providerFor(stub).pullRequest!({
      action: 'edit',
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      number: 7,
      commentId: 99,
      body: 'a corrected note',
    })

    const patch = stub.calls.find(
      call => call.method === 'PATCH' && call.url.includes('/pulls/comments/'),
    )
    assert.ok(patch, 'a review comment is changed at the review comments endpoint')
    // The comment id names the thing and is one for the whole repository, so the route carries no pull
    // request number and nothing is read first: the number to report comes back in the answer.
    assert.equal(patch?.url, 'https://api.github.com/repos/acme/widget/pulls/comments/99')
    assert.deepEqual(patch?.body, { body: 'a corrected note' })
    assert.equal(
      patch?.authorization,
      'Bearer ghs_stub_token_value',
      'and it is the app that changes it',
    )
    assert.equal(
      stub.calls.some(call => call.method === 'GET' && call.url.includes('/pulls/comments/')),
      false,
      'no round trip to read the comment first',
    )
    assert.equal(changed.number, 7)
    assert.equal(changed.url, 'https://github.com/acme/widget/pull/7#discussion_r99')
  })

  it("reports the comment's own pull request, not the number the caller passed", async () => {
    // The route cannot honour a pull request number, so the provider must not echo one: the review
    // comment object names the pull request it belongs to, and that is what the CLI reports.
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      commentPr: 8,
    })
    const changed = await providerFor(stub).pullRequest!({
      action: 'edit',
      host: 'github.com',
      owner: 'acme',
      repo: 'widget',
      number: 7,
      commentId: 99,
      body: 'a corrected note',
    })
    assert.equal(changed.number, 8, 'the comment names #8, so #8 is what is reported')
    assert.equal(changed.url, 'https://github.com/acme/widget/pull/8#discussion_r99')
  })

  it('refuses a resolve with no person token instead of minting an installation token', async () => {
    const stub = createStubFetch({ installations: [{ id: 42, account: { login: 'acme' } }], nowMs })
    await assert.rejects(
      providerFor(stub).pullRequest!({
        action: 'resolve',
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        number: 4,
        threadId: 'PRRT_x',
      }),
      /no authorized user token for resolving this thread/,
    )
    assert.equal(
      stub.calls.some(call => call.url.includes('/access_tokens')),
      false,
      'no installation token is minted for a resolve',
    )
  })

  it('refuses to resolve a thread that belongs to another repository', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'resolve-scope-'))
    writeFileSync(join(dir, 'user.refresh'), 'refresh-1\n', 'utf8')
    const stub = createStubFetch({
      installations: [{ id: 42, account: { login: 'acme' } }],
      nowMs,
      threadRepo: 'someone/else',
    })
    await assert.rejects(
      providerFor(stub, { privateKeyPath: join(dir, 'app.pem') }).pullRequest!({
        action: 'resolve',
        host: 'github.com',
        owner: 'acme',
        repo: 'widget',
        number: 4,
        threadId: 'PRRT_elsewhere',
      }),
      /not a review thread of acme\/widget/,
    )
    rmSync(dir, { recursive: true, force: true })
  })
})
