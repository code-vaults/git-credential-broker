/**
 * The one table that describes an allowed `gh` action.
 *
 * The broker never forwards a caller's argv. It looks an action up here, validates the values, and
 * rebuilds a canonical argv. Everything that needs to agree about an action — the command table,
 * the token permissions, the creation preflight and the docs — reads this table.
 *
 * The table is intentionally small and curated: `gh` exposes no machine-readable
 * command-to-permission mapping. Adding an action requires the GitHub endpoint documentation for
 * its command and a test.
 */

import { HOST, MAX_BODY_CHARS, MAX_TITLE_CHARS } from './host-request.ts'
import { PR_INSPECT_BRIEF_QUERY, PR_INSPECT_QUERY } from './pr-inspect.ts'
import {
  PR_RESOLVE_GUARD_QUERY,
  PR_RESOLVE_MUTATION,
  PR_STATUS_QUERY,
  PR_THREADS_QUERY,
} from './pr-review.ts'

/** The installation permissions these actions may need. */
export type GhPermission =
  | 'actions'
  | 'checks'
  | 'contents'
  | 'discussions'
  | 'issues'
  | 'pull_requests'
  | 'repository_advisories'
  | 'statuses'

/** The level requested for one permission. */
export type PermissionLevel = 'read' | 'write'

/** A positional argument an action requires or accepts. */
export interface PositionalSpec {
  readonly name: string
  readonly type: 'number' | 'string'
  readonly required?: boolean
  /** The final positional collects all remaining arguments as a list. */
  readonly repeatable?: boolean
}

/** A long flag an action accepts. */
export interface FlagSpec {
  readonly name: string
  readonly type: 'boolean' | 'number' | 'string' | 'tristate'
  /** The flag may be repeated, and the value is a list. */
  readonly repeatable?: boolean
  /** The flag must be present. */
  readonly required?: boolean
  /** The value must not be empty or whitespace-only. */
  readonly nonEmpty?: boolean
  /** A fixed shape the value must have before it reaches gh. */
  readonly format?: 'commit' | 'host' | 'path'
  /** The value must be one of these, matched case-insensitively. */
  readonly choices?: readonly string[]
  /** The flag only shapes the fixed request (an endpoint placeholder, a query selector, ...). */
  readonly inputOnly?: true
}

/** One value in a fixed JSON request body: a literal, a caller value, or a nested shape. */
export type JsonBodySpec =
  | { readonly value: string | number | boolean }
  | { readonly from: string; readonly type?: 'string' | 'number'; readonly upper?: true }
  | readonly JsonBodySpec[]
  | { readonly fields: Readonly<Record<string, JsonBodySpec>> }

/** A repository ownership check run before a GraphQL mutation whose target is a global node id. */
export interface GraphqlGuardSpec {
  readonly query: string
  readonly variables: Readonly<
    Record<string, { readonly value: string; readonly type: 'String' | 'Int' }>
  >
  /** Path in the JSON response to the `owner/name` repository the node belongs to. */
  readonly path: readonly string[]
}

/** A fixed `gh api` request, with only typed values substituted. */
export interface ApiSpec {
  readonly method: 'GET' | 'PATCH' | 'POST' | 'PUT' | 'DELETE'
  readonly endpoint: string
  /**
   * When set, the action sends a fixed JSON body through gh api --input. `true` sends `{ body }`; a
   * template builds nested fields from caller values, keeping the shape out of the caller's hands.
   */
  readonly jsonBody?: true | JsonBodySpec
  /** Fixed request headers for this endpoint. */
  readonly headers?: Readonly<Record<string, string>>
  /** Placeholders whose value is encoded segment by segment, keeping `/` separators. */
  readonly pathSegments?: readonly string[]
}

/** A fixed `gh api graphql` request, with only typed values substituted as variables. */
export interface GraphqlSpec {
  /** The query document. */
  readonly query: string
  /** A lighter query selected when `briefFlag` is true. */
  readonly briefQuery?: string
  /** The boolean flag that selects `briefQuery`. */
  readonly briefFlag?: string
  /** GraphQL variables, each read from a positional/flag or the repository substitution. */
  readonly variables: Readonly<
    Record<string, { readonly value: string; readonly type: 'String' | 'Int' }>
  >
  /** A fixed read that proves the target node belongs to the allowlisted repository first. */
  readonly guard?: GraphqlGuardSpec
}

/** How a successful action's stdout is turned into its documented output. */
export type GhOutputTransform = 'pr-inspect' | 'pr-threads' | 'pr-status'

/** One allowed `gh` action. */
export interface GhAction {
  readonly name: string
  /** The subcommand after the `gh` binary, e.g. `['pr', 'view']`. */
  readonly command: readonly string[]
  readonly positionals: readonly PositionalSpec[]
  readonly flags: readonly FlagSpec[]
  /** Exactly one of these values (positional or flag) must be present, when set. */
  readonly exactlyOneOf?: readonly string[]
  /** At least one of these flags must be present. */
  readonly atLeastOneOf?: readonly string[]
  /** This body must be present when any of these flags is present. */
  readonly bodyRequiredWith?: readonly string[]
  /** Flag pairs that may not be present together. */
  readonly conflicts?: readonly (readonly [string, string])[]
  /** When the first flag is present, the second must be present too. */
  readonly requires?: readonly (readonly [string, string])[]
  /**
   * This action only reads; publicRead may run it on a verified public repository with the route's
   * public-read token.
   */
  readonly readOnly?: boolean
  readonly permissions: Readonly<Partial<Record<GhPermission, PermissionLevel>>>
  /** The default per-action timeout, in seconds. */
  readonly timeoutSeconds: number
  /** The search flag is a GitHub search query, so repo/org/user qualifiers could escape --repo. */
  readonly searchScoped?: boolean
  /** The object kind this action may target, when the CLI command also accepts the other kind. */
  readonly target?: 'issue' | 'pr'
  /** Whether the app broker may run this with `identity: 'user'`. */
  readonly appUser?: boolean
  /** This action targets the host, not a repository: no `--repo` and no repository allowlist. */
  readonly noRepo?: true
  /**
   * The repository is optional when the caller passes no `--repo`: a global search that the app
   * broker socket route allows only with the public-read OAuth App token when `allowPublicRead` is
   * on.
   */
  readonly repoOptional?: true
  /**
   * Whether the `allowFork` opt-in may admit this action on the parent/source of an allowlisted
   * public fork. Defaults to true; repository creation sets false and needs a direct allowlist.
   */
  readonly allowFork?: boolean
  /** The action requires `--as-user`; the app identity cannot run it. */
  readonly personOnly?: true
  /**
   * The positional that carries the action's repository, passed to gh there instead of as `--repo`.
   * The broker still validates and allowlists the repository path.
   */
  readonly repoPositional?: string
  /**
   * Use the checkout origin to default the repository and, when no explicit host is given, its
   * host. An explicit host may still pair with an origin-derived repository.
   */
  readonly hostFromOrigin?: true
  /** The flag naming the GitHub host when the common `--host` is absent. */
  readonly hostFlag?: string
  /** Fixed arguments inserted after the command, before caller values (never caller-controlled). */
  readonly fixedArgs?: readonly string[]
  /** The oldest gh release that can run this action, when it needs a fixed newer flag. */
  readonly minimumGhVersion?: string
  /** When set, the executor runs `gh api` for this fixed request instead of the command above. */
  readonly api?: ApiSpec
  /** When set, the executor runs `gh api graphql` for this fixed query instead of the command. */
  readonly graphql?: GraphqlSpec
  /** When set, the executor shapes successful stdout into this documented output. */
  readonly transform?: GhOutputTransform
  /** Refuse a host-route result cut by the stream cap instead of returning it as success. */
  readonly failOnTruncation?: true
  /**
   * A larger raw-output allowance for an action whose full JSON response is shaped into a much
   * smaller report. The shaped result still has to fit the route's result envelope.
   */
  readonly rawOutputBytes?: number
  /** Refuse output that is not valid UTF-8 instead of forwarding replacement characters. */
  readonly requireUtf8?: true
}

/** Values supplied by the caller, keyed by positional or flag name. */
export type ActionValues = Readonly<
  Record<string, string | number | boolean | readonly string[] | undefined>
>

/**
 * Encode the body payload for a gh api action that posts `{ body }` as JSON.
 *
 * @param body - The comment text.
 * @returns The JSON payload for gh api --input.
 */
export function apiBodyJson(body: string): string {
  return JSON.stringify({ body })
}

/** Resolve one fixed JSON-body template against the validated action values. */
function resolveJsonBody(spec: JsonBodySpec, values: ActionValues, actionName: string): unknown {
  if (Array.isArray(spec)) {
    return spec.map(item => resolveJsonBody(item as JsonBodySpec, values, actionName))
  }
  if ('fields' in spec) {
    const result: Record<string, unknown> = {}
    for (const [key, field] of Object.entries(spec.fields)) {
      result[key] = resolveJsonBody(field, values, actionName)
    }
    return result
  }
  if ('from' in spec) {
    const raw = values[spec.from]
    if (raw === undefined) {
      throw new ActionError(`${actionName} needs --${spec.from}`)
    }
    if (spec.type === 'number') {
      return asNumber(raw, spec.from)
    }
    const text = asString(raw, spec.from)
    return spec.upper === true ? text.toUpperCase() : text
  }
  if ('value' in spec) {
    return spec.value
  }
  throw new ActionError(`${actionName} has an unsupported JSON body shape`)
}

/**
 * Build the fixed JSON body for an action that sends one through `gh api --input`.
 *
 * @param action - The catalogued action.
 * @param values - The validated action values.
 * @returns The JSON text, or undefined when the action sends no body.
 */
export function apiRequestBody(action: GhAction, values: ActionValues): string | undefined {
  const spec = action.api?.jsonBody
  if (spec == null) {
    return undefined
  }
  if (spec === true) {
    return apiBodyJson(asString(values['body'], 'body'))
  }
  return JSON.stringify(resolveJsonBody(spec, values, action.name))
}

/** A failure the caller can act on, and that contains no provider output. */
export class ActionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ActionError'
  }
}

// GitHub: GET /repos/{owner}/{repo}/pulls/{pull_number}
const PR_VIEW: GhAction = {
  name: 'pr:view',
  command: ['pr', 'view'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [
    { name: 'json', type: 'string' },
    { name: 'jq', type: 'string' },
    { name: 'comments', type: 'boolean' },
  ],
  permissions: { pull_requests: 'read', contents: 'read', checks: 'read', statuses: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
}

// GitHub GraphQL: repository.pullRequest, with the repository's merge settings. The two fixed
// documents live in pr-inspect.ts; the query is selected by --brief, never supplied by the caller.
const PR_INSPECT: GhAction = {
  name: 'pr:inspect',
  command: ['pr', 'inspect'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [{ name: 'brief', type: 'boolean', inputOnly: true }],
  permissions: { pull_requests: 'read', contents: 'read', checks: 'read', statuses: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
  graphql: {
    query: PR_INSPECT_QUERY,
    briefQuery: PR_INSPECT_BRIEF_QUERY,
    briefFlag: 'brief',
    variables: {
      owner: { value: 'owner', type: 'String' },
      name: { value: 'repo', type: 'String' },
      number: { value: 'number', type: 'Int' },
    },
  },
  transform: 'pr-inspect',
}

// GitHub: GraphQL repository.pullRequests (gh pr list uses GraphQL)
const PR_LIST: GhAction = {
  name: 'pr:list',
  command: ['pr', 'list'],
  positionals: [],
  flags: [
    { name: 'state', type: 'string' },
    { name: 'limit', type: 'number' },
    { name: 'json', type: 'string' },
    { name: 'jq', type: 'string' },
    { name: 'head', type: 'string' },
    { name: 'base', type: 'string' },
    { name: 'label', type: 'string', repeatable: true },
    { name: 'author', type: 'string' },
    { name: 'assignee', type: 'string' },
    { name: 'draft', type: 'boolean' },
  ],
  permissions: { pull_requests: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
}

// GitHub: GET /repos/{owner}/{repo}/pulls/{pull_number} (diff media type)
const PR_DIFF: GhAction = {
  name: 'pr:diff',
  command: ['pr', 'diff'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [
    { name: 'name-only', type: 'boolean' },
    { name: 'patch', type: 'boolean' },
    { name: 'color', type: 'string' },
  ],
  permissions: { pull_requests: 'read', contents: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
}

// GitHub: POST /repos/{owner}/{repo}/pulls
const PR_CREATE: GhAction = {
  name: 'pr:create',
  command: ['pr', 'create'],
  positionals: [],
  flags: [
    { name: 'head', type: 'string', required: true },
    { name: 'base', type: 'string' },
    { name: 'title', type: 'string', required: true },
    { name: 'body', type: 'string', required: true },
    { name: 'draft', type: 'boolean' },
    { name: 'label', type: 'string', repeatable: true },
    { name: 'assignee', type: 'string', repeatable: true },
    { name: 'reviewer', type: 'string', repeatable: true },
  ],
  permissions: { pull_requests: 'write', contents: 'read' },
  timeoutSeconds: 180,
  appUser: true,
}

// GitHub: PATCH /repos/{owner}/{repo}/pulls/{pull_number}
const PR_EDIT: GhAction = {
  name: 'pr:edit',
  command: ['pr', 'edit'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [
    { name: 'title', type: 'string' },
    { name: 'body', type: 'string' },
    { name: 'base', type: 'string' },
  ],
  atLeastOneOf: ['title', 'body', 'base'],
  permissions: { pull_requests: 'write' },
  timeoutSeconds: 120,
  appUser: true,
}

// GitHub: POST /repos/{owner}/{repo}/issues/{issue_number}/comments
const PR_COMMENT: GhAction = {
  name: 'pr:comment',
  command: ['pr', 'comment'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [{ name: 'body', type: 'string', required: true, nonEmpty: true }],
  permissions: { pull_requests: 'write' },
  timeoutSeconds: 120,
  appUser: true,
}

// GitHub GraphQL: closePullRequest
const PR_CLOSE: GhAction = {
  name: 'pr:close',
  command: ['pr', 'close'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [],
  permissions: { pull_requests: 'write' },
  timeoutSeconds: 60,
}

// GitHub: PATCH /repos/{owner}/{repo}/pulls/{pull_number}
const PR_REOPEN: GhAction = {
  name: 'pr:reopen',
  command: ['pr', 'reopen'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [],
  permissions: { pull_requests: 'write' },
  timeoutSeconds: 60,
}

// GitHub GraphQL: markPullRequestReadyForReview and convertPullRequestToDraft
const PR_READY: GhAction = {
  name: 'pr:ready',
  command: ['pr', 'ready'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [{ name: 'undo', type: 'boolean' }],
  permissions: { pull_requests: 'write' },
  timeoutSeconds: 60,
}

// GitHub GraphQL: https://docs.github.com/en/graphql/reference/mutations#revertpullrequest
// Requires gh >= 2.83.0, where `gh pr revert` was introduced.
const PR_REVERT: GhAction = {
  name: 'pr:revert',
  command: ['pr', 'revert'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [
    { name: 'title', type: 'string' },
    { name: 'body', type: 'string' },
    { name: 'draft', type: 'boolean' },
  ],
  permissions: { pull_requests: 'write', contents: 'write' },
  timeoutSeconds: 180,
  appUser: true,
}

// GitHub GraphQL:
// https://docs.github.com/en/graphql/reference/pulls#mutation-updatepullrequestbranch
const PR_UPDATE_BRANCH: GhAction = {
  name: 'pr:update-branch',
  command: ['pr', 'update-branch'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [{ name: 'rebase', type: 'boolean' }],
  permissions: { pull_requests: 'write', contents: 'write' },
  timeoutSeconds: 120,
  appUser: true,
}

// GitHub GraphQL:
// https://docs.github.com/en/graphql/reference/issues#mutation-locklockable
// https://docs.github.com/en/graphql/reference/issues#mutation-unlocklockable
const PR_LOCK: GhAction = {
  name: 'pr:lock',
  command: ['pr', 'lock'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [{ name: 'reason', type: 'string' }],
  permissions: { pull_requests: 'write' },
  timeoutSeconds: 60,
}

const PR_UNLOCK: GhAction = {
  name: 'pr:unlock',
  command: ['pr', 'unlock'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [],
  permissions: { pull_requests: 'write' },
  timeoutSeconds: 60,
}

// GitHub: GET /repos/{owner}/{repo}/pulls/{number} then its check-runs and commit statuses
const PR_CHECKS: GhAction = {
  name: 'pr:checks',
  command: ['pr', 'checks'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [
    { name: 'fail-fast', type: 'boolean' },
    { name: 'interval', type: 'number' },
    { name: 'jq', type: 'string' },
    { name: 'json', type: 'string' },
    { name: 'required', type: 'boolean' },
    { name: 'template', type: 'string' },
    { name: 'watch', type: 'boolean' },
  ],
  permissions: { pull_requests: 'read', checks: 'read', statuses: 'read' },
  timeoutSeconds: 300,
  readOnly: true,
  appUser: true,
}

// GitHub: the app's authored pull requests and review requests, with checks. A --repo override
// suppresses gh's current-branch section.
const PR_STATUS: GhAction = {
  name: 'pr:status',
  command: ['pr', 'status'],
  positionals: [],
  flags: [
    { name: 'conflict-status', type: 'boolean' },
    { name: 'jq', type: 'string' },
    { name: 'json', type: 'string' },
    { name: 'template', type: 'string' },
  ],
  permissions: { pull_requests: 'read', checks: 'read', statuses: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
}

// GitHub: GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}
const PR_REVIEW_BY_ID: GhAction = {
  name: 'pr:review-by-id',
  command: ['pr', 'review-by-id'],
  positionals: [
    { name: 'number', type: 'number', required: true },
    { name: 'id', type: 'number', required: true },
  ],
  flags: [{ name: 'jq', type: 'string' }],
  permissions: { pull_requests: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
  api: {
    method: 'GET',
    endpoint: 'repos/{owner}/{repo}/pulls/{number}/reviews/{id}',
  },
}

// GitHub: GET /repos/{owner}/{repo}/contents/{path}?ref={ref} with the raw media type. The
// ref is a full commit object name, so a moving branch cannot change what is read.
const REPO_FILE: GhAction = {
  name: 'repo:file',
  command: ['repo', 'file'],
  positionals: [],
  flags: [
    { name: 'ref', type: 'string', required: true, format: 'commit', inputOnly: true },
    { name: 'path', type: 'string', required: true, format: 'path', inputOnly: true },
  ],
  permissions: { contents: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
  failOnTruncation: true,
  requireUtf8: true,
  api: {
    method: 'GET',
    endpoint: 'repos/{owner}/{repo}/contents/{path}?ref={ref}',
    headers: { Accept: 'application/vnd.github.raw+json' },
    pathSegments: ['path'],
  },
}

// GitHub: GET /repos/{owner}/{repo}/compare/{base}...{head} as a unified diff.
const REPO_COMPARE: GhAction = {
  name: 'repo:compare',
  command: ['repo', 'compare'],
  positionals: [],
  flags: [
    { name: 'base', type: 'string', required: true, format: 'commit', inputOnly: true },
    { name: 'head', type: 'string', required: true, format: 'commit', inputOnly: true },
  ],
  permissions: { contents: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
  failOnTruncation: true,
  requireUtf8: true,
  api: {
    method: 'GET',
    endpoint: 'repos/{owner}/{repo}/compare/{base}...{head}',
    headers: { Accept: 'application/vnd.github.diff' },
  },
}

// GitHub: POST /repos/{owner}/{repo}/forks, with the repository as gh repo fork's positional.
// The app identity cannot own a fork; both action routes require a person.
const REPO_FORK: GhAction = {
  name: 'repo:fork',
  command: ['repo', 'fork'],
  positionals: [{ name: 'repository', type: 'string' }],
  flags: [],
  permissions: {},
  timeoutSeconds: 120,
  appUser: true,
  allowFork: false,
  personOnly: true,
  repoPositional: 'repository',
  hostFromOrigin: true,
}

// GitHub: `gh auth status --no-refresh --active --hostname <host>`, no repository. This is the one
// read-only exception to the `auth` hard deny; it prints no token and is for readiness checks only.
const AUTH_STATUS: GhAction = {
  name: 'auth:status',
  command: ['auth', 'status'],
  fixedArgs: ['--no-refresh', '--active'],
  minimumGhVersion: '2.103.0',
  positionals: [],
  flags: [{ name: 'hostname', type: 'string', required: true, format: 'host' }],
  permissions: {},
  timeoutSeconds: 60,
  readOnly: true,
  appUser: true,
  noRepo: true,
  personOnly: true,
  hostFlag: 'hostname',
}

// GitHub: GET /repos/{owner}/{repo}/security-advisories/{ghsa_id}
// https://docs.github.com/en/rest/security-advisories/repository-advisories#get-a-repository-security-advisory
// `gh` has no advisory command, so this is the official REST endpoint through `gh api`. The App
// must grant `repository_advisories: read` for the installation token and the broker's
// authorized-person token; `--as-user <login>` uses the host `gh` account's own access instead.
const ADVISORY_VIEW: GhAction = {
  name: 'advisory:view',
  command: ['advisory', 'view'],
  positionals: [{ name: 'ghsa', type: 'string', required: true }],
  flags: [],
  permissions: { repository_advisories: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
  api: {
    method: 'GET',
    endpoint: 'repos/{owner}/{repo}/security-advisories/{ghsa}',
  },
}

// GitHub: PUT /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}
const PR_REVIEW_EDIT: GhAction = {
  name: 'pr:review-edit',
  command: ['pr', 'review-edit'],
  positionals: [
    { name: 'number', type: 'number', required: true },
    { name: 'id', type: 'number', required: true },
  ],
  flags: [{ name: 'body', type: 'string', required: true, nonEmpty: true }],
  permissions: { pull_requests: 'write' },
  timeoutSeconds: 120,
  appUser: true,
  api: {
    method: 'PUT',
    endpoint: 'repos/{owner}/{repo}/pulls/{number}/reviews/{id}',
    jsonBody: true,
  },
}

// GitHub: POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews
const PR_REVIEW: GhAction = {
  name: 'pr:review',
  command: ['pr', 'review'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [
    { name: 'approve', type: 'boolean' },
    { name: 'request-changes', type: 'boolean' },
    { name: 'comment', type: 'boolean' },
    { name: 'body', type: 'string', nonEmpty: true },
  ],
  exactlyOneOf: ['approve', 'request-changes', 'comment'],
  bodyRequiredWith: ['comment', 'request-changes'],
  permissions: { pull_requests: 'write' },
  timeoutSeconds: 120,
  appUser: true,
}

// GitHub: GET /repos/{owner}/{repo}/pulls/{pull_number} with its review threads and comments.
const PR_THREADS: GhAction = {
  name: 'pr:threads',
  command: ['pr', 'threads'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [],
  permissions: { pull_requests: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
  rawOutputBytes: 1_048_576,
  graphql: {
    query: PR_THREADS_QUERY,
    variables: {
      owner: { value: 'owner', type: 'String' },
      name: { value: 'repo', type: 'String' },
      number: { value: 'number', type: 'Int' },
    },
  },
  transform: 'pr-threads',
}

// GitHub: GET /repos/{owner}/{repo}/pulls/{pull_number}, merge state and workflow runs for its head.
const PR_STATUS_REPORT: GhAction = {
  name: 'pr:status-report',
  command: ['pr', 'status-report'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [],
  permissions: { pull_requests: 'read', checks: 'read', actions: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
  graphql: {
    query: PR_STATUS_QUERY,
    variables: {
      owner: { value: 'owner', type: 'String' },
      name: { value: 'repo', type: 'String' },
      number: { value: 'number', type: 'Int' },
    },
  },
  transform: 'pr-status',
}

// GitHub: POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews with one inline comment.
const PR_REVIEW_COMMENT: GhAction = {
  name: 'pr:review-comment',
  command: ['pr', 'review-comment'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [
    { name: 'file', type: 'string', required: true, format: 'path', inputOnly: true },
    { name: 'line', type: 'number', required: true, inputOnly: true },
    {
      name: 'side',
      type: 'string',
      required: true,
      choices: ['left', 'right'],
      inputOnly: true,
    },
    { name: 'body', type: 'string', required: true, nonEmpty: true, inputOnly: true },
  ],
  permissions: { pull_requests: 'write' },
  timeoutSeconds: 120,
  appUser: true,
  api: {
    method: 'POST',
    endpoint: 'repos/{owner}/{repo}/pulls/{number}/reviews',
    jsonBody: {
      fields: {
        body: { from: 'body' },
        event: { value: 'COMMENT' },
        comments: [
          {
            fields: {
              path: { from: 'file' },
              line: { from: 'line', type: 'number' },
              side: { from: 'side', upper: true },
              body: { from: 'body' },
            },
          },
        ],
      },
    },
  },
}

// GitHub: POST /repos/{owner}/{repo}/pulls/{pull_number}/comments/{comment_id}/replies
const PR_REPLY: GhAction = {
  name: 'pr:reply',
  command: ['pr', 'reply'],
  positionals: [
    { name: 'number', type: 'number', required: true },
    { name: 'comment', type: 'number', required: true },
  ],
  flags: [{ name: 'body', type: 'string', required: true, nonEmpty: true }],
  permissions: { pull_requests: 'write' },
  timeoutSeconds: 120,
  appUser: true,
  api: {
    method: 'POST',
    endpoint: 'repos/{owner}/{repo}/pulls/{number}/comments/{comment}/replies',
    jsonBody: true,
  },
}

// GitHub: PATCH /repos/{owner}/{repo}/pulls/comments/{comment_id}
const PR_REVIEW_COMMENT_EDIT: GhAction = {
  name: 'pr:review-comment-edit',
  command: ['pr', 'review-comment-edit'],
  positionals: [{ name: 'comment', type: 'number', required: true }],
  flags: [{ name: 'body', type: 'string', required: true, nonEmpty: true }],
  permissions: { pull_requests: 'write' },
  timeoutSeconds: 120,
  appUser: true,
  api: {
    method: 'PATCH',
    endpoint: 'repos/{owner}/{repo}/pulls/comments/{comment}',
    jsonBody: true,
  },
}

// GitHub GraphQL: https://docs.github.com/en/graphql/reference/mutations#resolvereviewthread
// GraphQL refuses this mutation for an installation token, so it always requires a person.
const PR_RESOLVE: GhAction = {
  name: 'pr:resolve',
  command: ['pr', 'resolve'],
  positionals: [{ name: 'thread', type: 'string', required: true }],
  flags: [],
  permissions: { pull_requests: 'write' },
  timeoutSeconds: 120,
  appUser: true,
  personOnly: true,
  graphql: {
    query: PR_RESOLVE_MUTATION,
    variables: { threadId: { value: 'thread', type: 'String' } },
    guard: {
      query: PR_RESOLVE_GUARD_QUERY,
      variables: { threadId: { value: 'thread', type: 'String' } },
      path: ['data', 'node', 'pullRequest', 'repository', 'nameWithOwner'],
    },
  },
}

// GitHub GraphQL: createDiscussion
const DISCUSSION_CREATE: GhAction = {
  name: 'discussion:create',
  command: ['discussion', 'create'],
  positionals: [],
  flags: [
    { name: 'category', type: 'string', required: true },
    { name: 'title', type: 'string', required: true },
    { name: 'body', type: 'string', required: true },
    { name: 'label', type: 'string', repeatable: true },
  ],
  permissions: { discussions: 'write' },
  timeoutSeconds: 120,
  appUser: true,
}

// GitHub GraphQL: discussions query (gh discussion list)
const DISCUSSION_LIST: GhAction = {
  name: 'discussion:list',
  command: ['discussion', 'list'],
  positionals: [],
  flags: [
    { name: 'after', type: 'string' },
    { name: 'answered', type: 'tristate' },
    { name: 'author', type: 'string' },
    { name: 'category', type: 'string' },
    { name: 'jq', type: 'string' },
    { name: 'json', type: 'string' },
    { name: 'label', type: 'string', repeatable: true },
    { name: 'limit', type: 'number' },
    { name: 'order', type: 'string' },
    { name: 'search', type: 'string' },
    { name: 'sort', type: 'string' },
    { name: 'state', type: 'string' },
    { name: 'template', type: 'string' },
  ],
  permissions: { discussions: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
  searchScoped: true,
}

// GitHub GraphQL: discussion and comments queries (gh discussion view)
const DISCUSSION_VIEW: GhAction = {
  name: 'discussion:view',
  command: ['discussion', 'view'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [
    { name: 'after', type: 'string' },
    { name: 'comments', type: 'boolean' },
    { name: 'jq', type: 'string' },
    { name: 'json', type: 'string' },
    { name: 'limit', type: 'number' },
    { name: 'order', type: 'string' },
    { name: 'template', type: 'string' },
  ],
  conflicts: [['comments', 'json']],
  requires: [['after', 'comments']],
  permissions: { discussions: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
}

// GitHub GraphQL: addDiscussionComment
const DISCUSSION_COMMENT: GhAction = {
  name: 'discussion:comment',
  command: ['discussion', 'comment'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [{ name: 'body', type: 'string', required: true }],
  permissions: { discussions: 'write' },
  timeoutSeconds: 120,
  appUser: true,
}

// GitHub GraphQL: updateDiscussion
const DISCUSSION_EDIT: GhAction = {
  name: 'discussion:edit',
  command: ['discussion', 'edit'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [
    { name: 'add-label', type: 'string', repeatable: true },
    { name: 'body', type: 'string' },
    { name: 'category', type: 'string' },
    { name: 'remove-label', type: 'string', repeatable: true },
    { name: 'title', type: 'string' },
  ],
  atLeastOneOf: ['body', 'category', 'title', 'add-label', 'remove-label'],
  permissions: { discussions: 'write' },
  timeoutSeconds: 120,
  appUser: true,
}

// GitHub: POST /repos/{owner}/{repo}/issues
const ISSUE_CREATE: GhAction = {
  name: 'issue:create',
  command: ['issue', 'create'],
  positionals: [],
  flags: [
    { name: 'title', type: 'string', required: true },
    { name: 'body', type: 'string', required: true },
    { name: 'label', type: 'string', repeatable: true },
    { name: 'assignee', type: 'string', repeatable: true },
  ],
  permissions: { issues: 'write' },
  timeoutSeconds: 120,
  appUser: true,
}

// GitHub: PATCH /repos/{owner}/{repo}/issues/{issue_number}
const ISSUE_EDIT: GhAction = {
  name: 'issue:edit',
  command: ['issue', 'edit'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [
    { name: 'title', type: 'string' },
    { name: 'body', type: 'string' },
  ],
  atLeastOneOf: ['title', 'body'],
  permissions: { issues: 'write' },
  timeoutSeconds: 120,
  appUser: true,
}

// GitHub: POST /repos/{owner}/{repo}/issues/{issue_number}/comments
const ISSUE_COMMENT: GhAction = {
  name: 'issue:comment',
  command: ['issue', 'comment'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [{ name: 'body', type: 'string', required: true, nonEmpty: true }],
  permissions: { issues: 'write' },
  timeoutSeconds: 120,
  appUser: true,
}

// GitHub: PATCH /repos/{owner}/{repo}/issues/{issue_number}
const ISSUE_CLOSE: GhAction = {
  name: 'issue:close',
  command: ['issue', 'close'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [{ name: 'reason', type: 'string' }],
  permissions: { issues: 'write' },
  timeoutSeconds: 60,
  appUser: true,
  target: 'issue',
}

// GitHub: PATCH /repos/{owner}/{repo}/issues/{issue_number}
const ISSUE_REOPEN: GhAction = {
  name: 'issue:reopen',
  command: ['issue', 'reopen'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [],
  permissions: { issues: 'write' },
  timeoutSeconds: 60,
  appUser: true,
  target: 'issue',
}

// GitHub: PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}
const ISSUE_COMMENT_EDIT: GhAction = {
  name: 'issue:comment-edit',
  command: ['issue', 'comment-edit'],
  positionals: [{ name: 'commentId', type: 'number', required: true }],
  flags: [{ name: 'body', type: 'string', required: true, nonEmpty: true }],
  permissions: { issues: 'write' },
  timeoutSeconds: 120,
  appUser: true,
  api: {
    method: 'PATCH',
    endpoint: 'repos/{owner}/{repo}/issues/comments/{commentId}',
    jsonBody: true,
  },
}

// GitHub: PATCH /repos/{owner}/{repo}/issues/comments/{comment_id}; a PR conversation comment is an issue comment
const PR_COMMENT_EDIT: GhAction = {
  ...ISSUE_COMMENT_EDIT,
  name: 'pr:comment-edit',
  command: ['pr', 'comment-edit'],
  permissions: { pull_requests: 'write' },
}

// GitHub: DELETE /repos/{owner}/{repo}/issues/comments/{comment_id}
const ISSUE_COMMENT_DELETE: GhAction = {
  name: 'issue:comment-delete',
  command: ['issue', 'comment-delete'],
  positionals: [{ name: 'commentId', type: 'number', required: true }],
  flags: [],
  permissions: { issues: 'write' },
  timeoutSeconds: 120,
  appUser: true,
  api: {
    method: 'DELETE',
    endpoint: 'repos/{owner}/{repo}/issues/comments/{commentId}',
  },
}

// GitHub: DELETE /repos/{owner}/{repo}/issues/comments/{comment_id}; a PR conversation comment is an issue comment
const PR_COMMENT_DELETE: GhAction = {
  ...ISSUE_COMMENT_DELETE,
  name: 'pr:comment-delete',
  command: ['pr', 'comment-delete'],
  permissions: { pull_requests: 'write' },
}

// GitHub: GET /repos/{owner}/{repo}/issues/{issue_number}
const ISSUE_VIEW: GhAction = {
  name: 'issue:view',
  command: ['issue', 'view'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [
    { name: 'comments', type: 'boolean' },
    { name: 'jq', type: 'string' },
    { name: 'json', type: 'string' },
    { name: 'template', type: 'string' },
  ],
  permissions: { issues: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
}

// GitHub: GET /repos/{owner}/{repo}/issues
const ISSUE_LIST: GhAction = {
  name: 'issue:list',
  command: ['issue', 'list'],
  positionals: [],
  flags: [
    { name: 'app', type: 'string' },
    { name: 'assignee', type: 'string' },
    { name: 'author', type: 'string' },
    { name: 'jq', type: 'string' },
    { name: 'json', type: 'string' },
    { name: 'label', type: 'string', repeatable: true },
    { name: 'limit', type: 'number' },
    { name: 'mention', type: 'string' },
    { name: 'milestone', type: 'string' },
    { name: 'search', type: 'string' },
    { name: 'state', type: 'string' },
    { name: 'template', type: 'string' },
    { name: 'type', type: 'string' },
  ],
  permissions: { issues: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
  searchScoped: true,
}

// GitHub GraphQL:
// https://docs.github.com/en/graphql/reference/issues#mutation-locklockable
// https://docs.github.com/en/graphql/reference/issues#mutation-unlocklockable
const ISSUE_LOCK: GhAction = {
  name: 'issue:lock',
  command: ['issue', 'lock'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [{ name: 'reason', type: 'string' }],
  permissions: { issues: 'write' },
  timeoutSeconds: 60,
  appUser: true,
}

const ISSUE_UNLOCK: GhAction = {
  name: 'issue:unlock',
  command: ['issue', 'unlock'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [],
  permissions: { issues: 'write' },
  timeoutSeconds: 60,
  appUser: true,
}

// GitHub GraphQL:
// https://docs.github.com/en/graphql/reference/issues#mutation-pinissue
// https://docs.github.com/en/graphql/reference/issues#mutation-unpinissue
const ISSUE_PIN: GhAction = {
  name: 'issue:pin',
  command: ['issue', 'pin'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [],
  permissions: { issues: 'write' },
  timeoutSeconds: 60,
  appUser: true,
  target: 'issue',
}

const ISSUE_UNPIN: GhAction = {
  name: 'issue:unpin',
  command: ['issue', 'unpin'],
  positionals: [{ name: 'number', type: 'number', required: true }],
  flags: [],
  permissions: { issues: 'write' },
  timeoutSeconds: 60,
  appUser: true,
  target: 'issue',
}

// GitHub: POST /repos/{owner}/{repo}/actions/runs/{run_id}/cancel, or .../force-cancel with --force
const RUN_CANCEL: GhAction = {
  name: 'run:cancel',
  command: ['run', 'cancel'],
  positionals: [{ name: 'runId', type: 'number', required: true }],
  flags: [{ name: 'force', type: 'boolean' }],
  permissions: { actions: 'write' },
  timeoutSeconds: 60,
  appUser: true,
}

// GitHub: POST .../actions/runs/{run_id}/rerun; --failed selects rerun-failed-jobs, and --job
// selects .../actions/jobs/{job_id}/rerun. gh ignores a run id and --failed when --job is present.
const RUN_RERUN: GhAction = {
  name: 'run:rerun',
  command: ['run', 'rerun'],
  positionals: [{ name: 'runId', type: 'number' }],
  flags: [
    { name: 'debug', type: 'boolean' },
    { name: 'failed', type: 'boolean' },
    { name: 'job', type: 'string', nonEmpty: true },
  ],
  exactlyOneOf: ['runId', 'job'],
  conflicts: [['failed', 'job']],
  permissions: { actions: 'write' },
  timeoutSeconds: 120,
  appUser: true,
}

// GitHub: poll GET /repos/{owner}/{repo}/actions/runs/{run_id} until it finishes; fetch
// GET /repos/{owner}/{repo}/check-runs/{check_run_id}/annotations for annotations
const RUN_WATCH: GhAction = {
  name: 'run:watch',
  command: ['run', 'watch'],
  positionals: [{ name: 'runId', type: 'number', required: true }],
  flags: [
    { name: 'compact', type: 'boolean' },
    { name: 'exit-status', type: 'boolean' },
    { name: 'interval', type: 'number' },
  ],
  permissions: { actions: 'read', checks: 'read' },
  timeoutSeconds: 3300,
  readOnly: true,
  appUser: true,
}

// GitHub: GET /repos/{owner}/{repo}/actions/runs/{run_id}
const RUN_VIEW: GhAction = {
  name: 'run:view',
  command: ['run', 'view'],
  positionals: [{ name: 'runId', type: 'number', required: true }],
  flags: [
    { name: 'log', type: 'boolean' },
    { name: 'job', type: 'string' },
    { name: 'json', type: 'string' },
    { name: 'jq', type: 'string' },
    { name: 'attempt', type: 'number' },
  ],
  permissions: { actions: 'read' },
  timeoutSeconds: 300,
  readOnly: true,
  appUser: true,
}

// GitHub: GET /repos/{owner}/{repo}/actions/runs
const RUN_LIST: GhAction = {
  name: 'run:list',
  command: ['run', 'list'],
  positionals: [],
  flags: [
    { name: 'limit', type: 'number' },
    { name: 'workflow', type: 'string' },
    { name: 'branch', type: 'string' },
    { name: 'json', type: 'string' },
    { name: 'jq', type: 'string' },
  ],
  permissions: { actions: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
}

// GitHub: GET /repos/{owner}/{repo}/releases
const RELEASE_LIST: GhAction = {
  name: 'release:list',
  command: ['release', 'list'],
  positionals: [],
  flags: [
    { name: 'exclude-drafts', type: 'boolean' },
    { name: 'exclude-pre-releases', type: 'boolean' },
    { name: 'json', type: 'string' },
    { name: 'jq', type: 'string' },
    { name: 'limit', type: 'number' },
    { name: 'order', type: 'string' },
    { name: 'template', type: 'string' },
  ],
  permissions: { contents: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
}

// GitHub: GET /repos/{owner}/{repo}/releases/tags/{tag}
const RELEASE_VIEW: GhAction = {
  name: 'release:view',
  command: ['release', 'view'],
  positionals: [{ name: 'tag', type: 'string' }],
  flags: [
    { name: 'json', type: 'string' },
    { name: 'jq', type: 'string' },
    { name: 'template', type: 'string' },
  ],
  permissions: { contents: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
}

// GitHub: GET /repos/{owner}/{repo}/actions/workflows
const WORKFLOW_LIST: GhAction = {
  name: 'workflow:list',
  command: ['workflow', 'list'],
  positionals: [],
  flags: [
    { name: 'all', type: 'boolean' },
    { name: 'json', type: 'string' },
    { name: 'jq', type: 'string' },
    { name: 'limit', type: 'number' },
    { name: 'template', type: 'string' },
  ],
  permissions: { actions: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
}

// GitHub: GET /repos/{owner}/{repo}/actions/workflows/{workflow_id} (and contents for --yaml/--ref)
const WORKFLOW_VIEW: GhAction = {
  name: 'workflow:view',
  command: ['workflow', 'view'],
  positionals: [{ name: 'workflow', type: 'string', required: true }],
  flags: [
    { name: 'ref', type: 'string' },
    { name: 'yaml', type: 'boolean' },
  ],
  requires: [['ref', 'yaml']],
  permissions: { actions: 'read', contents: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
}

// GitHub: GET /repos/{owner}/{repo}/labels
const LABEL_LIST: GhAction = {
  name: 'label:list',
  command: ['label', 'list'],
  positionals: [],
  flags: [
    { name: 'json', type: 'string' },
    { name: 'jq', type: 'string' },
    { name: 'limit', type: 'number' },
    { name: 'order', type: 'string' },
    { name: 'search', type: 'string' },
    { name: 'sort', type: 'string' },
    { name: 'template', type: 'string' },
  ],
  permissions: { issues: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
}

// GitHub: POST /repos/{owner}/{repo}/labels
const LABEL_CREATE: GhAction = {
  name: 'label:create',
  command: ['label', 'create'],
  positionals: [{ name: 'name', type: 'string', required: true }],
  flags: [
    { name: 'color', type: 'string' },
    { name: 'description', type: 'string' },
    { name: 'force', type: 'boolean' },
  ],
  permissions: { issues: 'write' },
  timeoutSeconds: 120,
  appUser: true,
}

// GitHub: PATCH /repos/{owner}/{repo}/labels/{name}
const LABEL_EDIT: GhAction = {
  name: 'label:edit',
  command: ['label', 'edit'],
  positionals: [{ name: 'label', type: 'string', required: true }],
  flags: [
    { name: 'color', type: 'string' },
    { name: 'description', type: 'string' },
    { name: 'name', type: 'string' },
  ],
  permissions: { issues: 'write' },
  timeoutSeconds: 120,
  appUser: true,
}

// GitHub: DELETE /repos/{owner}/{repo}/labels/{name}
const LABEL_DELETE: GhAction = {
  name: 'label:delete',
  command: ['label', 'delete'],
  positionals: [{ name: 'name', type: 'string', required: true }],
  flags: [{ name: 'yes', type: 'boolean', required: true }],
  permissions: { issues: 'write' },
  timeoutSeconds: 120,
  appUser: true,
}

// GitHub: GET /search/code
const SEARCH_CODE: GhAction = {
  name: 'search:code',
  command: ['search', 'code'],
  positionals: [{ name: 'query', type: 'string', repeatable: true }],
  flags: [
    { name: 'extension', type: 'string' },
    { name: 'filename', type: 'string' },
    { name: 'json', type: 'string' },
    { name: 'jq', type: 'string' },
    { name: 'language', type: 'string' },
    { name: 'limit', type: 'number' },
    { name: 'match', type: 'string', repeatable: true },
    { name: 'size', type: 'string' },
    { name: 'template', type: 'string' },
  ],
  permissions: { contents: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
  repoOptional: true,
}

// GitHub: GET /search/issues (issues)
const SEARCH_ISSUES: GhAction = {
  name: 'search:issues',
  command: ['search', 'issues'],
  positionals: [{ name: 'query', type: 'string', repeatable: true }],
  flags: [
    { name: 'assignee', type: 'string' },
    { name: 'author', type: 'string' },
    { name: 'json', type: 'string' },
    { name: 'jq', type: 'string' },
    { name: 'label', type: 'string', repeatable: true },
    { name: 'limit', type: 'number' },
    { name: 'match', type: 'string', repeatable: true },
    { name: 'order', type: 'string' },
    { name: 'sort', type: 'string' },
    { name: 'state', type: 'string' },
    { name: 'template', type: 'string' },
  ],
  permissions: { issues: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
}

// GitHub: GET /search/issues (pull requests)
const SEARCH_PRS: GhAction = {
  name: 'search:prs',
  command: ['search', 'prs'],
  positionals: [{ name: 'query', type: 'string', repeatable: true }],
  flags: [
    { name: 'assignee', type: 'string' },
    { name: 'author', type: 'string' },
    { name: 'base', type: 'string' },
    { name: 'draft', type: 'boolean' },
    { name: 'head', type: 'string' },
    { name: 'json', type: 'string' },
    { name: 'jq', type: 'string' },
    { name: 'label', type: 'string', repeatable: true },
    { name: 'limit', type: 'number' },
    { name: 'match', type: 'string', repeatable: true },
    { name: 'order', type: 'string' },
    { name: 'sort', type: 'string' },
    { name: 'state', type: 'string' },
    { name: 'template', type: 'string' },
  ],
  permissions: { pull_requests: 'read' },
  timeoutSeconds: 120,
  readOnly: true,
  appUser: true,
}

/** Every built-in action, keyed by its action name. */
export const GH_ACTIONS: Readonly<Record<string, GhAction>> = Object.freeze({
  'pr:view': PR_VIEW,
  'pr:inspect': PR_INSPECT,
  'pr:list': PR_LIST,
  'pr:diff': PR_DIFF,
  'pr:create': PR_CREATE,
  'pr:edit': PR_EDIT,
  'pr:close': PR_CLOSE,
  'pr:reopen': PR_REOPEN,
  'pr:ready': PR_READY,
  'pr:lock': PR_LOCK,
  'pr:unlock': PR_UNLOCK,
  'pr:update-branch': PR_UPDATE_BRANCH,
  'pr:revert': PR_REVERT,
  'pr:checks': PR_CHECKS,
  'pr:status': PR_STATUS,
  'pr:comment': PR_COMMENT,
  'pr:comment-edit': PR_COMMENT_EDIT,
  'pr:comment-delete': PR_COMMENT_DELETE,
  'pr:review': PR_REVIEW,
  'pr:review-edit': PR_REVIEW_EDIT,
  'pr:review-by-id': PR_REVIEW_BY_ID,
  'pr:threads': PR_THREADS,
  'pr:status-report': PR_STATUS_REPORT,
  'pr:review-comment': PR_REVIEW_COMMENT,
  'pr:reply': PR_REPLY,
  'pr:review-comment-edit': PR_REVIEW_COMMENT_EDIT,
  'pr:resolve': PR_RESOLVE,
  'discussion:create': DISCUSSION_CREATE,
  'discussion:edit': DISCUSSION_EDIT,
  'discussion:list': DISCUSSION_LIST,
  'discussion:view': DISCUSSION_VIEW,
  'discussion:comment': DISCUSSION_COMMENT,
  'issue:create': ISSUE_CREATE,
  'issue:edit': ISSUE_EDIT,
  'issue:comment': ISSUE_COMMENT,
  'issue:comment-edit': ISSUE_COMMENT_EDIT,
  'issue:comment-delete': ISSUE_COMMENT_DELETE,
  'issue:close': ISSUE_CLOSE,
  'issue:reopen': ISSUE_REOPEN,
  'issue:lock': ISSUE_LOCK,
  'issue:unlock': ISSUE_UNLOCK,
  'issue:pin': ISSUE_PIN,
  'issue:unpin': ISSUE_UNPIN,
  'issue:view': ISSUE_VIEW,
  'issue:list': ISSUE_LIST,
  'run:view': RUN_VIEW,
  'run:list': RUN_LIST,
  'run:watch': RUN_WATCH,
  'run:cancel': RUN_CANCEL,
  'run:rerun': RUN_RERUN,
  'release:list': RELEASE_LIST,
  'release:view': RELEASE_VIEW,
  'workflow:list': WORKFLOW_LIST,
  'workflow:view': WORKFLOW_VIEW,
  'label:list': LABEL_LIST,
  'label:create': LABEL_CREATE,
  'label:edit': LABEL_EDIT,
  'label:delete': LABEL_DELETE,
  'search:code': SEARCH_CODE,
  'search:issues': SEARCH_ISSUES,
  'search:prs': SEARCH_PRS,
  'repo:file': REPO_FILE,
  'repo:compare': REPO_COMPARE,
  'repo:fork': REPO_FORK,
  'auth:status': AUTH_STATUS,
  'advisory:view': ADVISORY_VIEW,
})

/** The built-in action names, in a stable order. */
export const GH_ACTION_NAMES = Object.freeze(Object.keys(GH_ACTIONS))

/**
 * Look up one action.
 *
 * @param name - The action name, e.g. `pr:create`.
 * @returns The action.
 * @throws {ActionError} When the action is not in the catalog.
 */
export function getGhAction(name: string): GhAction {
  if (!Object.hasOwn(GH_ACTIONS, name)) {
    throw new ActionError(`unknown gh action ${JSON.stringify(name)}`)
  }
  const action = GH_ACTIONS[name]
  if (action == null) {
    throw new ActionError(`unknown gh action ${JSON.stringify(name)}`)
  }
  return action
}

/**
 * Check that an action's host selector agrees with the broker host it runs under.
 *
 * `auth:status` runs `gh auth status --hostname <host>` and has no repository. Both broker routes
 * must reject a request whose `--hostname` differs from the host policy that authorized it, before
 * any policy check or gh invocation.
 *
 * @param name - The action name.
 * @param values - The validated action values.
 * @param host - The selected broker host.
 * @returns A problem message, or undefined when the action has no host selector or it matches.
 */
export function actionHostProblem(
  name: string,
  values: ActionValues,
  host: string,
): string | undefined {
  const action = getGhAction(name)
  if (action.hostFlag == null) {
    return undefined
  }
  const value = values[action.hostFlag]
  if (typeof value !== 'string' || value.trim() === '') {
    return `${name} needs --${action.hostFlag}`
  }
  if (value.trim().toLowerCase() !== host.toLowerCase()) {
    return `--${action.hostFlag} ${value.trim()} does not match host ${host}`
  }
  return undefined
}

/** A repository as `owner/name`; the slashes are the only structural characters. */
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/** Compare repositories the way the broker normalizes a request path. */
function repositoryKey(value: string): string {
  return value.toLowerCase().replace(/\.git$/u, '')
}

/** Build `gh api graphql` argv for one fixed query and its declared variables. */
function graphqlArgv(
  name: string,
  query: string,
  variables: Readonly<Record<string, { readonly value: string; readonly type: 'String' | 'Int' }>>,
  substitutions: Readonly<Record<string, string>>,
): string[] {
  const argv = ['api', 'graphql', '-f', `query=${query}`]
  for (const [variable, spec] of Object.entries(variables)) {
    const value = substitutions[spec.value]
    if (value == null) {
      throw new ActionError(`${name} has no value for ${spec.value}`)
    }
    if (spec.type === 'Int') {
      argv.push('-F', `${variable}=${String(asNumber(value, spec.value))}`)
    } else {
      argv.push('-f', `${variable}=${value}`)
    }
  }
  return argv
}

/** The owner/repository substitution map for an action and its validated repository. */
function repositorySubstitutions(repo: string | undefined): Record<string, string> {
  if (repo == null) {
    return {}
  }
  const [owner, repository] = repo.split('/')
  if (
    !REPO.test(repo) ||
    owner == null ||
    repository == null ||
    owner === '.' ||
    owner === '..' ||
    repository === '.' ||
    repository === '..'
  ) {
    throw new ActionError(`invalid repository ${JSON.stringify(repo)}`)
  }
  return { owner, repo: repository }
}

/**
 * Build the canonical argv for one action.
 *
 * The caller's keys are checked against the catalog, so an undeclared flag, a wrong type, or a
 * missing required value is refused rather than passed to `gh`. The repository is injected by the
 * broker and is not accepted as a flag value from the caller.
 *
 * @param name - The action name.
 * @param values - The caller's positional and flag values.
 * @param repo - The validated `owner/name` repository, injected as `--repo` for a command action or
 *   substituted into the endpoint for an API action. An action marked `noRepo` takes none.
 * @param bodyFile - When set, the action's `body` flag is emitted as `--body-file` with this path;
 *   only the path reaches argv.
 * @returns The argv after the `gh` binary.
 * @throws {ActionError} On an unknown action, key, flag type, or missing required value.
 */
export function buildGhArgv(
  name: string,
  values: ActionValues,
  repo?: string,
  bodyFile?: string,
): string[] {
  const action = getGhAction(name)
  if (action.noRepo === true && repo != null) {
    throw new ActionError(`${name} does not take --repo`)
  }
  if (action.noRepo !== true && action.repoOptional !== true && repo == null) {
    throw new ActionError(`${name} needs a repository`)
  }
  const repoPositional =
    action.repoPositional == null
      ? undefined
      : action.positionals.find(positional => positional.name === action.repoPositional)
  if (action.repoPositional != null && repoPositional == null) {
    throw new ActionError(`${name} has an undeclared repository positional`)
  }

  const known = new Set<string>([
    ...action.positionals.map(positional => positional.name),
    ...action.flags.map(flag => flag.name),
  ])
  for (const key of Object.keys(values)) {
    if (!known.has(key)) {
      throw new ActionError(`unknown option ${JSON.stringify(key)} for ${name}`)
    }
  }

  let argv: string[]
  const trailingPositionals: string[] = []
  const substitutions: Record<string, string> = repositorySubstitutions(repo)
  if (action.api == null && action.graphql == null) {
    argv = [...action.command, ...(action.fixedArgs ?? [])]
    for (const positional of action.positionals) {
      const value = values[positional.name]
      if (positional.name === action.repoPositional) {
        if (value !== undefined) {
          const text = asString(value, positional.name)
          if (repo == null || repositoryKey(text) !== repositoryKey(repo)) {
            throw new ActionError(
              `${name} repository ${JSON.stringify(text)} does not match ${JSON.stringify(repo ?? '')}`,
            )
          }
        }
        if (repo != null) {
          trailingPositionals.push(repo)
        }
        continue
      }
      if (value === undefined) {
        if (positional.required === true) {
          throw new ActionError(`${name} needs ${positional.name}`)
        }
        continue
      }
      const items = positional.repeatable && Array.isArray(value) ? value : [value]
      if (positional.repeatable !== true && Array.isArray(value)) {
        throw new ActionError(`positional ${positional.name} is not repeatable`)
      }
      for (const item of items) {
        if (positional.type === 'number') {
          argv.push(String(asNumber(item, positional.name)))
        } else {
          trailingPositionals.push(asString(item, positional.name))
        }
      }
    }
  } else {
    for (const positional of action.positionals) {
      const value = values[positional.name]
      if (value === undefined) {
        if (positional.required === true) {
          throw new ActionError(`${name} needs ${positional.name}`)
        }
        continue
      }
      substitutions[positional.name] =
        positional.type === 'number'
          ? String(asNumber(value, positional.name))
          : asString(value, positional.name)
    }
    for (const flag of action.flags) {
      const value = values[flag.name]
      if (value === undefined || flag.repeatable === true) {
        continue
      }
      if (flag.type === 'number') {
        substitutions[flag.name] = String(asNumber(value, flag.name))
      } else if (flag.type === 'string') {
        substitutions[flag.name] = flagString(name, flag, value)
      }
    }
    if (action.graphql == null) {
      const api = action.api
      if (api == null) {
        throw new ActionError(`${name} has no request definition`)
      }
      const endpoint = api.endpoint.replace(/\{([a-zA-Z_]+)\}/g, (_match, key: string) => {
        const value = substitutions[key]
        if (value == null) {
          throw new ActionError(`${name} has no value for {${key}}`)
        }
        return api.pathSegments?.includes(key) === true
          ? value
              .split('/')
              .map(segment => encodeURIComponent(segment))
              .join('/')
          : encodeURIComponent(value)
      })
      if (endpoint.includes('{')) {
        throw new ActionError(`${name} left an endpoint placeholder unresolved`)
      }
      argv = ['api', '--method', api.method, endpoint]
      for (const [header, value] of Object.entries(api.headers ?? {})) {
        argv.push('-H', `${header}: ${value}`)
      }
    } else {
      const graphql = action.graphql
      const brief = graphql.briefFlag != null && values[graphql.briefFlag] === true
      const query = brief && graphql.briefQuery != null ? graphql.briefQuery : graphql.query
      argv = graphqlArgv(name, query, graphql.variables, substitutions)
    }
  }

  const present = new Set<string>()
  const provided = new Set<string>()
  for (const positional of action.positionals) {
    if (values[positional.name] !== undefined) {
      provided.add(positional.name)
    }
  }
  for (const flag of action.flags) {
    const value = values[flag.name]
    if (value === undefined) {
      if (flag.required === true) {
        throw new ActionError(`${name} needs --${flag.name}`)
      }
      continue
    }
    if (flag.type === 'boolean') {
      if (typeof value !== 'boolean') {
        throw new ActionError(`--${flag.name} is a boolean`)
      }
      if (flag.required === true && value !== true) {
        throw new ActionError(`${name} needs --${flag.name}`)
      }
      if (value) {
        if (flag.inputOnly !== true) {
          argv.push(`--${flag.name}`)
        }
        present.add(flag.name)
        provided.add(flag.name)
      }
      continue
    }

    if (flag.type === 'tristate') {
      if (typeof value !== 'boolean' && value !== 'true' && value !== 'false') {
        throw new ActionError(`--${flag.name} is a boolean`)
      }
      const on = value === true || value === 'true'
      if (flag.inputOnly !== true) {
        argv.push(on ? `--${flag.name}` : `--${flag.name}=false`)
      }
      present.add(flag.name)
      provided.add(flag.name)
      continue
    }

    if (flag.name === 'body' && action.api?.jsonBody != null) {
      const text = asString(value, flag.name)
      if (flag.nonEmpty === true && text.trim() === '') {
        throw new ActionError(`${name} needs a non-empty --${flag.name}`)
      }
      if (bodyFile != null) {
        argv.push('--input', bodyFile)
      }
      present.add(flag.name)
      provided.add(flag.name)
      continue
    }
    if (flag.name === 'body' && bodyFile != null) {
      const text = asString(value, flag.name)
      if (flag.nonEmpty === true && text.trim() === '') {
        throw new ActionError(`${name} needs a non-empty --${flag.name}`)
      }
      argv.push('--body-file', bodyFile)
      present.add(flag.name)
      continue
    }
    if (flag.repeatable === true) {
      for (const item of asStringList(value, flag.name)) {
        const converted =
          flag.type === 'number' ? String(asNumber(item, flag.name)) : flagString(name, flag, item)
        if (flag.inputOnly !== true) {
          argv.push(`--${flag.name}`, converted)
        }
      }
    } else if (flag.type === 'number') {
      const number = String(asNumber(value, flag.name))
      if (flag.inputOnly !== true) {
        argv.push(`--${flag.name}`, number)
      }
    } else {
      const text = flagString(name, flag, value)
      if (flag.inputOnly !== true) {
        argv.push(`--${flag.name}`, text)
      }
    }
    present.add(flag.name)
    provided.add(flag.name)
  }

  if (action.atLeastOneOf != null && !action.atLeastOneOf.some(flag => present.has(flag))) {
    throw new ActionError(
      `${name} needs at least one of ${action.atLeastOneOf.map(flag => `--${flag}`).join(', ')}`,
    )
  }
  if (action.exactlyOneOf != null) {
    const chosen = action.exactlyOneOf.filter(field => provided.has(field))
    if (chosen.length !== 1) {
      const spell = (field: string): string =>
        action.positionals.some(positional => positional.name === field) ? field : `--${field}`
      throw new ActionError(
        `${name} needs exactly one of ${action.exactlyOneOf.map(spell).join(', ')}`,
      )
    }
  }
  for (const flag of action.bodyRequiredWith ?? []) {
    if (present.has(flag) && (typeof values.body !== 'string' || values.body.trim() === '')) {
      throw new ActionError(`${name} needs a non-empty --body with --${flag}`)
    }
  }
  for (const [left, right] of action.conflicts ?? []) {
    if (present.has(left) && present.has(right)) {
      throw new ActionError(`${name} does not allow --${left} with --${right}`)
    }
  }
  for (const [left, right] of action.requires ?? []) {
    if (present.has(left) && !present.has(right)) {
      throw new ActionError(`${name} needs --${right} with --${left}`)
    }
  }

  const searchTerms =
    action.command[0] === 'search'
      ? Array.isArray(values['query'])
        ? values['query']
        : [values['query']]
      : action.searchScoped === true
        ? [values['search']]
        : []
  // A repository-scoped search cannot escape --repo with its own qualifiers. A global
  // repository-optional search has no --repo to escape and deliberately keeps them.
  if (repo != null) {
    if (searchTerms.some(hasScopedQualifier)) {
      throw new ActionError(
        'search cannot contain repo:, org: or user:; the broker scopes it to --repo',
      )
    }
    if (action.command[0] === 'search') {
      const qualifierValues = action.flags
        .filter(flag => flag.type === 'string' && !['json', 'jq', 'template'].includes(flag.name))
        .flatMap(flag => {
          const value = values[flag.name]
          return Array.isArray(value) ? value : value == null ? [] : [value]
        })
      if (qualifierValues.some(hasScopedQualifier)) {
        throw new ActionError(
          'search cannot contain repo:, org: or user:; the broker scopes it to --repo',
        )
      }
    }
  }
  if (
    present.has('jq') &&
    !present.has('json') &&
    action.flags.some(flag => flag.name === 'json')
  ) {
    throw new ActionError(`${name} needs --json with --jq`)
  }
  if (
    present.has('template') &&
    !present.has('json') &&
    action.flags.some(flag => flag.name === 'json')
  ) {
    throw new ActionError(`${name} needs --json with --template`)
  }
  if (typeof values['title'] === 'string') {
    if (values['title'].trim() === '') {
      throw new ActionError('the title must not be empty')
    }
    if (values['title'].length > MAX_TITLE_CHARS) {
      throw new ActionError(`the title must be at most ${MAX_TITLE_CHARS} characters`)
    }
  }
  if (typeof values['body'] === 'string' && values['body'].length > MAX_BODY_CHARS) {
    throw new ActionError(`the body must be at most ${MAX_BODY_CHARS} characters`)
  }

  if (action.api == null && action.graphql == null) {
    if (action.noRepo !== true && action.repoPositional == null && repo != null) {
      argv.push('--repo', repo)
    }
    if (trailingPositionals.length > 0) {
      // Keep caller-controlled strings after -- so a tag or workflow name cannot become a flag.
      argv.push('--', ...trailingPositionals)
    }
  }
  if (action.api?.jsonBody != null) {
    apiRequestBody(action, values)
  }
  return argv
}

/**
 * Build the ownership-check argv for a GraphQL action that declares a guard.
 *
 * @param name - The action name.
 * @param values - The validated action values.
 * @param repo - The repository the request was authorized for.
 * @returns The `gh api graphql` argv, or undefined when the action has no guard.
 */
export function buildGraphqlGuardArgv(
  name: string,
  values: ActionValues,
  repo: string,
): string[] | undefined {
  const action = getGhAction(name)
  const guard = action.graphql?.guard
  if (guard == null) {
    return undefined
  }
  const substitutions: Record<string, string> = {
    ...repositorySubstitutions(repo),
  }
  for (const spec of Object.values(guard.variables)) {
    const raw = values[spec.value]
    if (raw === undefined) {
      throw new ActionError(`${name} needs --${spec.value}`)
    }
    const positional = action.positionals.find(positional => positional.name === spec.value)
    substitutions[spec.value] =
      spec.type === 'Int' || positional?.type === 'number'
        ? String(asNumber(raw, spec.value))
        : asString(raw, spec.value)
  }
  return graphqlArgv(name, guard.query, guard.variables, substitutions)
}

/**
 * Read the repository a GraphQL guard response names.
 *
 * @param name - The action name.
 * @param stdout - What the guard query printed.
 * @returns The `owner/name`, or undefined when the shape is not what the guard declares.
 */
export function graphqlGuardTarget(name: string, stdout: string): string | undefined {
  const guard = getGhAction(name).graphql?.guard
  if (guard == null) {
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return undefined
  }
  let current: unknown = parsed
  for (const key of guard.path) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) {
      return undefined
    }
    current = (current as Record<string, unknown>)[key]
  }
  return typeof current === 'string' && current !== '' ? current : undefined
}

/** Whether a search term or qualifier value tries to set a repository scope. */
function hasScopedQualifier(value: unknown): boolean {
  return typeof value === 'string' && /(?:^|[\s(])-?(?:repo|org|user):/iu.test(value)
}

/** Validate and return one string flag value, including its fixed shape. */
function flagString(actionName: string, flag: FlagSpec, value: unknown): string {
  const text = asString(value, flag.name)
  if (flag.nonEmpty === true && text.trim() === '') {
    throw new ActionError(`${actionName} needs a non-empty --${flag.name}`)
  }
  if (
    flag.choices != null &&
    !flag.choices.some(choice => choice.toLowerCase() === text.toLowerCase())
  ) {
    throw new ActionError(`--${flag.name} must be one of ${flag.choices.join(', ')}`)
  }
  checkFlagFormat(flag, text)
  return flag.format === 'host' ? text.toLowerCase() : text
}

/** Check the fixed shape a flag value must have before it reaches gh. */
function checkFlagFormat(flag: FlagSpec, text: string): void {
  switch (flag.format) {
    case 'commit':
      if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(text)) {
        throw new ActionError(`--${flag.name} must be a full commit id`)
      }
      break
    case 'host':
      if (!HOST.test(text)) {
        throw new ActionError(`--${flag.name} must be a host name`)
      }
      break
    case 'path':
      if (!validRepositoryPath(text)) {
        throw new ActionError(`--${flag.name} must be a repository-relative file path`)
      }
      break
    case undefined:
      break
  }
}

/** Whether a path is a clean repository-relative file path. */
function validRepositoryPath(path: string): boolean {
  if (
    path === '' ||
    path.startsWith('/') ||
    path.endsWith('/') ||
    path.split('').some(character => {
      const code = character.codePointAt(0) as number
      return code <= 0x1f || code === 0x7f
    })
  ) {
    return false
  }
  return path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..')
}

/**
 * Convert one value to a positive integer.
 *
 * @param value - The caller's value.
 * @param label - The field name for the error.
 * @returns The integer.
 * @throws {ActionError} When the value is not a positive integer.
 */
function asNumber(value: unknown, label: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
    return value
  }
  if (typeof value === 'string' && /^[1-9][0-9]*$/.test(value)) {
    const parsed = Number(value)
    if (Number.isSafeInteger(parsed)) {
      return parsed
    }
  }
  throw new ActionError(`${label} must be a positive integer`)
}

/**
 * Convert one value to a string.
 *
 * @param value - The caller's value.
 * @param label - The flag name for the error.
 * @returns The string.
 * @throws {ActionError} When the value is not a string.
 */
function asString(value: unknown, label: string): string {
  if (typeof value === 'string') {
    return value
  }
  throw new ActionError(`${label} must be a string`)
}

/**
 * Convert one value to a list of strings.
 *
 * @param value - The caller's value.
 * @param label - The flag name for the error.
 * @returns The list.
 * @throws {ActionError} When the value is not a string or a list of strings.
 */
function asStringList(value: unknown, label: string): string[] {
  if (typeof value === 'string') {
    return [value]
  }
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) {
    return [...value]
  }
  throw new ActionError(`${label} must be a string or a list of strings`)
}
