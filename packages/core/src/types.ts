/**
 * Shared types for the broker, the helper and their tests.
 *
 * Everything here is a compile-time-only construct (`interface`/`type`), which keeps the sources
 * erasable: Node can run the `.ts` files directly by stripping the annotations, and `tsc` produces
 * the shipped JavaScript without any runtime helper.
 */

import type { ActionValues } from './actions.ts'

/** A repository reference, normalized out of git's `path=` field. */
export interface RepoRef {
  readonly owner: string
  readonly repo: string
  /** The normalized `owner/repo` form used for allowlist matching and audit records. */
  readonly full: string
}

/** What the broker asks a provider to run. */
export interface ActionRequest {
  readonly host: string
  readonly owner: string
  readonly repo: string
  /** The normalized owner/repo form. */
  readonly full: string
  readonly action: string
  readonly values: ActionValues
  /** Who acts for an action that supports a person: `user` uses the authorized token. */
  readonly identity?: 'app' | 'user'
  /** Per-command proxy override: absent = host env, null = direct, string = proxy URL. */
  readonly proxy?: string | null
  /** Run through the public-read path after the repository was verified public. */
  readonly publicRead?: boolean
}

/** The bounded result of one action. */
export interface ActionRunResult {
  readonly stdout: string
  readonly stderr: string
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly truncated: boolean
  readonly timedOut: boolean
  readonly error?: string
  /** SHA-256 prefix of the action token, for the audit record only. */
  readonly tokenFingerprint?: string
  /** Set when the token could not be revoked and so expires on its own. */
  readonly warning?: string
}

/** One credential, as handed to git by the helper. */
export interface Credential {
  readonly username: string
  readonly password: string
  /** Epoch milliseconds after which this credential must not be reused. */
  readonly expiresAt: number
  /** Whether the broker answered from its cache instead of minting. */
  readonly cached?: boolean
}

/** What a provider is asked to produce a credential for. */
export interface CredentialRequest {
  /** Per-command proxy override: absent = host env, null = direct, string = proxy URL. */
  readonly proxy?: string | null
  /** The configured host key, not the raw value the client sent. */
  readonly host: string
  readonly owner: string
  readonly repo: string
  readonly full: string
}

/** A credential source for exactly one host. */
export interface Provider {
  /**
   * Run one catalogued `gh` action as the provider's identity.
   *
   * The broker has already validated the action name, repository and values; this method owns the
   * token and the host process.
   */
  runAction?(request: ActionRequest): Promise<ActionRunResult>
  /** Whether an unauthenticated request sees this repository as public. */
  isPublicRepository?(owner: string, repo: string): Promise<boolean>
  /**
   * Whether this repository is a fork of one of the allowed repositories.
   *
   * A caller may pass a signal to abandon the check; the broker's fork inference aborts the rest
   * once one entry matches or its overall budget expires.
   */
  isForkOf?(
    owner: string,
    repo: string,
    bases: readonly string[],
    options?: { readonly signal?: AbortSignal },
  ): Promise<boolean>
  readonly name: string
  getCredential(request: CredentialRequest): Promise<Credential>
  /**
   * Read one workflow job's log, when this provider can.
   *
   * Optional, and separate from {@link Provider.getCredential} on purpose: reading a log is not
   * minting a credential. The broker refuses the operation when a provider does not implement it.
   */
  getJobLog?(request: JobLogRequest): Promise<JobLog>
  /**
   * Open one pull request, when this provider can.
   *
   * Separate from {@link Provider.getCredential} for the same reason as {@link Provider.getJobLog}:
   * the token this mints asks for what a pull request needs, and nothing that a push needs.
   */
  pullRequest?(request: PullRequestRequest): Promise<PullRequest>
}

/** What a provider is asked to read a log for. */
export interface JobLogRequest {
  readonly host: string
  readonly owner: string
  readonly repo: string
  /** The workflow job id, which is also the check run id. */
  readonly jobId: number
  /** Per-command proxy override: absent = host env, null = direct, string = proxy URL. */
  readonly proxy?: string | null
}

/** What can be done to a pull request. */
export type PullRequestAction =
  | 'open'
  | 'status'
  | 'comment'
  | 'threads'
  | 'reply'
  | 'edit'
  | 'resolve'

/** What a provider is asked to do to a pull request. */
export interface PullRequestRequest {
  /** Who acts: `app` = installation token, `user` = the authorized person or per-owner token. */
  readonly identity?: 'app' | 'user'
  readonly host: string
  readonly owner: string
  readonly repo: string
  readonly action: PullRequestAction
  /** Per-command proxy override: absent = host env, null = direct, string = proxy URL. */
  readonly proxy?: string | null
  /** The pull request number. Not needed to open one, to resolve a thread, or to edit a comment. */
  readonly number?: number
  /** The review comment being answered or changed, for `action: "reply"` or `"edit"`. */
  readonly commentId?: number
  /** The review thread being resolved, for `action: "resolve"`. */
  readonly threadId?: string
  /** The branch holding the change, when opening. */
  readonly head?: string
  /** The branch it merges into. */
  readonly base?: string
  readonly title?: string
  readonly body?: string
  /** The file a review comment is anchored to, repository-relative, without a leading slash. */
  readonly filePath?: string
  /** The line in that file: in the new file for `side: "right"`, in the old one for `"left"`. */
  readonly line?: number
  /** Which side of the diff the line counts on. The new file, unless told otherwise. */
  readonly side?: 'left' | 'right'
  readonly draft?: boolean
}

/** One pull request, as GitHub describes it after an action. */
export interface PullRequest {
  readonly number: number
  readonly url: string
  /** `open` or `closed`, when GitHub said. */
  readonly state?: string
  /** Whether the action merged it. */
  readonly merged?: boolean
  /** A short report, when the action was to look. */
  readonly status?: string
}

/** One job log, as returned to the caller. */
export interface JobLog {
  readonly text: string
  /** Whether the provider cut the log short, which it says in the text too. */
  readonly truncated: boolean
}

/** Fields every host block shares. */
export interface BaseHostConfig {
  /** Default-deny allowlist of `owner/repo` entries; a whole segment may be a wildcard. */
  readonly allow: readonly string[]
  /** Allow explicit read-only actions on a verified public repository without an allowlist entry. */
  readonly allowPublicRead?: boolean
  /** Allow git credentials for a fork whose source is an allowlisted repository. */
  readonly allowForkPush?: boolean
  /** Allow actions on a repository whose fork is allowlisted, after verifying the fork relationship. */
  readonly allowFork?: boolean
  /** SSH host aliases keyed by gh account, e.g. `{ 'example-user': 'github-example-user' }`. */
  readonly sshAccounts?: Readonly<Record<string, string>>
  /** Per-host action policy; a global deny still wins. */
  readonly actions?: Readonly<Record<string, ActionPolicy>>
}

/** Host block backed by one fixed username/password pair. */
export interface StaticHostConfig extends BaseHostConfig {
  readonly provider: 'static'
  readonly username?: string
  readonly password?: string
  readonly passwordPath?: string
  readonly passwordEnv?: string
  readonly expiresInSeconds?: number
}

/** Host block backed by a GitHub App installation access token. */
export interface GithubAppHostConfig extends BaseHostConfig {
  readonly provider: 'github-app'
  /** Preferred `iss` claim. */
  readonly clientId?: string
  /** Client id of the no-secret OAuth App used for public reads when `allowPublicRead` is set. */
  readonly publicClientId?: string
  /** Fallback `iss` claim when no client ID is configured. */
  readonly appId?: string | number
  readonly privateKeyPath?: string
  readonly privateKeyPem?: string
  /** REST permission names, e.g. `{ contents: 'write', pull_requests: 'write' }`. */
  readonly permissions?: Readonly<Record<string, string>>
  readonly apiBaseUrl?: string
  readonly apiVersion?: string
  readonly installationCacheSeconds?: number
  /**
   * Whether to confirm, once per process, that the app is actually granted every permission the
   * token request will ask for. Defaults to true: GitHub answers 422 for an ungranted permission,
   * which is easy to mistake for a broker fault.
   */
  readonly verifyAppPermissions?: boolean
}

/** One configured host. */
export type HostConfig = StaticHostConfig | GithubAppHostConfig

/** A validated broker configuration. */
/** One catalogued action's host-controlled policy. */
export interface ActionPolicy {
  /** Refuse the action even though the catalog defines it. */
  readonly deny?: boolean
  /**
   * For `pr:review`, refuse only the `approve` event on matching repositories; `--request-changes`
   * and `--comment` remain available.
   */
  readonly denyApprove?: readonly string[]
}

export interface BrokerConfig {
  readonly socketPath: string
  readonly socketMode: number
  readonly auditPath: string | null
  /** Optional explicit host-resolved audit file; omitted disables host auditing. */
  readonly hostAuditPath?: string | null
  /** Rotate the audit file before it grows beyond this many bytes. */
  readonly auditMaxBytes?: number
  /** How many rotated audit files to retain. */
  readonly auditKeep?: number
  /** Per-action policy, keyed by catalogued action name. */
  readonly actions?: Readonly<Record<string, ActionPolicy>>
  /** Maximum catalogued actions per host per process in a rolling minute; omitted disables it. */
  readonly actionRateLimit?: number
  readonly tokenCacheSkewSeconds: number
  readonly hosts: Readonly<Record<string, HostConfig>>
}

/** One request line on the broker socket. */
export interface WireRequest {
  readonly op: string
  readonly protocol?: string
  readonly host?: string
  readonly path?: string
  readonly session?: string | null
  readonly pid?: number
  /** Workflow job id, for `op: "logs"`. */
  readonly jobId?: number
  /** For `op: "action"`: a catalogued gh action. */
  readonly ghAction?: string
  /** For `op: "action"`: validated value names. */
  readonly values?: Record<string, unknown>
  /** For `op: "pull-request"`. */
  readonly action?: string
  readonly identity?: 'app' | 'user'
  readonly number?: number
  readonly commentId?: number
  readonly threadId?: string
  readonly method?: string
  readonly head?: string
  readonly base?: string
  readonly title?: string
  readonly body?: string
  readonly draft?: boolean
}

/** One response line on the broker socket. */
export interface WireResponse {
  readonly ok: boolean
  readonly code?: string
  readonly reason?: string
  readonly username?: string
  readonly password?: string
  readonly expires_at?: string
  readonly version?: string
  readonly hosts?: readonly string[]
  /** The active audit path, reported by `ping`; caller-visible, so it must stay non-secret. */
  readonly auditPath?: string | null
  /** The job log, for `op: "logs"`. */
  readonly log?: string
  readonly truncated?: boolean
  /** The opened pull request, for `op: "pull-request"`. */
  readonly prUrl?: string
  readonly prNumber?: number
  readonly prState?: string
  /** The report, for `action: "status"`. */
  readonly prStatus?: string
  /** For `op: "action"`. */
  readonly stdout?: string
  readonly stderr?: string
  readonly exitCode?: number | null
  readonly timedOut?: boolean
  /** A non-fatal action warning, for example a failed token revoke. */
  readonly warning?: string
}

/** Where audit records go. */
export interface AuditSink {
  readonly path: string | null
  record(event: Record<string, unknown>): void
  close(): Promise<void>
}

/**
 * The slice of the Fetch API the GitHub App provider uses.
 *
 * Declared structurally rather than as `typeof fetch` so tests can inject a stub without casts, and
 * so the provider never depends on ambient DOM/Node fetch types.
 */
export interface FetchResponseLike {
  readonly ok: boolean
  readonly status: number
  readonly headers: { get(name: string): string | null }
  text(): Promise<string>
}

/** The request half of {@link FetchLike}. */
export interface FetchInitLike {
  readonly method: string
  readonly headers: Record<string, string>
  readonly body?: string
  readonly signal?: AbortSignal
  readonly redirect?: 'error' | 'follow' | 'manual'
}

/** A minimal fetch implementation. */
export type FetchLike = (url: string, init: FetchInitLike) => Promise<FetchResponseLike>
