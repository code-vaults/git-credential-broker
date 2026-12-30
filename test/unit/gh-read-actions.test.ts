/** The fixed read-only gh actions: canonical argv, validation, and the pr inspect GitHub shape. */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  actionHostProblem,
  buildGhArgv,
  GH_ACTIONS,
  getGhAction,
} from '../../packages/core/src/actions.ts'
import { shapeGhActionOutput } from '../../packages/core/src/gh-output.ts'
import { ghVersionAtLeast } from '../../packages/core/src/gh-version.ts'
import {
  PR_INSPECT_BRIEF_QUERY,
  PR_INSPECT_QUERY,
  readPrInspect,
  shapePrInspectOutput,
} from '../../packages/core/src/pr-inspect.ts'

const HEAD_A = 'a'.repeat(40)
const HEAD_B = 'b'.repeat(40)
const UPDATED = '2026-12-15T10:00:00Z'
const STARTED = '2026-12-15T09:00:00Z'
const COMPLETED = '2026-12-15T09:05:00Z'

const SETTINGS = {
  squashMergeAllowed: true,
  mergeCommitAllowed: false,
  rebaseMergeAllowed: true,
  viewerPermission: 'ADMIN',
  viewerDefaultMergeMethod: 'SQUASH',
}

function checkRun(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    __typename: 'CheckRun',
    id: 'CR_1',
    databaseId: 101,
    name: 'CI',
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    detailsUrl: 'https://ci.example/run/1',
    startedAt: STARTED,
    completedAt: COMPLETED,
    checkSuite: {
      app: { id: 'APP_1' },
      workflowRun: {
        databaseId: 42,
        event: 'push',
        workflow: { id: 'WF_1', name: 'ci' },
      },
    },
    ...overrides,
  }
}

function checkRunInWorkflow(
  overrides: Record<string, unknown>,
  workflow: {
    readonly appId?: string
    readonly workflowId?: string
    readonly workflowName?: string
    readonly event?: string
    readonly runId?: number
  } = {},
): Record<string, unknown> {
  return checkRun({
    ...overrides,
    checkSuite: {
      app: { id: workflow.appId ?? 'APP_1' },
      workflowRun: {
        databaseId: workflow.runId ?? 42,
        event: workflow.event ?? 'push',
        workflow: { id: workflow.workflowId ?? 'WF_1', name: workflow.workflowName ?? 'ci' },
      },
    },
  })
}

function statusContext(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    __typename: 'StatusContext',
    context: 'ci/legacy',
    state: 'SUCCESS',
    targetUrl: null,
    createdAt: STARTED,
    ...overrides,
  }
}

function pullRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 7,
    url: 'https://github.com/acme/widget/pull/7',
    title: 'A PR',
    state: 'OPEN',
    isDraft: false,
    updatedAt: UPDATED,
    closedAt: null,
    author: { login: 'alice', avatarUrl: 'https://avatars.example/alice' },
    headRefName: 'feat/x',
    headRefOid: HEAD_A,
    baseRefName: 'main',
    baseRefOid: HEAD_B,
    additions: 10,
    deletions: 2,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: 'APPROVED',
    viewerCanUpdateBranch: true,
    canBeRebased: true,
    reviewThreads: {
      pageInfo: { hasNextPage: false },
      nodes: [{ isResolved: false }, { isResolved: true }],
    },
    reviewRequests: {
      totalCount: 1,
      nodes: [
        {
          asCodeOwner: true,
          requestedReviewer: {
            __typename: 'User',
            login: 'bob',
            avatarUrl: 'https://avatars.example/bob',
          },
        },
      ],
    },
    latestReviews: {
      totalCount: 1,
      nodes: [
        {
          state: 'APPROVED',
          commit: { oid: HEAD_A },
          author: {
            __typename: 'User',
            login: 'bob',
            avatarUrl: 'https://avatars.example/bob',
          },
        },
      ],
    },
    latestOpinionatedReviews: {
      totalCount: 1,
      nodes: [
        {
          state: 'APPROVED',
          commit: { oid: HEAD_A },
          author: {
            __typename: 'User',
            login: 'bob',
            avatarUrl: 'https://avatars.example/bob',
          },
        },
      ],
    },
    closingIssuesReferences: {
      totalCount: 1,
      nodes: [
        {
          number: 5,
          title: 'An issue',
          state: 'OPEN',
          url: 'https://github.com/acme/widget/issues/5',
          repository: { name: 'widget', owner: { login: 'acme' } },
        },
      ],
    },
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              state: 'SUCCESS',
              contexts: {
                pageInfo: { hasNextPage: false },
                nodes: [checkRun(), statusContext()],
              },
            },
          },
        },
      ],
    },
    ...overrides,
  }
}

function fullResponse(node = pullRequest(), settings = SETTINGS): string {
  return JSON.stringify({ data: { repository: { ...settings, pullRequest: node } } })
}

const EXPECTED_FULL = {
  number: 7,
  url: 'https://github.com/acme/widget/pull/7',
  title: 'A PR',
  state: 'OPEN',
  isDraft: false,
  headRefName: 'feat/x',
  headRefOid: HEAD_A,
  baseRefName: 'main',
  baseRefOid: HEAD_B,
  additions: 10,
  deletions: 2,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  mergeReady: true,
  mergeMethods: ['SQUASH', 'REBASE'],
  branchUpdates: ['merge', 'rebase'],
  reviewDecision: 'APPROVED',
  author: { login: 'alice', avatarUrl: 'https://avatars.example/alice' },
  reviewers: [
    {
      kind: 'user',
      login: 'bob',
      avatarUrl: 'https://avatars.example/bob',
      requested: true,
      codeOwner: true,
      verdict: 'APPROVED',
      reviewedSha: HEAD_A,
    },
  ],
  reviewersTruncated: false,
  checks: [
    {
      kind: 'check_run',
      name: 'CI',
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
      url: 'https://ci.example/run/1',
      workflow: 'ci',
      startedAt: STARTED,
      completedAt: COMPLETED,
      workflowRunId: 42,
    },
    { kind: 'status', name: 'ci/legacy', state: 'SUCCESS', url: null },
  ],
  checksSummary: 'success',
  checksTruncated: false,
  reviewThreads: { total: 2, unresolved: 1, truncated: false },
  canRequestReviews: true,
  canRerunChecks: true,
  closingIssues: [
    {
      repository: { owner: 'acme', name: 'widget' },
      number: 5,
      title: 'An issue',
      state: 'OPEN',
      url: 'https://github.com/acme/widget/issues/5',
    },
  ],
  closingIssuesTruncated: false,
  updatedAt: UPDATED,
  closedAt: null,
}

describe('the read-only action catalog entries', () => {
  it('declares pr:inspect as a fixed read-only GraphQL action', () => {
    const action = getGhAction('pr:inspect')
    assert.equal(action.readOnly, true)
    assert.equal(action.appUser, true)
    assert.equal(action.timeoutSeconds, 120)
    assert.deepEqual(action.permissions, {
      pull_requests: 'read',
      contents: 'read',
      checks: 'read',
      statuses: 'read',
    })
    assert.equal(action.graphql?.query, PR_INSPECT_QUERY)
    assert.equal(action.graphql?.briefQuery, PR_INSPECT_BRIEF_QUERY)
    assert.equal(action.graphql?.briefFlag, 'brief')
    assert.equal(action.transform, 'pr-inspect')
  })

  it('declares repo:file, repo:compare and auth:status with their narrow permissions and shapes', () => {
    const file = getGhAction('repo:file')
    assert.equal(file.readOnly, true)
    assert.equal(file.appUser, true)
    assert.equal(file.failOnTruncation, true)
    assert.equal(file.requireUtf8, true)
    assert.deepEqual(file.permissions, { contents: 'read' })
    assert.equal(file.api?.method, 'GET')
    assert.equal(file.api?.endpoint, 'repos/{owner}/{repo}/contents/{path}?ref={ref}')
    assert.deepEqual(file.api?.pathSegments, ['path'])
    assert.equal(file.api?.headers?.['Accept'], 'application/vnd.github.raw+json')

    const compare = getGhAction('repo:compare')
    assert.equal(compare.readOnly, true)
    assert.equal(compare.appUser, true)
    assert.equal(compare.failOnTruncation, true)
    assert.equal(compare.requireUtf8, true)
    assert.equal(compare.timeoutSeconds, 120)
    assert.deepEqual(compare.permissions, { contents: 'read' })
    assert.equal(compare.api?.method, 'GET')
    assert.equal(compare.api?.endpoint, 'repos/{owner}/{repo}/compare/{base}...{head}')
    assert.equal(compare.api?.headers?.['Accept'], 'application/vnd.github.diff')
    assert.deepEqual(
      compare.flags.map(flag => [flag.name, flag.type, flag.required, flag.format, flag.inputOnly]),
      [
        ['base', 'string', true, 'commit', true],
        ['head', 'string', true, 'commit', true],
      ],
    )

    const auth = getGhAction('auth:status')
    assert.equal(auth.readOnly, true)
    assert.equal(auth.appUser, true)
    assert.equal(auth.noRepo, true)
    assert.equal(auth.personOnly, true)
    assert.equal(auth.hostFlag, 'hostname')
    assert.deepEqual(auth.fixedArgs, ['--no-refresh', '--active'])
    assert.equal(auth.minimumGhVersion, '2.103.0')
    assert.deepEqual(auth.permissions, {})
    assert.deepEqual(
      auth.flags.map(flag => flag.name),
      ['hostname'],
    )
  })

  it('keeps every other auth command out of the catalog', () => {
    for (const name of [
      'auth:login',
      'auth:logout',
      'auth:token',
      'auth:refresh',
      'auth:switch',
      'auth:setup-git',
    ]) {
      assert.equal(Object.hasOwn(GH_ACTIONS, name), false, name)
      assert.throws(() => getGhAction(name), /unknown gh action/u, name)
    }
  })

  it('declares advisory:view as a fixed repository advisory read', () => {
    const action = getGhAction('advisory:view')
    assert.equal(action.readOnly, true)
    assert.equal(action.appUser, true)
    assert.equal(action.personOnly, undefined)
    assert.equal(action.noRepo, undefined)
    assert.equal(action.timeoutSeconds, 120)
    assert.deepEqual(action.permissions, { repository_advisories: 'read' })
    assert.equal(action.api?.method, 'GET')
    assert.equal(action.api?.endpoint, 'repos/{owner}/{repo}/security-advisories/{ghsa}')
    assert.deepEqual(
      action.positionals.map(positional => [positional.name, positional.type, positional.required]),
      [['ghsa', 'string', true]],
    )
    assert.deepEqual(action.flags, [])
  })

  it('builds the fixed pr inspect GraphQL argv for full and brief reads', () => {
    const full = buildGhArgv('pr:inspect', { number: 7 }, 'acme/widget')
    assert.deepEqual(full, [
      'api',
      'graphql',
      '-f',
      `query=${PR_INSPECT_QUERY}`,
      '-f',
      'owner=acme',
      '-f',
      'name=widget',
      '-F',
      'number=7',
    ])
    assert.equal(full.includes('--brief'), false)
    assert.equal(full.includes('--repo'), false)

    const brief = buildGhArgv('pr:inspect', { number: 7, brief: true }, 'acme/widget')
    assert.deepEqual(brief, [
      'api',
      'graphql',
      '-f',
      `query=${PR_INSPECT_BRIEF_QUERY}`,
      '-f',
      'owner=acme',
      '-f',
      'name=widget',
      '-F',
      'number=7',
    ])
    assert.equal(brief.includes('--brief'), false)
  })

  it('builds the fixed raw contents request for repo:file', () => {
    assert.deepEqual(
      buildGhArgv('repo:file', { ref: HEAD_A, path: 'src/a file?.ts' }, 'acme/widget'),
      [
        'api',
        '--method',
        'GET',
        `repos/acme/widget/contents/src/a%20file%3F.ts?ref=${HEAD_A}`,
        '-H',
        'Accept: application/vnd.github.raw+json',
      ],
    )
  })

  it('builds the fixed unified diff request for repo:compare', () => {
    assert.deepEqual(buildGhArgv('repo:compare', { base: HEAD_A, head: HEAD_B }, 'acme/widget'), [
      'api',
      '--method',
      'GET',
      `repos/acme/widget/compare/${HEAD_A}...${HEAD_B}`,
      '-H',
      'Accept: application/vnd.github.diff',
    ])
    assert.throws(
      () => buildGhArgv('repo:compare', { base: 'main', head: HEAD_B }, 'acme/widget'),
      /--base must be a full commit id/u,
    )
    assert.throws(
      () => buildGhArgv('repo:compare', { base: HEAD_A }, 'acme/widget'),
      /has no value for \{head\}/u,
    )
  })

  it('builds auth status with its host and no repository', () => {
    assert.deepEqual(buildGhArgv('auth:status', { hostname: 'GitHub.com' }, undefined), [
      'auth',
      'status',
      '--no-refresh',
      '--active',
      '--hostname',
      'github.com',
    ])
    assert.throws(
      () => buildGhArgv('auth:status', { hostname: 'github.com' }, 'acme/widget'),
      /does not take --repo|invalid repository/u,
    )
  })

  it('builds the fixed repository security advisory request', () => {
    assert.deepEqual(buildGhArgv('advisory:view', { ghsa: 'GHSA-hqq5-m67g-cpv8' }, 'acme/widget'), [
      'api',
      '--method',
      'GET',
      'repos/acme/widget/security-advisories/GHSA-hqq5-m67g-cpv8',
    ])
    assert.deepEqual(buildGhArgv('advisory:view', { ghsa: '../x y' }, 'acme/widget'), [
      'api',
      '--method',
      'GET',
      'repos/acme/widget/security-advisories/..%2Fx%20y',
    ])
    assert.throws(
      () => buildGhArgv('advisory:view', {}, 'acme/widget'),
      /advisory:view needs ghsa/u,
    )
    assert.throws(() => buildGhArgv('advisory:view', { ghsa: 'GHSA-x' }), /needs a repository/u)
  })

  it('binds a host selector to the policy host case-insensitively', () => {
    assert.equal(
      actionHostProblem('auth:status', { hostname: 'GitHub.com' }, 'github.com'),
      undefined,
    )
    assert.match(
      actionHostProblem('auth:status', { hostname: 'other.example' }, 'github.com') ?? '',
      /does not match host github\.com/u,
    )
    assert.equal(actionHostProblem('pr:view', { number: 7 }, 'github.com'), undefined)
  })

  it('compares a gh version output with the action minimum', () => {
    assert.equal(ghVersionAtLeast('gh version 2.103.0 (2026-10-21)\n', '2.103.0'), true)
    assert.equal(ghVersionAtLeast('gh version 2.104.1\n', '2.103.0'), true)
    assert.equal(ghVersionAtLeast('gh version 2.102.9\n', '2.103.0'), false)
    assert.equal(ghVersionAtLeast('not gh\n', '2.103.0'), false)
  })

  it('refuses bad refs, paths, hosts and missing repositories', () => {
    for (const ref of ['abc', 'A'.repeat(39), 'g'.repeat(40)]) {
      assert.throws(
        () => buildGhArgv('repo:file', { ref, path: 'a.ts' }, 'acme/widget'),
        /--ref must be a full commit id/u,
        ref,
      )
    }
    for (const path of ['/etc/passwd', '../x', 'a/../b', 'a//b', 'a/', '']) {
      assert.throws(
        () => buildGhArgv('repo:file', { ref: HEAD_A, path }, 'acme/widget'),
        /--path must be a repository-relative file path/u,
        path,
      )
    }
    for (const hostname of ['https://github.com', 'github.com/path', '']) {
      assert.throws(
        () => buildGhArgv('auth:status', { hostname }, undefined),
        /--hostname must be a host name/u,
        hostname,
      )
    }
    assert.throws(() => buildGhArgv('pr:inspect', { number: 7 }), /needs a repository/u)
    assert.throws(
      () => buildGhArgv('pr:inspect', { number: 0 }, 'acme/widget'),
      /positive integer/u,
    )
    assert.throws(
      () => buildGhArgv('repo:file', { ref: HEAD_A, path: 'a.ts', extra: 1 }, 'acme/widget'),
      /unknown option/u,
    )
  })
})

describe('pr inspect output shaping', () => {
  it('maps the full GitHub response to the documented JSON object', () => {
    assert.deepEqual(JSON.parse(shapePrInspectOutput(fullResponse(), false)), EXPECTED_FULL)
    assert.deepEqual(readPrInspect(fullResponse(), false), EXPECTED_FULL)
  })

  it('maps the brief response to the lighter subset', () => {
    const response = JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            number: 7,
            url: 'https://github.com/acme/widget/pull/7',
            title: 'A PR',
            state: 'CLOSED',
            isDraft: true,
            headRefOid: HEAD_A,
            mergeable: 'CONFLICTING',
            reviewDecision: 'CHANGES_REQUESTED',
            commits: {
              nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }],
            },
          },
        },
      },
    })
    assert.deepEqual(JSON.parse(shapePrInspectOutput(response, true)), {
      number: 7,
      url: 'https://github.com/acme/widget/pull/7',
      title: 'A PR',
      state: 'CLOSED',
      isDraft: true,
      headRefOid: HEAD_A,
      mergeable: 'CONFLICTING',
      reviewDecision: 'CHANGES_REQUESTED',
      checksSummary: 'failure',
    })
  })

  it('derives merge readiness, branch updates and summary as GitHub does', () => {
    const response = fullResponse(
      pullRequest({
        viewerCanUpdateBranch: false,
        canBeRebased: false,
        mergeable: 'UNKNOWN',
        mergeStateStatus: 'BLOCKED',
        reviewDecision: null,
        reviewThreads: {
          pageInfo: { hasNextPage: true },
          nodes: [{ isResolved: false }],
        },
        reviewRequests: { totalCount: 2, nodes: [] },
        closingIssuesReferences: {
          totalCount: 2,
          nodes: [
            {
              number: 5,
              title: 'An issue',
              state: 'CLOSED',
              url: 'https://github.com/acme/widget/issues/5',
              repository: { name: 'widget', owner: { login: 'acme' } },
            },
          ],
        },
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  state: 'PENDING',
                  contexts: {
                    pageInfo: { hasNextPage: true },
                    nodes: [checkRun({ status: 'IN_PROGRESS', conclusion: null })],
                  },
                },
              },
            },
          ],
        },
      }),
      { ...SETTINGS, viewerPermission: 'READ' },
    )
    const result = JSON.parse(shapePrInspectOutput(response, false)) as Record<string, unknown>
    assert.equal(result['mergeReady'], false)
    assert.equal(result['mergeable'], 'UNKNOWN')
    assert.equal(result['mergeStateStatus'], 'BLOCKED')
    assert.deepEqual(result['branchUpdates'], [])
    assert.equal(result['reviewDecision'], null)
    assert.deepEqual(result['mergeMethods'], ['SQUASH', 'REBASE'])
    assert.deepEqual(result['reviewThreads'], {
      total: 1,
      unresolved: 1,
      truncated: true,
    })
    assert.equal(result['reviewersTruncated'], true)
    assert.equal(result['checksTruncated'], true)
    assert.equal(result['checksSummary'], 'pending')
    assert.equal(result['canRequestReviews'], false)
    assert.equal(result['canRerunChecks'], false)
    assert.equal(result['closingIssuesTruncated'], true)
    assert.deepEqual((result['closingIssues'] as Record<string, unknown>[])[0]?.['state'], 'CLOSED')
  })

  it('replaces a superseded workflow check with the latest database id', () => {
    const response = fullResponse(
      pullRequest({
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  state: 'SUCCESS',
                  contexts: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      checkRunInWorkflow(
                        { databaseId: 10, name: 'CI', conclusion: 'CANCELLED' },
                        { runId: 41 },
                      ),
                      checkRunInWorkflow(
                        { databaseId: 20, name: 'CI', conclusion: 'SUCCESS' },
                        { runId: 42 },
                      ),
                    ],
                  },
                },
              },
            },
          ],
        },
      }),
    )
    const result = JSON.parse(shapePrInspectOutput(response, false)) as {
      checks: Record<string, unknown>[]
      checksSummary: string
    }
    assert.equal(result.checks.length, 1)
    assert.equal(result.checks[0]?.['conclusion'], 'SUCCESS')
    assert.equal(result.checksSummary, 'success')
  })

  it('keeps same-named checks from distinct workflow identities', () => {
    const response = fullResponse(
      pullRequest({
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  state: 'FAILURE',
                  contexts: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      checkRunInWorkflow(
                        { databaseId: 11, name: 'test', conclusion: 'FAILURE' },
                        { workflowId: 'WF_1' },
                      ),
                      checkRunInWorkflow(
                        { databaseId: 12, name: 'test', conclusion: 'SUCCESS' },
                        { workflowId: 'WF_2', workflowName: 'ci-two' },
                      ),
                    ],
                  },
                },
              },
            },
          ],
        },
      }),
    )
    const result = JSON.parse(shapePrInspectOutput(response, false)) as {
      checks: Record<string, unknown>[]
      checksSummary: string
    }
    assert.equal(result.checks.length, 2)
    assert.deepEqual(
      result.checks.map(check => check['conclusion']),
      ['FAILURE', 'SUCCESS'],
    )
    assert.equal(result.checksSummary, 'failure')
  })

  it('keeps only the newest status context per name', () => {
    const response = fullResponse(
      pullRequest({
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  state: 'SUCCESS',
                  contexts: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      statusContext({ state: 'FAILURE', createdAt: '2026-12-15T09:00:00Z' }),
                      statusContext({ state: 'SUCCESS', createdAt: '2026-12-15T09:01:00Z' }),
                    ],
                  },
                },
              },
            },
          ],
        },
      }),
    )
    const result = JSON.parse(shapePrInspectOutput(response, false)) as {
      checks: Record<string, unknown>[]
      checksSummary: string
    }
    assert.equal(result.checks.length, 1)
    assert.equal(result.checks[0]?.['name'], 'ci/legacy')
    assert.equal(result.checks[0]?.['state'], 'SUCCESS')
    assert.equal(result.checksSummary, 'success')
  })

  it('filters closing issues whose repository policy is not allowed', () => {
    const response = fullResponse(
      pullRequest({
        closingIssuesReferences: {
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
        },
      }),
    )
    const result = JSON.parse(
      shapeGhActionOutput(
        'pr:inspect',
        { number: 7 },
        response,
        repository => repository === 'acme/widget',
      ),
    ) as {
      closingIssues: { repository: { owner: string; name: string }; number: number }[]
      closingIssuesTruncated: boolean
    }
    assert.deepEqual(
      result.closingIssues.map(
        issue => `${issue.repository.owner}/${issue.repository.name}#${issue.number}`,
      ),
      ['acme/widget#5'],
    )
    assert.equal(result.closingIssuesTruncated, true)
  })

  it('refuses an upstream response that does not have the queried shape', () => {
    assert.throws(() => shapeGhActionOutput('pr:inspect', { number: 7 }, 'not json'), /not JSON/u)
    const missing = JSON.stringify({
      data: { repository: { pullRequest: pullRequest({ mergeable: null }) } },
    })
    assert.throws(() => shapePrInspectOutput(missing, false), /mergeable is not a string/u)
  })

  it('passes an action without a transform through unchanged', () => {
    assert.equal(shapeGhActionOutput('pr:view', { number: 7 }, '{"number":7}'), '{"number":7}')
  })
})
