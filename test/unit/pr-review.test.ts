import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { shapePrThreadsOutput } from '../../packages/core/src/pr-review.ts'

describe('PR review output shaping', () => {
  it('removes angle brackets instead of leaving partial tag fragments', () => {
    const raw = JSON.stringify({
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
                        body: '<a <script',
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    })
    const report = shapePrThreadsOutput(raw)
    assert.doesNotMatch(report, /[<>]/u)
  })
})
