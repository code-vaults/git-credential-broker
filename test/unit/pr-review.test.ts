import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { shapePrThreadsOutput } from '../../packages/core/src/pr-review.ts'

describe('PR review output shaping', () => {
  const reportFor = (body: string): string =>
    shapePrThreadsOutput(
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                totalCount: 1,
                nodes: [
                  {
                    id: 'PRRT_x',
                    isResolved: false,
                    path: 'a.ts',
                    line: 1,
                    comments: {
                      nodes: [
                        {
                          databaseId: 1,
                          author: { login: 'bot' },
                          body,
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      }),
    )

  it('preserves Markdown and angle brackets in review lines', () => {
    const body = [
      '<div class="note">1 < 2 > 0</div>',
      '<!-- hidden -->',
      '<https://example.com>',
      '<a <script',
    ]
    const report = reportFor(body.join('\n'))
    for (const line of body) {
      assert.ok(report.includes(line), `expected report to include ${line}`)
    }
    assert.doesNotMatch(report, /&lt;|&gt;/u)
  })
})
