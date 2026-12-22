/**
 * Tests for typed host configuration mutations: the catalog, the denyApprove CLI, and the shared
 * locked/validated/atomic write path.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

import { loadConfig } from '../../packages/host/src/config.ts'
import { reviewApproveDenied } from '../../packages/host/src/policy.ts'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gcb-config-mutations-'))

after(() => fs.rmSync(scratch, { recursive: true, force: true }))

function runConfig(
  args: readonly string[],
  extraEnv: NodeJS.ProcessEnv = {},
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(
      'node',
      ['--conditions=development', 'packages/host/bin/gcb.js', 'config', ...args],
      {
        cwd: path.resolve('.'),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...extraEnv },
      },
    )
    return { status: 0, stdout, stderr: '' }
  } catch (error) {
    const failed = error as { status?: number | null; stdout?: string; stderr?: string }
    return {
      status: failed.status ?? -1,
      stdout: String(failed.stdout ?? ''),
      stderr: String(failed.stderr ?? ''),
    }
  }
}

function fixture(name: string, content?: string): { dir: string; file: string; original: string } {
  const dir = fs.mkdtempSync(path.join(scratch, `${name}-`))
  const file = path.join(dir, 'broker.config.yml')
  const original =
    content ??
    [
      '# keep this comment',
      'socketPath: /run/gcb.sock',
      'hosts:',
      '  github.com:',
      '    provider: static',
      '    password: p',
      '    allow:',
      '      - acme/widget # keep this allow comment',
      '    actions:',
      '      pr:close:',
      '        deny: true',
      '',
    ].join('\n')
  fs.writeFileSync(file, original)
  if (process.platform !== 'win32') {
    fs.chmodSync(file, 0o660)
  }
  return { dir, file, original }
}

describe('gcb config operations', () => {
  it('prints a stable catalog with operation ids and reload metadata', () => {
    const result = runConfig(['operations', '--json'])
    assert.equal(result.status, 0)
    const catalog = JSON.parse(result.stdout) as {
      operations: {
        id: string
        usage: string
        summary: string
        policySensitive: boolean
        reload: string
        restartRequired: boolean
      }[]
    }
    assert.deepEqual(
      catalog.operations.map(operation => operation.id),
      [
        'allow.add',
        'allow.remove',
        'action-policy.deny-approve.add',
        'action-policy.deny-approve.remove',
      ],
    )
    for (const operation of catalog.operations) {
      assert.equal(operation.policySensitive, true)
      assert.equal(operation.reload, 'watch')
      assert.equal(operation.restartRequired, false)
      assert.match(operation.usage, /^gcb config /u)
      assert.ok(operation.summary.length > 0)
    }

    const human = runConfig(['operations'])
    assert.equal(human.status, 0)
    assert.match(
      human.stdout,
      /^allow\.add\tgcb config allow add .*\tpolicySensitive=true reload=watch restartRequired=false$/mu,
    )
  })

  it('rejects --json and extra arguments outside operations', () => {
    const json = runConfig(['check', '--json'])
    assert.equal(json.status, 1)
    assert.match(json.stderr, /--json is only supported by config operations/u)

    const extra = runConfig(['operations', 'extra'])
    assert.equal(extra.status, 1)
    assert.match(extra.stderr, /usage: gcb config operations/u)
  })
})

describe('gcb config deny-approve', () => {
  it('adds and removes top-level patterns while preserving comments and existing policy', () => {
    const { dir, file } = fixture('global')
    try {
      const added = runConfig(['deny-approve', 'add', 'devockr/idsh', '--config', file])
      assert.equal(added.status, 0)
      assert.match(
        added.stdout,
        /deny-approve add devockr\/idsh: written; scope=global entry=devockr\/idsh reload=unconfirmed signal=unavailable restart=not-required/u,
      )
      const wildcard = runConfig(['deny-approve', 'add', 'acme/*', '--config', file])
      assert.equal(wildcard.status, 0)
      const text = fs.readFileSync(file, 'utf8')
      assert.match(text, /# keep this comment/u)
      assert.match(text, /# keep this allow comment/u)
      assert.match(text, /pr:close:\n\s+deny: true/u)
      const config = loadConfig(file)
      assert.deepEqual(config.actions?.['pr:review']?.denyApprove, ['devockr/idsh', 'acme/*'])
      assert.equal(reviewApproveDenied(config, 'github.com', 'devockr/idsh'), true)
      assert.equal(reviewApproveDenied(config, 'github.com', 'acme/anything'), true)
      assert.equal(reviewApproveDenied(config, 'github.com', 'other/repo'), false)

      const shortWildcard = runConfig(['deny-approve', 'add', '*', '--config', file])
      assert.equal(shortWildcard.status, 1)
      assert.match(shortWildcard.stderr, /owner\/repo pattern/u)
      assert.equal(fs.readFileSync(file, 'utf8'), text)
      const all = runConfig(['deny-approve', 'add', '*/*', '--config', file])
      assert.equal(all.status, 0)
      assert.deepEqual(loadConfig(file).actions?.['pr:review']?.denyApprove, [
        'devockr/idsh',
        'acme/*',
        '*/*',
      ])
      assert.equal(reviewApproveDenied(loadConfig(file), 'github.com', 'any/repository'), true)

      const withAll = fs.readFileSync(file, 'utf8')
      const duplicate = runConfig(['deny-approve', 'add', 'DEVOCKR/IDSH', '--config', file])
      assert.equal(duplicate.status, 1)
      assert.match(duplicate.stderr, /already in actions\.pr:review\.denyApprove/u)
      assert.equal(fs.readFileSync(file, 'utf8'), withAll)

      const removed = runConfig(['deny-approve', 'remove', 'devockr/idsh', '--config', file])
      assert.equal(removed.status, 0)
      const last = runConfig(['deny-approve', 'remove', 'ACME/*', '--config', file])
      assert.equal(last.status, 0)
      const allRemoved = runConfig(['deny-approve', 'remove', '*/*', '--config', file])
      assert.equal(allRemoved.status, 0)
      const after = fs.readFileSync(file, 'utf8')
      assert.doesNotMatch(after, /denyApprove/u)
      assert.match(after, /# keep this comment/u)
      assert.match(after, /pr:close:\n\s+deny: true/u)
      const finalConfig = loadConfig(file)
      assert.equal(finalConfig.actions?.['pr:review']?.denyApprove, undefined)
      assert.equal(reviewApproveDenied(finalConfig, 'github.com', 'devockr/idsh'), false)

      const missing = runConfig(['deny-approve', 'remove', 'devockr/idsh', '--config', file])
      assert.equal(missing.status, 1)
      assert.match(missing.stderr, /not in actions\.pr:review\.denyApprove/u)
      assert.equal(fs.readFileSync(file, 'utf8'), after)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('edits only the requested host and keeps global and per-host policies distinct', () => {
    const content = [
      'socketPath: /run/gcb.sock',
      'hosts:',
      '  github.com:',
      '    provider: static',
      '    password: p',
      '    allow:',
      '      - acme/widget',
      '  git.example:',
      '    provider: static',
      '    password: p',
      '    allow:',
      '      - acme/widget',
      '',
    ].join('\n')
    const { dir, file } = fixture('per-host', content)
    try {
      const added = runConfig([
        'deny-approve',
        'add',
        '--host',
        'GitHub.com',
        'acme/widget',
        '--config',
        file,
      ])
      assert.equal(added.status, 0)
      assert.match(added.stdout, /scope=hosts\.github\.com/u)
      let config = loadConfig(file)
      assert.deepEqual(config.hosts['github.com']?.actions?.['pr:review']?.denyApprove, [
        'acme/widget',
      ])
      assert.equal(config.actions, undefined)
      assert.equal(reviewApproveDenied(config, 'github.com', 'acme/widget'), true)
      assert.equal(reviewApproveDenied(config, 'git.example', 'acme/widget'), false)

      const duplicate = runConfig([
        'deny-approve',
        'add',
        '--host',
        'github.com',
        'ACME/WIDGET',
        '--config',
        file,
      ])
      assert.equal(duplicate.status, 1)
      assert.match(
        duplicate.stderr,
        /already in hosts\.github\.com\.actions\.pr:review\.denyApprove/u,
      )

      const global = runConfig(['deny-approve', 'add', 'acme/widget', '--config', file])
      assert.equal(global.status, 0)
      assert.match(global.stdout, /scope=global/u)
      config = loadConfig(file)
      assert.equal(reviewApproveDenied(config, 'github.com', 'acme/widget'), true)
      assert.equal(reviewApproveDenied(config, 'git.example', 'acme/widget'), true)

      const removedHost = runConfig([
        'deny-approve',
        'remove',
        '--host',
        'github.com',
        'acme/widget',
        '--config',
        file,
      ])
      assert.equal(removedHost.status, 0)
      config = loadConfig(file)
      assert.equal(config.hosts['github.com']?.actions?.['pr:review']?.denyApprove, undefined)
      assert.deepEqual(config.actions?.['pr:review']?.denyApprove, ['acme/widget'])
      assert.equal(reviewApproveDenied(config, 'github.com', 'acme/widget'), true)

      const unknownHost = runConfig([
        'deny-approve',
        'add',
        '--host',
        'missing.example',
        'acme/widget',
        '--config',
        file,
      ])
      assert.equal(unknownHost.status, 1)
      assert.match(unknownHost.stderr, /no host "missing\.example"/u)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects malformed patterns and host option misuse without writing', () => {
    const { dir, file, original } = fixture('guard')
    try {
      for (const bad of [
        'acme',
        'acme/widget.git',
        'acme/wid*',
        'https://github.com/acme/widget',
      ]) {
        const result = runConfig(['deny-approve', 'add', bad, '--config', file])
        assert.equal(result.status, 1, bad)
        assert.match(result.stderr, /owner\/repo pattern/u)
      }
      const bareHost = runConfig(['deny-approve', 'add', '--host', '--config', file])
      assert.equal(bareHost.status, 1)
      assert.match(bareHost.stderr, /--host may only be given once and needs a value/u)

      const repeatedHost = runConfig([
        'deny-approve',
        'add',
        '--host',
        'github.com',
        '--host',
        'git.example',
        'acme/widget',
        '--config',
        file,
      ])
      assert.equal(repeatedHost.status, 1)
      assert.match(repeatedHost.stderr, /--host may only be given once and needs a value/u)

      const emptyHost = runConfig([
        'deny-approve',
        'add',
        '--host=',
        'acme/widget',
        '--config',
        file,
      ])
      assert.equal(emptyHost.status, 1)
      assert.match(emptyHost.stderr, /--host needs a value/u)

      const hostOnAllow = runConfig([
        'allow',
        'add',
        '--host',
        'github.com',
        'acme/widget',
        '--config',
        file,
      ])
      assert.equal(hostOnAllow.status, 1)
      assert.match(hostOnAllow.stderr, /--host is only supported by config deny-approve/u)

      const extra = runConfig([
        'deny-approve',
        'add',
        'github.com',
        'acme/widget',
        '--config',
        file,
      ])
      assert.equal(extra.status, 1)
      assert.match(extra.stderr, /usage: gcb config deny-approve/u)

      const badAction = runConfig(['deny-approve', 'set', 'acme/widget', '--config', file])
      assert.equal(badAction.status, 1)
      assert.match(badAction.stderr, /usage: gcb config deny-approve/u)
      assert.equal(fs.readFileSync(file, 'utf8'), original)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('preserves CRLF and mode through add and remove', () => {
    const { dir, file, original } = fixture('crlf')
    const crlf = original.replaceAll('\n', '\r\n')
    fs.writeFileSync(file, crlf)
    try {
      const added = runConfig(['deny-approve', 'add', 'devockr/idsh', '--config', file])
      assert.equal(added.status, 0)
      assert.match(fs.readFileSync(file, 'utf8'), /\r\n/u)
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(file).mode & 0o777, 0o660)
      }
      const removed = runConfig(['deny-approve', 'remove', 'devockr/idsh', '--config', file])
      assert.equal(removed.status, 0)
      const text = fs.readFileSync(file, 'utf8')
      assert.doesNotMatch(text, /denyApprove/u)
      assert.match(text, /\r\n/u)
      assert.doesNotMatch(text, /(^|[^\r])\n/u)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
