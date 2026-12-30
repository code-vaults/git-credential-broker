/**
 * Run one catalogued `gh` action as the App, with the action's short-lived token.
 *
 * The caller has already validated the action, repository and values. This module owns the process
 * boundary: a temp HOME/GH_CONFIG_DIR, a minimal environment, no shell, a hard timeout and an
 * output ceiling. The host user's gh configuration and token are never read.
 */
import { isUtf8 } from 'node:buffer'
import { spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import {
  apiRequestBody,
  buildGhArgv,
  buildGraphqlGuardArgv,
  getGhAction,
  graphqlGuardTarget,
  shapeGhActionOutput,
  type ActionValues,
} from 'gcb-core'

import { setHostToken } from './gh-env.ts'
import { checkGhVersion } from './gh-version.ts'
import { applyProxyChoice, PROXY_ENV_KEYS } from './http.ts'

/** The default stdout/stderr ceiling, in bytes per stream. */
export const DEFAULT_GH_OUTPUT_BYTES = 200_000

/** Time between SIGTERM and SIGKILL on a timed-out action. */
export const KILL_GRACE_MS = 2_000

/** The fork URL gh prints on success, when the fork was newly created. */
export function forkUrlFromOutput(stdout: string): string | undefined {
  return /https?:\/\/\S+/u.exec(stdout)?.[0]
}

/** What one gh invocation produced. */
export interface GhRunResult {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly truncated: boolean
  readonly timedOut: boolean
  /** Set only when the process could not be started at all. */
  readonly error?: string
}

/** Options for {@link runGhAction}. */
export interface GhRunOptions {
  readonly action: string
  readonly values: ActionValues
  readonly repo?: string
  readonly token: string
  readonly host?: string
  /** The configured GitHub API base for the host; see {@link resolveGhApiHost}. */
  readonly apiBaseUrl?: string
  readonly ghPath?: string
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
  /** Policy predicate for repositories referenced by a transformed read. */
  readonly allowRelatedRepository?: (repository: string) => boolean
  /** Environment to copy only the proxy and PATH values from. */
  readonly env?: NodeJS.ProcessEnv
  /** Per-command proxy: absent = copy env, null = direct, string = this proxy. */
  readonly proxy?: string | null
}

/**
 * Gh's default API endpoint for one canonical host, as the host authority and fixed API path.
 *
 * Gh builds `https://api.github.com/` for github.com, `https://api.<tenant>.ghe.com/` for a
 * `.ghe.com` tenant, and `https://<host>/api/v3/` for GitHub Enterprise Server.
 */
function ghDefaultApi(host: string): { readonly host: string; readonly path: string } {
  if (host === 'github.com') {
    return { host: 'api.github.com', path: '' }
  }
  if (host.endsWith('.ghe.com')) {
    return { host: `api.${host}`, path: '' }
  }
  return { host, path: '/api/v3' }
}

/** Refuse an API base that gh actions cannot represent, without echoing host configuration. */
function ghApiBaseError(host: string, detail: string): Error {
  return new Error(`apiBaseUrl for ${host} cannot run gh actions: ${detail}`)
}

/**
 * Resolve the gh `api_host` override for a host's configured `apiBaseUrl`.
 *
 * Direct provider HTTP calls accept any HTTPS base, including a custom path. A catalogued gh action
 * cannot: gh's `api_host` hostname replaces only the host and keeps gh's fixed API path. This
 * validation belongs to the gh action executor, so another primary can support custom paths.
 *
 * @param host - The canonical configured host.
 * @param apiBaseUrl - The configured provider API base, when present.
 * @returns The bare hostname to write as `api_host`, or undefined when gh's default already
 *   matches.
 * @throws {Error} When the API base cannot be represented by gh's `api_host` setting.
 */
export function resolveGhApiHost(host: string, apiBaseUrl: string | undefined): string | undefined {
  if (apiBaseUrl == null) {
    return undefined
  }
  const normalizedHost = host.toLowerCase()
  let url: URL
  try {
    url = new URL(apiBaseUrl)
  } catch {
    throw ghApiBaseError(normalizedHost, 'it is not a valid HTTPS URL')
  }
  if (url.protocol !== 'https:') {
    throw ghApiBaseError(normalizedHost, 'it must be an HTTPS URL')
  }
  if (url.username !== '' || url.password !== '') {
    throw ghApiBaseError(normalizedHost, 'it must not contain credentials')
  }
  if (url.search !== '' || url.hash !== '') {
    throw ghApiBaseError(normalizedHost, 'it must not contain a query or fragment')
  }
  const expected = ghDefaultApi(normalizedHost)
  const path = url.pathname.replace(/\/+$/u, '')
  if (path !== expected.path) {
    throw ghApiBaseError(
      normalizedHost,
      expected.path === ''
        ? 'gh only supports a bare hostname for this host; custom API paths cannot be routed'
        : `gh only supports a bare hostname and its fixed ${expected.path} API path; custom API paths cannot be routed`,
    )
  }
  if (url.host.toLowerCase() === expected.host) {
    return undefined
  }
  if (url.port !== '' || url.hostname.includes(':')) {
    throw ghApiBaseError(
      normalizedHost,
      "gh's api_host setting accepts a hostname only, without a port or IPv6 literal",
    )
  }
  return url.hostname
}

/**
 * Whether any proxy URL in an environment carries a username or password.
 *
 * Jq can read the environment, so a credentialed proxy URL would expose its secret to the
 * expression.
 *
 * @param env - The environment gh will receive.
 * @returns True when a proxy URL has credentials.
 */
function proxyUrlHasCredentials(env: NodeJS.ProcessEnv): boolean {
  for (const key of PROXY_ENV_KEYS) {
    if (key === 'NODE_USE_ENV_PROXY' || key.toLowerCase() === 'no_proxy') {
      continue
    }
    const value = env[key]
    if (value == null || value === '') {
      continue
    }
    try {
      // Go prefixes a scheme-less value with http://, so `user:pass@host:3128` reaches the proxy
      // with credentials even though URL would read `user:` as the scheme.
      const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`)
      if (url.username !== '' || url.password !== '') {
        return true
      }
    } catch {
      // Still unparseable: Node's parser is not gh's, so fail closed.
      return true
    }
  }
  return false
}

/** Run a small read-only gh probe with a process-group deadline. */
function probeGh(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  timeoutMs: number,
  label: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false

    const killGroup = (signal: NodeJS.Signals): void => {
      if (child.pid == null) {
        return
      }
      try {
        process.kill(-child.pid, signal)
      } catch {
        child.kill(signal)
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      killGroup('SIGTERM')
      setTimeout(() => killGroup('SIGKILL'), 200).unref()
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 64_000) {
        stdout += chunk.toString()
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 64_000) {
        stderr += chunk.toString()
      }
    })
    child.on('error', error => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', code => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      if (timedOut) {
        reject(new Error(`${label} probe timed out`))
      } else if (code === 0) {
        resolve(stdout)
      } else {
        reject(new Error(stderr.trim() || `gh api exited ${String(code)}`))
      }
    })
  })
}

/** Run the issue-target probe with a process-group deadline. */
function probeIssueTarget(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  repo: string,
  issueNumber: number,
  timeoutMs: number,
): Promise<string> {
  return probeGh(
    command,
    ['api', `repos/${repo}/issues/${String(issueNumber)}`, '--jq', '.pull_request != null'],
    env,
    cwd,
    timeoutMs,
    'issue-target',
  )
}

/** Prove a GraphQL mutation's target node belongs to the repository the request was authorized for. */
async function assertGraphqlGuard(
  action: string,
  values: ActionValues,
  command: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  repo: string,
  timeoutMs: number,
): Promise<void> {
  const guardArgv = buildGraphqlGuardArgv(action, values, repo)
  if (guardArgv == null) {
    return
  }
  let stdout: string
  try {
    stdout = await probeGh(command, guardArgv, env, cwd, timeoutMs, 'repository guard')
  } catch (error) {
    throw new Error(`could not verify that the target of ${action} belongs to ${repo}`, {
      cause: error,
    })
  }
  const target = graphqlGuardTarget(action, stdout)
  if (target == null || target.toLowerCase() !== repo.toLowerCase()) {
    throw new Error(`refusing ${action}: the target does not belong to ${repo}`)
  }
}

/** Refuse an issue-only action when the number names a pull request. */
async function assertIssueTarget(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
  repo: string,
  number: string | number,
  timeoutMs: number,
): Promise<void> {
  const issueNumber = Number(number)
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    throw new Error(`${String(number)} is not an issue number`)
  }
  try {
    const stdout = await probeIssueTarget(command, env, cwd, repo, issueNumber, timeoutMs)
    if (stdout.trim() === 'true') {
      throw new Error(`#${String(issueNumber)} is a pull request, not an issue`)
    }
  } catch (error) {
    const message = (error as Error).message
    if (message.includes('is a pull request')) {
      throw error
    }
    throw new Error(`could not verify that #${String(issueNumber)} is an issue: ${message}`, {
      cause: error,
    })
  }
}

/**
 * Run one allowed action.
 *
 * @param options - Action, values, repository and token.
 * @returns The bounded process result.
 */
export async function runGhAction(options: GhRunOptions): Promise<GhRunResult> {
  const action = getGhAction(options.action)
  const maxBytes = options.maxOutputBytes ?? action.rawOutputBytes ?? DEFAULT_GH_OUTPUT_BYTES
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new Error('maxOutputBytes must be a non-negative safe integer')
  }
  const host = options.host?.toLowerCase() ?? 'github.com'
  const apiHost = resolveGhApiHost(host, options.apiBaseUrl)
  const usesJq = options.values['jq'] != null
  const source = options.env ?? process.env
  const env: NodeJS.ProcessEnv = {
    GH_HOST: host,
    NO_COLOR: '1',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GIT_TERMINAL_PROMPT: '0',
    PATH: source['PATH'] ?? '',
  }
  for (const key of PROXY_ENV_KEYS) {
    const value = source[key]
    if (value != null && value !== '') {
      env[key] = value
    }
  }
  applyProxyChoice(env, options.proxy)
  if (usesJq && proxyUrlHasCredentials(env)) {
    throw new Error(
      '--jq is unavailable when the proxy URL contains credentials; drop it and filter the JSON locally (--json selects fields where supported)',
    )
  }
  const home = mkdtempSync(path.join(tmpdir(), 'gcb-gh-'))
  const configDir = path.join(home, 'gh')
  env.HOME = home
  env.GH_CONFIG_DIR = configDir
  mkdirSync(configDir, { recursive: true })
  // Write the host entry for every action so a per-host api_host override reaches gh through the
  // same isolated config, not only when --jq is present. For --jq, keep the token in the config
  // file because gh runs the caller expression in the same process and could read GH_TOKEN.
  const hostKey = JSON.stringify(host)
  const hostLines = [`${hostKey}:`]
  if (usesJq) {
    hostLines.push(`    oauth_token: ${options.token}`, '    user: gcb')
  }
  if (apiHost != null) {
    hostLines.push(`    api_host: ${JSON.stringify(apiHost)}`)
  }
  try {
    // gh 2.100's legacy-config migration requires a token in hosts.yml when config.yml is absent,
    // so a token-in-env action or an api_host-only entry would fail. Record the current config
    // version so the isolated directory is not mistaken for a pre-migration one.
    writeFileSync(path.join(configDir, 'config.yml'), 'version: "1"\n', { mode: 0o600 })
    writeFileSync(
      path.join(configDir, 'hosts.yml'),
      hostLines.length === 1 ? `${hostKey}: {}\n` : `${hostLines.join('\n')}\n`,
      { mode: 0o600 },
    )
  } catch (error) {
    rmSync(home, { recursive: true, force: true })
    throw error
  }
  if (!usesJq) {
    setHostToken(env, host, options.token)
  }

  const timeoutMs = options.timeoutMs ?? action.timeoutSeconds * 1000
  const deadline = Date.now() + timeoutMs
  try {
    if (action.minimumGhVersion != null) {
      const version = await checkGhVersion({
        action: action.name,
        minimum: action.minimumGhVersion,
        command: options.ghPath ?? 'gh',
        args: [],
        cwd: home,
        env,
        timeoutMs: Math.max(1, deadline - Date.now()),
      })
      if (version.problem != null) {
        return {
          code: 1,
          signal: null,
          stdout: '',
          stderr: `${version.problem}\n`,
          truncated: false,
          timedOut: version.timedOut,
        }
      }
    }
    if (action.target === 'issue') {
      const number = options.values['number']
      if (typeof number !== 'string' && typeof number !== 'number') {
        throw new Error(`${options.action} needs an issue number`)
      }
      if (options.repo == null) {
        throw new Error(`${options.action} needs a repository`)
      }
      await assertIssueTarget(
        options.ghPath ?? 'gh',
        env,
        home,
        options.repo,
        number,
        Math.max(1, deadline - Date.now()),
      )
    }
    if (action.graphql?.guard != null && options.repo != null) {
      await assertGraphqlGuard(
        action.name,
        options.values,
        options.ghPath ?? 'gh',
        env,
        home,
        options.repo,
        Math.max(1, deadline - Date.now()),
      )
    }
    // A body stays out of the process table; only its path reaches argv. A title still travels in
    // argv, so this is about the free-form body rather than everything the person wrote.
    let bodyFile: string | undefined
    const apiBody = apiRequestBody(action, options.values)
    if (apiBody != null) {
      bodyFile = path.join(home, 'body.json')
      writeFileSync(bodyFile, apiBody, { mode: 0o600 })
    } else if (typeof options.values['body'] === 'string') {
      bodyFile = path.join(home, 'body.md')
      const content = options.values['body']
      writeFileSync(bodyFile, content, { mode: 0o600 })
    }
    const argv = buildGhArgv(action.name, options.values, options.repo, bodyFile)
    const rawStdout: Buffer[] | undefined = action.requireUtf8 === true ? [] : undefined
    const result = await new Promise<GhRunResult>(resolve => {
      let stdout = ''
      let stderr = ''
      let stdoutBytes = 0
      let stderrBytes = 0
      const stdoutDecoder = new StringDecoder('utf8')
      const stderrDecoder = new StringDecoder('utf8')
      let truncated = false
      let timedOut = false
      let settled = false
      let killTimer: NodeJS.Timeout | undefined

      const child = spawn(options.ghPath ?? 'gh', argv, {
        cwd: home,
        env,
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      const finish = (
        result: Omit<GhRunResult, 'stdout' | 'stderr' | 'truncated' | 'timedOut'>,
      ): void => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        // A closed parent does not prove the process group is gone; the repeat-kill interval below
        // chases a fork created between the group signal and its delivery. Keep it until the group
        // no longer exists.
        const fullStdout = stdout + stdoutDecoder.end()
        const fullStderr = stderr + stderrDecoder.end()
        stdout = clampUtf8(fullStdout, maxBytes)
        stderr = clampUtf8(fullStderr, maxBytes)
        if (stdout !== fullStdout || stderr !== fullStderr) {
          truncated = true
        }
        resolve({ ...result, stdout, stderr, truncated, timedOut })
      }

      const signalGroup = (signal: 'SIGTERM' | 'SIGKILL' = 'SIGKILL'): boolean => {
        if (child.pid == null) {
          return false
        }
        try {
          // The child is its own process-group leader; kill the group so a gh-spawned helper does
          // not keep the pipe open after timeout or output overflow.
          process.kill(-child.pid, signal)
          return true
        } catch (error) {
          // ESRCH means the group itself is gone; do not fall back to the parent handle, which can
          // report success while only a zombie remains.
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
            return false
          }
          return child.exitCode === null && child.signalCode === null ? child.kill(signal) : false
        }
      }

      // The interval stops itself when signalGroup can no longer find the group. This chase stays
      // active after close when the timeout path scheduled it, because gh itself may exit on SIGTERM
      // while a descendant that ignores SIGTERM is still in the group.
      const chase = (): void => {
        if (killTimer != null) {
          return
        }
        if (!signalGroup()) {
          return
        }
        const handle = setInterval(() => {
          if (signalGroup()) {
            return
          }
          clearInterval(handle)
          if (killTimer === handle) {
            killTimer = undefined
          }
        }, 100)
        handle.unref()
        killTimer = handle
      }

      const kill = (): void => {
        // Truncation stops once the action settles; the timeout grace uses chase() directly so a
        // child that closed does not hide a surviving descendant.
        if (settled) {
          return
        }
        chase()
      }

      const take = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
        if (truncated || timedOut) {
          return
        }
        const used = stream === 'stdout' ? stdoutBytes : stderrBytes
        if (used >= maxBytes) {
          truncated = true
          kill()
          return
        }
        const room = maxBytes - used
        const piece = chunk.subarray(0, room)
        if (stream === 'stdout') {
          stdout += stdoutDecoder.write(piece)
          stdoutBytes += piece.length
          rawStdout?.push(Buffer.from(piece))
        } else {
          stderr += stderrDecoder.write(piece)
          stderrBytes += piece.length
        }
        if (chunk.length > room) {
          truncated = true
          kill()
        }
      }

      const timer = setTimeout(
        () => {
          timedOut = true
          // Ask politely first; a gh process that ignores SIGTERM is killed on the grace deadline.
          if (!signalGroup('SIGTERM')) {
            return
          }
          setTimeout(() => chase(), KILL_GRACE_MS).unref()
        },
        Math.max(1, deadline - Date.now()),
      )

      child.stdout?.on('data', (chunk: Buffer) => take('stdout', chunk))
      child.stderr?.on('data', (chunk: Buffer) => take('stderr', chunk))
      child.on('error', (error: Error) =>
        finish({ code: null, signal: null, error: error.message }),
      )
      child.on('close', (code, signal) => finish({ code, signal }))
    })
    if (action.failOnTruncation === true && result.truncated) {
      return {
        ...result,
        code: 1,
        stdout: '',
        stderr: `${result.stderr}${result.stderr.endsWith('\n') || result.stderr === '' ? '' : '\n'}the ${action.name} output was truncated; refusing to return a partial result\n`,
      }
    }
    if (
      action.requireUtf8 === true &&
      !result.truncated &&
      rawStdout != null &&
      !isUtf8(Buffer.concat(rawStdout))
    ) {
      return {
        ...result,
        code: 1,
        stdout: '',
        stderr: `${result.stderr}${result.stderr.endsWith('\n') || result.stderr === '' ? '' : '\n'}the ${action.name} output is not valid UTF-8; refusing to return changed content\n`,
      }
    }
    if (action.transform != null) {
      if (result.truncated) {
        return {
          ...result,
          code: 1,
          stdout: '',
          stderr: `${result.stderr}${result.stderr.endsWith('\n') || result.stderr === '' ? '' : '\n'}the action output was truncated; its JSON result cannot be returned\n`,
        }
      }
      if (result.code === 0 && !result.timedOut) {
        try {
          return {
            ...result,
            stdout: shapeGhActionOutput(
              action.name,
              options.values,
              result.stdout,
              options.allowRelatedRepository,
            ),
          }
        } catch (error) {
          return {
            ...result,
            code: 1,
            stdout: '',
            stderr: `${(error as Error).message}\n`,
          }
        }
      }
    }
    return result
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

/**
 * Keep a decoded string within a UTF-8 byte budget without splitting a code point.
 *
 * @param text - The decoded text.
 * @param maxBytes - The byte budget.
 * @returns The prefix that fits.
 */
function clampUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) {
    return text
  }
  let used = 0
  let kept = ''
  for (const character of text) {
    const size = Buffer.byteLength(character)
    if (used + size > maxBytes) {
      break
    }
    kept += character
    used += size
  }
  return kept
}
