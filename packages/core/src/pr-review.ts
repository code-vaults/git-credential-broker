/**
 * Fixed GraphQL documents and result shaping for the review-thread and status actions.
 *
 * The queries are owned here, never supplied by a caller. The report format keeps the one the
 * flag-only `pr` lifecycle printed, so moving those actions into the catalog does not change what a
 * reader sees.
 */

/** Fixed GraphQL read for `pr:threads`. */
export const PR_THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:50){totalCount nodes{id isResolved path line comments(first:10){nodes{databaseId author{login} body}}}}}}}`

/**
 * Fixed GraphQL read for `pr:status-report`: state, mergeability and the head commit's workflow
 * runs.
 */
export const PR_STATUS_QUERY = `query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){number state isDraft url mergeStateStatus commits(last:1){nodes{commit{checkSuites(first:20){nodes{conclusion status workflowRun{workflow{name}}}}}}}}}}`

/** Fixed GraphQL mutation for `pr:resolve`. */
export const PR_RESOLVE_MUTATION = `mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{isResolved}}}`

/** Fixed ownership check run before `pr:resolve`: the allowlist binds repositories, not node ids. */
export const PR_RESOLVE_GUARD_QUERY = `query($threadId:ID!){node(id:$threadId){... on PullRequestReviewThread{pullRequest{repository{nameWithOwner}}}}}`

/** Parse one GraphQL response, refusing a GraphQL-level error instead of reading it as empty data. */
function graphqlData(stdout: string, subject: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new Error(`GitHub did not answer with ${subject} JSON`)
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error(`GitHub did not answer with ${subject} JSON`)
  }
  if (Array.isArray((parsed as { errors?: unknown }).errors)) {
    if ((parsed as { errors: unknown[] }).errors.length > 0) {
      throw new Error(`GitHub refused to read ${subject}`)
    }
  }
  const data = (parsed as { data?: unknown }).data
  if (data === null || typeof data !== 'object') {
    throw new Error(`GitHub did not answer with ${subject} data`)
  }
  return data as Record<string, unknown>
}

/** The report the review-thread action prints, preserving the legacy layout and filtering. */
export function shapePrThreadsOutput(stdout: string): string {
  const data = graphqlData(stdout, 'review-thread')
  const repository = data['repository'] as Record<string, unknown> | null | undefined
  const pullRequest = repository?.['pullRequest'] as Record<string, unknown> | null | undefined
  const threads = pullRequest?.['reviewThreads'] as Record<string, unknown> | null | undefined
  if (threads == null) {
    throw new Error('GitHub did not answer with reviewThreads')
  }
  if (!Array.isArray(threads['nodes'])) {
    throw new Error('GitHub did not answer with reviewThreads.nodes')
  }
  const totalCount = threads['totalCount']
  if (typeof totalCount !== 'number' || !Number.isInteger(totalCount) || totalCount < 0) {
    throw new Error('GitHub did not answer with reviewThreads.totalCount')
  }
  const nodes = threads['nodes']
  if (totalCount > 0 && nodes.length === 0) {
    throw new Error('GitHub answered with a thread count but no threads')
  }
  const report: string[] = []
  for (const rawNode of nodes as unknown[]) {
    const node = (rawNode ?? {}) as {
      id?: unknown
      isResolved?: unknown
      path?: unknown
      line?: unknown
      comments?: { nodes?: unknown }
    }
    if (typeof node.id !== 'string' || node.id === '') {
      throw new Error('GitHub did not answer with a review-thread id')
    }
    report.push(
      `${node.isResolved === true ? 'resolved' : 'open    '} ${node.id}  ${String(node.path ?? '')}:${String(node.line ?? '')}`,
    )
    const comments = node.comments?.nodes
    if (!Array.isArray(comments)) {
      throw new Error('GitHub did not answer with review-thread comments')
    }
    for (const rawComment of comments as unknown[]) {
      const comment = (rawComment ?? {}) as {
        databaseId?: unknown
        author?: { login?: unknown }
        body?: unknown
      }
      if (typeof comment.body !== 'string') {
        throw new Error('GitHub did not answer with a review-comment body')
      }
      const bodyLines = comment.body.split('\n')
      const kept: string[] = []
      let inFence = false
      for (const raw of bodyLines) {
        const line = raw.trim()
        if (line.startsWith('```')) {
          inFence = !inFence
          continue
        }
        if (inFence) {
          continue
        }
        if (
          /^(🏁|🔎|⚙️|🌐|💡|💬|🔗|Repository:|Length of output:|Proposed fix$|---$|_?\s*[🔒📐🎯🩺🟡🟠])/u.test(
            line,
          )
        ) {
          continue
        }
        kept.push(line.replace(/<\/?[a-z][^>]*>/gi, '').trim())
      }
      const visible = kept.filter(line => line !== '')
      const shown = visible.slice(0, 14)
      const more =
        visible.length > shown.length ? ` (+${visible.length - shown.length} more lines)` : ''
      report.push(
        `    ${String(comment.databaseId ?? '')} @${String(comment.author?.login ?? '?')}:${more}`,
      )
      for (const line of shown) {
        report.push(`      ${line.slice(0, 300)}`)
      }
    }
  }
  if (totalCount > nodes.length) {
    report.push(
      `... and ${totalCount - nodes.length} more: this asks for the first 50 threads, and the first 10 comments of each`,
    )
  }
  return report.length > 0 ? report.join('\n') : 'no review threads on this pull request'
}

/** The report the status action prints: state, mergeability, URL and workflow runs. */
export function shapePrStatusOutput(stdout: string): string {
  const data = graphqlData(stdout, 'pull-request status')
  const repository = data['repository'] as Record<string, unknown> | null | undefined
  const pullRequest = repository?.['pullRequest'] as Record<string, unknown> | null | undefined
  if (pullRequest == null) {
    throw new Error('GitHub did not answer with the pull request')
  }
  const number = pullRequest['number']
  const state = pullRequest['state']
  const url = pullRequest['url']
  if (typeof number !== 'number' || typeof state !== 'string' || typeof url !== 'string') {
    throw new Error('GitHub did not answer with a pull request')
  }
  const merged = state === 'MERGED'
  const stateText = merged ? 'merged' : state.toLowerCase()
  const lines = [
    `#${String(number)} ${merged ? 'closed (merged)' : stateText}${pullRequest['isDraft'] === true ? ' (draft)' : ''}`,
    url,
  ]
  if (typeof pullRequest['mergeStateStatus'] === 'string') {
    lines.push(`mergeable: ${(pullRequest['mergeStateStatus'] as string).toLowerCase()}`)
  }
  const runs: string[] = []
  const commits = pullRequest['commits'] as { nodes?: unknown } | null | undefined
  const commitNodes = Array.isArray(commits?.nodes) ? (commits.nodes as unknown[]) : []
  const last = (commitNodes[0] ?? {}) as { commit?: { checkSuites?: { nodes?: unknown } } }
  const suites = last.commit?.checkSuites?.nodes
  if (Array.isArray(suites)) {
    for (const rawSuite of suites as unknown[]) {
      const suite = (rawSuite ?? {}) as {
        conclusion?: unknown
        status?: unknown
        workflowRun?: { workflow?: { name?: unknown } } | null
      }
      const name = suite.workflowRun?.workflow?.name
      if (typeof name !== 'string' || name === '') {
        continue
      }
      runs.push(`run ${name}: ${String(suite.conclusion ?? suite.status ?? '?')}`)
    }
  }
  if (runs.length > 0) {
    lines.push(...runs)
  } else {
    lines.push('no workflow run for that commit yet')
  }
  return lines.join('\n')
}
