/**
 * The broker itself: a unix-socket server that turns a (host, repository) request into one
 * short-lived credential.
 *
 * Why a unix socket and not the LAN HTTP API the original design proposed: the container runs with
 * `http_proxy`/`https_proxy`/`all_proxy` pointing at another machine and with
 * `NODE_USE_ENV_PROXY=1`, so a plain-HTTP broker hop would route the shared key and the minted
 * token through that proxy, in cleartext. A socket on the filesystem is reachable only from this
 * host, ignores proxy environment variables entirely, and needs no TLS, nonce or replay window.
 *
 * Security properties enforced here:
 *
 * - Default deny: unknown host, missing path, unparsable path and unlisted repository are all
 *   refusals, each recorded in the audit log;
 * - The credential is scoped to exactly one repository and to narrowed permissions;
 * - A refusal never explains internals to the caller (details go to the host-side log);
 * - The socket path is created by this process and refuses to replace anything that is not already a
 *   socket, and refuses to follow a symlink.
 */
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'

import {
  actionHostProblem,
  buildGhArgv,
  PACKAGE_VERSION,
  getGhAction,
  MAX_BODY_CHARS,
  MAX_MESSAGE_BYTES,
  MAX_TITLE_CHARS,
  ProviderConfigError,
  ActionError,
  BRANCH,
  createLineReader,
  encodeMessage,
  parseMessage,
  socketPathRefusal,
  tokenFingerprint,
} from 'gcb-core'
import type { ActionValues, AuditSink, BrokerConfig, Provider, WireResponse } from 'gcb-core'

import { ForkInferenceCache, inferForkAction } from './fork-inference.ts'
import { forkUrlFromOutput } from './gh.ts'
import { parseProxy, withProxy, type ProxyChoice } from './http.ts'
import { hostConfig, normalizeRepoPath, repoAllowed, reviewApproveDenied } from './policy.ts'

/** Reported by the `ping` operation so the container side can prove what it reached. */
export const BROKER_VERSION = PACKAGE_VERSION

/** How long one socket connection may stay idle before it is dropped. */
// How long a connection may stay silent before it is dropped. It has to outlast the longest wait a client
// makes on it: `pr` waits PR_TIMEOUT_MS (60s) for an answer that arrives only when the handler finishes, and
// the handler is silent on the socket the whole time. At 30s the timer won every long action, and the client
// reported "unreachable" for a merge or a close that had already happened.
const REQUEST_TIMEOUT_MS = 120_000

/** Response codes returned to the helper. */
export const CODES = {
  BAD_REQUEST: 'bad-request',
  PROTOCOL_NOT_HTTPS: 'protocol-not-https',
  HOST_NOT_ALLOWED: 'host-not-allowed',
  PATH_REQUIRED: 'path-required',
  REPO_NOT_ALLOWED: 'repo-not-allowed',
  RATE_LIMITED: 'rate-limited',
  ACTION_DENIED: 'action-denied',
  PROVIDER_ERROR: 'provider-error',
} as const

/** Audit context shared by allow and deny records. */
interface DecisionContext {
  host: string | null
  repo: string | null
  session: string | null
  helper_pid: number | null
}

/** The mutable part of a running broker: reload swaps these together. */
export interface HandlerState {
  config: BrokerConfig
  providers: ReadonlyMap<string, Provider>
}

/** Options for {@link createRequestHandler}. */
export interface RequestHandlerOptions {
  readonly audit: AuditSink
  /** The live snapshot; startBroker uses this so reload can swap it atomically. */
  readonly state: HandlerState
  /** Host-side diagnostics sink; never seen by the caller. */
  readonly log?: (message: string) => void
}

/**
 * Make the socket path safe to bind.
 *
 * A stale socket left by a crashed broker is removed. Anything else at that path — a symlink, a
 * regular file, a directory — is refused rather than overwritten, because the path may sit in a
 * directory the agent container can write to. The containing directory is checked for the same
 * reason: a symlinked directory would let the container choose where the socket gets bound.
 *
 * @param socketPath - The configured socket path.
 * @throws {Error} When the path exists and is not a stale socket, or the directory is a symlink.
 */
export function prepareSocketPath(socketPath: string): void {
  // Before creating anything: a Windows-backed mount inside WSL is 9p/drvfs, which will not carry a
  // unix socket. Failing here names the reason; failing at bind time does not.
  const refusal = socketPathRefusal(socketPath)
  if (refusal !== null) {
    throw new Error(`refusing to bind at ${socketPath}: ${refusal}`)
  }
  const directory = path.dirname(socketPath)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  // Explicitly, not only in the mkdir call: on an ACL-based share (Synology's `synoacl`, which is
  // where this was measured) the mode given to a create call is advisory and the directory comes
  // out world-accessible. These permissions are the only thing stopping another local user from
  // connecting to the socket and asking the broker for credentials.
  fs.chmodSync(directory, 0o700)
  if (fs.lstatSync(directory).isSymbolicLink()) {
    throw new Error(`refusing to bind inside a symlinked directory: ${directory}`)
  }
  let stats: fs.Stats
  try {
    stats = fs.lstatSync(socketPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return
    }
    throw error
  }
  if (stats.isSymbolicLink()) {
    throw new Error(`refusing to use socket path that is a symlink: ${socketPath}`)
  }
  if (!stats.isSocket()) {
    throw new Error(
      `refusing to replace ${socketPath}: something that is not a socket is in the way. ` +
        'If it is a leftover — an interrupted start, or a stray redirect onto the path — remove it and start again.',
    )
  }
  fs.unlinkSync(socketPath)
}

/**
 * Build the request handler. Kept separate from the server so it can be unit-tested without a
 * socket.
 *
 * @param options - Handler options.
 * @returns The handler.
 */
export function createRequestHandler(
  options: RequestHandlerOptions,
): (message: Record<string, unknown>) => Promise<WireResponse> {
  const { audit, log = () => {} } = options
  const state = options.state
  const actionTimes = new Map<string, number[]>()
  const forkCache = new ForkInferenceCache()
  let forkCacheConfig: unknown
  let forkCacheProviders: unknown

  /** Consume one action slot for a host, or report that its rolling minute is full. */
  function actionRateLimited(host: string): boolean {
    const limit = state.config.actionRateLimit
    if (limit == null) {
      return false
    }
    const now = Date.now()
    const times = (actionTimes.get(host) ?? []).filter(time => now - time < 60_000)
    if (times.length >= limit) {
      actionTimes.set(host, times)
      return true
    }
    times.push(now)
    actionTimes.set(host, times)
    return false
  }

  /**
   * Record a refusal and produce the caller-visible response.
   *
   * @param context - Host/repo/session context.
   * @param code - The response code.
   * @param reason - The detailed reason; host-side log and audit only for provider errors.
   * @param message - What the caller is told.
   * @returns The refusal.
   */
  function deny(
    context: DecisionContext,
    code: string,
    reason: string,
    message: string,
    // Detail for this side only: a provider's response body, which the caller must never receive. It
    // reaches the audit record and the log line and nowhere else, because this function is what decides
    // what the caller is told — a property on an error cannot make that decision.
    hostDetail?: string,
    event: 'credential' | 'action' | 'pull-request' = 'credential',
  ): WireResponse {
    const detail = hostDetail == null || hostDetail === '' ? '' : ` | ${hostDetail}`
    audit.record({ event, decision: 'deny', ...context, code, reason: reason + detail })
    log(
      `deny ${code} host=${context.host ?? '-'} repo=${context.repo ?? '-'} reason=${reason}${detail}`,
    )
    return { ok: false, code, reason: message }
  }

  async function handleRequest(
    message: Record<string, unknown>,
    proxy: ProxyChoice,
  ): Promise<WireResponse> {
    // One request keeps the snapshot it started with, even if a reload lands mid-flight.
    const current = { config: state.config, providers: state.providers }
    if (forkCacheConfig !== current.config || forkCacheProviders !== current.providers) {
      forkCache.clear()
      forkCacheConfig = current.config
      forkCacheProviders = current.providers
    }
    const auditEvent = auditEventFor(message['op'])
    const context: DecisionContext = {
      host: typeof message['host'] === 'string' ? message['host'] : null,
      repo: null,
      session: typeof message['session'] === 'string' ? message['session'].slice(0, 128) : null,
      helper_pid:
        typeof message['pid'] === 'number' && Number.isInteger(message['pid'])
          ? message['pid']
          : null,
    }

    const denyPullRequest = (
      code: string,
      reason: string,
      message: string,
      hostDetail?: string,
    ): WireResponse => deny(context, code, reason, message, hostDetail, auditEvent)
    if (message['op'] === 'ping') {
      const configuredAudit = current.config.auditPath
      return {
        ok: true,
        version: BROKER_VERSION,
        hosts: [...current.providers.keys()],
        auditPath:
          configuredAudit === null || configuredAudit === ''
            ? configuredAudit
            : path.resolve(configuredAudit),
      }
    }
    if (
      message['op'] !== 'credential' &&
      message['op'] !== 'logs' &&
      message['op'] !== 'pull-request' &&
      message['op'] !== 'action'
    ) {
      return deny(
        context,
        CODES.BAD_REQUEST,
        `unknown op ${JSON.stringify(message['op'])}`,
        'unsupported operation',
      )
    }

    // Host first: a deny is audited against a host, and an unknown host is its own refusal, so
    // the host is resolved before the protocol or repository is judged.
    const block = hostConfig(current.config, message['host'])
    if (!block) {
      return deny(
        context,
        CODES.HOST_NOT_ALLOWED,
        'no configuration for this host',
        'host is not configured',
        undefined,
        auditEvent,
      )
    }
    context.host = block.host

    const protocol = message['protocol']
    if (message['op'] === 'credential' && protocol !== 'https') {
      return deny(
        context,
        CODES.PROTOCOL_NOT_HTTPS,
        `protocol=${JSON.stringify(protocol)}`,
        'only https is served (a plaintext request would expose the credential on the wire)',
      )
    }

    const requestedAction =
      message['op'] === 'action' && typeof message['ghAction'] === 'string'
        ? message['ghAction']
        : undefined
    let requestedSpec: ReturnType<typeof getGhAction> | undefined
    if (requestedAction != null) {
      try {
        requestedSpec = getGhAction(requestedAction)
      } catch {
        // The action branch reports the bad action name; this is only the allowlist test.
      }
    }
    const repoLessAction = requestedSpec?.noRepo === true
    const repoOptionalAction = requestedSpec?.repoOptional === true
    const repoAbsentAllowed = repoLessAction || repoOptionalAction
    const rawPath = message['path']
    const explicitPath = Object.prototype.hasOwnProperty.call(message, 'path')
    const repo = repoLessAction ? undefined : (normalizeRepoPath(rawPath) ?? undefined)
    const badExplicitPath = !repoLessAction && explicitPath && repo == null
    if (!repo && (badExplicitPath || !repoAbsentAllowed)) {
      const reason = badExplicitPath
        ? `unparsable path ${JSON.stringify(rawPath)}`
        : 'no path sent: git omits it unless credential.useHttpPath is enabled'
      return deny(
        context,
        CODES.PATH_REQUIRED,
        reason,
        'the request carries no usable repository path, so a single-repository credential cannot be issued; enable `git config --global credential.useHttpPath true`',
        undefined,
        auditEvent,
      )
    }
    if (repo != null) {
      context.repo = repo.full
    }
    const repoRef = repo ?? { owner: '', repo: '', full: '' }

    const provider = current.providers.get(block.host)
    if (!provider) {
      return deny(
        context,
        CODES.PROVIDER_ERROR,
        'no provider instance for this host',
        'provider unavailable',
        undefined,
        auditEvent,
      )
    }

    const allowedRepo = repo != null && repoAllowed(block.allow, repo.full)
    let forkPush = false
    let publicAction = false
    if (
      repo != null &&
      message['op'] === 'action' &&
      block.allowPublicRead === true &&
      typeof message['ghAction'] === 'string'
    ) {
      try {
        publicAction = getGhAction(message['ghAction']).readOnly === true
      } catch {
        // The action branch reports the bad action name; this is only the allowlist test.
      }
    }
    let publicChecked = false
    let publicCheckRepo: boolean | undefined
    let publicCheckError: unknown
    if (
      repo != null &&
      !allowedRepo &&
      !repoLessAction &&
      publicAction &&
      message['identity'] !== 'user' &&
      provider.isPublicRepository != null
    ) {
      publicChecked = true
      try {
        publicCheckRepo = await provider.isPublicRepository(repo.owner, repo.repo)
      } catch (error) {
        publicCheckError = error
      }
    }
    let forkAction = false
    let forkCheckError: ProviderConfigError | undefined
    if (
      repo != null &&
      !allowedRepo &&
      message['op'] === 'action' &&
      requestedSpec?.repoOptional !== true &&
      requestedSpec?.allowFork !== false &&
      block.allowFork === true &&
      provider.isForkOf != null &&
      publicCheckRepo === undefined
    ) {
      const cacheKey = `${block.host}\u0000${repo.full}`
      const cacheMatches =
        forkCacheConfig === current.config && forkCacheProviders === current.providers
      let inference = cacheMatches ? forkCache.get(cacheKey) : undefined
      if (inference == null) {
        inference = await inferForkAction(provider, block.allow, repo.full)
        if (
          cacheMatches &&
          forkCacheConfig === current.config &&
          forkCacheProviders === current.providers
        ) {
          forkCache.set(cacheKey, inference)
        }
      }
      forkAction = inference.fork
      forkCheckError = inference.error
    }
    if (forkCheckError != null && !forkAction && !publicAction) {
      return deny(
        context,
        CODES.PROVIDER_ERROR,
        forkCheckError.message,
        forkCheckError.message,
        undefined,
        auditEvent,
      )
    }
    if (
      !allowedRepo &&
      !publicAction &&
      !forkAction &&
      !repoLessAction &&
      !(repoOptionalAction && repo == null)
    ) {
      if (
        message['op'] === 'credential' &&
        block.allowForkPush === true &&
        provider.isForkOf != null
      ) {
        let fork = false
        let forkCredentialError: unknown
        try {
          fork = await provider.isForkOf(repoRef.owner, repoRef.repo, block.allow)
        } catch (error) {
          forkCredentialError = error
        }
        if (forkCredentialError instanceof ProviderConfigError) {
          return deny(
            context,
            CODES.PROVIDER_ERROR,
            forkCredentialError.message,
            forkCredentialError.message,
            undefined,
            auditEvent,
          )
        }
        if (!fork) {
          return deny(
            context,
            CODES.REPO_NOT_ALLOWED,
            'fork is not a fork of an allowlisted repository',
            'repository is not allowlisted',
            undefined,
            auditEvent,
          )
        }
        forkPush = true
      } else {
        return deny(
          context,
          CODES.REPO_NOT_ALLOWED,
          'repository not in allowlist',
          'repository is not allowlisted',
          undefined,
          auditEvent,
        )
      }
    }

    if (message['op'] === 'action') {
      const ghAction = message['ghAction']
      const values = message['values']
      const identity = message['identity']
      if (identity !== undefined && identity !== 'app' && identity !== 'user') {
        return deny(
          context,
          CODES.BAD_REQUEST,
          'bad action identity',
          'the request names no usable identity',
          undefined,
          'action',
        )
      }
      const denyAction = (
        code: string,
        reason: string,
        message: string,
        hostDetail?: string,
      ): WireResponse => deny(context, code, reason, message, hostDetail, 'action')
      if (
        typeof ghAction !== 'string' ||
        values === null ||
        typeof values !== 'object' ||
        Array.isArray(values)
      ) {
        return denyAction(
          CODES.BAD_REQUEST,
          'bad action request',
          'the request carries no usable action',
        )
      }
      const actionValues = values as ActionValues
      let spec: ReturnType<typeof getGhAction>
      try {
        spec = getGhAction(ghAction)
        const hostProblem = actionHostProblem(ghAction, actionValues, block.host)
        if (hostProblem != null) {
          return denyAction(CODES.BAD_REQUEST, hostProblem, hostProblem)
        }
        buildGhArgv(ghAction, actionValues, repo?.full)
      } catch (error) {
        if (error instanceof ActionError) {
          return denyAction(CODES.BAD_REQUEST, error.message, error.message)
        }
        throw error
      }
      if (
        current.config.actions?.[ghAction]?.deny === true ||
        block.actions?.[ghAction]?.deny === true
      ) {
        return denyAction(
          CODES.ACTION_DENIED,
          'action denied by configuration',
          'this action is denied by the broker configuration',
        )
      }
      if (
        ghAction === 'pr:review' &&
        actionValues.approve === true &&
        repo != null &&
        reviewApproveDenied(current.config, block.host, repo.full)
      ) {
        return denyAction(
          CODES.ACTION_DENIED,
          'approve denied by configuration',
          'approving this repository is denied by the broker configuration',
        )
      }
      if (identity === 'user' && spec.appUser !== true) {
        return denyAction(
          CODES.BAD_REQUEST,
          'action does not support the user identity',
          'that action cannot run as a person',
        )
      }
      if (spec.personOnly === true && identity !== 'user') {
        return denyAction(
          CODES.BAD_REQUEST,
          `${ghAction} requires the user identity`,
          'that action requires --as-user',
        )
      }
      if (typeof provider.runAction !== 'function') {
        return denyAction(
          CODES.PROVIDER_ERROR,
          `provider ${provider.name} cannot run actions`,
          "this host's provider cannot run GitHub actions",
        )
      }
      let publicRead = false
      if (repo == null && repoOptionalAction) {
        if (requestedSpec?.readOnly !== true) {
          return denyAction(
            CODES.BAD_REQUEST,
            'repository-optional actions must be read-only',
            `action ${ghAction} needs a repository`,
          )
        }
        if (block.allowPublicRead !== true) {
          return denyAction(
            CODES.REPO_NOT_ALLOWED,
            'global public search requires allowPublicRead',
            `a global ${ghAction} search requires allowPublicRead: true for ${block.host}`,
          )
        }
        publicRead = true
      }
      if (repo != null && !repoLessAction && !allowedRepo && !forkAction) {
        if (provider.isPublicRepository == null) {
          return denyAction(
            CODES.REPO_NOT_ALLOWED,
            'provider cannot verify public repositories',
            'repository is not allowlisted',
          )
        }
        let publicRepo = false
        let publicError: unknown
        if (publicChecked) {
          publicRepo = publicCheckRepo === true
          publicError = publicCheckRepo === undefined ? publicCheckError : undefined
        } else {
          try {
            publicRepo = await provider.isPublicRepository(repo.owner, repo.repo)
          } catch (error) {
            publicError = error
          }
        }
        if (publicError instanceof ProviderConfigError) {
          return denyAction(CODES.PROVIDER_ERROR, publicError.message, publicError.message)
        }
        if (!publicRepo) {
          if (forkCheckError != null) {
            return denyAction(CODES.PROVIDER_ERROR, forkCheckError.message, forkCheckError.message)
          }
          return denyAction(
            CODES.REPO_NOT_ALLOWED,
            'repository is not public',
            'repository is not allowlisted',
          )
        }
        publicRead = true
      }
      if (publicRead && identity === 'user') {
        return denyAction(
          CODES.BAD_REQUEST,
          'public reads outside the allowlist cannot use --as-user',
          'public reads outside the allowlist use the public OAuth token or app metadata, not --as-user',
        )
      }
      if (actionRateLimited(block.host)) {
        return denyAction(
          CODES.RATE_LIMITED,
          'action rate limit exceeded',
          'too many actions for this host; try again shortly',
        )
      }
      const startedAt = Date.now()
      try {
        const result = await provider.runAction({
          host: block.host,
          owner: repo?.owner ?? '',
          repo: repo?.repo ?? '',
          full: repo?.full ?? '',
          action: ghAction,
          values: actionValues,
          ...(identity == null ? {} : { identity: identity as 'app' | 'user' }),
          ...(publicRead ? { publicRead: true } : {}),
          proxy,
        })
        if (result.error != null) {
          const refusal = denyAction(
            CODES.PROVIDER_ERROR,
            result.error,
            'the host could not start gh',
          )
          return result.warning == null ? refusal : { ...refusal, warning: result.warning }
        }
        const forkUrl =
          ghAction === 'repo:fork' && result.code === 0
            ? forkUrlFromOutput(result.stdout)
            : undefined
        audit.record({
          event: 'action',
          decision: 'allow',
          ...context,
          action: ghAction,
          command: spec.command.join(' '),
          permissions: spec.permissions,
          identity: identity ?? 'app',
          public_read: publicRead,
          fork_action: forkAction,
          duration_ms: Date.now() - startedAt,
          token_fingerprint: result.tokenFingerprint,
          exit_code: result.code,
          truncated: result.truncated === true,
          timed_out: result.timedOut === true,
          bytes: Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr),
          ...(forkUrl == null ? {} : { fork_url: forkUrl }),
        })
        return {
          ok: true,
          stdout: result.stdout,
          stderr: result.stderr,
          exitCode: result.code,
          truncated: result.truncated,
          timedOut: result.timedOut,
          ...(result.warning == null ? {} : { warning: result.warning }),
        }
      } catch (error) {
        const reason = String((error as Error).message ?? error).slice(0, 300)
        const hostDetail = (error as { hostDetail?: string }).hostDetail
        const callerMessage =
          error instanceof ProviderConfigError
            ? reason
            : 'the broker could not run that action; see the broker log'
        return denyAction(CODES.PROVIDER_ERROR, reason, callerMessage, hostDetail)
      }
    }

    if (message['op'] === 'logs') {
      const jobId = message['jobId']
      if (typeof jobId !== 'number' || !Number.isInteger(jobId) || jobId <= 0) {
        return deny(
          context,
          CODES.BAD_REQUEST,
          `bad jobId ${JSON.stringify(jobId)}`,
          'the request carries no usable workflow job id',
        )
      }
      if (typeof provider.getJobLog !== 'function') {
        return deny(
          context,
          CODES.PROVIDER_ERROR,
          `provider ${provider.name} cannot read logs`,
          "this host's provider cannot read workflow logs",
        )
      }
      try {
        const jobLog = await provider.getJobLog({
          host: block.host,
          owner: repoRef.owner,
          repo: repoRef.repo,
          jobId,
          proxy,
        })
        audit.record({
          event: 'logs',
          decision: 'allow',
          ...context,
          job_id: jobId,
          bytes: Buffer.byteLength(jobLog.text, 'utf8'),
          truncated: jobLog.truncated === true,
        })
        return { ok: true, log: jobLog.text, truncated: jobLog.truncated === true }
      } catch (error) {
        // Same rule as a credential: a provider response can embed anything, so only our own
        // configuration errors are shown to the caller.
        const reason = String((error as Error).message ?? error).slice(0, 300)
        const hostDetail = (error as { hostDetail?: string }).hostDetail
        const callerMessage =
          error instanceof ProviderConfigError
            ? reason
            : 'the broker could not read that log; see the broker log'
        return deny(context, CODES.PROVIDER_ERROR, reason, callerMessage, hostDetail)
      }
    }

    if (message['op'] === 'pull-request') {
      const action = message['action'] ?? 'open'
      if (
        action !== 'open' &&
        action !== 'status' &&
        action !== 'comment' &&
        action !== 'threads' &&
        action !== 'reply' &&
        action !== 'edit' &&
        action !== 'resolve'
      ) {
        return denyPullRequest(
          CODES.BAD_REQUEST,
          `bad action ${JSON.stringify(action)}`,
          'unknown pull request action',
        )
      }
      const number = message['number']
      const commentId = message['commentId']
      const threadId = message['threadId']
      const head = message['head']
      const base = message['base']
      const identity = message['identity']
      if (identity !== undefined && identity !== 'app' && identity !== 'user') {
        return denyPullRequest(
          CODES.BAD_REQUEST,
          `bad identity ${JSON.stringify(identity)}`,
          'the identity must be app or user',
        )
      }
      const title = message['title']
      const body = message['body']
      const filePath = message['filePath']
      const line = message['line']
      const side = message['side'] ?? 'right'
      const branch = BRANCH
      const usable = (value: unknown): value is string =>
        typeof value === 'string' && branch.test(value) && !value.includes('..')

      if (action === 'open' && !usable(head)) {
        return denyPullRequest(
          CODES.BAD_REQUEST,
          `bad head ${JSON.stringify(head)}`,
          'the head branch name is not usable',
        )
      }
      if (action === 'open' && base !== undefined && !usable(base)) {
        return denyPullRequest(
          CODES.BAD_REQUEST,
          `bad base ${JSON.stringify(base)}`,
          'the base branch name is not usable',
        )
      }
      if (
        action === 'open' &&
        (typeof title !== 'string' || title.trim() === '' || title.length > MAX_TITLE_CHARS)
      ) {
        return denyPullRequest(
          CODES.BAD_REQUEST,
          'bad title',
          `a pull request needs a title of at most ${MAX_TITLE_CHARS} characters`,
        )
      }
      if (body !== undefined && (typeof body !== 'string' || body.length > MAX_BODY_CHARS)) {
        return denyPullRequest(
          CODES.BAD_REQUEST,
          'bad body',
          `the body must be text of at most ${MAX_BODY_CHARS} characters`,
        )
      }

      // An anchored comment: both halves or neither, only on a comment, and never outside the repository.
      const anchored = filePath !== undefined || line !== undefined
      if (anchored && action !== 'comment') {
        return denyPullRequest(
          CODES.BAD_REQUEST,
          `anchor fields with ${action}`,
          'only a comment can be anchored to a file and a line',
        )
      }
      if (anchored && (filePath === undefined || line === undefined)) {
        return denyPullRequest(
          CODES.BAD_REQUEST,
          'half an anchor',
          'an anchored comment needs a file and a line, or neither',
        )
      }
      if (filePath !== undefined) {
        if (
          typeof filePath !== 'string' ||
          filePath === '' ||
          filePath.startsWith('/') ||
          filePath.length > 1024 ||
          filePath.split('/').includes('..')
        ) {
          return denyPullRequest(
            CODES.BAD_REQUEST,
            `bad file path ${JSON.stringify(filePath)}`,
            'the file path is not usable',
          )
        }
      }
      if (line !== undefined && (!Number.isInteger(line) || Number(line) <= 0)) {
        return denyPullRequest(
          CODES.BAD_REQUEST,
          `bad line ${JSON.stringify(line)}`,
          'the line has to be a positive number',
        )
      }
      if (side !== 'left' && side !== 'right') {
        return denyPullRequest(
          CODES.BAD_REQUEST,
          `bad side ${JSON.stringify(side)}`,
          'the side has to be left or right',
        )
      }
      if (
        (action === 'comment' || action === 'reply' || action === 'edit') &&
        (typeof body !== 'string' || body.trim() === '')
      ) {
        return denyPullRequest(CODES.BAD_REQUEST, 'empty comment', 'a comment has to say something')
      }
      if (
        (action === 'reply' || action === 'edit') &&
        (typeof commentId !== 'number' || !Number.isInteger(commentId) || commentId <= 0)
      ) {
        return denyPullRequest(
          CODES.BAD_REQUEST,
          'bad commentId',
          action === 'reply'
            ? 'a reply needs the id of the comment it answers'
            : 'an edit needs the id of the review comment it changes',
        )
      }
      if (action === 'resolve' && (typeof threadId !== 'string' || threadId === '')) {
        return denyPullRequest(
          CODES.BAD_REQUEST,
          'bad threadId',
          'resolving needs the id of the thread, which gcb gh pr threads prints',
        )
      }
      if (
        action !== 'open' &&
        action !== 'resolve' &&
        action !== 'edit' &&
        (typeof number !== 'number' || !Number.isInteger(number) || number <= 0)
      ) {
        return denyPullRequest(
          CODES.BAD_REQUEST,
          `bad number ${JSON.stringify(number)}`,
          'this action needs a pull request number',
        )
      }
      if (typeof provider.pullRequest !== 'function') {
        return denyPullRequest(
          CODES.PROVIDER_ERROR,
          `provider ${provider.name} cannot manage pull requests`,
          "this host's provider cannot manage pull requests",
        )
      }
      try {
        const result = await provider.pullRequest({
          host: block.host,
          owner: repoRef.owner,
          repo: repoRef.repo,
          action,
          ...(identity === 'app' || identity === 'user' ? { identity } : {}),
          proxy,
          ...(typeof number === 'number' ? { number } : {}),
          ...(typeof commentId === 'number' ? { commentId } : {}),
          ...(typeof threadId === 'string' ? { threadId } : {}),
          ...(typeof filePath === 'string' ? { filePath } : {}),
          ...(typeof line === 'number' ? { line } : {}),
          ...(typeof filePath === 'string' && typeof line === 'number' ? { side } : {}),
          ...(typeof head === 'string' ? { head } : {}),
          ...(typeof base === 'string' ? { base } : {}),
          ...(typeof title === 'string' ? { title } : {}),
          ...(typeof body === 'string' ? { body } : {}),
          draft: message['draft'] === true,
        })
        audit.record({
          event: 'pull-request',
          decision: 'allow',
          ...context,
          action,
          ...(identity === 'app' || identity === 'user' ? { identity } : {}),
          ...(typeof number === 'number' ? { number } : {}),
          // The comment an edit changes is the one thing the entry would otherwise not say, and the
          // number alone does not name it. Recorded for a reply too, which also carries an id.
          ...(typeof commentId === 'number' ? { comment_id: commentId } : {}),
          ...(typeof head === 'string' ? { head } : {}),
          ...(typeof base === 'string' ? { base } : {}),
          pr_number: result.number,
          pr_url: result.url,
        })
        return {
          ok: true,
          prNumber: result.number,
          prUrl: result.url,
          prState: result.state,
          prStatus: result.status,
        }
      } catch (error) {
        const reason = String((error as Error).message ?? error).slice(0, 300)
        const hostDetail = (error as { hostDetail?: string }).hostDetail
        const callerMessage =
          error instanceof ProviderConfigError
            ? reason
            : 'the broker could not manage that pull request; see the broker log'
        return denyPullRequest(CODES.PROVIDER_ERROR, reason, callerMessage, hostDetail)
      }
    }

    try {
      const credential = await provider.getCredential({
        host: block.host,
        owner: repoRef.owner,
        repo: repoRef.repo,
        full: repoRef.full,
        proxy,
      })
      audit.record({
        event: 'credential',
        decision: 'allow',
        ...context,
        provider: provider.name,
        token_fingerprint: tokenFingerprint(credential.password),
        expires_at: new Date(credential.expiresAt).toISOString(),
        cached: credential.cached === true,
        fork_push: forkPush,
      })
      return {
        ok: true,
        username: credential.username,
        password: credential.password,
        expires_at: new Date(credential.expiresAt).toISOString(),
      }
    } catch (error) {
      // The caller normally gets a generic message, because provider errors can embed API
      // responses. A ProviderConfigError is ours — a permission name and the configuration — and
      // passing it on is the difference between "see the broker log" and knowing what is missing.
      const reason = String((error as Error).message ?? error).slice(0, 300)
      const hostDetail = (error as { hostDetail?: string }).hostDetail
      const message =
        error instanceof ProviderConfigError
          ? reason
          : 'the broker could not mint a credential; see the broker log'
      return deny(context, CODES.PROVIDER_ERROR, reason, message, hostDetail)
    }
  }

  return async function handle(message: Record<string, unknown>): Promise<WireResponse> {
    const proxy = parseProxy(message['proxy'])
    if (proxy === false) {
      return deny(
        { host: null, repo: null, session: null, helper_pid: null },
        CODES.BAD_REQUEST,
        'invalid proxy',
        'invalid proxy',
        undefined,
        auditEventFor(message['op']),
      )
    }
    return withProxy(proxy, () => handleRequest(message, proxy))
  }
}

function auditEventFor(op: unknown): 'action' | 'pull-request' | 'credential' {
  return op === 'action' ? 'action' : op === 'pull-request' ? 'pull-request' : 'credential'
}

/** Options for {@link startBroker}. */
export interface StartBrokerOptions {
  readonly config: BrokerConfig
  readonly audit: AuditSink
  readonly providers: ReadonlyMap<string, Provider>
  readonly log?: (message: string) => void
}

/** A running broker. */
export interface RunningBroker {
  readonly socketPath: string
  /** Swap the configuration and providers; the socket path is immutable for one process. */
  reload(config: BrokerConfig, providers: ReadonlyMap<string, Provider>): void
  close(): Promise<void>
}

/**
 * Start the broker.
 *
 * @param options - Server options.
 * @returns The running broker.
 */
export async function startBroker(options: StartBrokerOptions): Promise<RunningBroker> {
  const { config, audit, providers, log = () => {} } = options
  prepareSocketPath(config.socketPath)
  const state: HandlerState = { config, providers }
  const handle = createRequestHandler({ audit, log, state })
  const reload = (nextConfig: BrokerConfig, nextProviders: ReadonlyMap<string, Provider>): void => {
    state.config = nextConfig
    state.providers = nextProviders
  }

  const server = net.createServer({ allowHalfOpen: false }, socket => {
    socket.setTimeout(REQUEST_TIMEOUT_MS)
    const reader = createLineReader({
      onLine: line => {
        const message = parseMessage(line)
        if (message?.['op'] === 'action' && typeof message['ghAction'] === 'string') {
          try {
            socket.setTimeout(getGhAction(message['ghAction']).timeoutSeconds * 1000 + 30_000)
          } catch {
            // The action branch returns the named refusal.
          }
        }
        const respond = (response: WireResponse): void => {
          if (!socket.destroyed) {
            socket.write(encodeMessage(response))
          }
        }
        if (!message) {
          respond({ ok: false, code: CODES.BAD_REQUEST, reason: 'malformed request' })
          return
        }
        handle(message).then(respond, (error: unknown) => {
          respond({ ok: false, code: CODES.PROVIDER_ERROR, reason: 'internal broker error' })
          log(`internal error: ${String((error as Error).message ?? error)}`)
        })
      },
      onOverflow: () => {
        log(`request exceeded ${MAX_MESSAGE_BYTES} bytes`)
        if (!socket.writableEnded && !socket.destroyed) {
          socket.end(
            encodeMessage({
              ok: false,
              code: CODES.BAD_REQUEST,
              reason: `request exceeds ${MAX_MESSAGE_BYTES} bytes`,
            }),
          )
        }
      },
    })
    socket.on('data', reader)
    socket.on('timeout', () => socket.destroy())
    socket.on('error', () => {})
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error)
    server.once('error', onError)
    server.listen(config.socketPath, () => {
      server.off('error', onError)
      resolve()
    })
  })

  if (config.socketMode) {
    fs.chmodSync(config.socketPath, config.socketMode)
  }
  log(`listening on ${config.socketPath} (mode ${config.socketMode.toString(8)})`)

  return {
    socketPath: config.socketPath,
    reload,
    async close(): Promise<void> {
      await new Promise<void>(resolve => server.close(() => resolve()))
      try {
        fs.unlinkSync(config.socketPath)
      } catch {
        // Already gone: fine.
      }
    },
  }
}
