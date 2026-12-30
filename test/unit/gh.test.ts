import assert from 'node:assert/strict'
import { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import { parse as parseYaml } from 'yaml'

import { KILL_GRACE_MS, resolveGhApiHost, runGhAction } from '../../packages/host/src/gh.ts'

const onWindows = process.platform === 'win32'

/** Write an executable sh shim and return its path. */
function shim(body: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gcb-gh-test-'))
  const file = path.join(root, 'gh')
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`)
  fs.chmodSync(file, 0o755)
  return file
}

describe('runGhAction', { skip: onWindows }, () => {
  it('runs the canonical argv with the app token and an isolated home', async () => {
    const gh = shim(
      'printf "TOKEN=%s\\nHOME=%s\\nCONFIG=%s\\nARGS=%s\\n" "$GH_TOKEN" "$HOME" "$GH_CONFIG_DIR" "$*"',
    )
    const hostHome = path.join(os.tmpdir(), 'host-home-not-used')
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 7 },
      repo: 'acme/widget',
      token: 'app-token',
      ghPath: gh,
      env: { PATH: process.env.PATH, HOME: hostHome, GH_TOKEN: 'host-token' },
    })
    assert.equal(result.code, 0)
    assert.equal(result.timedOut, false)
    assert.equal(result.truncated, false)
    assert.match(result.stdout, /TOKEN=app-token/)
    assert.match(result.stdout, /ARGS=pr view 7 --repo acme\/widget/)
    assert.doesNotMatch(result.stdout, /host-home-not-used/)
    assert.doesNotMatch(result.stdout, /host-token/)
  })

  it('uses the enterprise token variable for a GHES host', async () => {
    const gh = shim('printf "TOKEN=%s\\nGH=%s\\n" "$GH_ENTERPRISE_TOKEN" "$GH_TOKEN"')
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 7 },
      repo: 'acme/widget',
      host: 'ghe.example',
      token: 'app-token',
      ghPath: gh,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.code, 0)
    assert.match(result.stdout, /TOKEN=app-token/u)
    assert.match(result.stdout, /GH=/u)
  })

  it('refuses an issue-only action on a pull request', async () => {
    const gh = shim('if [ "$1" = "api" ]; then echo true; exit 0; fi; echo SHOULD_NOT_RUN')
    await assert.rejects(
      runGhAction({
        action: 'issue:close',
        values: { number: 7 },
        repo: 'acme/widget',
        token: 'app-token',
        ghPath: gh,
        env: { PATH: process.env.PATH },
      }),
      /pull request, not an issue/u,
    )
  })

  it('times out an issue action after the probe', async () => {
    const gh = shim('sleep 0.5; if [ "$1" = "api" ]; then echo false; else sleep 10; fi')
    const result = await runGhAction({
      action: 'issue:close',
      values: { number: 7 },
      repo: 'acme/widget',
      token: 'app-token',
      ghPath: gh,
      timeoutMs: 3_000,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.timedOut, true)
  })
  it('refuses when the issue-target probe fails', async () => {
    const gh = shim('if [ "$1" = "api" ]; then echo boom >&2; exit 1; fi; echo SHOULD_NOT_RUN')
    await assert.rejects(
      runGhAction({
        action: 'issue:close',
        values: { number: 7 },
        repo: 'acme/widget',
        token: 'app-token',
        ghPath: gh,
        env: { PATH: process.env.PATH },
      }),
      /could not verify that #7 is an issue: boom/u,
    )
  })

  it('keeps bodies out of the process arguments', async () => {
    const gh = shim(
      'printf "ARGS=%s\n" "$*"; while [ "$#" -gt 0 ]; do if [ "$1" = "--body-file" ]; then printf "BODY="; cat "$2"; fi; shift; done',
    )
    for (const entry of [
      { action: 'issue:edit', values: { number: 7, body: 'secret edit' } },
      { action: 'issue:comment', values: { number: 7, body: 'secret comment' } },
      { action: 'pr:review', values: { number: 7, approve: true, body: 'secret review' } },
      { action: 'pr:comment', values: { number: 7, body: 'secret pr comment' } },
      { action: 'issue:create', values: { title: 't', body: 'secret issue' } },
      {
        action: 'pr:create',
        values: { head: 'feat/x', base: 'main', title: 't', body: 'secret pr' },
      },
    ]) {
      const result = await runGhAction({
        action: entry.action,
        values: entry.values,
        repo: 'acme/widget',
        token: 'app-token',
        ghPath: gh,
        env: { PATH: process.env.PATH },
      })
      assert.equal(result.code, 0, entry.action)
      assert.match(result.stdout, /BODY=secret/u)
      assert.doesNotMatch(result.stdout, /ARGS=.*secret/u, entry.action + ' body stays out of argv')
      assert.match(result.stdout, /--body-file/u)
    }
  })

  it('keeps the token out of the jq process environment', async () => {
    const gh = shim(
      'printf "TOKEN=[%s]\nCONFIG=%s\n" "$GH_TOKEN" "$(cat "$GH_CONFIG_DIR/hosts.yml")"',
    )
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 7, json: 'body', jq: '.body' },
      repo: 'acme/widget',
      token: 'app-token',
      host: 'GitHub.com',
      ghPath: gh,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.code, 0)
    assert.match(result.stdout, /TOKEN=\[\]/)
    assert.match(result.stdout, /"github\.com":\n {4}oauth_token: app-token/)
  })

  it('refuses jq when the proxy URL carries credentials, including scheme-less URLs', async () => {
    const gh = shim('echo SHOULD_NOT_RUN')
    for (const env of [
      { PATH: process.env.PATH, HTTPS_PROXY: 'http://user:secret@proxy.example:8080' },
      { PATH: process.env.PATH, HTTPS_PROXY: 'user:secret@proxy.example:8080' },
      { PATH: process.env.PATH, HTTPS_PROXY: 'proxy:port with space' },
      { PATH: process.env.PATH, http_proxy: 'http://user:secret@proxy.example:8080' },
    ]) {
      await assert.rejects(
        runGhAction({
          action: 'pr:view',
          values: { number: 7, json: 'body', jq: '.body' },
          repo: 'acme/widget',
          token: 'app-token',
          ghPath: gh,
          env,
        }),
        /--jq is unavailable.*credentials/u,
      )
    }
    await assert.rejects(
      runGhAction({
        action: 'pr:view',
        values: { number: 7, json: 'body', jq: '.body' },
        repo: 'acme/widget',
        token: 'app-token',
        ghPath: gh,
        proxy: 'http://user:secret@proxy.example:8080',
        env: { PATH: process.env.PATH },
      }),
      /--jq is unavailable.*credentials/u,
    )
    const allowed = shim('echo jq-ok')
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 7, json: 'body', jq: '.body' },
      repo: 'acme/widget',
      token: 'app-token',
      ghPath: allowed,
      env: { PATH: process.env.PATH, HTTPS_PROXY: 'http://proxy.example:8080' },
    })
    assert.equal(result.code, 0)
    assert.equal(result.stdout, 'jq-ok\n')
  })

  it('still runs a non-jq action through a credentialed proxy', async () => {
    const gh = shim('echo ok')
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 7 },
      repo: 'acme/widget',
      token: 'app-token',
      ghPath: gh,
      env: { PATH: process.env.PATH, HTTPS_PROXY: 'http://user:secret@proxy.example:8080' },
    })
    assert.equal(result.code, 0)
    assert.equal(result.stdout, 'ok\n')
  })

  it('passes an issue-comment edit body through an input file', async () => {
    const gh = shim(
      'printf "ARGS=%s\n" "$*"; while [ "$#" -gt 0 ]; do if [ "$1" = "--input" ]; then cat "$2"; fi; shift; done',
    )
    const result = await runGhAction({
      action: 'issue:comment-edit',
      values: { commentId: 123, body: 'secret edit' },
      repo: 'acme/widget',
      token: 'app-token',
      ghPath: gh,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.code, 0)
    assert.match(
      result.stdout,
      /api --method PATCH repos\/acme\/widget\/issues\/comments\/123 --input/u,
    )
    assert.match(result.stdout, /"body":"secret edit"/u)
    assert.doesNotMatch(result.stdout, /ARGS=.*secret edit/u)
  })

  it('SIGKILLs after the grace period when the process ignores SIGTERM', async () => {
    const timeoutMs = 2_000
    const gh = shim('trap "" TERM; while :; do sleep 1; done')
    const started = Date.now()
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 1 },
      repo: 'acme/widget',
      token: 't',
      ghPath: gh,
      timeoutMs,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.timedOut, true)
    assert.equal(result.signal, 'SIGKILL')
    assert.ok(
      Date.now() - started >= timeoutMs + KILL_GRACE_MS - 300,
      'it waits out the SIGTERM grace period',
    )
  })

  it('SIGKILLs a descendant that outlives the parent', async () => {
    const timeoutMs = 2_000
    const pidFile = path.join(os.tmpdir(), `gcb-child-${process.pid}-${Date.now()}.pid`)
    const gh = shim(
      `sh -c 'trap "" TERM; while :; do sleep 1; done' >/dev/null 2>&1 &\necho $! > ${JSON.stringify(pidFile)}\ntrap 'exit 0' TERM\nwait`,
    )
    let pid: number | undefined
    try {
      const result = await runGhAction({
        action: 'pr:view',
        values: { number: 1 },
        repo: 'acme/widget',
        token: 't',
        ghPath: gh,
        timeoutMs,
        env: { PATH: process.env.PATH },
      })
      assert.equal(result.timedOut, true)
      await new Promise(resolve => setTimeout(resolve, KILL_GRACE_MS + 500))
      const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim())
      pid = childPid
      assert.throws(() => process.kill(childPid, 0), /ESRCH/, 'the descendant is gone')
    } finally {
      if (pid != null) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch {
          // already gone
        }
      }
      fs.rmSync(pidFile, { force: true })
    }
  })

  it('SIGTERMs the process group first on timeout', async () => {
    const gh = shim('sleep 5')
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 1 },
      repo: 'acme/widget',
      token: 't',
      ghPath: gh,
      timeoutMs: 50,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.timedOut, true)
    assert.equal(result.signal, 'SIGTERM')
  })

  it('stops repeating the group kill once the group is gone', async () => {
    const gh = shim('sleep 5')
    const realKill = process.kill
    const realChildKill = ChildProcess.prototype.kill
    const kills: number[] = []
    process.kill = ((pid: number, signal?: string | number) => {
      kills.push(Date.now())
      return realKill.call(process, pid, signal)
    }) as typeof process.kill
    ChildProcess.prototype.kill = function (signal?: NodeJS.Signals | number): boolean {
      kills.push(Date.now())
      return realChildKill.call(this, signal)
    }
    try {
      const result = await runGhAction({
        action: 'pr:view',
        values: { number: 1 },
        repo: 'acme/widget',
        token: 't',
        ghPath: gh,
        timeoutMs: 50,
        env: { PATH: process.env.PATH },
      })
      assert.equal(result.timedOut, true)
      const atResolve = kills.length
      await new Promise(resolve => setTimeout(resolve, 400))
      assert.ok(
        kills.length - atResolve <= 2,
        `kept killing: ${kills.length - atResolve} attempts in 400ms`,
      )
    } finally {
      process.kill = realKill
      ChildProcess.prototype.kill = realChildKill
    }
  })

  it('caps output and reports truncation', async () => {
    const gh = shim('printf "0123456789"')
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 1 },
      repo: 'acme/widget',
      token: 't',
      ghPath: gh,
      maxOutputBytes: 4,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.truncated, true)
    assert.ok(Buffer.byteLength(result.stdout) <= 4)
  })

  it('reports a missing gh executable', async () => {
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 1 },
      repo: 'acme/widget',
      token: 't',
      ghPath: path.join(os.tmpdir(), 'gcb-no-such-gh'),
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.code, null)
    assert.match(result.error ?? '', /ENOENT/)
  })
})

describe('runGhAction stream boundaries', { skip: onWindows }, () => {
  it('decodes a UTF-8 character split across pipe reads', async () => {
    const gh = shim("printf '\\360\\237'; sleep 0.05; printf '\\230\\200'")
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 1 },
      repo: 'acme/widget',
      token: 't',
      ghPath: gh,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.stdout, '😀')
    assert.equal(result.truncated, false)
  })

  it('keeps signalling the group when a forked child holds stdout', async () => {
    for (let run = 0; run < 4; run++) {
      const gh = shim('dd if=/dev/zero bs=1 count=8 2>/dev/null; sleep 30 &')
      const result = await runGhAction({
        action: 'pr:view',
        values: { number: 1 },
        repo: 'acme/widget',
        token: 't',
        ghPath: gh,
        maxOutputBytes: 4,
        timeoutMs: 5000,
        env: { PATH: process.env.PATH },
      })
      assert.equal(result.truncated, true)
    }
  })
})

describe('runGhAction decoded output cap', { skip: onWindows }, () => {
  it('keeps decoded text within the byte budget when invalid bytes expand', async () => {
    const gh = shim("printf '\\377%.0s' $(seq 1 4)")
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 1 },
      repo: 'acme/widget',
      token: 't',
      ghPath: gh,
      maxOutputBytes: 4,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.truncated, true)
    assert.ok(Buffer.byteLength(result.stdout) <= 4)
  })
})

describe('runGhAction raw output allowance', { skip: onWindows }, () => {
  it('lets a large review-thread response reach the report shaper', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gcb-gh-threads-'))
    const payload = path.join(root, 'payload.json')
    const body = 'x'.repeat(50_024)
    const comments = Array.from({ length: 4 }, (_, index) => ({
      databaseId: index + 1,
      author: { login: `a${String(index + 1)}` },
      body,
    }))
    fs.writeFileSync(
      payload,
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                totalCount: 1,
                nodes: [
                  {
                    id: 'PRRT_test',
                    isResolved: false,
                    path: 'src/a.ts',
                    line: 1,
                    comments: { nodes: comments },
                  },
                ],
              },
            },
          },
        },
      }),
    )
    const gh = shim(`cat '${payload}'`)
    try {
      const result = await runGhAction({
        action: 'pr:threads',
        values: { number: 7 },
        repo: 'acme/widget',
        token: 't',
        ghPath: gh,
        env: { PATH: process.env.PATH },
      })
      assert.equal(result.code, 0)
      assert.equal(result.truncated, false)
      assert.ok(fs.statSync(payload).size > 200_000)
      assert.equal(result.stdout.match(/@a\d+:/gu)?.length, 4)
      assert.ok(Buffer.byteLength(result.stdout) < 5_000)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('runGhAction options', { skip: onWindows }, () => {
  it('rejects an invalid output ceiling before creating anything', async () => {
    for (const maxOutputBytes of [Number.POSITIVE_INFINITY, Number.NaN, -1, 1.5]) {
      await assert.rejects(
        runGhAction({
          action: 'pr:view',
          values: { number: 1 },
          repo: 'acme/widget',
          token: 't',
          maxOutputBytes,
          env: { PATH: process.env.PATH },
        }),
        /non-negative safe integer/,
      )
    }
  })
})

describe('resolveGhApiHost', () => {
  it('maps gh default API hosts and accepts the standard GHES path', () => {
    assert.equal(resolveGhApiHost('github.com', undefined), undefined)
    assert.equal(resolveGhApiHost('github.com', 'https://api.github.com'), undefined)
    assert.equal(resolveGhApiHost('github.com', 'https://api.github.com/'), undefined)
    assert.equal(resolveGhApiHost('ghe.example', 'https://ghe.example/api/v3'), undefined)
    assert.equal(resolveGhApiHost('ghe.example', 'https://ghe.example/api/v3/'), undefined)
    assert.equal(resolveGhApiHost('tenant.ghe.com', 'https://api.tenant.ghe.com'), undefined)
    assert.equal(resolveGhApiHost('ghe.example:8443', 'https://ghe.example:8443/api/v3'), undefined)
  })

  it('returns the bare API hostname for a non-default API host', () => {
    assert.equal(
      resolveGhApiHost('github.com', 'https://gh-gateway.example.com'),
      'gh-gateway.example.com',
    )
    assert.equal(
      resolveGhApiHost('github.com', 'https://gh-gateway.example.com/'),
      'gh-gateway.example.com',
    )
    assert.equal(
      resolveGhApiHost('ghe.example', 'https://api.ghe.example/api/v3'),
      'api.ghe.example',
    )
    assert.equal(resolveGhApiHost('tenant.ghe.com', 'https://api.ghe.example'), 'api.ghe.example')
  })

  it('refuses paths, ports, credentials and non-HTTPS values gh cannot represent', () => {
    for (const apiBaseUrl of [
      'https://ghe.example/custom/api/v3',
      'https://ghe.example/api/v3/other',
      'https://api.github.com/api/v3',
      'https://api.github.com?x=1',
      'https://api.github.com#fragment',
      'https://user:pass@api.github.com',
      'https://gh-gateway.example.com:8443',
      'http://api.github.com',
      'not a url',
    ]) {
      assert.throws(
        () => resolveGhApiHost('github.com', apiBaseUrl),
        /cannot run gh actions/u,
        apiBaseUrl,
      )
    }
    assert.throws(
      () => resolveGhApiHost('ghe.example', 'https://ghe.example/custom/api/v3'),
      /cannot run gh actions.*fixed \/api\/v3/u,
    )
    assert.throws(
      () => resolveGhApiHost('ghe.example:8443', 'https://api.ghe.example:8443/api/v3'),
      /hostname only/u,
    )
  })
})

describe('runGhAction apiBaseUrl', { skip: onWindows }, () => {
  it('writes the host entry for every action and keeps the token in the environment', async () => {
    const gh = shim(
      'printf "HOST=%s\\nTOKEN=%s\\nCONFIG=[%s]\\n" "$GH_HOST" "$GH_TOKEN" "$(cat "$GH_CONFIG_DIR/hosts.yml")"',
    )
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 7 },
      repo: 'acme/widget',
      token: 'app-token',
      ghPath: gh,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.code, 0)
    assert.match(result.stdout, /HOST=github\.com/u)
    assert.match(result.stdout, /TOKEN=app-token/u)
    assert.match(result.stdout, /CONFIG=\["github\.com": \{\}\]/u)
  })

  it('writes a config.yml so gh does not treat a tokenless host entry as legacy config', async () => {
    const gh = shim('printf "CONFIGYML=[%s]\\n" "$(cat "$GH_CONFIG_DIR/config.yml")"')
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 7 },
      repo: 'acme/widget',
      token: 'app-token',
      ghPath: gh,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.code, 0)
    assert.match(result.stdout, /CONFIGYML=\[version: "1"\]/u)
  })

  it('quotes a host key that YAML would otherwise parse as a sequence', async () => {
    const gh = shim('cat "$GH_CONFIG_DIR/hosts.yml"')
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 7 },
      repo: 'acme/widget',
      token: 'app-token',
      host: '[::1]',
      apiBaseUrl: 'https://[::1]/api/v3',
      ghPath: gh,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.code, 0)
    assert.equal(result.stdout, '"[::1]": {}\n')
    assert.deepEqual(parseYaml(result.stdout), { '[::1]': {} })
  })

  it('sets api_host from a host-only apiBaseUrl without changing GH_HOST', async () => {
    const gh = shim(
      'printf "HOST=%s\\nTOKEN=%s\\nCONFIG=[%s]\\n" "$GH_HOST" "$GH_TOKEN" "$(cat "$GH_CONFIG_DIR/hosts.yml")"',
    )
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 7 },
      repo: 'acme/widget',
      token: 'app-token',
      host: 'github.com',
      apiBaseUrl: 'https://gh-gateway.example.com',
      ghPath: gh,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.code, 0)
    assert.match(result.stdout, /HOST=github\.com/u)
    assert.match(
      result.stdout,
      /CONFIG=\["github\.com":\n {4}api_host: "gh-gateway\.example\.com"\]/u,
    )
  })

  it('writes api_host and the isolated token together for a jq action', async () => {
    const gh = shim(
      'printf "TOKEN=[%s]\\nCONFIG=[%s]\\n" "$GH_TOKEN" "$(cat "$GH_CONFIG_DIR/hosts.yml")"',
    )
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 7, json: 'body', jq: '.body' },
      repo: 'acme/widget',
      token: 'app-token',
      host: 'ghe.example',
      apiBaseUrl: 'https://api.ghe.example/api/v3',
      ghPath: gh,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.code, 0)
    assert.match(result.stdout, /TOKEN=\[\]/u)
    assert.match(
      result.stdout,
      /CONFIG=\["ghe\.example":\n {4}oauth_token: app-token\n {4}user: gcb\n {4}api_host: "api\.ghe\.example"\]/u,
    )
  })

  it('does not add an api_host override for the standard GHES base', async () => {
    const gh = shim('cat "$GH_CONFIG_DIR/hosts.yml"')
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 7 },
      repo: 'acme/widget',
      token: 'app-token',
      host: 'ghe.example',
      apiBaseUrl: 'https://ghe.example/api/v3',
      ghPath: gh,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.code, 0)
    assert.equal(result.stdout, '"ghe.example": {}\n')
  })

  it('refuses an apiBaseUrl gh cannot represent before starting gh', async () => {
    const marker = path.join(os.tmpdir(), `gcb-gh-api-base-${process.pid}-${Date.now()}`)
    const gh = shim(`printf ran > ${JSON.stringify(marker)}`)
    try {
      await assert.rejects(
        runGhAction({
          action: 'pr:view',
          values: { number: 7 },
          repo: 'acme/widget',
          token: 'app-token',
          apiBaseUrl: 'https://ghe.example/custom/api/v3',
          ghPath: gh,
          env: { PATH: process.env.PATH },
        }),
        /custom API paths/u,
      )
      assert.equal(fs.existsSync(marker), false)
    } finally {
      fs.rmSync(marker, { force: true })
    }
  })
})

describe('runGhAction proxy override', { skip: onWindows }, () => {
  it('clears the proxy environment for a direct action', async () => {
    const gh = shim('printf "%s|%s|%s\\n" "$HTTP_PROXY" "$HTTPS_PROXY" "$NO_PROXY"')
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 7 },
      repo: 'acme/widget',
      token: 't',
      ghPath: gh,
      env: { PATH: process.env['PATH'] ?? '', HTTP_PROXY: 'http://old:1', NO_PROXY: 'old' },
      proxy: null,
    })
    assert.equal(result.code, 0)
    assert.equal(result.stdout.trim(), '||')
  })

  it('sets the proxy environment for an explicit action', async () => {
    const gh = shim('printf "%s|%s|%s\\n" "$HTTP_PROXY" "$HTTPS_PROXY" "$NO_PROXY"')
    const result = await runGhAction({
      action: 'pr:view',
      values: { number: 7 },
      repo: 'acme/widget',
      token: 't',
      ghPath: gh,
      env: { PATH: process.env['PATH'] ?? '' },
      proxy: 'http://proxy.example:7890',
    })
    assert.equal(result.code, 0)
    assert.equal(
      result.stdout.trim(),
      'http://proxy.example:7890|http://proxy.example:7890|localhost,127.0.0.1',
    )
  })
})

describe('runGhAction read-only forge actions', { skip: onWindows }, () => {
  it('shapes a successful pr:inspect brief response', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcb-gh-inspect-'))
    const fixture = path.join(dir, 'response.json')
    const head = 'a'.repeat(40)
    fs.writeFileSync(
      fixture,
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              number: 7,
              url: 'https://github.com/acme/widget/pull/7',
              title: 'A PR',
              state: 'OPEN',
              isDraft: false,
              headRefOid: head,
              mergeable: 'MERGEABLE',
              reviewDecision: 'APPROVED',
              commits: {
                nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }],
              },
            },
          },
        },
      }),
    )
    const gh = shim(`cat ${fixture}`)
    try {
      const result = await runGhAction({
        action: 'pr:inspect',
        values: { number: 7, brief: true },
        repo: 'acme/widget',
        token: 'app-token',
        ghPath: gh,
        env: { PATH: process.env.PATH },
      })
      assert.equal(result.code, 0)
      assert.deepEqual(JSON.parse(result.stdout), {
        number: 7,
        url: 'https://github.com/acme/widget/pull/7',
        title: 'A PR',
        state: 'OPEN',
        isDraft: false,
        headRefOid: head,
        mergeable: 'MERGEABLE',
        reviewDecision: 'APPROVED',
        checksSummary: 'success',
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails a truncated pr:inspect response instead of returning broken JSON', async () => {
    const gh = shim('yes x | head -c 2000')
    const result = await runGhAction({
      action: 'pr:inspect',
      values: { number: 7 },
      repo: 'acme/widget',
      token: 't',
      ghPath: gh,
      maxOutputBytes: 100,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.truncated, true)
    assert.equal(result.code, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /truncated/u)
  })

  it('fails truncated repo file and compare results instead of forwarding a prefix', async () => {
    const gh = shim('yes x | head -c 200')
    const base = 'a'.repeat(40)
    const head = 'b'.repeat(40)
    const file = await runGhAction({
      action: 'repo:file',
      values: { ref: base, path: 'a.txt' },
      repo: 'acme/widget',
      token: 't',
      ghPath: gh,
      maxOutputBytes: 50,
      env: { PATH: process.env.PATH },
    })
    const compare = await runGhAction({
      action: 'repo:compare',
      values: { base, head },
      repo: 'acme/widget',
      token: 't',
      ghPath: gh,
      maxOutputBytes: 50,
      env: { PATH: process.env.PATH },
    })
    for (const result of [file, compare]) {
      assert.equal(result.truncated, true)
      assert.equal(result.code, 1)
      assert.equal(result.stdout, '')
      assert.match(result.stderr, /output was truncated; refusing to return a partial result/u)
    }
  })

  it('rejects non-UTF-8 repo file and compare output instead of replacing bytes', async () => {
    const gh = shim("printf '\\377\\000A'")
    const base = 'a'.repeat(40)
    const head = 'b'.repeat(40)
    const file = await runGhAction({
      action: 'repo:file',
      values: { ref: base, path: 'binary.bin' },
      repo: 'acme/widget',
      token: 't',
      ghPath: gh,
      env: { PATH: process.env.PATH },
    })
    const compare = await runGhAction({
      action: 'repo:compare',
      values: { base, head },
      repo: 'acme/widget',
      token: 't',
      ghPath: gh,
      env: { PATH: process.env.PATH },
    })
    for (const result of [file, compare]) {
      assert.equal(result.code, 1)
      assert.equal(result.stdout, '')
      assert.equal(result.truncated, false)
      assert.match(result.stderr, /not valid UTF-8; refusing to return changed content/u)
    }
  })

  it('runs auth:status without a repository and without a --repo argument', async () => {
    const gh = shim(
      'if [ "$1" = "--version" ]; then echo "gh version 2.103.0 (2026-10-21)"; exit 0; fi\n' +
        'printf "%s|%s\\n" "$*" "$GH_TOKEN"',
    )
    const result = await runGhAction({
      action: 'auth:status',
      values: { hostname: 'GitHub.com' },
      token: 'app-token',
      ghPath: gh,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.code, 0)
    assert.equal(
      result.stdout.trim(),
      'auth status --no-refresh --active --hostname github.com|app-token',
    )
  })

  it('refuses auth:status on a gh release older than --no-refresh', async () => {
    const gh = shim(
      'if [ "$1" = "--version" ]; then echo "gh version 2.102.9 (2026-01-01)"; exit 0; fi\n' +
        'echo SHOULD_NOT_RUN',
    )
    const result = await runGhAction({
      action: 'auth:status',
      values: { hostname: 'github.com' },
      token: 'app-token',
      ghPath: gh,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.code, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /auth:status requires gh 2\.103\.0 or newer/u)
  })

  it('preserves timedOut when the gh version probe exceeds the action deadline', async () => {
    const gh = shim(`if [ "$1" = "--version" ]; then sleep 5; exit 0; fi
echo SHOULD_NOT_RUN`)
    const result = await runGhAction({
      action: 'auth:status',
      values: { hostname: 'github.com' },
      token: 'app-token',
      ghPath: gh,
      timeoutMs: 150,
      env: { PATH: process.env.PATH },
    })
    assert.equal(result.code, 1)
    assert.equal(result.stdout, '')
    assert.equal(result.truncated, false)
    assert.equal(result.timedOut, true)
    assert.match(result.stderr, /gh --version timed out after \d+ms/u)
  })
})
