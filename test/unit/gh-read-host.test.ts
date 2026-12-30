/**
 * The read-only gh actions through the host broker: fixed argv, shaped output, allowlist before gh,
 * host-account selection and that host actions do not write the daemon audit log.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import {
  channelDir,
  MAX_STREAM_JSON_BYTES,
  readResult,
  resultStreamJsonBytes,
  writeRequest,
  type HostActionRequest,
  type HostResult,
} from '../../packages/core/src/host-request.ts'
import { shapePrInspectOutput } from '../../packages/core/src/pr-inspect.ts'
import { createAudit } from '../../packages/host/src/audit.ts'
import { runHostBroker } from '../../packages/host/src/commands/host.ts'
import { tryRunAsync, type RunResult } from '../common/run.ts'

const HEAD_A = 'a'.repeat(40)
const HEAD_B = 'b'.repeat(40)

const FAKE_GH = `const fs = require('node:fs')
const path = require('node:path')
const [fixtures, log, ...args] = process.argv.slice(2)
fs.appendFileSync(log, JSON.stringify({
  args,
  env: {
    GH_CONFIG_DIR: process.env.GH_CONFIG_DIR ?? null,
    GH_HOST: process.env.GH_HOST ?? null,
    GH_TOKEN: process.env.GH_TOKEN ?? null,
  },
}) + '\\n')
const writeSpec = spec => {
  if (spec.stderr) process.stderr.write(spec.stderr)
  if (typeof spec.stdoutBase64 === 'string') process.stdout.write(Buffer.from(spec.stdoutBase64, 'base64'))
  else if (spec.stdout) process.stdout.write(spec.stdout)
  process.exitCode = spec.exitCode ?? 0
}
if (args[0] === '--version') {
  let spec = { stdout: 'gh version 2.103.0 (2026-10-21)\\n' }
  try {
    spec = JSON.parse(fs.readFileSync(path.join(fixtures, 'version.json'), 'utf8'))
  } catch {}
  writeSpec(spec)
} else {
const joined = args.join(' ')
let kind = 'other'
if (args[0] === 'auth') kind = 'auth'
else if (args[0] === 'api' && args.includes('graphql')) {
  kind = (args.find(a => a.startsWith('query=')) ?? '').includes('reviewThreads') ? 'full' : 'brief'
} else if (args[0] === 'api' && args.some(a => a.includes('/contents/'))) kind = 'file'
else if (args[0] === 'api' && args.some(a => a.includes('/compare/'))) kind = 'compare'
else if (args[0] === 'api' && args.some(a => a.includes('/security-advisories/'))) kind = 'advisory'
else if (args[0] === 'repo' && args[1] === 'fork') kind = 'fork'
let spec
try {
  spec = JSON.parse(fs.readFileSync(path.join(fixtures, kind + '.json'), 'utf8'))
} catch {
  process.stderr.write('fake gh: no fixture ' + kind + '\\n')
  process.exit(90)
}
writeSpec(spec)
}
`

function fullResponseWithStatuses(statuses: readonly Record<string, unknown>[]): string {
  return JSON.stringify({
    data: {
      repository: {
        squashMergeAllowed: true,
        mergeCommitAllowed: false,
        rebaseMergeAllowed: true,
        viewerPermission: 'ADMIN',
        viewerDefaultMergeMethod: 'SQUASH',
        pullRequest: {
          number: 7,
          url: 'https://github.com/acme/widget/pull/7',
          title: 'A PR',
          state: 'OPEN',
          isDraft: false,
          updatedAt: '2026-12-15T10:00:00Z',
          closedAt: null,
          author: { login: 'alice', avatarUrl: null },
          headRefName: 'feat/x',
          headRefOid: HEAD_A,
          baseRefName: 'main',
          baseRefOid: HEAD_B,
          additions: 1,
          deletions: 1,
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          reviewDecision: null,
          viewerCanUpdateBranch: true,
          canBeRebased: false,
          reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
          reviewRequests: { totalCount: 0, nodes: [] },
          latestReviews: { totalCount: 0, nodes: [] },
          latestOpinionatedReviews: { totalCount: 0, nodes: [] },
          closingIssuesReferences: { totalCount: 0, nodes: [] },
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup:
                    statuses.length === 0
                      ? null
                      : {
                          state: 'SUCCESS',
                          contexts: {
                            pageInfo: { hasNextPage: false },
                            nodes: statuses,
                          },
                        },
                },
              },
            ],
          },
        },
      },
    },
  })
}

function fullResponse(): string {
  return fullResponseWithStatuses([])
}

function quoteHeavyResponse(): string {
  return fullResponseWithStatuses(
    Array.from({ length: 100 }, (_, index) => ({
      __typename: 'StatusContext',
      context: `c${index}-${'"'.repeat(150)}`,
      state: 'SUCCESS',
      targetUrl: null,
      createdAt: '2026-12-15T09:00:00Z',
    })),
  )
}

function briefResponse(): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          number: 7,
          url: 'https://github.com/acme/widget/pull/7',
          title: 'A PR',
          state: 'OPEN',
          isDraft: false,
          headRefOid: HEAD_A,
          mergeable: 'MERGEABLE',
          reviewDecision: null,
          commits: {
            nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }],
          },
        },
      },
    },
  })
}

interface FakeCall {
  readonly args: string[]
  readonly env: Record<string, string | null>
}

interface Fixture {
  readonly root: string
  readonly repo: string
  readonly dir: string
  readonly config: string
  readonly fixtures: string
  readonly log: string
  readonly auditFile: string
  readonly hostAuditFile: string
  write(kind: string, spec: unknown): void
  request(
    action: string,
    values: HostActionRequest['values'],
    extra?: Partial<HostActionRequest>,
  ): string
  run(): Promise<number>
  runProcess(): Promise<RunResult>
  result(id: string): HostResult | undefined
  calls(): FakeCall[]
  audit(): Record<string, unknown>[]
  hostAudit(): Record<string, unknown>[]
  cleanup(): void
}

function makeFixture(allowed: readonly string[] = ['acme/widget']): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'gcb-read-host-'))
  const repo = join(root, 'checkout')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  const dir = channelDir(join(repo, '.git'))
  const fixtures = join(root, 'fixtures')
  mkdirSync(fixtures, { recursive: true })
  const log = join(root, 'calls.jsonl')
  const script = join(root, 'fake-gh.cjs')
  writeFileSync(script, FAKE_GH, 'utf8')
  const auditFile = join(root, 'audit.jsonl')
  const config = join(root, 'broker.config.yml')
  const hostAuditFile = join(root, 'host-audit.jsonl')
  writeFileSync(
    config,
    `socketPath: ${join(root, 'broker.sock')}
auditPath: ${auditFile}
hostAuditPath: ${hostAuditFile}
hosts:
  github.com:
    provider: static
    username: x
    password: y
    allow:
${allowed.map(entry => `      - ${entry}`).join('\n')}
`,
    'utf8',
  )
  const fixture: Fixture = {
    root,
    repo,
    dir,
    config,
    fixtures,
    log,
    auditFile,
    hostAuditFile,
    write(kind, spec) {
      writeFileSync(join(fixtures, `${kind}.json`), JSON.stringify(spec), 'utf8')
    },
    request(action, values, extra = {}) {
      return writeRequest(dir, {
        kind: 'action',
        action,
        values,
        session: 'test',
        pid: process.pid,
        ...extra,
      })
    },
    async run() {
      return await runHostBroker([
        '--repo',
        repo,
        '--command',
        process.execPath,
        '--arg',
        script,
        '--arg',
        fixtures,
        '--arg',
        log,
        '--config',
        config,
        '--once',
      ])
    },
    runProcess() {
      return tryRunAsync(
        process.execPath,
        [
          '--conditions=development',
          'packages/host/bin/gcb.js',
          'host',
          '--repo',
          repo,
          '--command',
          process.execPath,
          '--arg',
          script,
          '--arg',
          fixtures,
          '--arg',
          log,
          '--config',
          config,
          '--once',
        ],
        { env: process.env, timeoutMs: 10_000 },
      )
    },
    result(id) {
      return readResult(dir, id)
    },
    calls() {
      if (!existsSync(log)) {
        return []
      }
      return readFileSync(log, 'utf8')
        .split('\n')
        .filter(line => line.length > 0)
        .map(line => JSON.parse(line) as FakeCall)
    },
    audit() {
      if (!existsSync(auditFile)) {
        return []
      }
      return readFileSync(auditFile, 'utf8')
        .split('\n')
        .filter(line => line.length > 0)
        .map(line => JSON.parse(line) as Record<string, unknown>)
    },
    hostAudit() {
      if (!existsSync(hostAuditFile)) {
        return []
      }
      return readFileSync(hostAuditFile, 'utf8')
        .split('\n')
        .filter(line => line.length > 0)
        .map(line => JSON.parse(line) as Record<string, unknown>)
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    },
  }
  return fixture
}

const savedEnv = new Map<string, string | undefined>()
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GH_HOST',
  'GH_CONFIG_DIR',
]
let scratchHome = ''

before(() => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key])
  }
  scratchHome = mkdtempSync(join(tmpdir(), 'gcb-read-home-'))
  process.env['HOME'] = scratchHome
  process.env['USERPROFILE'] = scratchHome
  for (const key of [
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'GH_ENTERPRISE_TOKEN',
    'GITHUB_ENTERPRISE_TOKEN',
    'GH_HOST',
    'GH_CONFIG_DIR',
  ]) {
    delete process.env[key]
  }
})

after(() => {
  rmSync(scratchHome, { recursive: true, force: true })
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key)
    if (value == null) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
})

async function withHome<T>(home: string, work: () => Promise<T>): Promise<T> {
  const previous = process.env['HOME']
  const previousProfile = process.env['USERPROFILE']
  process.env['HOME'] = home
  process.env['USERPROFILE'] = home
  try {
    return await work()
  } finally {
    if (previous == null) {
      delete process.env['HOME']
    } else {
      process.env['HOME'] = previous
    }
    if (previousProfile == null) {
      delete process.env['USERPROFILE']
    } else {
      process.env['USERPROFILE'] = previousProfile
    }
  }
}

describe('host broker read-only gh actions', () => {
  it('shapes pr:inspect into one JSON object and writes only the host audit log', async () => {
    const fixture = makeFixture()
    try {
      const stdout = fullResponse()
      fixture.write('full', { stdout })
      const id = fixture.request('pr:inspect', { number: 7 }, { repo: 'acme/widget' })
      assert.equal(await fixture.run(), 0)
      const result = fixture.result(id)
      assert.equal(result?.code, 0)
      assert.equal(result?.stderr, '')
      assert.equal(result?.stdout, shapePrInspectOutput(stdout, false))
      const args = fixture.calls()[0]?.args ?? []
      assert.deepEqual(args.slice(0, 4), ['api', 'graphql', '-f', args[3] ?? ''])
      assert.ok(args[3]?.startsWith('query=query($owner: String!'))
      assert.ok(args.includes('owner=acme'))
      assert.ok(args.includes('name=widget'))
      assert.ok(args.includes('number=7'))
      assert.equal(args.includes('--repo'), false)
      assert.deepEqual(fixture.audit(), [])
      const hostAudit = fixture.hostAudit()
      assert.equal(hostAudit.length, 1)
      assert.equal(hostAudit[0]?.['event'], 'action')
      assert.equal(hostAudit[0]?.['decision'], 'allow')
      assert.equal(hostAudit[0]?.['host'], 'github.com')
      assert.equal(hostAudit[0]?.['repo'], 'acme/widget')
      assert.equal(hostAudit[0]?.['action'], 'pr:inspect')
      assert.equal(hostAudit[0]?.['command'], 'pr inspect')
      assert.equal(hostAudit[0]?.['identity'], 'user')
      assert.equal(hostAudit[0]?.['session'], 'test')
      assert.equal(hostAudit[0]?.['helper_pid'], process.pid)
      assert.equal(hostAudit[0]?.['as_user'], null)
      assert.equal(typeof hostAudit[0]?.['duration_ms'], 'number')
      assert.equal(typeof hostAudit[0]?.['permissions'], 'object')
      assert.equal(hostAudit[0]?.['exit_code'], 0)
      assert.equal(hostAudit[0]?.['returned_code'], 0)
      assert.equal(
        hostAudit[0]?.['bytes'],
        Buffer.byteLength(result?.stdout ?? '') + Buffer.byteLength(result?.stderr ?? ''),
      )
      assert.equal(JSON.stringify(hostAudit[0]).includes('A PR'), false)
    } finally {
      fixture.cleanup()
    }
  })

  it('writes a separate host audit file without touching an existing daemon audit file', async () => {
    const fixture = makeFixture()
    try {
      const daemonRecord = '{"event":"daemon"}\n'
      writeFileSync(fixture.auditFile, daemonRecord, 'utf8')
      fixture.write('file', { stdout: 'file text\n' })
      const id = fixture.request(
        'repo:file',
        { ref: HEAD_A, path: 'a.txt' },
        { repo: 'acme/widget' },
      )
      assert.equal(await fixture.run(), 0)
      assert.equal(fixture.result(id)?.stdout, 'file text\n')
      assert.equal(readFileSync(fixture.auditFile, 'utf8'), daemonRecord)
      const hostAudit = fixture.hostAudit()
      assert.equal(hostAudit.length, 1)
      assert.equal(hostAudit[0]?.['event'], 'action')
      assert.equal(hostAudit[0]?.['action'], 'repo:file')
      assert.equal(hostAudit[0]?.['repo'], 'acme/widget')
    } finally {
      fixture.cleanup()
    }
  })

  it('keeps an old daemon audit writer independent of host records and host rotation', async () => {
    const fixture = makeFixture()
    try {
      const daemonAudit = createAudit({
        path: fixture.auditFile,
        maxBytes: 200,
        keep: 2,
      })
      daemonAudit.record({ event: 'old-daemon-before' })
      writeFileSync(
        fixture.config,
        readFileSync(fixture.config, 'utf8').replace(
          '\nhosts:',
          '\nauditMaxBytes: 200\nauditKeep: 2\nhosts:',
        ),
        'utf8',
      )
      fixture.write('file', { stdout: 'file text\n' })
      const ids = Array.from({ length: 3 }, (_, index) =>
        fixture.request(
          'repo:file',
          { ref: HEAD_A, path: `a${String(index)}.txt` },
          { repo: 'acme/widget' },
        ),
      )
      const run = await fixture.runProcess()
      assert.equal(run.status, 0, run.stderr)
      for (const id of ids) {
        assert.equal(fixture.result(id)?.code, 0)
      }

      const daemonBefore = fixture.audit()
      assert.deepEqual(
        daemonBefore.map(record => record['event']),
        ['old-daemon-before'],
      )
      assert.equal(existsSync(`${fixture.auditFile}.1`), false)
      assert.equal(fixture.hostAudit().length, 1)
      assert.equal(existsSync(`${fixture.hostAuditFile}.1`), true)
      assert.equal(existsSync(`${fixture.hostAuditFile}.2`), true)

      daemonAudit.record({ event: 'old-daemon-after' })
      assert.deepEqual(
        fixture.audit().map(record => record['event']),
        ['old-daemon-before', 'old-daemon-after'],
      )
      assert.equal(fixture.hostAudit().length, 1)
    } finally {
      fixture.cleanup()
    }
  })

  it('keeps host audit records across host broker runs', async () => {
    const fixture = makeFixture()
    try {
      fixture.write('file', { stdout: 'file text\n' })
      const first = fixture.request(
        'repo:file',
        { ref: HEAD_A, path: 'first.txt' },
        { repo: 'acme/widget', session: 'first-run' },
      )
      const firstRun = await fixture.runProcess()
      assert.equal(firstRun.status, 0, firstRun.stderr)
      assert.equal(fixture.result(first)?.code, 0)
      const second = fixture.request(
        'repo:file',
        { ref: HEAD_A, path: 'second.txt' },
        { repo: 'acme/widget', session: 'second-run' },
      )
      const secondRun = await fixture.runProcess()
      assert.equal(secondRun.status, 0, secondRun.stderr)
      assert.equal(fixture.result(second)?.code, 0)

      const records = fixture.hostAudit()
      assert.equal(records.length, 2)
      assert.deepEqual(
        records.map(record => record['session']),
        ['first-run', 'second-run'],
      )
    } finally {
      fixture.cleanup()
    }
  })

  it('records the created fork URL for a host repo:fork action', async () => {
    const fixture = makeFixture()
    try {
      mkdirSync(join(fixture.root, '.config', 'gh-alice'), { recursive: true })
      await withHome(fixture.root, async () => {
        fixture.write('fork', { stdout: 'https://github.com/me/widget\n' })
        const id = fixture.request(
          'repo:fork',
          { repository: 'acme/widget' },
          { repo: 'acme/widget', account: 'alice' },
        )
        assert.equal(await fixture.run(), 0)
        assert.equal(fixture.result(id)?.stdout, 'https://github.com/me/widget\n')
        const records = fixture.hostAudit()
        assert.equal(records.length, 1)
        assert.equal(records[0]?.['action'], 'repo:fork')
        assert.equal(records[0]?.['fork_url'], 'https://github.com/me/widget')
      })
    } finally {
      fixture.cleanup()
    }
  })

  it('rotates only the host audit file for concurrent hosts with distinct paths', async () => {
    const first = makeFixture()
    const second = makeFixture()
    try {
      createAudit({ path: first.auditFile, maxBytes: 200, keep: 2 }).record({
        event: 'daemon-first',
      })
      createAudit({ path: second.auditFile, maxBytes: 200, keep: 2 }).record({
        event: 'daemon-second',
      })
      writeFileSync(
        first.config,
        readFileSync(first.config, 'utf8').replace(
          '\nhosts:',
          '\nauditMaxBytes: 200\nauditKeep: 2\nhosts:',
        ),
        'utf8',
      )
      assert.notEqual(first.hostAuditFile, second.hostAuditFile)
      first.write('file', { stdout: 'first\n' })
      second.write('file', { stdout: 'second\n' })
      const firstIds = Array.from({ length: 3 }, (_, index) =>
        first.request(
          'repo:file',
          { ref: HEAD_A, path: `first${String(index)}.txt` },
          { repo: 'acme/widget' },
        ),
      )
      const secondId = second.request(
        'repo:file',
        { ref: HEAD_A, path: 'second.txt' },
        { repo: 'acme/widget' },
      )

      const [firstRun, secondRun] = await Promise.all([first.runProcess(), second.runProcess()])
      assert.equal(firstRun.status, 0, firstRun.stderr)
      assert.equal(secondRun.status, 0, secondRun.stderr)
      for (const id of firstIds) {
        assert.equal(first.result(id)?.code, 0)
      }
      assert.equal(second.result(secondId)?.code, 0)

      assert.deepEqual(
        first.audit().map(record => record['event']),
        ['daemon-first'],
      )
      assert.deepEqual(
        second.audit().map(record => record['event']),
        ['daemon-second'],
      )
      assert.equal(existsSync(`${first.auditFile}.1`), false)
      assert.equal(existsSync(`${second.auditFile}.1`), false)
      assert.equal(first.hostAudit().length, 1)
      assert.equal(existsSync(`${first.hostAuditFile}.1`), true)
      assert.equal(existsSync(`${first.hostAuditFile}.2`), true)
      assert.equal(second.hostAudit().length, 1)
      assert.equal(existsSync(`${second.hostAuditFile}.1`), false)
    } finally {
      first.cleanup()
      second.cleanup()
    }
  })

  it('does not create a host audit writer from auditPath alone', async () => {
    const fixture = makeFixture()
    try {
      writeFileSync(
        fixture.config,
        readFileSync(fixture.config, 'utf8').replace(
          `hostAuditPath: ${fixture.hostAuditFile}\n`,
          '',
        ),
        'utf8',
      )
      fixture.write('file', { stdout: 'file text\n' })
      const id = fixture.request(
        'repo:file',
        { ref: HEAD_A, path: 'a.txt' },
        { repo: 'acme/widget' },
      )
      assert.equal(await fixture.run(), 0)
      assert.equal(fixture.result(id)?.stdout, 'file text\n')
      assert.deepEqual(fixture.audit(), [])
      assert.deepEqual(fixture.hostAudit(), [])
    } finally {
      fixture.cleanup()
    }
  })

  it('does not open the host audit sink for an action refused before dispatch', async () => {
    const fixture = makeFixture()
    try {
      fixture.write('file', { stdout: 'file text\n' })
      const id = fixture.request(
        'repo:file',
        { ref: HEAD_A, path: 'a.txt' },
        { repo: 'acme/other' },
      )
      assert.equal(await fixture.run(), 0)
      assert.match(fixture.result(id)?.error ?? '', /not in the allowlist/u)
      assert.equal(existsSync(fixture.hostAuditFile), false)
    } finally {
      fixture.cleanup()
    }
  })

  it('does not open the host audit sink when argument validation refuses the action', async () => {
    const fixture = makeFixture()
    try {
      fixture.write('file', { stdout: 'file text\n' })
      const id = fixture.request('pr:comment', { number: 7 }, { repo: 'acme/widget' })
      assert.equal(await fixture.run(), 0)
      assert.match(fixture.result(id)?.error ?? '', /pr:comment needs --body/u)
      assert.equal(existsSync(fixture.hostAuditFile), false)
    } finally {
      fixture.cleanup()
    }
  })

  it('refuses an action when its configured host audit destination is unavailable', async () => {
    const fixture = makeFixture()
    try {
      writeFileSync(join(fixture.root, 'blocked'), 'not a directory', 'utf8')
      writeFileSync(
        fixture.config,
        readFileSync(fixture.config, 'utf8').replace(
          `hostAuditPath: ${fixture.hostAuditFile}`,
          `hostAuditPath: ${join(fixture.root, 'blocked', 'host-audit.jsonl')}`,
        ),
        'utf8',
      )
      fixture.write('file', { stdout: 'file text\n' })
      const id = fixture.request(
        'repo:file',
        { ref: HEAD_A, path: 'a.txt' },
        { repo: 'acme/widget' },
      )
      assert.equal(await fixture.run(), 0)
      const result = fixture.result(id)
      assert.match(result?.error ?? '', /host audit unavailable/u)
      assert.deepEqual(fixture.calls(), [])
    } finally {
      fixture.cleanup()
    }
  })

  it('filters cross-repository closing issues by the host allowlist', async () => {
    const fixture = makeFixture()
    try {
      const response = JSON.parse(fullResponse()) as {
        data: { repository: { pullRequest: { closingIssuesReferences: unknown } } }
      }
      response.data.repository.pullRequest.closingIssuesReferences = {
        totalCount: 2,
        nodes: [
          {
            number: 5,
            title: 'An issue',
            state: 'OPEN',
            url: 'https://github.com/acme/widget/issues/5',
            repository: { name: 'widget', owner: { login: 'acme' } },
          },
          {
            number: 9,
            title: 'Another issue',
            state: 'OPEN',
            url: 'https://github.com/elsewhere/other/issues/9',
            repository: { name: 'other', owner: { login: 'elsewhere' } },
          },
        ],
      }
      fixture.write('full', { stdout: JSON.stringify(response) })
      const id = fixture.request('pr:inspect', { number: 7 }, { repo: 'acme/widget' })
      assert.equal(await fixture.run(), 0)
      const result = fixture.result(id)
      assert.equal(result?.code, 0)
      const parsed = JSON.parse(result?.stdout ?? '{}') as {
        closingIssues: { repository: { owner: string; name: string }; number: number }[]
        closingIssuesTruncated: boolean
      }
      assert.deepEqual(
        parsed.closingIssues.map(
          issue => `${issue.repository.owner}/${issue.repository.name}#${issue.number}`,
        ),
        ['acme/widget#5'],
      )
      assert.equal(parsed.closingIssuesTruncated, true)
    } finally {
      fixture.cleanup()
    }
  })

  it('uses the lighter query and shape for pr:inspect --brief', async () => {
    const fixture = makeFixture()
    try {
      const stdout = briefResponse()
      fixture.write('brief', { stdout })
      const id = fixture.request('pr:inspect', { number: 7, brief: true }, { repo: 'acme/widget' })
      assert.equal(await fixture.run(), 0)
      assert.equal(fixture.result(id)?.stdout, shapePrInspectOutput(stdout, true))
      const args = fixture.calls()[0]?.args ?? []
      const query = args.find(argument => argument.startsWith('query=')) ?? ''
      assert.equal(query.includes('reviewThreads'), false)
      assert.equal(args.includes('--brief'), false)
    } finally {
      fixture.cleanup()
    }
  })

  it('reads a file in raw form without forwarding the endpoint flags to gh', async () => {
    const fixture = makeFixture()
    try {
      fixture.write('file', { stdout: 'file text\n' })
      const id = fixture.request(
        'repo:file',
        { ref: HEAD_A, path: 'src/a file.ts' },
        { repo: 'acme/widget' },
      )
      assert.equal(await fixture.run(), 0)
      const result = fixture.result(id)
      assert.equal(result?.stdout, 'file text\n')
      assert.equal(result?.stderr, '')
      assert.equal(result?.code, 0)
      assert.deepEqual(fixture.calls()[0]?.args, [
        'api',
        '--method',
        'GET',
        `repos/acme/widget/contents/src/a%20file.ts?ref=${HEAD_A}`,
        '-H',
        'Accept: application/vnd.github.raw+json',
      ])
    } finally {
      fixture.cleanup()
    }
  })

  it('reads a compare diff without forwarding the endpoint commits to gh', async () => {
    const fixture = makeFixture()
    try {
      fixture.write('compare', { stdout: 'diff --git a/a b/a\n' })
      const id = fixture.request(
        'repo:compare',
        { base: HEAD_A, head: HEAD_B },
        { repo: 'acme/widget' },
      )
      assert.equal(await fixture.run(), 0)
      const result = fixture.result(id)
      assert.equal(result?.stdout, 'diff --git a/a b/a\n')
      assert.equal(result?.stderr, '')
      assert.equal(result?.code, 0)
      assert.deepEqual(fixture.calls()[0]?.args, [
        'api',
        '--method',
        'GET',
        `repos/acme/widget/compare/${HEAD_A}...${HEAD_B}`,
        '-H',
        'Accept: application/vnd.github.diff',
      ])
      assert.deepEqual(fixture.audit(), [])
    } finally {
      fixture.cleanup()
    }
  })

  it('refuses truncated repo file and compare output instead of a partial success', async () => {
    const fixture = makeFixture()
    try {
      fixture.write('file', { stdout: 'f'.repeat(60_000) })
      fixture.write('compare', { stdout: 'd'.repeat(60_000) })
      const fileId = fixture.request(
        'repo:file',
        { ref: HEAD_A, path: 'big.txt' },
        { repo: 'acme/widget' },
      )
      const compareId = fixture.request(
        'repo:compare',
        { base: HEAD_A, head: HEAD_B },
        { repo: 'acme/widget' },
      )
      assert.equal(await fixture.run(), 0)
      for (const id of [fileId, compareId]) {
        const result = fixture.result(id)
        assert.equal(result?.code, 1)
        assert.equal(result?.stdout, '')
        assert.match(result?.stderr ?? '', /truncated at the 48000-byte host stream limit/u)
      }
      const records = fixture.hostAudit()
      assert.equal(records.length, 2)
      for (const record of records) {
        assert.equal(record?.['exit_code'], 0)
        assert.equal(record?.['returned_code'], 1)
      }
    } finally {
      fixture.cleanup()
    }
  })

  it('refuses quote-heavy file and compare output that would exceed the escaped envelope', async () => {
    const fixture = makeFixture()
    try {
      const quotes = '"'.repeat(40_000)
      assert.ok(Buffer.byteLength(quotes) < 48_000)
      assert.ok(resultStreamJsonBytes(quotes) > MAX_STREAM_JSON_BYTES)
      fixture.write('file', { stdout: quotes })
      fixture.write('compare', { stdout: quotes })
      const fileId = fixture.request(
        'repo:file',
        { ref: HEAD_A, path: 'quotes.txt' },
        { repo: 'acme/widget' },
      )
      const compareId = fixture.request(
        'repo:compare',
        { base: HEAD_A, head: HEAD_B },
        { repo: 'acme/widget' },
      )
      assert.equal(await fixture.run(), 0)
      for (const id of [fileId, compareId]) {
        const result = fixture.result(id)
        assert.equal(result?.code, 1)
        assert.equal(result?.stdout, '')
        assert.match(result?.stderr ?? '', /escaped result-stream budget/u)
      }
    } finally {
      fixture.cleanup()
    }
  })

  it('refuses non-UTF-8 repo file and compare output instead of replacing bytes', async () => {
    const fixture = makeFixture()
    try {
      const invalid = Buffer.from([0xff, 0x00, 0x41]).toString('base64')
      fixture.write('file', { stdoutBase64: invalid })
      fixture.write('compare', { stdoutBase64: invalid })
      const fileId = fixture.request(
        'repo:file',
        { ref: HEAD_A, path: 'binary.bin' },
        { repo: 'acme/widget' },
      )
      const compareId = fixture.request(
        'repo:compare',
        { base: HEAD_A, head: HEAD_B },
        { repo: 'acme/widget' },
      )
      assert.equal(await fixture.run(), 0)
      for (const id of [fileId, compareId]) {
        const result = fixture.result(id)
        assert.equal(result?.code, 1)
        assert.equal(result?.stdout, '')
        assert.match(result?.stderr ?? '', /not valid UTF-8; refusing to return changed content/u)
      }
    } finally {
      fixture.cleanup()
    }
  })

  it('keeps an existing stderr diagnosis on read-refusal paths', async () => {
    const fixture = makeFixture()
    try {
      const invalid = Buffer.from([0xff, 0x00, 0x41]).toString('base64')
      fixture.write('file', { stderr: 'diagnosis without newline', stdoutBase64: invalid })
      fixture.write('compare', {
        stderr: 'diagnosis without newline',
        stdout: 'd'.repeat(60_000),
      })
      const utfId = fixture.request(
        'repo:file',
        { ref: HEAD_A, path: 'binary.bin' },
        { repo: 'acme/widget' },
      )
      const truncatedId = fixture.request(
        'repo:compare',
        { base: HEAD_A, head: HEAD_B },
        { repo: 'acme/widget' },
      )
      assert.equal(await fixture.run(), 0)
      const utf = fixture.result(utfId)
      assert.equal(utf?.code, 1)
      assert.equal(utf?.stdout, '')
      assert.match(
        utf?.stderr ?? '',
        /^diagnosis without newline\nthe repo:file output is not valid UTF-8/u,
      )
      const truncated = fixture.result(truncatedId)
      assert.equal(truncated?.code, 1)
      assert.equal(truncated?.stdout, '')
      assert.match(
        truncated?.stderr ?? '',
        /^diagnosis without newline\nthe repo:compare output was truncated at the 48000-byte/u,
      )
    } finally {
      fixture.cleanup()
    }
  })

  it('reserves room for the refusal before a long diagnosis prefix', async () => {
    const fixture = makeFixture()
    try {
      fixture.write('file', { stdout: 'ok', stderr: '"'.repeat(40_000) })
      const id = fixture.request(
        'repo:file',
        { ref: HEAD_A, path: 'a.txt' },
        { repo: 'acme/widget' },
      )
      assert.equal(await fixture.run(), 0)
      const result = fixture.result(id)
      assert.equal(result?.code, 1)
      assert.equal(result?.stdout, '')
      assert.match(result?.stderr ?? '', /escaped result-stream budget/u)
      assert.ok(resultStreamJsonBytes(result?.stderr ?? '') <= MAX_STREAM_JSON_BYTES)
      assert.ok((result?.stderr ?? '').length < 40_000)
    } finally {
      fixture.cleanup()
    }
  })

  it('runs auth status without a repository and propagates its exit code', async () => {
    const fixture = makeFixture()
    try {
      mkdirSync(join(fixture.root, '.config', 'gh-alice'), { recursive: true })
      await withHome(fixture.root, async () => {
        fixture.write('auth', { stdout: 'Login: ok\n', exitCode: 0 })
        const okId = fixture.request(
          'auth:status',
          { hostname: 'GitHub.com' },
          { account: 'alice' },
        )
        assert.equal(await fixture.run(), 0)
        const ok = fixture.result(okId)
        assert.equal(ok?.code, 0)
        assert.equal(ok?.stdout, 'Login: ok\n')
        assert.deepEqual(fixture.calls()[0]?.args, ['--version'])
        assert.deepEqual(fixture.calls().find(call => call.args[0] === 'auth')?.args, [
          'auth',
          'status',
          '--no-refresh',
          '--active',
          '--hostname',
          'github.com',
        ])
        assert.deepEqual(fixture.audit(), [])
        const hostAudit = fixture.hostAudit()
        assert.equal(hostAudit.length, 1)
        assert.equal(hostAudit[0]?.['action'], 'auth:status')
        assert.equal(hostAudit[0]?.['repo'], null)
        assert.equal(hostAudit[0]?.['as_user'], 'alice')
        assert.equal(hostAudit[0]?.['identity'], 'user')

        fixture.write('auth', { stderr: 'not logged in\n', exitCode: 1 })
        const failId = fixture.request(
          'auth:status',
          { hostname: 'github.com' },
          { account: 'alice' },
        )
        assert.equal(await fixture.run(), 0)
        const failed = fixture.result(failId)
        assert.equal(failed?.code, 1)
        assert.equal(failed?.stderr, 'not logged in\n')
        const records = fixture.hostAudit()
        assert.equal(records.length, 2)
        assert.equal(records[1]?.['exit_code'], 1)
      })
    } finally {
      fixture.cleanup()
    }
  })

  it('selects the host account environment for auth:status', async () => {
    const fixture = makeFixture()
    try {
      mkdirSync(join(fixture.root, '.config', 'gh-alice'), { recursive: true })
      fixture.write('auth', { stdout: 'ok\n' })
      const id = fixture.request('auth:status', { hostname: 'github.com' }, { account: 'alice' })
      await withHome(fixture.root, async () => {
        assert.equal(await fixture.run(), 0)
      })
      assert.equal(fixture.result(id)?.code, 0)
      const call = fixture.calls().find(candidate => candidate.args[0] === 'auth')
      assert.equal(call?.env['GH_CONFIG_DIR'], join(fixture.root, '.config', 'gh-alice'))
      assert.equal(call?.env['GH_HOST'], 'github.com')
      assert.deepEqual(fixture.audit(), [])
    } finally {
      fixture.cleanup()
    }
  })

  it('uses --no-refresh for the host-account token lookup on auth:status', async () => {
    const fixture = makeFixture()
    try {
      mkdirSync(join(fixture.root, '.config', 'gh-alice'), { recursive: true })
      writeFileSync(
        join(fixture.root, '.config', 'gh-alice', 'hosts.yml'),
        'github.com:\n  user: bob\n',
        'utf8',
      )
      fixture.write('auth', { stdout: 'ghs_token\n' })
      const id = fixture.request('auth:status', { hostname: 'github.com' }, { account: 'alice' })
      await withHome(fixture.root, async () => {
        assert.equal(await fixture.run(), 0)
      })
      assert.equal(fixture.result(id)?.code, 0)
      const calls = fixture.calls()
      assert.deepEqual(
        calls.find(call => call.args[0] === 'auth' && call.args[1] === 'token')?.args,
        ['auth', 'token', '--hostname', 'github.com', '--user', 'alice', '--no-refresh'],
      )
      assert.deepEqual(
        calls.find(call => call.args[0] === 'auth' && call.args[1] === 'status')?.args,
        ['auth', 'status', '--no-refresh', '--active', '--hostname', 'github.com'],
      )
    } finally {
      fixture.cleanup()
    }
  })

  it('omits --no-refresh from the host-account token lookup on an older gh', async () => {
    const fixture = makeFixture()
    try {
      mkdirSync(join(fixture.root, '.config', 'gh-alice'), { recursive: true })
      writeFileSync(
        join(fixture.root, '.config', 'gh-alice', 'hosts.yml'),
        'github.com:\n  user: bob\n',
        'utf8',
      )
      fixture.write('version', { stdout: 'gh version 2.102.9 (2026-01-01)\n' })
      fixture.write('auth', { stdout: 'ghs_token\n' })
      const id = fixture.request('auth:status', { hostname: 'github.com' }, { account: 'alice' })
      await withHome(fixture.root, async () => {
        assert.equal(await fixture.run(), 0)
      })
      const result = fixture.result(id)
      assert.equal(result?.code, 1)
      assert.match(result?.stderr ?? '', /auth:status requires gh 2\.103\.0 or newer/u)
      const calls = fixture.calls()
      assert.deepEqual(
        calls.find(call => call.args[0] === 'auth' && call.args[1] === 'token')?.args,
        ['auth', 'token', '--hostname', 'github.com', '--user', 'alice'],
      )
      assert.equal(
        calls.some(call => call.args[0] === 'auth' && call.args[1] === 'status'),
        false,
      )
    } finally {
      fixture.cleanup()
    }
  })

  it('refuses the host-account token lookup when the gh version probe is inconclusive', async () => {
    const fixture = makeFixture()
    try {
      mkdirSync(join(fixture.root, '.config', 'gh-alice'), { recursive: true })
      writeFileSync(
        join(fixture.root, '.config', 'gh-alice', 'hosts.yml'),
        'github.com:\n  user: bob\n',
        'utf8',
      )
      fixture.write('version', { stdout: 'not a gh version\n' })
      fixture.write('auth', { stdout: 'SHOULD NOT RUN\n' })
      const id = fixture.request('auth:status', { hostname: 'github.com' }, { account: 'alice' })
      await withHome(fixture.root, async () => {
        assert.equal(await fixture.run(), 0)
      })
      assert.match(
        fixture.result(id)?.error ?? '',
        /could not determine whether gh supports --no-refresh/u,
      )
      assert.deepEqual(
        fixture.calls().map(call => call.args[0]),
        ['--version'],
      )
    } finally {
      fixture.cleanup()
    }
  })

  it('refuses auth:status for a named account when only an inherited token exists', async () => {
    const fixture = makeFixture()
    const previous = process.env['GH_TOKEN']
    process.env['GH_TOKEN'] = 'ghp_inherited'
    try {
      const id = fixture.request('auth:status', { hostname: 'github.com' }, { account: 'alice' })
      await withHome(fixture.root, async () => {
        assert.equal(await fixture.run(), 0)
      })
      assert.match(
        fixture.result(id)?.error ?? '',
        /no gh config for account "alice".*inherited token is not accepted/u,
      )
      assert.deepEqual(fixture.calls(), [])
    } finally {
      if (previous == null) {
        delete process.env['GH_TOKEN']
      } else {
        process.env['GH_TOKEN'] = previous
      }
      fixture.cleanup()
    }
  })

  it('ignores an inherited token and fetches the named account token for auth:status', async () => {
    const fixture = makeFixture()
    const previous = process.env['GH_TOKEN']
    process.env['GH_TOKEN'] = 'ghp_inherited'
    try {
      mkdirSync(join(fixture.root, '.config', 'gh-alice'), { recursive: true })
      writeFileSync(
        join(fixture.root, '.config', 'gh-alice', 'hosts.yml'),
        'github.com:\n  user: bob\n',
        'utf8',
      )
      fixture.write('auth', { stdout: 'ghs_alice\n' })
      const id = fixture.request('auth:status', { hostname: 'github.com' }, { account: 'alice' })
      await withHome(fixture.root, async () => {
        assert.equal(await fixture.run(), 0)
      })
      assert.equal(fixture.result(id)?.code, 0)
      const calls = fixture.calls()
      assert.deepEqual(
        calls.find(call => call.args[0] === 'auth' && call.args[1] === 'token')?.args,
        ['auth', 'token', '--hostname', 'github.com', '--user', 'alice', '--no-refresh'],
      )
      assert.equal(
        calls.find(call => call.args[0] === 'auth' && call.args[1] === 'status')?.env['GH_TOKEN'],
        'ghs_alice',
      )
    } finally {
      if (previous == null) {
        delete process.env['GH_TOKEN']
      } else {
        process.env['GH_TOKEN'] = previous
      }
      fixture.cleanup()
    }
  })

  it('refuses auth status on a gh release older than --no-refresh', async () => {
    const fixture = makeFixture()
    try {
      mkdirSync(join(fixture.root, '.config', 'gh-alice'), { recursive: true })
      fixture.write('version', { stdout: 'gh version 2.102.9 (2026-01-01)\n' })
      fixture.write('auth', { stdout: 'SHOULD NOT RUN\n' })
      const id = fixture.request('auth:status', { hostname: 'github.com' }, { account: 'alice' })
      await withHome(fixture.root, async () => {
        assert.equal(await fixture.run(), 0)
      })
      const result = fixture.result(id)
      assert.equal(result?.code, 1)
      assert.equal(result?.stdout, '')
      assert.match(result?.stderr ?? '', /auth:status requires gh 2\.103\.0 or newer/u)
      assert.deepEqual(
        fixture.calls().map(call => call.args[0]),
        ['--version'],
      )
      assert.deepEqual(fixture.hostAudit(), [])
    } finally {
      fixture.cleanup()
    }
  })

  it('rejects an auth status hostname that differs from the policy host', async () => {
    const fixture = makeFixture()
    try {
      const id = fixture.request(
        'auth:status',
        { hostname: 'other.example' },
        { host: 'github.com', account: 'alice' },
      )
      assert.equal(await fixture.run(), 0)
      assert.match(fixture.result(id)?.error ?? '', /does not match host github\.com/u)
      assert.deepEqual(fixture.calls(), [])
    } finally {
      fixture.cleanup()
    }
  })

  it('refuses auth status without a host account on the direct channel', async () => {
    const fixture = makeFixture()
    try {
      const id = fixture.request('auth:status', { hostname: 'github.com' }, { host: 'github.com' })
      assert.equal(await fixture.run(), 0)
      assert.match(
        fixture.result(id)?.error ?? '',
        /auth:status needs --as-user <login> on the host route/u,
      )
      assert.deepEqual(fixture.calls(), [])
      assert.deepEqual(fixture.hostAudit(), [])
    } finally {
      fixture.cleanup()
    }
  })

  it('serves advisory:view through the selected host account and the default identity', async () => {
    const fixture = makeFixture()
    try {
      mkdirSync(join(fixture.root, '.config', 'gh-alice'), { recursive: true })
      fixture.write('advisory', { stdout: '{"ghsa_id":"GHSA-hqq5-m67g-cpv8"}\n' })
      const ok = fixture.request(
        'advisory:view',
        { ghsa: 'GHSA-hqq5-m67g-cpv8' },
        { repo: 'acme/widget', account: 'alice' },
      )
      const defaultIdentity = fixture.request(
        'advisory:view',
        { ghsa: 'GHSA-hqq5-m67g-cpv8' },
        { repo: 'acme/widget' },
      )
      await withHome(fixture.root, async () => {
        assert.equal(await fixture.run(), 0)
      })
      assert.equal(fixture.result(ok)?.code, 0)
      assert.equal(fixture.result(ok)?.stdout, '{"ghsa_id":"GHSA-hqq5-m67g-cpv8"}\n')
      assert.equal(fixture.result(defaultIdentity)?.code, 0)
      assert.equal(fixture.result(defaultIdentity)?.stdout, '{"ghsa_id":"GHSA-hqq5-m67g-cpv8"}\n')
      const calls = fixture.calls().filter(candidate => candidate.args[0] === 'api')
      assert.equal(calls.length, 2)
      for (const call of calls) {
        assert.deepEqual(call?.args, [
          'api',
          '--method',
          'GET',
          'repos/acme/widget/security-advisories/GHSA-hqq5-m67g-cpv8',
        ])
      }
      const aliceCall = calls.find(
        call => call.env['GH_CONFIG_DIR'] === join(fixture.root, '.config', 'gh-alice'),
      )
      const defaultCall = calls.find(call => call.env['GH_CONFIG_DIR'] === null)
      assert.ok(aliceCall != null)
      assert.ok(defaultCall != null)
      assert.deepEqual(fixture.audit(), [])
      assert.equal(fixture.hostAudit()[0]?.['action'], 'advisory:view')
    } finally {
      fixture.cleanup()
    }
  })

  it('refuses repository actions outside the allowlist before gh runs', async () => {
    const fixture = makeFixture()
    try {
      const inspect = fixture.request('pr:inspect', { number: 7 }, { repo: 'acme/secret' })
      const file = fixture.request(
        'repo:file',
        { ref: HEAD_A, path: 'a.txt' },
        { repo: 'acme/secret' },
      )
      assert.equal(await fixture.run(), 0)
      assert.match(fixture.result(inspect)?.error ?? '', /not in the allowlist/u)
      assert.match(fixture.result(file)?.error ?? '', /not in the allowlist/u)
      assert.deepEqual(fixture.calls(), [])
      assert.deepEqual(fixture.audit(), [])
    } finally {
      fixture.cleanup()
    }
  })

  it('fails an inspect whose output cannot be parsed instead of printing raw GraphQL', async () => {
    const fixture = makeFixture()
    try {
      fixture.write('full', { stdout: '{"data":'.concat('x'.repeat(60_000)) })
      const id = fixture.request('pr:inspect', { number: 7 }, { repo: 'acme/widget' })
      assert.equal(await fixture.run(), 0)
      const result = fixture.result(id)
      assert.equal(result?.code, 1)
      assert.equal(result?.stdout, '')
      assert.match(result?.stderr ?? '', /pr inspect:/u)
    } finally {
      fixture.cleanup()
    }
  })

  it('rejects a shaped result that exceeds the escaped envelope budget', async () => {
    const fixture = makeFixture()
    try {
      const stdout = quoteHeavyResponse()
      assert.ok(Buffer.byteLength(stdout) < 48_000, 'the raw response fits the raw output cap')
      assert.ok(
        resultStreamJsonBytes(shapePrInspectOutput(stdout, false)) > MAX_STREAM_JSON_BYTES,
        'the shaped result exceeds the escaped envelope budget',
      )
      fixture.write('full', { stdout })
      const id = fixture.request('pr:inspect', { number: 7 }, { repo: 'acme/widget' })
      assert.equal(await fixture.run(), 0)
      const result = fixture.result(id)
      assert.equal(result?.code, 1)
      assert.equal(result?.stdout, '')
      assert.match(result?.stderr ?? '', /escaped result-envelope budget/u)
    } finally {
      fixture.cleanup()
    }
  })
})
