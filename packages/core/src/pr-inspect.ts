/**
 * The fixed GitHub reads behind `gcb gh pr inspect` and their GitHub-native result.
 *
 * The queries are owned here, not supplied by a caller. The mapping keeps GitHub's own enum
 * spellings (OPEN, APPROVED, CHECK_RUN status and conclusion, ...) and only derives the fields the
 * panel needs: merge readiness, merge methods, branch updates, reviewer lists, checks and the
 * review-thread count. There are no DSH types in this module.
 */

/** Fixed GraphQL read for `gcb gh pr inspect`. */
export const PR_INSPECT_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    squashMergeAllowed
    mergeCommitAllowed
    rebaseMergeAllowed
    viewerPermission
    viewerDefaultMergeMethod
    pullRequest(number: $number) {
      number
      url
      title
      state
      isDraft
      updatedAt
      closedAt
      author { login avatarUrl }
      headRefName
      headRefOid
      baseRefName
      baseRefOid
      additions
      deletions
      mergeable
      mergeStateStatus
      reviewDecision
      viewerCanUpdateBranch
      canBeRebased
      reviewThreads(first: 100) { pageInfo { hasNextPage } nodes { isResolved } }
      reviewRequests(first: 25) { totalCount nodes { asCodeOwner requestedReviewer {
        __typename ... on User { login avatarUrl } ... on Bot { login avatarUrl } ... on Team { combinedSlug avatarUrl }
      } } }
      latestReviews(first: 25) { totalCount nodes { state commit { oid } author { __typename login avatarUrl } } }
      latestOpinionatedReviews(first: 25) { totalCount nodes { state commit { oid } author { __typename login avatarUrl } } }
      closingIssuesReferences(first: 25) { totalCount nodes { number title state url repository { name owner { login } } } }
      commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) {
        pageInfo { hasNextPage }
        nodes {
          __typename
          ... on CheckRun {
            id databaseId name status conclusion detailsUrl startedAt completedAt
            checkSuite { app { id } workflowRun { databaseId runAttempt event workflow { id name } } }
          }
          ... on StatusContext { context state targetUrl createdAt }
        }
      } } } } }
    }
  }
}`

/** Fixed lighter GraphQL read for `gcb gh pr inspect --brief`. */
export const PR_INSPECT_BRIEF_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      number
      url
      title
      state
      isDraft
      headRefOid
      mergeable
      reviewDecision
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
    }
  }
}`

/** The combined check outcome of a head commit. */
export type PrInspectChecksSummary = 'none' | 'pending' | 'success' | 'failure'

/** GitHub's mergeability value, with the conservative fallback GitHub itself leaves open. */
export type PrInspectMergeability = 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'

/** GitHub's aggregate review decision, or null when the base branch requires none. */
export type PrInspectReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null

/** GitHub-native merge method. */
export type PrInspectMergeMethod = 'MERGE' | 'SQUASH' | 'REBASE'

/** How the base branch's new commits can enter the head branch. */
export type PrInspectBranchUpdate = 'merge' | 'rebase'

/** One requested or reviewing account. */
export interface PrInspectReviewer {
  readonly kind: 'user' | 'bot' | 'team'
  readonly login: string
  readonly avatarUrl: string | null
  readonly requested: boolean
  readonly codeOwner: boolean
  readonly verdict: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | null
  readonly reviewedSha: string | null
}

/** One GitHub Actions check run. */
export interface PrInspectCheckRun {
  readonly kind: 'check_run'
  readonly name: string
  readonly status: string
  readonly conclusion: string | null
  readonly url: string | null
  readonly workflow: string | null
  readonly startedAt: string | null
  readonly completedAt: string | null
  readonly workflowRunId: number | null
}

/** One commit status context. */
export interface PrInspectStatus {
  readonly kind: 'status'
  readonly name: string
  readonly state: string
  readonly url: string | null
}

/** One entry of the head's check list. */
export type PrInspectCheck = PrInspectCheckRun | PrInspectStatus

/** One issue linked to the pull request. */
export interface PrInspectClosingIssue {
  readonly repository: { readonly owner: string; readonly name: string }
  readonly number: number
  readonly title: string
  readonly state: 'OPEN' | 'CLOSED'
  readonly url: string
}

/** The full JSON object `gcb gh pr inspect` prints. */
export interface PrInspectResult {
  readonly number: number
  readonly url: string
  readonly title: string
  readonly state: 'OPEN' | 'CLOSED' | 'MERGED'
  readonly isDraft: boolean
  readonly headRefName: string
  readonly headRefOid: string
  readonly baseRefName: string
  readonly baseRefOid: string
  readonly additions: number
  readonly deletions: number
  readonly mergeable: PrInspectMergeability
  readonly mergeStateStatus: string
  readonly mergeReady: boolean
  readonly mergeMethods: readonly PrInspectMergeMethod[]
  readonly branchUpdates: readonly PrInspectBranchUpdate[]
  readonly reviewDecision: PrInspectReviewDecision
  readonly author: { readonly login: string; readonly avatarUrl: string | null } | null
  readonly reviewers: readonly PrInspectReviewer[]
  readonly reviewersTruncated: boolean
  readonly checks: readonly PrInspectCheck[]
  readonly checksSummary: PrInspectChecksSummary
  readonly checksTruncated: boolean
  readonly reviewThreads: {
    readonly total: number
    readonly unresolved: number
    readonly truncated: boolean
  }
  readonly canRequestReviews: boolean
  readonly canRerunChecks: boolean
  readonly closingIssues: readonly PrInspectClosingIssue[]
  readonly closingIssuesTruncated: boolean
  readonly updatedAt: string
  readonly closedAt: string | null
}

/** The lighter JSON object `gcb gh pr inspect --brief` prints. */
export interface PrInspectBriefResult {
  readonly number: number
  readonly url: string
  readonly title: string
  readonly state: 'OPEN' | 'CLOSED' | 'MERGED'
  readonly isDraft: boolean
  readonly headRefOid: string
  readonly mergeable: PrInspectMergeability
  readonly reviewDecision: PrInspectReviewDecision
  readonly checksSummary: PrInspectChecksSummary
}

/** A response that did not carry the fields the fixed query asked for. */
class ShapeError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function shapeRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new ShapeError(`${label} is not an object`)
  }
  return value
}

function shapeString(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new ShapeError(`${label} is not a string`)
  }
  return value
}

function shapeNullableString(value: unknown, label: string): string | null {
  return value === null ? null : shapeString(value, label)
}

function shapeBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') {
    throw new ShapeError(`${label} is not a boolean`)
  }
  return value
}

function shapeArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new ShapeError(`${label} is not an array`)
  }
  return value
}

function shapeInteger(value: unknown, label: string, positive = false): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < (positive ? 1 : 0)) {
    throw new ShapeError(`${label} is not a ${positive ? 'positive' : 'non-negative'} integer`)
  }
  return value
}

function shapeNullableInteger(value: unknown, label: string): number | null {
  return value === null ? null : shapeInteger(value, label)
}

function shapeEnum<T extends string>(value: unknown, values: readonly T[], label: string): T {
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
    throw new ShapeError(`${label} is not one of ${values.join(', ')}`)
  }
  return value as T
}

function parseJsonObject(stdout: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(stdout)
  } catch {
    throw new ShapeError('the GitHub response is not JSON')
  }
  return shapeRecord(value, 'the GitHub response')
}

function repositoryAndPullRequest(stdout: string): {
  readonly repository: Record<string, unknown>
  readonly pullRequest: Record<string, unknown>
} {
  const body = parseJsonObject(stdout)
  const data = shapeRecord(body['data'], 'the GitHub response data')
  const repository = shapeRecord(data['repository'], 'the repository')
  const pullRequest = shapeRecord(repository['pullRequest'], 'the pull request')
  return { repository, pullRequest }
}

function normalizeMergeable(value: unknown): PrInspectMergeability {
  const mergeable = shapeString(value, 'mergeable')
  return mergeable === 'MERGEABLE' || mergeable === 'CONFLICTING' ? mergeable : 'UNKNOWN'
}

function normalizeReviewDecision(value: unknown): PrInspectReviewDecision {
  if (value === null) {
    return null
  }
  const decision = shapeString(value, 'reviewDecision')
  return decision === 'APPROVED' ||
    decision === 'CHANGES_REQUESTED' ||
    decision === 'REVIEW_REQUIRED'
    ? decision
    : null
}

function stateOf(value: unknown): 'OPEN' | 'CLOSED' | 'MERGED' {
  return shapeEnum(value, ['OPEN', 'CLOSED', 'MERGED'] as const, 'state')
}

function checksSummary(value: string | undefined): PrInspectChecksSummary {
  switch (value) {
    case undefined:
      return 'none'
    case 'SUCCESS':
      return 'success'
    case 'FAILURE':
    case 'ERROR':
      return 'failure'
    default:
      return 'pending'
  }
}

/** The repository's merge settings, or undefined when GitHub did not provide them. */
interface MergeSettings {
  readonly squashMergeAllowed: boolean
  readonly mergeCommitAllowed: boolean
  readonly rebaseMergeAllowed: boolean
  readonly viewerPermission: string | null
  readonly viewerDefaultMergeMethod: string
}

function parseMergeSettings(repository: Record<string, unknown>): MergeSettings | undefined {
  try {
    return {
      squashMergeAllowed: shapeBoolean(repository['squashMergeAllowed'], 'squashMergeAllowed'),
      mergeCommitAllowed: shapeBoolean(repository['mergeCommitAllowed'], 'mergeCommitAllowed'),
      rebaseMergeAllowed: shapeBoolean(repository['rebaseMergeAllowed'], 'rebaseMergeAllowed'),
      viewerPermission: shapeNullableString(repository['viewerPermission'], 'viewerPermission'),
      viewerDefaultMergeMethod: shapeString(
        repository['viewerDefaultMergeMethod'],
        'viewerDefaultMergeMethod',
      ),
    }
  } catch (error) {
    if (error instanceof ShapeError) {
      return undefined
    }
    throw error
  }
}

const MERGE_METHODS: readonly {
  readonly method: PrInspectMergeMethod
  readonly flag: keyof MergeSettings
}[] = [
  { method: 'SQUASH', flag: 'squashMergeAllowed' },
  { method: 'MERGE', flag: 'mergeCommitAllowed' },
  { method: 'REBASE', flag: 'rebaseMergeAllowed' },
]

const MERGEABLE_NOW: ReadonlySet<string> = new Set(['CLEAN', 'HAS_HOOKS', 'UNSTABLE'])
const MERGERS: ReadonlySet<string> = new Set(['ADMIN', 'MAINTAIN', 'WRITE'])
const TRIAGERS: ReadonlySet<string> = new Set(['ADMIN', 'MAINTAIN', 'WRITE', 'TRIAGE'])
const REVIEW_VERDICTS: ReadonlySet<string> = new Set([
  'APPROVED',
  'CHANGES_REQUESTED',
  'COMMENTED',
  'DISMISSED',
])
function mergeMethods(settings: MergeSettings | undefined): PrInspectMergeMethod[] {
  if (settings === undefined) {
    return []
  }
  const allowed = MERGE_METHODS.filter(entry => settings[entry.flag] === true)
  const usual = allowed.filter(entry => entry.method === settings.viewerDefaultMergeMethod)
  return [...usual, ...allowed.filter(entry => !usual.includes(entry))].map(entry => entry.method)
}

function parseAuthor(
  value: unknown,
): { readonly login: string; readonly avatarUrl: string | null } | null {
  if (value === null) {
    return null
  }
  const author = shapeRecord(value, 'author')
  return {
    login: shapeString(author['login'], 'author.login'),
    avatarUrl: shapeNullableString(author['avatarUrl'], 'author.avatarUrl'),
  }
}

interface ParsedReview {
  readonly state: string
  readonly oid: string | null
  readonly author: {
    readonly typename: string
    readonly login: string
    readonly avatarUrl: string | null
  } | null
}

function parseReview(value: unknown): ParsedReview {
  const review = shapeRecord(value, 'review')
  const commitRaw = review['commit']
  const oid =
    commitRaw === null
      ? null
      : shapeString(shapeRecord(commitRaw, 'review.commit')['oid'], 'review.commit.oid')
  const authorRaw = review['author']
  let author: ParsedReview['author'] = null
  if (authorRaw !== null) {
    const actor = shapeRecord(authorRaw, 'review.author')
    author = {
      typename: shapeString(actor['__typename'], 'review.author.__typename'),
      login: shapeString(actor['login'], 'review.author.login'),
      avatarUrl: shapeNullableString(actor['avatarUrl'], 'review.author.avatarUrl'),
    }
  }
  return { state: shapeString(review['state'], 'review.state'), oid, author }
}

interface ParsedReviewConnection {
  readonly totalCount: number
  readonly nodes: ParsedReview[]
}

function parseReviewConnection(value: unknown): ParsedReviewConnection {
  const connection = shapeRecord(value, 'review connection')
  return {
    totalCount: shapeInteger(connection['totalCount'], 'review totalCount'),
    nodes: shapeArray(connection['nodes'], 'review nodes').map(parseReview),
  }
}

interface ParsedRequestedReviewer {
  readonly typename: string
  readonly login?: string
  readonly combinedSlug?: string
  readonly avatarUrl?: string | null
}

interface ParsedReviewRequest {
  readonly asCodeOwner: boolean
  readonly requestedReviewer: ParsedRequestedReviewer | null
}

function parseReviewRequest(value: unknown): ParsedReviewRequest {
  const request = shapeRecord(value, 'review request')
  const reviewerRaw = request['requestedReviewer']
  let requestedReviewer: ParsedRequestedReviewer | null = null
  if (reviewerRaw !== null) {
    const reviewer = shapeRecord(reviewerRaw, 'requestedReviewer')
    requestedReviewer = {
      typename: shapeString(reviewer['__typename'], 'requestedReviewer.__typename'),
      ...(reviewer['login'] === undefined
        ? {}
        : { login: shapeString(reviewer['login'], 'requestedReviewer.login') }),
      ...(reviewer['combinedSlug'] === undefined
        ? {}
        : {
            combinedSlug: shapeString(reviewer['combinedSlug'], 'requestedReviewer.combinedSlug'),
          }),
      ...(reviewer['avatarUrl'] === undefined
        ? {}
        : {
            avatarUrl: shapeNullableString(reviewer['avatarUrl'], 'requestedReviewer.avatarUrl'),
          }),
    }
  }
  return {
    asCodeOwner: shapeBoolean(request['asCodeOwner'], 'review request asCodeOwner'),
    requestedReviewer,
  }
}

function parseReviewRequests(value: unknown): {
  readonly totalCount: number
  readonly nodes: ParsedReviewRequest[]
} {
  const connection = shapeRecord(value, 'review requests')
  return {
    totalCount: shapeInteger(connection['totalCount'], 'review requests totalCount'),
    nodes: shapeArray(connection['nodes'], 'review requests nodes').map(parseReviewRequest),
  }
}

function reviewersOf(
  author: { readonly login: string } | null,
  reviewRequests: { readonly totalCount: number; readonly nodes: ParsedReviewRequest[] },
  latestReviews: ParsedReviewConnection,
  latestOpinionatedReviews: ParsedReviewConnection,
): { readonly reviewers: PrInspectReviewer[]; readonly truncated: boolean } {
  const reviewers = new Map<string, PrInspectReviewer>()
  const keyOf = (kind: PrInspectReviewer['kind'], login: string): string =>
    `${kind}:${login.toLowerCase()}`
  for (const request of reviewRequests.nodes) {
    const reviewer = request.requestedReviewer
    const kind =
      reviewer?.typename === 'User'
        ? 'user'
        : reviewer?.typename === 'Bot'
          ? 'bot'
          : reviewer?.typename === 'Team'
            ? 'team'
            : undefined
    const login = kind === 'team' ? reviewer?.combinedSlug : reviewer?.login
    if (kind === undefined || login === undefined) {
      continue
    }
    reviewers.set(keyOf(kind, login), {
      kind,
      login,
      avatarUrl: reviewer?.avatarUrl ?? null,
      requested: true,
      codeOwner: request.asCodeOwner,
      verdict: null,
      reviewedSha: null,
    })
  }
  const authorLogin = author?.login.toLowerCase()
  for (const review of [...latestReviews.nodes, ...latestOpinionatedReviews.nodes]) {
    if (!REVIEW_VERDICTS.has(review.state)) {
      continue
    }
    const account = review.author
    if (account === null || account.login.toLowerCase() === authorLogin) {
      continue
    }
    const kind = account.typename === 'Bot' ? 'bot' : 'user'
    const key = keyOf(kind, account.login)
    const known = reviewers.get(key)
    reviewers.set(key, {
      kind,
      login: account.login,
      avatarUrl: known?.avatarUrl ?? account.avatarUrl,
      requested: known?.requested ?? false,
      codeOwner: known?.codeOwner ?? false,
      verdict: review.state as PrInspectReviewer['verdict'],
      reviewedSha: review.oid,
    })
  }
  return {
    reviewers: [...reviewers.values()],
    truncated: [reviewRequests, latestReviews, latestOpinionatedReviews].some(
      connection => connection.totalCount > connection.nodes.length,
    ),
  }
}

function parseClosingIssue(value: unknown): PrInspectClosingIssue {
  const issue = shapeRecord(value, 'closing issue')
  const repository = shapeRecord(issue['repository'], 'closing issue repository')
  const owner = shapeRecord(repository['owner'], 'closing issue owner')
  const state = shapeString(issue['state'], 'closing issue state')
  return {
    repository: {
      owner: shapeString(owner['login'], 'closing issue owner.login'),
      name: shapeString(repository['name'], 'closing issue repository.name'),
    },
    number: shapeInteger(issue['number'], 'closing issue number', true),
    title: shapeString(issue['title'], 'closing issue title'),
    state: state === 'OPEN' ? 'OPEN' : 'CLOSED',
    url: shapeString(issue['url'], 'closing issue url'),
  }
}

interface ParsedCheckRun {
  readonly id: string
  readonly databaseId: number | null
  readonly name: string
  readonly status: string
  readonly conclusion: string | null
  readonly detailsUrl: string | null
  readonly startedAt: string | null
  readonly completedAt: string | null
  readonly appId: string | undefined
  readonly workflowRun: {
    readonly databaseId: number | null
    readonly runAttempt: number
    readonly event: string
    readonly workflow: { readonly id: string; readonly name: string }
  } | null
}

function parseCheckRun(value: Record<string, unknown>): ParsedCheckRun {
  const suiteRaw = value['checkSuite']
  let appId: string | undefined
  let workflowRun: ParsedCheckRun['workflowRun'] = null
  if (suiteRaw !== null) {
    const suite = shapeRecord(suiteRaw, 'checkSuite')
    const appRaw = suite['app']
    if (appRaw !== null) {
      appId = shapeString(shapeRecord(appRaw, 'checkSuite.app')['id'], 'checkSuite.app.id')
    }
    const runRaw = suite['workflowRun']
    if (runRaw !== null) {
      const run = shapeRecord(runRaw, 'checkSuite.workflowRun')
      const workflowRaw = run['workflow']
      const workflow = shapeRecord(workflowRaw, 'checkSuite.workflowRun.workflow')
      workflowRun = {
        databaseId: shapeNullableInteger(run['databaseId'], 'workflowRun.databaseId'),
        runAttempt:
          run['runAttempt'] === undefined || run['runAttempt'] === null
            ? 0
            : shapeInteger(run['runAttempt'], 'workflowRun.runAttempt'),
        event: shapeString(run['event'], 'workflowRun.event'),
        workflow: {
          id: shapeString(workflow['id'], 'workflow.id'),
          name: shapeString(workflow['name'], 'workflow.name'),
        },
      }
    }
  }
  return {
    id: shapeString(value['id'], 'checkRun.id'),
    databaseId: shapeNullableInteger(value['databaseId'], 'checkRun.databaseId'),
    name: shapeString(value['name'], 'checkRun.name'),
    status: shapeString(value['status'], 'checkRun.status'),
    conclusion: shapeNullableString(value['conclusion'], 'checkRun.conclusion'),
    detailsUrl: shapeNullableString(value['detailsUrl'], 'checkRun.detailsUrl'),
    startedAt: shapeNullableString(value['startedAt'], 'checkRun.startedAt'),
    completedAt: shapeNullableString(value['completedAt'], 'checkRun.completedAt'),
    appId,
    workflowRun,
  }
}

interface ParsedStatusContext {
  readonly context: string
  readonly state: string
  readonly targetUrl: string | null
  readonly createdAt: string
}

function parseStatusContext(value: Record<string, unknown>): ParsedStatusContext {
  const createdAt = shapeString(value['createdAt'], 'statusContext.createdAt')
  if (Number.isNaN(Date.parse(createdAt))) {
    throw new ShapeError('statusContext.createdAt is not a date')
  }
  return {
    context: shapeString(value['context'], 'statusContext.context'),
    state: shapeString(value['state'], 'statusContext.state'),
    targetUrl: shapeNullableString(value['targetUrl'], 'statusContext.targetUrl'),
    createdAt,
  }
}

function checkRunState(status: string, conclusion: string | null): string {
  if (status !== 'COMPLETED') {
    return 'pending'
  }
  if (conclusion === 'SUCCESS') {
    return 'success'
  }
  if (
    conclusion === 'ACTION_REQUIRED' ||
    conclusion === 'FAILURE' ||
    conclusion === 'TIMED_OUT' ||
    conclusion === 'STARTUP_FAILURE'
  ) {
    return 'failure'
  }
  if (conclusion === 'CANCELLED') {
    return 'cancelled'
  }
  if (conclusion === 'SKIPPED') {
    return 'skipped'
  }
  if (conclusion === 'NEUTRAL') {
    return 'neutral'
  }
  return 'pending'
}

function statusContextState(state: string): string {
  if (state === 'SUCCESS') {
    return 'success'
  }
  if (state === 'FAILURE' || state === 'ERROR') {
    return 'failure'
  }
  return 'pending'
}

interface MappedChecks {
  readonly checks: PrInspectCheck[]
  readonly summary: PrInspectChecksSummary
  readonly truncated: boolean
}

interface Rollup {
  readonly state: string
  readonly pageInfo: { readonly hasNextPage: boolean }
  readonly nodes: unknown[]
}

function parseRollup(value: unknown): Rollup | null | undefined {
  if (value === undefined || value === null) {
    return value
  }
  const rollup = shapeRecord(value, 'statusCheckRollup')
  const contexts = shapeRecord(rollup['contexts'], 'statusCheckRollup.contexts')
  const pageInfo = shapeRecord(contexts['pageInfo'], 'statusCheckRollup.contexts.pageInfo')
  return {
    state: shapeString(rollup['state'], 'statusCheckRollup.state'),
    pageInfo: {
      hasNextPage: shapeBoolean(
        pageInfo['hasNextPage'],
        'statusCheckRollup.contexts.pageInfo.hasNextPage',
      ),
    },
    nodes: shapeArray(contexts['nodes'], 'statusCheckRollup.contexts.nodes'),
  }
}

function mapChecks(rollup: Rollup | null | undefined): MappedChecks {
  const latest = new Map<
    string,
    { readonly order: number; readonly check: PrInspectCheck; readonly state: string }
  >()
  let unknownContext = false
  const parsed: (
    | { readonly kind: 'check_run'; readonly run: ParsedCheckRun; readonly state: string }
    | { readonly kind: 'status'; readonly context: ParsedStatusContext; readonly state: string }
  )[] = []
  const retain = (key: string, order: number, check: PrInspectCheck, state: string): void => {
    const previous = latest.get(key)
    if (previous === undefined || order > previous.order) {
      latest.set(key, { order, check, state })
    }
  }
  for (const node of rollup?.nodes ?? []) {
    const typename = isRecord(node) ? node['__typename'] : undefined
    if (typename === 'CheckRun') {
      try {
        const run = parseCheckRun(shapeRecord(node, 'checkRun'))
        parsed.push({ kind: 'check_run', run, state: checkRunState(run.status, run.conclusion) })
      } catch (error) {
        if (error instanceof ShapeError) {
          throw new ShapeError('unexpected GitHub check fields')
        }
        throw error
      }
      continue
    }
    if (typename === 'StatusContext') {
      try {
        const context = parseStatusContext(shapeRecord(node, 'statusContext'))
        parsed.push({ kind: 'status', context, state: statusContextState(context.state) })
      } catch (error) {
        if (error instanceof ShapeError) {
          throw new ShapeError('unexpected GitHub check fields')
        }
        throw error
      }
      continue
    }
    unknownContext = true
  }
  // A check's stable identity is its name, app, workflow and event. The rollup can retain
  // superseded runs and attempts, so select the newest execution (workflow run plus attempt) of
  // each stable identity by its highest check-run database id.
  const newest = new Map<
    string,
    { readonly databaseId: number; readonly runId: number; readonly runAttempt: number }
  >()
  for (const entry of parsed) {
    if (entry.kind !== 'check_run') {
      continue
    }
    const run = entry.run
    const workflow = run.workflowRun
    if (run.databaseId === null || workflow === null || workflow.databaseId === null) {
      continue
    }
    const group = JSON.stringify(['run', run.name, run.appId, workflow.workflow.id, workflow.event])
    const previous = newest.get(group)
    if (previous === undefined || run.databaseId > previous.databaseId) {
      newest.set(group, {
        databaseId: run.databaseId,
        runId: workflow.databaseId,
        runAttempt: workflow.runAttempt,
      })
    }
  }
  const checkOf = (run: ParsedCheckRun): PrInspectCheck => {
    const workflow = run.workflowRun
    return {
      kind: 'check_run',
      name: run.name,
      status: run.status,
      conclusion: run.conclusion,
      url: run.detailsUrl,
      workflow: workflow?.workflow.name ?? null,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      workflowRunId: workflow?.databaseId ?? null,
    }
  }
  for (const entry of parsed) {
    if (entry.kind === 'status') {
      retain(
        JSON.stringify(['status', entry.context.context]),
        Date.parse(entry.context.createdAt),
        {
          kind: 'status',
          name: entry.context.context,
          state: entry.context.state,
          url: entry.context.targetUrl,
        },
        entry.state,
      )
      continue
    }
    const run = entry.run
    const workflow = run.workflowRun
    if (run.databaseId === null) {
      retain(JSON.stringify(['unranked-run', run.id]), 0, checkOf(run), entry.state)
      continue
    }
    if (workflow === null || workflow.databaseId === null) {
      // No workflow attempt identity: fall back to the stable check identity's highest database id.
      retain(
        JSON.stringify(['run', run.name, run.appId, workflow?.workflow.id, workflow?.event]),
        run.databaseId,
        checkOf(run),
        entry.state,
      )
      continue
    }
    const group = JSON.stringify(['run', run.name, run.appId, workflow.workflow.id, workflow.event])
    const current = newest.get(group)
    if (
      current !== undefined &&
      (workflow.databaseId !== current.runId || workflow.runAttempt !== current.runAttempt)
    ) {
      continue
    }
    // Every job in the newest execution of this stable identity stays, including same-named
    // sibling jobs; the check run's own database id keeps them distinct.
    retain(
      JSON.stringify(['job', group, workflow.databaseId, workflow.runAttempt, run.databaseId]),
      run.databaseId,
      checkOf(run),
      entry.state,
    )
  }
  const entries = [...latest.values()]
  const truncated = rollup?.pageInfo.hasNextPage ?? false
  const summary: PrInspectChecksSummary =
    truncated || unknownContext || entries.length === 0
      ? checksSummary(rollup?.state)
      : entries.some(entry => entry.state === 'failure' || entry.state === 'cancelled')
        ? 'failure'
        : entries.some(entry => entry.state === 'pending')
          ? 'pending'
          : 'success'
  return {
    checks: entries.map(entry => entry.check),
    summary,
    truncated,
  }
}

function parseReviewThreads(value: unknown): {
  readonly total: number
  readonly unresolved: number
  readonly truncated: boolean
} {
  const connection = shapeRecord(value, 'reviewThreads')
  const pageInfo = shapeRecord(connection['pageInfo'], 'reviewThreads.pageInfo')
  const nodes = shapeArray(connection['nodes'], 'reviewThreads.nodes').map(node => {
    const thread = shapeRecord(node, 'reviewThread')
    return shapeBoolean(thread['isResolved'], 'reviewThread.isResolved')
  })
  return {
    total: nodes.length,
    unresolved: nodes.filter(resolved => !resolved).length,
    truncated: shapeBoolean(pageInfo['hasNextPage'], 'reviewThreads.pageInfo.hasNextPage'),
  }
}

function parseFullResult(stdout: string): PrInspectResult {
  const { repository, pullRequest } = repositoryAndPullRequest(stdout)
  const settings = parseMergeSettings(repository)
  const state = stateOf(pullRequest['state'])
  const isDraft = shapeBoolean(pullRequest['isDraft'], 'isDraft')
  const mergeable = normalizeMergeable(pullRequest['mergeable'])
  const mergeStateStatus = shapeString(pullRequest['mergeStateStatus'], 'mergeStateStatus')
  const reviewDecision = normalizeReviewDecision(pullRequest['reviewDecision'])
  const author = parseAuthor(pullRequest['author'])
  const reviewRequests = parseReviewRequests(pullRequest['reviewRequests'])
  const latestReviews = parseReviewConnection(pullRequest['latestReviews'])
  const latestOpinionatedReviews = parseReviewConnection(pullRequest['latestOpinionatedReviews'])
  const closingConnection = shapeRecord(
    pullRequest['closingIssuesReferences'],
    'closingIssuesReferences',
  )
  const closingNodes = shapeArray(closingConnection['nodes'], 'closingIssuesReferences.nodes').map(
    parseClosingIssue,
  )
  const closingTotal = shapeInteger(
    closingConnection['totalCount'],
    'closingIssuesReferences.totalCount',
  )
  const commits = shapeRecord(pullRequest['commits'], 'commits')
  const commitNodes = shapeArray(commits['nodes'], 'commits.nodes')
  let rollup: Rollup | null | undefined
  const firstCommit = commitNodes[0]
  if (firstCommit !== undefined) {
    const commit = shapeRecord(shapeRecord(firstCommit, 'commit entry')['commit'], 'commit')
    rollup = parseRollup(commit['statusCheckRollup'])
  }
  const mappedChecks = mapChecks(rollup)
  const reviewerData = reviewersOf(author, reviewRequests, latestReviews, latestOpinionatedReviews)
  const permission = settings?.viewerPermission ?? ''
  const open = state === 'OPEN'
  return {
    number: shapeInteger(pullRequest['number'], 'number', true),
    url: shapeString(pullRequest['url'], 'url'),
    title: shapeString(pullRequest['title'], 'title'),
    state,
    isDraft,
    headRefName: shapeString(pullRequest['headRefName'], 'headRefName'),
    headRefOid: shapeString(pullRequest['headRefOid'], 'headRefOid'),
    baseRefName: shapeString(pullRequest['baseRefName'], 'baseRefName'),
    baseRefOid: shapeString(pullRequest['baseRefOid'], 'baseRefOid'),
    additions: shapeInteger(pullRequest['additions'], 'additions'),
    deletions: shapeInteger(pullRequest['deletions'], 'deletions'),
    mergeable,
    mergeStateStatus,
    mergeReady:
      settings !== undefined &&
      MERGERS.has(permission) &&
      state === 'OPEN' &&
      !isDraft &&
      MERGEABLE_NOW.has(mergeStateStatus),
    mergeMethods: mergeMethods(settings),
    branchUpdates:
      !open ||
      shapeBoolean(pullRequest['viewerCanUpdateBranch'], 'viewerCanUpdateBranch') !== true ||
      mergeable === 'CONFLICTING'
        ? []
        : shapeBoolean(pullRequest['canBeRebased'], 'canBeRebased') === true
          ? ['merge', 'rebase']
          : ['merge'],
    reviewDecision,
    author,
    reviewers: reviewerData.reviewers,
    reviewersTruncated: reviewerData.truncated,
    checks: mappedChecks.checks,
    checksSummary: mappedChecks.summary,
    checksTruncated: mappedChecks.truncated,
    reviewThreads: parseReviewThreads(pullRequest['reviewThreads']),
    canRequestReviews: open && TRIAGERS.has(permission),
    canRerunChecks: MERGERS.has(permission),
    closingIssues: closingNodes,
    closingIssuesTruncated: closingTotal > closingNodes.length,
    updatedAt: shapeString(pullRequest['updatedAt'], 'updatedAt'),
    closedAt: shapeNullableString(pullRequest['closedAt'], 'closedAt'),
  }
}

function briefRollupState(pullRequest: Record<string, unknown>): string | undefined {
  const commits = shapeRecord(pullRequest['commits'], 'commits')
  const nodes = shapeArray(commits['nodes'], 'commits.nodes')
  let state: string | undefined
  for (const [index, node] of nodes.entries()) {
    const commit = shapeRecord(shapeRecord(node, 'commit entry')['commit'], 'commit')
    const rollupRaw = commit['statusCheckRollup']
    if (rollupRaw === null) {
      continue
    }
    const rollup = shapeRecord(rollupRaw, 'statusCheckRollup')
    const current = shapeString(rollup['state'], 'statusCheckRollup.state')
    if (index === 0) {
      state = current
    }
  }
  return state
}

function parseBriefResult(stdout: string): PrInspectBriefResult {
  const { pullRequest } = repositoryAndPullRequest(stdout)
  return {
    number: shapeInteger(pullRequest['number'], 'number', true),
    url: shapeString(pullRequest['url'], 'url'),
    title: shapeString(pullRequest['title'], 'title'),
    state: stateOf(pullRequest['state']),
    isDraft: shapeBoolean(pullRequest['isDraft'], 'isDraft'),
    headRefOid: shapeString(pullRequest['headRefOid'], 'headRefOid'),
    mergeable: normalizeMergeable(pullRequest['mergeable']),
    reviewDecision: normalizeReviewDecision(pullRequest['reviewDecision']),
    checksSummary: checksSummary(briefRollupState(pullRequest)),
  }
}

/**
 * Read one `pr inspect` response into its public object.
 *
 * @param stdout - What `gh api graphql` printed.
 * @param brief - Whether the lighter `--brief` shape was asked for.
 * @returns The GitHub-native result object.
 * @throws When the response is missing the fields the fixed query asked for.
 */
export function readPrInspect(
  stdout: string,
  brief: boolean,
): PrInspectResult | PrInspectBriefResult {
  try {
    return brief ? parseBriefResult(stdout) : parseFullResult(stdout)
  } catch (error) {
    if (error instanceof ShapeError) {
      throw new Error(`pr inspect: ${error.message}`, { cause: error })
    }
    throw error
  }
}

/**
 * Shape the `pr inspect` output as the one JSON line the command prints.
 *
 * @param stdout - What `gh api graphql` printed.
 * @param brief - Whether the lighter `--brief` shape was asked for.
 * @returns One JSON object followed by a newline.
 */
export function shapePrInspectOutput(stdout: string, brief: boolean): string {
  return `${JSON.stringify(readPrInspect(stdout, brief))}\n`
}
