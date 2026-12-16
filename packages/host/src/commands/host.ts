/**
 * `host` — the host broker for typed person actions: create, review, reply, edit, run catalogued
 * actions, and fork with the gh account each request names.
 *
 * This runs on the host, beside the checkout the container also sees, and it does exactly one
 * thing: it turns a request file into a pull request, review, reply, pull request edit, catalogued
 * action or fork, using the gh account the request names. That is the whole point — content
 * authored by a person is what automated reviewers will actually review, and the app cannot be that
 * person.
 *
 * It has no other power than the catalogued actions: it cannot push or merge, and it never runs a
 * shell; the program it calls is configuration, and it is called with an argument list built here.
 */
import { isUtf8 } from 'node:buffer'
import { execFile, execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { promisify } from 'node:util'

import {
  channelDir,
  clearHostBroker,
  discoverCheckouts,
  findGitDir,
  globalChannelDir,
  HOST_BROKER_FILE,
  listRequests,
  reclaimAbandoned,
  readHostBroker,
  claimRequest,
  removeRequest,
  requestProblems,
  writeHostBroker,
  writeJsonAtomic,
  readJson,
  writeResult,
  PACKAGE_VERSION,
  canonicalPath,
  apiBodyJson,
  shapeGhActionOutput,
  MAX_STREAM_JSON_BYTES,
  resultStreamJsonBytes,
  HOST,
  REPOSITORY,
  ANSWER_TIMEOUT_MS,
  PUSH_TIMEOUT_MS,
  type HostRequest,
  type HostResult,
  type HostPushRequest,
  type AuditSink,
  actionHostProblem,
  buildGhArgv,
  getGhAction,
  parseGhVersion,
  ghVersionAtLeast,
  type BrokerConfig,
  fail,
  listFlag,
  parseArgs,
  say,
  validateArgs,
  warn,
} from 'gcb-core'
import { parseDocument } from 'yaml'

import { auditPathsOverlap, createAudit } from '../audit.ts'
import { loadConfigSnapshot, resolveConfigPath } from '../config.ts'
import { clearInheritedTokens, setHostToken, tokenKeys } from '../gh-env.ts'
import { checkGhVersion } from '../gh-version.ts'
import { applyProxyChoice, fetcherFor, parseProxy, type ProxyChoice } from '../http.ts'
import { hostConfig, parseAllowEntry, repoAllowed } from '../policy.ts'
import { isPublicRepository } from '../public-repo.ts'
import { ConfigWatcher } from '../reload.ts'

const run = promisify(execFile)

/** How long one create, review, reply, edit or fork program may take. */
const CREATE_TIMEOUT_MS = 120_000

/** Host-private daemon status, independent of any config path. */
export function hostStatusPath(): string {
  return join(homedir(), '.gcb-host', 'status.json')
}

/** The daemon state `host status` reports. */
interface HostStatus {
  readonly pid: number
  readonly config: string | null
  readonly cwd: string
  readonly version: string
  readonly startedAt: string
}

/**
 * Per-stream byte budget for a host action, small enough that JSON escaping stays under
 * readResult's cap.
 */
const HOST_ACTION_OUTPUT_BYTES = 48_000

/** What one bounded action process produced. */
export interface BoundedResult {
  readonly stdout: string
  readonly stderr: string
  readonly code: number
  /** True when either stream was cut at the host's byte cap. */
  readonly truncated?: boolean
  /** True when `requireUtf8` asked for validation and stdout was not valid UTF-8. */
  readonly invalidUtf8?: boolean
}

/**
 * Run an action with streaming output caps.
 *
 * ExecFile's maxBuffer kills the child once a fixed buffer fills; a large diff or log would then be
 * reported as a gh failure even though only the excess output is unusable. Read both streams to the
 * end, keep the first bytes of each, and tell the caller where the cut is.
 */
export function runBounded(
  command: string,
  args: readonly string[],
  options: {
    cwd: string
    env: NodeJS.ProcessEnv
    timeoutMs: number
    writeCaveat?: boolean
    requireUtf8?: boolean
  },
): Promise<BoundedResult> {
  return new Promise(resolve => {
    let child
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ stdout: '', stderr: (error as Error).message, code: 1, truncated: false })
      return
    }

    const suffix = '\n[output truncated]\n'
    const timeoutNote =
      options.writeCaveat === false
        ? 'the action timed out\n'
        : 'the action timed out; a write may have completed before it was killed\n'
    const outKeep = HOST_ACTION_OUTPUT_BYTES - Buffer.byteLength(suffix)
    const errKeep = outKeep - Buffer.byteLength(timeoutNote)
    const stdout = new StringDecoder('utf8')
    const stderr = new StringDecoder('utf8')
    let out = ''
    let err = ''
    let outBytes = 0
    let errBytes = 0
    let outCut = false
    let errCut = false
    const rawOut: Buffer[] = []
    let timedOut = false
    let settled = false

    const append = (decoder: StringDecoder, chunk: Buffer, stream: 'out' | 'err'): void => {
      const limit = stream === 'out' ? outKeep : errKeep
      const used = stream === 'out' ? outBytes : errBytes
      if (used >= limit) {
        if (stream === 'out') {
          outCut = true
        } else {
          errCut = true
        }
        return
      }
      const piece = chunk.subarray(0, limit - used)
      const text = decoder.write(piece)
      if (stream === 'out') {
        out += text
        outBytes += piece.length
        if (options.requireUtf8 === true) {
          rawOut.push(Buffer.from(piece))
        }
        if (piece.length < chunk.length) {
          outCut = true
        }
      } else {
        err += text
        errBytes += piece.length
        if (piece.length < chunk.length) {
          errCut = true
        }
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => append(stdout, chunk, 'out'))
    child.stderr?.on('data', (chunk: Buffer) => append(stderr, chunk, 'err'))
    child.on('error', error => finish({ stdout: out, stderr: err || error.message, code: 1 }))

    const timer = setTimeout(() => {
      timedOut = true
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
    }, options.timeoutMs)

    function finish(result: BoundedResult): void {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      out += stdout.end()
      err += stderr.end()
      if (outCut) {
        out += suffix
      }
      if (errCut) {
        err += suffix
      }
      if (err === '' && result.stderr !== '') {
        err = result.stderr
      }
      if (timedOut) {
        if (err !== '' && !err.endsWith('\n')) {
          err += '\n'
        }
        err += timeoutNote
      }
      resolve({
        ...result,
        stdout: out,
        stderr: err,
        truncated: outCut || errCut,
        ...(options.requireUtf8 === true
          ? { invalidUtf8: !outCut && !isUtf8(Buffer.concat(rawOut)) }
          : {}),
      })
    }

    child.on('close', (code, signal) => {
      finish({ stdout: out, stderr: err, code: timedOut || signal !== null ? 1 : (code ?? 1) })
    })
  })
}

/** Usage text for `host`. */
export const HOST_BROKER_USAGE = `Usage: gcb host [options]

Run on the host, once, beside the trees the container also sees. It finds the checkouts under the
roots it is given — ones created later included — and fulfils their typed requests to create a pull
request, reply to a review comment, submit a review, edit a pull request, run a catalogued action or
fork, with the gh account each request names. The result is authored by a person rather than by the app's bot.

  --root <dir>          A tree to serve, repeatable (default: $HOME)
  --depth <n>           How far below a root to look for checkouts (default: 4)
  --repo <path>         Serve this one checkout instead of discovering any
  --config <path>       Broker config whose allowlist fork, reply and explicit-repository requests use
                        (default: $GIT_BROKER_CONFIG, else ./broker.config.yml)
  --command <path>      The program that creates, replies or forks
                        (default: $GCB_HOST_COMMAND, else gh)
  --arg <token>         An extra argument for that program, before the subcommand (repeatable)
  --interval <seconds>  How often to look for requests (default: 5)
  --once                Fulfil what is waiting, then exit
  status                Report the running host daemon as JSON
  -h, --help            Show this help

The container asks for this by passing --as-user to \`pr\`. Requests are files under
<git dir>/gcb/host-broker, which is shared with the container and untracked by git
— so the paths on the two sides never have to match: each writes and reads its own view of the same
directory, and only the roots this process scans are host-side paths.
`

/**
 * Read a pull request's number and URL out of a program's output.
 *
 * `gh pr create` prints the URL, and so does anything that behaves like it. Nothing else is
 * trusted: without a URL in the output the host broker reports a failure rather than guessing.
 *
 * @param output - The program's standard output.
 * @returns The number and URL, or `undefined`.
 */
export function pullRequestUrl(output: string): { number: number; url: string } | undefined {
  const match = /https:\/\/[^\s]+\/pull\/(\d+)/.exec(output)
  const digits = match?.[1]
  if (!match || digits === undefined) {
    return undefined
  }
  return { number: Number(digits), url: match[0] }
}

/**
 * Run the `host` command.
 *
 * @param argv - Arguments after the command name.
 * @returns The process exit code.
 */
export async function runHostBroker(argv: readonly string[]): Promise<number> {
  const statusMode = argv[0] === 'status'
  const args = parseArgs(statusMode ? argv.slice(1) : argv, { booleans: ['help', 'once'] })
  const once = args.has('once')
  if (args.has('help') || args.has('h')) {
    say(HOST_BROKER_USAGE)
    return 0
  }

  const explicit = args.value('repo')
  const single = explicit === undefined ? undefined : resolve(explicit)
  const roots = listFlag(args, 'root')
  const scanned = roots.length > 0 ? roots.map(root => resolve(root)) : [homedir()]
  const depth = Number(args.value('depth') ?? '4')
  const command = args.value('command') ?? process.env['GCB_HOST_COMMAND'] ?? 'gh'
  const configPath = args.value('config')
  const resolvedConfig = resolveConfigPath(configPath)
  const statusFile = hostStatusPath()
  const startedAt = new Date().toISOString()
  // The selected path is what a fork or explicit repository would load; it may not exist yet.
  const configSelected =
    Boolean(configPath) || Boolean(process.env['GIT_BROKER_CONFIG']) || existsSync(resolvedConfig)
  let loadedConfig: string | null = configSelected ? resolvedConfig : null
  let configWatcher: ConfigWatcher | undefined
  let configDigest: string | undefined
  /** Remove the status file only when this process owns it. */
  function removeOwnStatus(): void {
    try {
      const current = readJson(statusFile)
      if (
        typeof current === 'object' &&
        current !== null &&
        !Array.isArray(current) &&
        (current as { pid?: unknown }).pid === process.pid
      ) {
        rmSync(statusFile, { force: true })
      }
    } catch {
      // Nothing to clean up.
    }
  }
  /** Rewrite the host-private status file; the channel marker is not trusted for this. */
  function writeStatus(): void {
    if (once) {
      return
    }
    let collision: boolean
    try {
      collision = canonicalPath(resolvedConfig) === canonicalPath(statusFile)
    } catch (error) {
      warn(`could not compare the config and status paths: ${(error as Error).message}`)
      return
    }
    if (collision) {
      fail('the config cannot be the host status file')
    }
    try {
      writeJsonAtomic(statusFile, {
        pid: process.pid,
        config: loadedConfig,
        cwd: process.cwd(),
        version: PACKAGE_VERSION,
        startedAt,
      })
    } catch (error) {
      warn(`could not write host status: ${(error as Error).message}`)
    }
  }
  let config: BrokerConfig | undefined
  /** Load the configuration on first use; every policy lookup shares this snapshot. */
  const configFor = (): BrokerConfig => {
    if (config === undefined) {
      try {
        const snapshot = loadConfigSnapshot(resolvedConfig)
        config = snapshot.config
        configDigest = snapshot.digest
        loadedConfig = resolvedConfig
        writeStatus()
        startConfigWatcher()
      } catch (error) {
        throw new Error(
          `a fork, reply or explicit repository needs the broker config allowlist: ${(error as Error).message}; pass --config or set GIT_BROKER_CONFIG`,
          { cause: error },
        )
      }
    }
    return config
  }
  /** Reload the configuration after a watch or poll event; invalid files keep the last snapshot. */
  const reloadConfig = (): string => {
    const snapshot = loadConfigSnapshot(resolvedConfig)
    config = snapshot.config
    loadedConfig = resolvedConfig
    configDigest = snapshot.digest
    writeStatus()
    return configDigest
  }
  /** Start the watcher after the first accepted load, with that load's own digest as its baseline. */
  function startConfigWatcher(): void {
    if (once || configWatcher !== undefined || configDigest === undefined) {
      return
    }
    configWatcher = new ConfigWatcher({
      file: resolvedConfig,
      initialDigest: configDigest,
      reload: reloadConfig,
      onError: error => warn(`config reload failed: ${error.message}`),
    })
    configWatcher.start()
  }
  interface HostAuditState {
    readonly sink: AuditSink
    readonly path: string
    readonly maxBytes: number | undefined
    readonly keep: number | undefined
  }
  let hostAudit: HostAuditState | undefined
  let hostAuditOwner: string | undefined
  const processAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH'
    }
  }
  /** Claim the one-writer marker beside a host audit destination. */
  const claimHostAuditOwner = (path: string): { owner: string } | { error: string } => {
    const owner = `${canonicalPath(path)}.owner`
    try {
      mkdirSync(dirname(owner), { recursive: true })
    } catch (error) {
      return { error: `could not create the host audit directory: ${(error as Error).message}` }
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        writeFileSync(owner, `${process.pid}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        return { owner }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          return { error: `could not claim the host audit path: ${(error as Error).message}` }
        }
      }
      let pid: number
      try {
        pid = Number(readFileSync(owner, 'utf8').trim())
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          continue
        }
        return { error: `could not read the host audit owner file: ${(error as Error).message}` }
      }
      if (pid === process.pid) {
        return { owner }
      }
      if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
        return {
          error: `host audit owner file ${owner} is invalid; remove it after checking for a running host broker`,
        }
      }
      if (processAlive(pid)) {
        return { error: `host audit path ${path} is already owned by host broker pid ${pid}` }
      }
      return {
        error: `host audit owner file ${owner} is stale (pid ${pid}); remove it if no host broker is using ${path}`,
      }
    }
    return { error: `could not claim the host audit path ${path}` }
  }
  const releaseHostAuditOwner = (): void => {
    if (hostAuditOwner === undefined) {
      return
    }
    try {
      if (Number(readFileSync(hostAuditOwner, 'utf8').trim()) === process.pid) {
        rmSync(hostAuditOwner, { force: true })
      }
    } catch {
      // The owner file was already gone; nothing useful is left to do while exiting.
    }
    hostAuditOwner = undefined
  }
  /** Effective host audit file and settings, or undefined when host auditing is disabled. */
  const hostAuditConfig = (
    loaded: BrokerConfig,
  ): { path: string; maxBytes: number | undefined; keep: number | undefined } | undefined => {
    const explicit = loaded.hostAuditPath
    if (explicit === undefined || explicit === null || explicit === '') {
      return undefined
    }
    if (
      loaded.auditPath !== null &&
      loaded.auditPath !== '' &&
      auditPathsOverlap(explicit, loaded.auditPath)
    ) {
      throw new Error(
        `host audit path ${explicit} overlaps the daemon audit path ${loaded.auditPath}`,
      )
    }
    return { path: explicit, maxBytes: loaded.auditMaxBytes, keep: loaded.auditKeep }
  }
  /**
   * Verify the host audit destination before dispatch. Returning a message refuses the action; a
   * configured host audit may not silently succeed without its record.
   */
  const prepareHostAudit = (): string | undefined => {
    try {
      const loaded = configFor()
      const settings = hostAuditConfig(loaded)
      if (settings === undefined) {
        return hostAudit === undefined
          ? undefined
          : 'host audit settings changed; restart gcb host to use them'
      }
      if (
        hostAudit !== undefined &&
        (hostAudit.path !== settings.path ||
          hostAudit.maxBytes !== settings.maxBytes ||
          hostAudit.keep !== settings.keep)
      ) {
        return 'host audit settings changed; restart gcb host to use them'
      }
      if (hostAudit === undefined) {
        const claimed = claimHostAuditOwner(settings.path)
        if ('error' in claimed) {
          return `host audit unavailable: ${claimed.error}`
        }
        hostAuditOwner = claimed.owner
      }
      const sink = createAudit({
        path: settings.path,
        maxBytes: settings.maxBytes,
        keep: settings.keep,
        label: 'gcb host',
        strict: true,
      })
      hostAudit = { sink, ...settings }
      return undefined
    } catch (error) {
      if (hostAudit === undefined) {
        releaseHostAuditOwner()
      }
      return `host audit unavailable: ${(error as Error).message}`
    }
  }
  /**
   * Record a dispatched host action in its own audit file. Pre-dispatch refusals are deliberately
   * not written: a denied channel must not be able to advance the shared host audit retention.
   */
  const auditHostAction = (
    request: HostRequest,
    result: HostResult,
    durationMs: number,
  ): string | undefined => {
    if (request.kind !== 'action') {
      return undefined
    }
    if (result.error !== undefined && result.auditReason === undefined) {
      return undefined
    }
    try {
      if (hostAudit === undefined) {
        const problem = prepareHostAudit()
        if (problem !== undefined) {
          return problem
        }
        if (hostAudit === undefined) {
          return undefined
        }
      }
      const clip = (value: unknown, max: number): string | null =>
        typeof value === 'string' ? value.slice(0, max) : null
      let spec: ReturnType<typeof getGhAction> | undefined
      if (typeof request.action === 'string') {
        try {
          spec = getGhAction(request.action)
        } catch {
          // Keep the raw action name so an invalid request is still auditable.
        }
      }
      const auditReason = result.auditReason ?? result.error
      hostAudit.sink.record({
        event: 'action',
        decision: result.error === undefined ? 'allow' : 'deny',
        host: clip(request.host ?? 'github.com', 253),
        repo: clip(request.repo, 200),
        session: clip(request.session, 128),
        helper_pid:
          typeof request.pid === 'number' && Number.isInteger(request.pid) ? request.pid : null,
        action: clip(request.action, 128),
        command: spec?.command.join(' ') ?? null,
        permissions: spec?.permissions ?? null,
        identity: 'user',
        as_user: clip(request.account, 100),
        duration_ms: Math.max(0, durationMs),
        exit_code: result.code ?? null,
        bytes: Buffer.byteLength(result.stdout ?? '') + Buffer.byteLength(result.stderr ?? ''),
        ...(auditReason === undefined
          ? {}
          : { code: 'provider-error', reason: auditReason.slice(0, 300) }),
      })
      return undefined
    } catch (error) {
      return `host audit write failed: ${(error as Error).message}`
    }
  }
  /** Resolve one host block from the loaded configuration. */
  const blockFor = (host: string) => hostConfig(configFor(), host)
  /** Whether the configuration denies this catalogued action for a host. */
  const actionDenied = (host: string, name: string): boolean => {
    const loaded = configFor()
    return (
      loaded.actions?.[name]?.deny === true ||
      hostConfig(loaded, host)?.actions?.[name]?.deny === true
    )
  }
  const actionTimes = new Map<string, number[]>()
  /** Consume one action slot for a host, or report that its rolling minute is full. */
  const actionRateLimited = (host: string): boolean => {
    const limit = configFor().actionRateLimit
    if (limit === undefined) {
      return false
    }
    const key = host.toLowerCase()
    const now = Date.now()
    const times = (actionTimes.get(key) ?? []).filter(time => now - time < 60_000)
    if (times.length >= limit) {
      actionTimes.set(key, times)
      return true
    }
    times.push(now)
    actionTimes.set(key, times)
    return false
  }
  /**
   * Whether the broker config allowlist permits this host/repository for a fork, reply or explicit
   * repository.
   */
  const allowed = (host: string, repo: string): boolean => {
    const block = blockFor(host)
    return block !== null && repoAllowed(block.allow, repo)
  }
  const extra = listFlag(args, 'arg')
  const interval = Number(args.value('interval') ?? '5')
  if (!Number.isFinite(interval) || interval < 1) {
    fail(`--interval must be at least one second, got ${JSON.stringify(args.value('interval'))}`)
  }
  if (!Number.isInteger(depth) || depth < 0) {
    fail(`--depth must be a whole number of levels, got ${JSON.stringify(args.value('depth'))}`)
  }

  /** The checkouts to serve: one named checkout, or everything under the roots. */
  const targets = (): { repo: string; dir: string }[] => {
    if (single === undefined) {
      const checkouts = scanned.flatMap(root => discoverCheckouts(root, depth))
      const channel = existingGlobalChannel()
      return channel === undefined ? checkouts : [...checkouts, { repo: channel, dir: channel }]
    }
    const gitDir = findGitDir(single)
    if (gitDir === undefined) {
      fail(`no git repository at or above ${single}`)
    }
    return [{ repo: single, dir: channelDir(gitDir) }]
  }

  if (statusMode) {
    validateArgs(args, argv.slice(1), new Set(), 'status')
    if (args.positionals.length > 0) {
      fail('status takes no arguments')
    }
    const parsed = readJson(statusFile)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      fail('no host broker is running')
    }
    const status = parsed as Partial<HostStatus>
    const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)
    const pid = status.pid
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
      fail('no host broker is running')
    }
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        fail('no host broker is running')
      }
    }
    const output = {
      pid,
      config: text(status.config),
      cwd: text(status.cwd),
      version: text(status.version),
      startedAt: text(status.startedAt),
    }
    say(JSON.stringify([output]))
    return 0
  }
  writeStatus()

  const advertised = new Set<string>()
  /** Advertise a channel, without rewriting the marker on every sweep. */
  const advertise = (dir: string): void => {
    advertised.add(dir)
    if (readHostBroker(dir)?.pid !== process.pid) {
      writeHostBroker(dir, {
        pid: process.pid,
        command,
        startedAt: new Date().toISOString(),
        kinds: ['pull-request', 'review', 'reply', 'edit', 'action', 'fork', 'push'],
      })
    }
  }
  // However this process ends — a signal, --once, an exception — its markers go with it. A stale
  // marker would tell the container a host broker is there and make it wait for an answer that is not
  // coming.
  process.on('exit', () => {
    configWatcher?.stop()
    releaseHostAuditOwner()
    removeOwnStatus()
    for (const dir of advertised) {
      try {
        if (readHostBroker(dir)?.pid === process.pid) {
          clearHostBroker(dir)
        }
      } catch {
        // Nothing useful is left to do while exiting.
      }
    }
  })
  const stop = () => process.exit(0)
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  process.on('SIGHUP', () => configWatcher?.check(true))

  say(
    single === undefined
      ? `serving the checkouts under ${scanned.join(', ')}`
      : `serving ${single}`,
  )
  say(
    `creating pull requests, issues, reviews, replies, forks and pushes with ${command}${extra.length > 0 ? ` ${extra.join(' ')}` : ''}, as the request's account or this user`,
  )
  if (single === undefined && !existsSync(globalChannelDir())) {
    warn(
      `not serving the global channel: ${globalChannelDir()} does not exist; create it once with mode 0700`,
    )
  }

  for (;;) {
    const current = new Set<string>()
    for (const { repo, dir } of targets()) {
      current.add(dir)
      // One checkout the container has made hostile — its channel directory replaced by a file, say —
      // must not stop the host broker serving every other root, under Restart=always least of all.
      try {
        advertise(dir)
        await sweep(
          dir,
          repo,
          command,
          extra,
          allowed,
          blockFor,
          actionDenied,
          actionRateLimited,
          prepareHostAudit,
          auditHostAction,
        )
      } catch (error) {
        warn(`could not serve ${repo}: ${(error as Error).message}`)
      }
    }
    // A checkout can move deeper than --depth or out of the roots between sweeps. Its marker must
    // not outlive that sweep: the client treats the marker as "a broker watches this channel".
    for (const dir of advertised) {
      if (current.has(dir)) {
        continue
      }
      const dropped = dropOwnMarker(dir)
      if (dropped === 'retry') {
        warn(`could not read the marker at ${dir}; keeping it advertised for the next sweep`)
      } else {
        advertised.delete(dir)
      }
    }
    if (once) {
      return 0
    }
    await new Promise(done => setTimeout(done, Math.max(interval, 0) * 1000))
  }
}

/**
 * Answer everything waiting in the channel.
 *
 * @param dir - The channel directory.
 * @param repo - The checkout to create pull requests or issues in.
 * @param command - The program to call.
 * @param extra - Arguments to pass before the subcommand.
 * @returns How many requests were answered.
 */
async function sweep(
  dir: string,
  repo: string,
  command: string,
  extra: readonly string[],
  allowed: (host: string, repo: string) => boolean,
  blockFor: (host: string) => ReturnType<typeof hostConfig>,
  actionDenied: (host: string, name: string) => boolean,
  actionRateLimited: (host: string) => boolean,
  prepareAudit: () => string | undefined,
  auditAction: (request: HostRequest, result: HostResult, durationMs: number) => string | undefined,
): Promise<number> {
  let answered = 0
  const reclaimed = reclaimAbandoned(dir)
  for (const id of reclaimed.unknown) {
    warn(`reclaimed ${id}: outcome unknown; the request was left by a host that exited`)
  }
  for (const id of reclaimed.answered) {
    warn(`recovered ${id}: an answer was already present`)
  }
  for (const id of listRequests(dir)) {
    // Claimed, not read: two host brokers — a service and a hand-run --once — would otherwise both act on the
    // same request and each create it, under the person's name.
    let requestAge = 0
    try {
      requestAge = Date.now() - statSync(join(dir, `${id}.json`)).mtimeMs
    } catch {
      // The claim below reports a vanished request; age is only used after a successful claim.
    }
    const request = claimRequest(dir, id)
    if (!request) {
      // Either unreadable or already claimed, and the two are not worth telling apart here: removing
      // anything now would delete another host broker's claim, which is the claim's whole purpose.
      warn(`skipped ${id}: unreadable, or another host broker has it`)
      continue
    }
    const startedAt = Date.now()
    if (requestAge > ANSWER_TIMEOUT_MS) {
      const error = `request ${id} expired before the host claimed it`
      writeResult(dir, id, { error })
      removeRequest(dir, id)
      warn(`refused ${id}: it expired before the host claimed it`)
      continue
    }

    const problems = requestProblems(request)
    let repoLessAction = false
    if (request.kind === 'action') {
      try {
        repoLessAction = getGhAction(request.action).noRepo === true
      } catch {
        // The action route reports an unknown action; this is only the channel check.
      }
    }
    if (dir === globalChannelDir() && request.repo === undefined && !repoLessAction) {
      problems.push('the global channel needs an explicit repo')
    }
    if (problems.length > 0) {
      const error = problems.join('; ')
      writeResult(dir, id, { error })
      removeRequest(dir, id)
      warn(`refused ${id}: ${error}`)
      answered += 1
      continue
    }

    const proxy = parseProxy(request.proxy)
    if (proxy === false) {
      const error = 'invalid proxy in the request'
      writeResult(dir, id, { error })
      removeRequest(dir, id)
      warn(`refused ${id}: invalid proxy`)
      answered += 1
      continue
    }
    const auditProblem = request.kind === 'action' ? prepareAudit() : undefined
    if (auditProblem !== undefined) {
      writeResult(dir, id, { error: auditProblem })
      removeRequest(dir, id)
      warn(`refused ${id}: ${auditProblem}`)
      answered += 1
      continue
    }
    const result = await openOne(
      repo,
      command,
      extra,
      { ...request, proxy },
      allowed,
      blockFor,
      actionDenied,
      actionRateLimited,
    )
    const auditFailure = auditAction(request, result, Date.now() - startedAt)
    const answer = auditFailure === undefined ? result : { ...result, auditError: auditFailure }
    writeResult(dir, id, answer)
    removeRequest(dir, id)
    if (answer.error === undefined) {
      say(
        request.kind === 'fork'
          ? `forked ${request.repo} as ${request.account ?? 'this user'}: ${result.url}`
          : request.kind === 'reply'
            ? `replied on #${result.number} as ${request.account ?? 'this user'}: ${result.url}`
            : request.kind === 'review'
              ? `reviewed #${result.number} (${request.event}) as ${request.account ?? 'this user'}${result.url === undefined ? '' : `: ${result.url}`}`
              : request.kind === 'edit'
                ? `edited #${result.number} as ${request.account ?? 'this user'}${result.url === undefined ? '' : `: ${result.url}`}`
                : request.kind === 'action'
                  ? `ran ${request.action} as ${request.account ?? 'this user'}`
                  : request.kind === 'push'
                    ? `pushed ${request.branch} as ${request.account ?? 'this user'}`
                    : `opened #${result.number} as ${request.account ?? 'this user'}: ${result.url}`,
      )
    } else {
      warn(
        `failed to open ${
          request.kind === 'fork'
            ? 'fork'
            : request.kind === 'reply'
              ? `reply on #${request.number}`
              : request.kind === 'review'
                ? `review on #${request.number}`
                : request.kind === 'edit'
                  ? `edit on #${request.number}`
                  : request.kind === 'action'
                    ? request.action
                    : request.kind === 'push'
                      ? request.branch
                      : request.head
        }: ${answer.error}`,
      )
    }
    answered += 1
  }
  return answered
}

/** The active github.com user in one gh config directory, when it can be read. */
function activeAccount(dir: string, host = 'github.com'): string | undefined {
  let parsed: unknown
  try {
    parsed = parseDocument(readFileSync(join(dir, 'hosts.yml'), 'utf8')).toJS()
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined
  }
  const entry = Object.entries(parsed as Record<string, unknown>).find(
    ([key]) => key.toLowerCase() === host.toLowerCase(),
  )?.[1]
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    return undefined
  }
  const active = (entry as Record<string, unknown>)['user']
  return typeof active === 'string' && active !== '' ? active : undefined
}

/** Whether the inherited environment names a usable token, not merely an empty variable. */
function hasInheritedToken(env: NodeJS.ProcessEnv, host = 'github.com'): boolean {
  for (const key of tokenKeys(host)) {
    const value = env[key]
    if (typeof value === 'string' && value.trim() !== '') {
      return true
    }
  }
  return false
}

/** The gh release that introduced `--no-refresh` for `auth token`/`auth status`. */
const GH_NO_REFRESH_VERSION = '2.103.0'

/** Ask gh for one named account's token without switching the active account. */
function accountToken(
  command: string,
  extra: readonly string[],
  dir: string,
  host: string,
  account: string,
  noRefresh = false,
): string | undefined {
  const env: NodeJS.ProcessEnv = { ...process.env, GH_CONFIG_DIR: dir }
  clearInheritedTokens(env)
  delete env['GH_HOST']
  const args = [...extra, 'auth', 'token', '--hostname', host, '--user', account]
  if (noRefresh) {
    const support = ghNoRefreshSupport(command, extra)
    if (support === 'unknown') {
      throw new Error(
        'could not determine whether gh supports --no-refresh; refusing the account token lookup',
      )
    }
    if (support === 'supported') {
      args.push('--no-refresh')
    }
  }
  try {
    const token = execFileSync(command, args, {
      env,
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return token === '' ? undefined : token
  } catch {
    return undefined
  }
}

/** Whether the configured gh supports `--no-refresh` for `auth token`, or cannot be determined. */
function ghNoRefreshSupport(
  command: string,
  extra: readonly string[],
): 'supported' | 'older' | 'unknown' {
  try {
    const output = execFileSync(command, [...extra, '--version'], {
      encoding: 'utf8',
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return parseGhVersion(output) === undefined
      ? 'unknown'
      : ghVersionAtLeast(output, GH_NO_REFRESH_VERSION)
        ? 'supported'
        : 'older'
  } catch {
    return 'unknown'
  }
}

/** Environment for one gh call: the selected account or inherited config, plus the proxy choice. */
function forkEnv(
  proxy: ProxyChoice,
  account: string | undefined,
  host: string,
  command = 'gh',
  extra: readonly string[] = [],
  noRefreshToken = false,
): NodeJS.ProcessEnv {
  const env = hostEnv(proxy, account, command, host, extra, noRefreshToken)
  // gh chooses between GH_TOKEN and GH_ENTERPRISE_TOKEN by host; forcing GH_HOST is what keeps an
  // inherited token from selecting another instance. Named accounts already had their tokens removed.
  env['GH_HOST'] = host
  return env
}

function hostEnv(
  proxy: ProxyChoice,
  account?: string,
  command = 'gh',
  host = 'github.com',
  extra: readonly string[] = [],
  noRefreshToken = false,
): NodeJS.ProcessEnv {
  const env = { ...process.env }
  if (account !== undefined) {
    const dir = join(homedir(), '.config', `gh-${account}`)
    if (existsSync(dir) && statSync(dir).isDirectory()) {
      const active = activeAccount(dir, host)
      if (active === undefined || active.toLowerCase() === account.toLowerCase()) {
        // The directory is the selected account; inherited tokens must not override it.
        clearInheritedTokens(env)
        delete env['GH_HOST']
        env['GH_CONFIG_DIR'] = dir
      } else if (!noRefreshToken && hasInheritedToken(env, host)) {
        // A token exported for this broker is the identity; keep it and use the directory for
        // settings only.
        env['GH_CONFIG_DIR'] = dir
      } else {
        const token = accountToken(command, extra, dir, host, account, noRefreshToken)
        if (token === undefined) {
          throw new Error(
            `gh config for account ${JSON.stringify(account)} is logged in as ${JSON.stringify(active)}, and gh auth token --user ${account} found no token`,
          )
        }
        setHostToken(env, host, token)
        env['GH_CONFIG_DIR'] = dir
      }
    } else {
      const inherited = hasInheritedToken(env, host)
      if (noRefreshToken || !inherited) {
        throw new Error(
          noRefreshToken && inherited
            ? `no gh config for account ${JSON.stringify(account)} at ${dir}; an inherited token is not accepted for this action`
            : `no gh config for account ${JSON.stringify(account)} at ${dir}, and no inherited token for ${host}`,
        )
      }
    }
    // Without an account directory the inherited token is the identity. gh gives GH_TOKEN priority
    // over GH_CONFIG_DIR, so leave it in place rather than inventing a directory for it.
  }
  applyProxyChoice(env, proxy)
  return env
}

/** Unauthenticated public-repository check for the host route. */
async function repoIsPublic(
  host: string,
  repository: string,
  proxy: ProxyChoice,
  apiBaseUrl?: string,
  apiVersion = '2022-11-28',
): Promise<boolean> {
  const base =
    apiBaseUrl ??
    (host.toLowerCase() === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`)
  return isPublicRepository(fetcherFor(proxy), base, repository, apiVersion)
}

/**
 * Whether an allowlisted fork's parent is the requested repository.
 *
 * The check runs through the host's gh account, so it uses its authenticated quota and the same
 * proxy/account configuration as the operation it authorizes. The unauthenticated public API is
 * rate-limited by shared egress addresses, which would silently turn allowFork off.
 */
async function forkAllows(
  host: string,
  allow: readonly string[],
  repository: string,
  proxy: ProxyChoice,
  command: string,
  extra: readonly string[],
  account: string | undefined,
  cwd: string,
): Promise<boolean> {
  let env: NodeJS.ProcessEnv
  try {
    env = forkEnv(proxy, account, host, command, extra)
  } catch {
    return false
  }
  for (const raw of allow) {
    const entry = parseAllowEntry(raw)
    if (!entry || entry.owner === '*' || entry.repo === '*') {
      continue
    }
    const fork = `${entry.owner}/${entry.repo}`
    if (fork === repository.toLowerCase()) {
      continue
    }
    try {
      const result = await runBounded(command, [...extra, 'api', `repos/${fork}`], {
        cwd,
        env,
        timeoutMs: 10_000,
      })
      if (result.code !== 0) {
        continue
      }
      interface RepoMeta {
        full_name?: unknown
        private?: unknown
        visibility?: unknown
      }
      const body = JSON.parse(result.stdout) as {
        fork?: unknown
        private?: unknown
        visibility?: unknown
        parent?: RepoMeta | null
        source?: RepoMeta | null
      } | null
      const isPublic = (repo: RepoMeta | null | undefined): boolean =>
        typeof repo === 'object' &&
        repo !== null &&
        repo.private === false &&
        (typeof repo.visibility !== 'string' || repo.visibility === 'public')
      if (body?.fork !== true || !isPublic(body)) {
        continue
      }
      const parent = [body.parent, body.source].find(
        (repo): repo is RepoMeta =>
          typeof repo?.full_name === 'string' &&
          repo.full_name.toLowerCase() === repository.toLowerCase(),
      )
      if (parent !== undefined && isPublic(parent)) {
        return true
      }
    } catch {
      // A failed check is not evidence of a relationship; keep looking, then fail closed.
    }
  }
  return false
}

/**
 * Run one person operation: check the allowlist, then call the program and turn its failure into a
 * result.
 *
 * The typed routes differ only in the argv they build, so the check and the catch live here once
 * instead of being copied per route.
 */
async function personRun(
  host: string,
  repository: string,
  allowed: (host: string, repo: string) => boolean,
  work: (host: string) => Promise<HostResult>,
): Promise<HostResult> {
  if (!HOST.test(host)) {
    return { error: `not a host: ${JSON.stringify(host)}` }
  }
  try {
    if (!allowed(host, repository)) {
      return { error: `repository ${repository} is not in the allowlist for ${host}` }
    }
  } catch (error) {
    return { error: (error as Error).message }
  }
  try {
    return await work(host)
  } catch (error) {
    const failure = error as { stderr?: string; message?: string }
    const reason = (failure.stderr ?? failure.message ?? 'the command failed').trim()
    return { error: reason.slice(0, 300) || 'the command failed' }
  }
}

/** Run work with a body in a private temp file, and remove it afterwards. */
async function withBodyFile(
  body: string,
  work: (bodyFile: string) => Promise<HostResult>,
  name = 'body.md',
): Promise<HostResult> {
  const scratch = mkdtempSync(join(tmpdir(), 'gcb-body-'))
  try {
    const bodyFile = join(scratch, name)
    writeFileSync(bodyFile, body, 'utf8')
    return await work(bodyFile)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** Drop inherited Git location variables so a caller's GIT_DIR cannot retarget these commands. */
function withoutGitLocation(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env }
  delete copy['GIT_DIR']
  delete copy['GIT_WORK_TREE']
  delete copy['GIT_COMMON_DIR']
  return copy
}

/** Quote one value for the shell git uses to run a credential helper. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** One resolved destination for a host-side push or tip read. */
interface PushTarget {
  readonly url: string
  readonly credentials: readonly string[]
  readonly cleanEnv: NodeJS.ProcessEnv
}

/** Resolve the common authorization, transport and credential setup. */
async function resolvePushTarget(
  request: HostPushRequest,
  context: {
    readonly repo: string
    readonly command: string
    readonly extra: readonly string[]
    readonly allowed: (host: string, repo: string) => boolean
    readonly blockFor: (host: string) => ReturnType<typeof hostConfig>
  },
): Promise<{ target?: PushTarget; error?: string }> {
  const host = request.host ?? 'github.com'
  let allowedPush = false
  try {
    allowedPush = context.allowed(host, request.repo)
    if (!allowedPush && context.blockFor(host)?.allowForkPush === true) {
      let apiEnv: NodeJS.ProcessEnv
      try {
        apiEnv = forkEnv(request.proxy, request.account, host, context.command, context.extra)
      } catch (error) {
        if (request.account === undefined) {
          return { error: (error as Error).message }
        }
        apiEnv = forkEnv(request.proxy, undefined, host, context.command, context.extra)
      }
      const { stdout } = await run(
        context.command,
        [...context.extra, 'api', `repos/${request.repo}`],
        {
          cwd: context.repo,
          timeout: CREATE_TIMEOUT_MS,
          maxBuffer: 1 << 20,
          env: apiEnv,
        },
      )
      const body = JSON.parse(stdout) as {
        fork?: unknown
        parent?: { full_name?: unknown } | null
        source?: { full_name?: unknown } | null
      }
      const source =
        typeof body?.source?.full_name === 'string'
          ? body.source.full_name
          : typeof body?.parent?.full_name === 'string'
            ? body.parent.full_name
            : undefined
      allowedPush = body?.fork === true && source !== undefined && context.allowed(host, source)
    }
  } catch (error) {
    return { error: (error as Error).message }
  }
  if (!allowedPush) {
    return { error: `repository ${request.repo} is not in the allowlist for ${host}` }
  }
  const remote = request.remote ?? 'origin'
  let transport: 'https' | 'ssh' = 'https'
  try {
    const { stdout } = await run('git', ['remote', 'get-url', '--push', remote], {
      cwd: context.repo,
      timeout: CREATE_TIMEOUT_MS,
      maxBuffer: 1 << 20,
      env: { ...withoutGitLocation(process.env), LC_ALL: 'C', LANG: 'C' },
    })
    if (/^(?:ssh:\/\/|[^@/]+@[^/:]+:|[^/:]+\.[^/:]+:)/.test(stdout.trim())) {
      transport = 'ssh'
    }
  } catch (error) {
    const failure = error as { stderr?: string; message?: string }
    const reason = (failure.stderr ?? failure.message ?? '').trim()
    if (!/No such remote|does not have a push url|not a git repository/i.test(reason)) {
      return { error: reason.slice(0, 300) || 'could not read the remote push URL' }
    }
  }
  if (transport === 'ssh' && request.proxy !== undefined) {
    return { error: '--proxy/--no-proxy is not supported for SSH pushes' }
  }
  let sshHost = host
  if (transport === 'ssh' && request.account !== undefined) {
    let alias: string | undefined
    try {
      alias = context.blockFor(host)?.sshAccounts?.[request.account.toLowerCase()]
    } catch (error) {
      return { error: (error as Error).message }
    }
    if (alias === undefined) {
      return { error: `no SSH host is configured for account ${request.account} on ${host}` }
    }
    sshHost = alias
  }
  const url =
    transport === 'ssh'
      ? `ssh://git@${sshHost}/${request.repo}.git`
      : `https://${host}/${request.repo}.git`
  const helper = `!${[context.command, ...context.extra].map(shellQuote).join(' ')} auth git-credential`
  const credentials =
    transport === 'ssh'
      ? []
      : [
          '-c',
          'credential.helper=',
          '-c',
          `credential.helper=${helper}`,
          '-c',
          'credential.useHttpPath=true',
        ]
  try {
    const cleanEnv = withoutGitLocation({
      ...forkEnv(
        request.proxy,
        transport === 'ssh' ? undefined : request.account,
        host,
        context.command,
        context.extra,
      ),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    })
    return { target: { url, credentials, cleanEnv } }
  } catch (error) {
    return { error: (error as Error).message }
  }
}

/**
 * Remove this broker's marker from a channel it can no longer serve.
 *
 * @returns `gone` when no marker remains, `other` when another broker owns one, and `retry` when a
 *   marker exists but could not be read; the caller keeps that channel for the next sweep.
 */
export function dropOwnMarker(channel: string): 'gone' | 'other' | 'retry' {
  let marker
  try {
    marker = readHostBroker(channel)
  } catch {
    return 'retry'
  }
  if (marker?.pid === process.pid) {
    try {
      clearHostBroker(channel)
      return 'gone'
    } catch {
      return 'retry'
    }
  }
  if (marker !== undefined) {
    return 'other'
  }
  try {
    lstatSync(join(channel, HOST_BROKER_FILE))
    return 'retry'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : 'retry'
  }
}

/** The last channel problem, so an idle broker does not repeat it every sweep. */
let lastGlobalChannelWarning: string | undefined

function warnGlobalChannel(message: string): void {
  if (message === lastGlobalChannelWarning) {
    return
  }
  lastGlobalChannelWarning = message
  warn(message)
}

/** The pre-created shared channel, when it is a real directory. */
function existingGlobalChannel(): string | undefined {
  const channel = globalChannelDir()
  try {
    const stat = lstatSync(channel)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      warnGlobalChannel(`not serving the global channel: ${channel} is not a real directory`)
      dropOwnMarker(channel)
      return undefined
    }
    if ((stat.mode & 0o077) !== 0) {
      warnGlobalChannel(
        `not serving the global channel: ${channel} is accessible to other users (chmod 700 it)`,
      )
      dropOwnMarker(channel)
      return undefined
    }
    lastGlobalChannelWarning = undefined
    return channel
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      warnGlobalChannel(`not serving the global channel: ${(error as Error).message}`)
    }
    return undefined
  }
}

/**
 * Create one pull request, issue, review, reply, edit or comment.
 *
 * @param repo - The checkout to run it in.
 * @param command - The program to call.
 * @param extra - Arguments to pass before the subcommand.
 * @param request - What to do.
 * @returns The number and URL, or the reason it did not work.
 */
async function openOne(
  repo: string,
  command: string,
  extra: readonly string[],
  request: HostRequest,
  allowed: (host: string, repo: string) => boolean,
  blockFor: (host: string) => ReturnType<typeof hostConfig>,
  actionDenied: (host: string, name: string) => boolean,
  actionRateLimited: (host: string) => boolean,
): Promise<HostResult> {
  if (request.kind === 'fork') {
    if (request.host !== undefined && !HOST.test(request.host)) {
      return { error: `not a host: ${JSON.stringify(request.host)}` }
    }
    const host = request.host ?? 'github.com'
    try {
      if (!allowed(host, request.repo)) {
        return { error: `repository ${request.repo} is not in the allowlist for ${host}` }
      }
    } catch (error) {
      return { error: (error as Error).message }
    }
    try {
      const { stdout, stderr } = await run(command, [...extra, 'repo', 'fork', request.repo], {
        cwd: repo,
        timeout: CREATE_TIMEOUT_MS,
        maxBuffer: 1 << 20,
        env: forkEnv(request.proxy, request.account, host, command, extra),
      })
      const match = /https:\/\/[^\s]+\/[^\s/]+\/[^\s/]+/.exec(stdout)
      if (match?.[0] !== undefined) {
        return { url: match[0] }
      }
      // With no TTY, gh prints the URL only for a fresh fork; an existing fork older than a minute
      // is `owner/name already exists` on stderr with empty stdout and exit 0.
      const existing = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+) already exists$/m.exec(stderr)
      if (existing?.[1] !== undefined) {
        return { url: `https://${host}/${existing[1]}` }
      }
      return {
        error: `no fork URL in the output: ${(stdout.trim() || stderr.trim()).slice(0, 300)}`,
      }
    } catch (error) {
      const failure = error as { stderr?: string; message?: string }
      const reason = (failure.stderr ?? failure.message ?? 'the command failed').trim()
      return { error: reason.slice(0, 300) || 'the command failed' }
    }
  }

  if (request.kind === 'push') {
    const resolved = await resolvePushTarget(request, { repo, command, extra, allowed, blockFor })
    if (resolved.error !== undefined || resolved.target === undefined) {
      return { error: resolved.error ?? 'could not resolve the push target' }
    }
    const { url, credentials, cleanEnv } = resolved.target
    const host = request.host ?? 'github.com'
    let scratch: string | undefined
    try {
      scratch = mkdtempSync(join(tmpdir(), 'gcb-push-'))
      let objectFormat = 'sha1'
      try {
        const { stdout } = await run('git', ['rev-parse', '--show-object-format'], {
          cwd: repo,
          timeout: CREATE_TIMEOUT_MS,
          maxBuffer: 1 << 20,
          env: withoutGitLocation(process.env),
        })
        const detected = stdout.trim()
        if (detected !== '') {
          objectFormat = detected
        }
      } catch {
        // Git before 2.29 cannot report or create a SHA-256 repository.
      }
      await run('git', ['init', '--bare', '--quiet', scratch], {
        timeout: CREATE_TIMEOUT_MS,
        maxBuffer: 1 << 20,
        env: { ...cleanEnv, GIT_DEFAULT_HASH: objectFormat },
      })
      const { stdout: objects } = await run('git', ['rev-parse', '--git-path', 'objects'], {
        cwd: repo,
        timeout: CREATE_TIMEOUT_MS,
        maxBuffer: 1 << 20,
        env: withoutGitLocation(process.env),
      })
      mkdirSync(join(scratch, 'objects', 'info'), { recursive: true })
      writeFileSync(
        join(scratch, 'objects', 'info', 'alternates'),
        `${resolve(repo, objects.trim())}\n`,
      )
      const { stdout, stderr } = await run(
        'git',
        [
          '--git-dir',
          scratch,
          ...credentials,
          'push',
          ...(request.forceWithLease === true
            ? [`--force-with-lease=refs/heads/${request.branch}:${request.expected}`]
            : []),
          ...(request.force === true ? ['--force'] : []),
          '--no-verify',
          url,
          `${request.commit}:refs/heads/${request.branch}`,
        ],
        { cwd: scratch, timeout: PUSH_TIMEOUT_MS, maxBuffer: 1 << 20, env: cleanEnv },
      )
      return { url: `https://${host}/${request.repo}/tree/${request.branch}`, stdout, stderr }
    } catch (error) {
      const failure = error as { stderr?: string; message?: string }
      const reason = (failure.stderr ?? failure.message ?? '').trim().slice(0, 300)
      return { error: reason || 'git push failed' }
    } finally {
      if (scratch !== undefined) {
        rmSync(scratch, { recursive: true, force: true })
      }
    }
  }

  if (request.kind === 'action') {
    const host = request.host ?? 'github.com'
    const actionRepo = request.repo
    let action: ReturnType<typeof getGhAction>
    try {
      action = getGhAction(request.action)
    } catch (error) {
      return { error: (error as Error).message }
    }
    const noRefreshToken = action.fixedArgs?.includes('--no-refresh') === true
    if (action.personOnly === true && request.account === undefined) {
      return { error: `action ${request.action} needs --as-user <login> on the host route` }
    }
    if (action.noRepo !== true && actionRepo === undefined) {
      return { error: `action ${request.action} needs a repository` }
    }
    const hostProblem = actionHostProblem(request.action, request.values, host)
    if (hostProblem !== undefined) {
      return { error: hostProblem }
    }
    try {
      if (actionDenied(host, request.action)) {
        return { error: `action ${request.action} is denied by the broker configuration` }
      }
    } catch (error) {
      return { error: (error as Error).message }
    }

    try {
      if (actionRateLimited(host)) {
        return { error: `too many actions for ${host}; try again shortly` }
      }
    } catch (error) {
      return { error: (error as Error).message }
    }

    if (request.values['jq'] !== undefined) {
      return {
        error:
          '--jq is unavailable through the host broker; drop it and filter the JSON locally ' +
          '(--json selects fields where supported)',
      }
    }

    const runAction = async (
      env: NodeJS.ProcessEnv,
      allowRelatedRepository?: (repository: string) => boolean,
    ): Promise<HostResult> => {
      const deadline = Date.now() + action.timeoutSeconds * 1_000
      const repoArg = actionRepo
      if (action.minimumGhVersion !== undefined) {
        const version = await checkGhVersion({
          action: action.name,
          minimum: action.minimumGhVersion,
          command,
          args: extra,
          cwd: repo,
          env,
          timeoutMs: Math.max(1, deadline - Date.now()),
        })
        if (version.problem !== undefined) {
          return { stdout: '', stderr: `${version.problem}\n`, code: 1 }
        }
      }
      if (action.target === 'issue') {
        try {
          buildGhArgv(request.action, request.values, repoArg)
        } catch (error) {
          return { error: (error as Error).message }
        }
        const number = Number(request.values['number'])
        if (!Number.isSafeInteger(number) || number <= 0) {
          return { error: `${String(number)} is not an issue number` }
        }
        const probe = await runBounded(
          command,
          [
            ...extra,
            'api',
            `repos/${repoArg ?? ''}/issues/${String(number)}`,
            '--jq',
            '.pull_request != null',
          ],
          {
            cwd: repo,
            env,
            timeoutMs: Math.max(1, deadline - Date.now()),
          },
        )
        if (probe.code !== 0) {
          // The diagnostic stays in the client result; the audit gets a fixed, output-free reason.
          return {
            error: probe.stderr.trim() || 'could not verify the issue target',
            auditReason: 'could not verify the issue target',
          }
        }
        if (probe.stdout.trim() === 'true') {
          return { error: `#${String(number)} is a pull request, not an issue` }
        }
      }
      const body = typeof request.values['body'] === 'string' ? request.values['body'] : undefined
      const invoke = async (bodyFile?: string): Promise<HostResult> => {
        const argv = buildGhArgv(request.action, request.values, repoArg, bodyFile)
        const bounded = await runBounded(command, [...extra, ...argv], {
          cwd: repo,
          env,
          timeoutMs: Math.max(1, deadline - Date.now()),
          writeCaveat: Object.values(action.permissions).some(permission => permission === 'write'),
          requireUtf8: action.requireUtf8 === true,
        })
        const withDiagnosis = (message: string): string => {
          const diagnosis = bounded.stderr
          if (diagnosis === '') {
            return message
          }
          const combine = (prefix: string): string =>
            prefix === '' || prefix.endsWith('\n') ? `${prefix}${message}` : `${prefix}\n${message}`
          const whole = combine(diagnosis)
          if (resultStreamJsonBytes(whole) <= MAX_STREAM_JSON_BYTES) {
            return whole
          }
          if (resultStreamJsonBytes(message) > MAX_STREAM_JSON_BYTES) {
            return message
          }
          // Keep the refusal visible: trim the diagnosis prefix until it and the refusal fit the
          // escaped envelope that writeResult would otherwise clamp.
          const points = Array.from(diagnosis)
          let low = 0
          let high = points.length
          let best = ''
          while (low <= high) {
            const middle = Math.floor((low + high) / 2)
            const prefix = points.slice(0, middle).join('')
            if (resultStreamJsonBytes(combine(prefix)) <= MAX_STREAM_JSON_BYTES) {
              best = prefix
              low = middle + 1
            } else {
              high = middle - 1
            }
          }
          return combine(best)
        }
        if (action.failOnTruncation === true && bounded.truncated === true) {
          return {
            stdout: '',
            stderr: withDiagnosis(
              `the ${action.name} output was truncated at the ${HOST_ACTION_OUTPUT_BYTES}-byte host stream limit; refusing to return a partial result\n`,
            ),
            code: 1,
          }
        }
        if (action.requireUtf8 === true && bounded.invalidUtf8 === true) {
          return {
            stdout: '',
            stderr: withDiagnosis(
              `the ${action.name} output is not valid UTF-8; refusing to return changed content\n`,
            ),
            code: 1,
          }
        }
        let result: HostResult = {
          stdout: bounded.stdout,
          stderr: bounded.stderr,
          code: bounded.code,
        }
        if (
          action.failOnTruncation === true &&
          (resultStreamJsonBytes(result.stdout ?? '') > MAX_STREAM_JSON_BYTES ||
            resultStreamJsonBytes(result.stderr ?? '') > MAX_STREAM_JSON_BYTES)
        ) {
          return {
            stdout: '',
            stderr: withDiagnosis(
              `the ${action.name} result would exceed the ${MAX_STREAM_JSON_BYTES}-byte escaped result-stream budget; refusing to return a partial result\n`,
            ),
            code: 1,
          }
        }
        if (result.code === 0 && action.transform !== undefined) {
          try {
            const shaped = shapeGhActionOutput(
              action.name,
              request.values,
              result.stdout ?? '',
              allowRelatedRepository,
            )
            if (resultStreamJsonBytes(shaped) > MAX_STREAM_JSON_BYTES) {
              return {
                stdout: '',
                stderr: `the shaped ${action.name} output exceeds the ${MAX_STREAM_JSON_BYTES}-byte escaped result-envelope budget\n`,
                code: 1,
              }
            }
            result = {
              ...result,
              stdout: shaped,
            }
          } catch (error) {
            return { stdout: '', stderr: `${(error as Error).message}\n`, code: 1 }
          }
        }
        return result
      }
      if (body === undefined) {
        return invoke()
      }
      if (action.api?.jsonBody === true) {
        return withBodyFile(apiBodyJson(body), invoke, 'body.json')
      }
      return withBodyFile(body, invoke)
    }

    let hostBlock: ReturnType<typeof blockFor>
    try {
      hostBlock = blockFor(host)
    } catch (error) {
      return { error: (error as Error).message }
    }
    if (hostBlock === null) {
      return { error: `no configuration for ${host}` }
    }
    const allowRelatedRepository = (repository: string): boolean =>
      (actionRepo !== undefined && repository.toLowerCase() === actionRepo.toLowerCase()) ||
      repoAllowed(hostBlock.allow, repository)
    if (action.noRepo === true) {
      try {
        return await runAction(
          forkEnv(request.proxy, request.account, host, command, extra, noRefreshToken),
          allowRelatedRepository,
        )
      } catch (error) {
        return { error: (error as Error).message }
      }
    }
    const targetRepo = actionRepo
    if (targetRepo === undefined) {
      return { error: `action ${request.action} needs a repository` }
    }
    let allowedByFork = false
    if (!repoAllowed(hostBlock.allow, targetRepo) && hostBlock.allowFork === true) {
      allowedByFork = await forkAllows(
        host,
        hostBlock.allow,
        targetRepo,
        request.proxy,
        command,
        extra,
        request.account,
        repo,
      )
    }
    if (!repoAllowed(hostBlock.allow, targetRepo) && !allowedByFork) {
      const allowedPublic = action.readOnly === true && hostBlock.allowPublicRead === true
      if (!allowedPublic) {
        return { error: `repository ${targetRepo} is not in the allowlist for ${host}` }
      }
      try {
        const apiBaseUrl = 'apiBaseUrl' in hostBlock ? hostBlock.apiBaseUrl : undefined
        const apiVersion = 'apiVersion' in hostBlock ? hostBlock.apiVersion : undefined
        if (!(await repoIsPublic(host, targetRepo, request.proxy, apiBaseUrl, apiVersion))) {
          return { error: `repository ${targetRepo} is not public` }
        }
      } catch (error) {
        return { error: (error as Error).message }
      }
      try {
        return await runAction(
          forkEnv(request.proxy, request.account, host, command, extra, noRefreshToken),
          allowRelatedRepository,
        )
      } catch (error) {
        return { error: (error as Error).message }
      }
    }

    return personRun(host, targetRepo, allowedByFork ? () => true : allowed, async host =>
      runAction(
        forkEnv(request.proxy, request.account, host, command, extra, noRefreshToken),
        allowRelatedRepository,
      ),
    )
  }

  if (request.kind === 'reply') {
    const host = request.host ?? 'github.com'
    return personRun(host, request.repo, allowed, async host => {
      const { stdout, stderr } = await run(
        command,
        [
          ...extra,
          'api',
          '--method',
          'POST',
          `/repos/${request.repo}/pulls/${request.number}/comments/${request.commentId}/replies`,
          '--raw-field',
          `body=${request.body}`,
        ],
        {
          cwd: repo,
          timeout: CREATE_TIMEOUT_MS,
          maxBuffer: 1 << 20,
          env: forkEnv(request.proxy, request.account, host, command, extra),
        },
      )
      let answer: unknown = null
      try {
        answer = JSON.parse(stdout)
      } catch {
        answer = null
      }
      const reply = (answer ?? {}) as { html_url?: unknown }
      if (typeof reply.html_url !== 'string' || reply.html_url === '') {
        return {
          error: `no reply URL in the output: ${(stdout.trim() || stderr.trim()).slice(0, 300)}`,
        }
      }
      return { number: request.number, url: reply.html_url }
    })
  }

  if (request.kind === 'edit') {
    try {
      if (actionDenied(request.host ?? 'github.com', 'pr:edit')) {
        return { error: 'action pr:edit is denied by the broker configuration' }
      }
    } catch (error) {
      return { error: (error as Error).message }
    }
    const host = request.host ?? 'github.com'
    return personRun(host, request.repo, allowed, async host => {
      const invoke = (bodyFile?: string) =>
        run(
          command,
          [
            ...extra,
            'pr',
            'edit',
            String(request.number),
            '--repo',
            request.repo,
            ...(request.title === undefined ? [] : [`--title=${request.title}`]),
            ...(bodyFile === undefined ? [] : ['--body-file', bodyFile]),
            ...(request.base === undefined ? [] : [`--base=${request.base}`]),
          ],
          {
            cwd: repo,
            timeout: CREATE_TIMEOUT_MS,
            maxBuffer: 1 << 20,
            env: forkEnv(request.proxy, request.account, host, command, extra),
          },
        ).then(({ stdout }) => pullRequestUrl(stdout) ?? { number: request.number })
      return request.body === undefined ? invoke() : withBodyFile(request.body, invoke)
    })
  }

  if (request.kind === 'review') {
    try {
      if (actionDenied(request.host ?? 'github.com', 'pr:review')) {
        return { error: 'action pr:review is denied by the broker configuration' }
      }
    } catch (error) {
      return { error: (error as Error).message }
    }
    const host = request.host ?? 'github.com'
    const flag =
      request.event === 'approve'
        ? '--approve'
        : request.event === 'request-changes'
          ? '--request-changes'
          : '--comment'
    return personRun(host, request.repo, allowed, async host => {
      const invoke = (bodyFile?: string) =>
        run(
          command,
          [
            ...extra,
            'pr',
            'review',
            String(request.number),
            '--repo',
            request.repo,
            flag,
            ...(bodyFile === undefined ? [] : ['--body-file', bodyFile]),
          ],
          {
            cwd: repo,
            timeout: CREATE_TIMEOUT_MS,
            maxBuffer: 1 << 20,
            env: forkEnv(request.proxy, request.account, host, command, extra),
          },
        ).then(({ stdout }) => {
          const match = /https:\/\/[^\s]+\/pull\/\d+(?:#pullrequestreview-\d+)?/.exec(stdout)
          return match?.[0] === undefined
            ? { number: request.number }
            : { number: request.number, url: match[0] }
        })
      return request.body.trim() === '' ? invoke() : withBodyFile(request.body, invoke)
    })
  }

  // An explicit repository is the allowlist's decision, not the checkout's: the request may name a
  // repository this machine has no checkout of. Without one, gh still resolves the checkout.
  const target = request.repo
  if (target !== undefined) {
    if (!REPOSITORY.test(target)) {
      return { error: `not a repository: ${JSON.stringify(target)}` }
    }
    try {
      if (!allowed('github.com', target)) {
        const block = blockFor('github.com')
        const allowedByFork =
          block?.allowFork === true &&
          (await forkAllows(
            'github.com',
            block.allow,
            target,
            request.proxy,
            command,
            extra,
            request.account,
            repo,
          ))
        if (!allowedByFork) {
          return { error: `repository ${target} is not in the allowlist for github.com` }
        }
      }
    } catch (error) {
      return { error: (error as Error).message }
    }
  }
  // The body goes to a private temp file: the program is given a path, never a string to interpret.
  try {
    return await withBodyFile(request.body, async bodyFile => {
      const { stdout, stderr } = await run(
        command,
        [
          ...extra,
          'pr',
          'create',
          // Without an explicit repository gh resolves the checkout it runs in; with one the allowlist
          // above is the boundary, and no checkout of the target is required.
          ...(request.draft === true ? ['--draft'] : []),
          ...(target === undefined ? [] : ['--repo', target]),
          '--base',
          request.base,
          '--head',
          request.head,
          `--title=${request.title}`,
          '--body-file',
          bodyFile,
        ],
        {
          cwd: repo,
          timeout: CREATE_TIMEOUT_MS,
          maxBuffer: 1 << 20,
          env:
            target === undefined
              ? hostEnv(request.proxy, request.account, command, 'github.com', extra)
              : forkEnv(request.proxy, request.account, 'github.com', command, extra),
        },
      )
      const found = pullRequestUrl(stdout)
      if (!found) {
        return {
          error: `no pull request URL in the output: ${(stdout.trim() || stderr.trim()).slice(0, 300)}`,
        }
      }
      return found
    })
  } catch (error) {
    const failure = error as { stderr?: string; message?: string }
    const reason = (failure.stderr ?? failure.message ?? 'the command failed').trim()
    return { error: reason.slice(0, 300) || 'the command failed' }
  }
}
