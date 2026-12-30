import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ProviderConfigError } from '../../packages/core/src/errors.ts'
import type { Provider } from '../../packages/core/src/types.ts'
import {
  FORK_INFERENCE_CONCURRENCY,
  ForkInferenceCache,
  inferForkAction,
} from '../../packages/host/src/fork-inference.ts'

/** A provider whose fork check is the only behaviour under test. */
function providerWith(isForkOf: NonNullable<Provider['isForkOf']>): Provider {
  return {
    name: 'test',
    getCredential: async () => ({
      username: 'u',
      password: 'p',
      expiresAt: Date.now() + 60_000,
    }),
    isForkOf,
  }
}

describe('fork admission inference', () => {
  it('caches only error-free outcomes and expires them after the TTL', () => {
    let now = 1_000
    const cache = new ForkInferenceCache(5_000, () => now)
    cache.set('github.com\u0000acme/widget', { fork: false })
    assert.deepEqual(cache.get('github.com\u0000acme/widget'), { fork: false })
    now += 5_000
    assert.equal(cache.get('github.com\u0000acme/widget'), undefined)
    cache.set('github.com\u0000acme/other', {
      fork: false,
      error: new ProviderConfigError('GitHub timed out during the fork check'),
    })
    assert.equal(cache.get('github.com\u0000acme/other'), undefined)
    cache.set('github.com\u0000acme/third', { fork: true })
    cache.clear()
    assert.equal(cache.get('github.com\u0000acme/third'), undefined)
  })

  it('checks allowlist entries concurrently', async () => {
    const allow = Array.from({ length: 24 }, (_, index) => `owner${index}/widget`)
    let active = 0
    let peak = 0
    const provider = providerWith(async () => {
      active += 1
      peak = Math.max(peak, active)
      await new Promise(resolve => setTimeout(resolve, 5))
      active -= 1
      return false
    })
    const result = await inferForkAction(provider, allow, 'acme/widget')
    assert.equal(result.fork, false)
    assert.equal(result.error, undefined)
    assert.ok(peak > 1, 'entries must not be checked one at a time')
    assert.ok(peak <= FORK_INFERENCE_CONCURRENCY, 'concurrency must stay bounded')
  })

  it('skips wildcard and self entries and stops at the first match', async () => {
    const checked: string[] = []
    const provider = providerWith(async (owner, repo) => {
      checked.push(`${owner}/${repo}`)
      return owner === 'bob'
    })
    const result = await inferForkAction(
      provider,
      ['*/*', 'alice/*', 'acme/widget', 'alice/widget', 'bob/widget', 'carol/widget'],
      'acme/widget',
      { concurrency: 1 },
    )
    assert.equal(result.fork, true)
    assert.equal(result.error, undefined)
    assert.deepEqual(checked, ['alice/widget', 'bob/widget'])
  })

  it('settles at the budget even when the provider ignores cancellation', async () => {
    let signal: AbortSignal | undefined
    const provider = providerWith((_owner, _repo, _bases, options) => {
      signal = options?.signal
      return new Promise<boolean>(() => {})
    })
    const started = Date.now()
    const result = await inferForkAction(provider, ['alice/widget'], 'acme/widget', {
      budgetMs: 25,
    })
    assert.equal(result.fork, false)
    assert.match(String(result.error?.message), /timed out during the fork check/u)
    assert.equal(signal?.aborted, true)
    assert.ok(Date.now() - started < 1000, 'the race must resolve at the budget')
  })

  it('keeps the first provider refusal when no entry matches', async () => {
    const provider = providerWith(async owner => {
      if (owner === 'alice') {
        throw new ProviderConfigError('GitHub rate-limited the fork check')
      }
      if (owner === 'bob') {
        throw new ProviderConfigError('GitHub timed out during the fork check')
      }
      return false
    })
    const result = await inferForkAction(
      provider,
      ['alice/widget', 'bob/widget', 'carol/widget'],
      'acme/widget',
      { concurrency: 1 },
    )
    assert.equal(result.fork, false)
    assert.equal(result.error?.message, 'GitHub rate-limited the fork check')
  })

  it('returns no match when the provider cannot check forks', async () => {
    const provider: Provider = {
      name: 'test',
      getCredential: async () => ({
        username: 'u',
        password: 'p',
        expiresAt: Date.now() + 60_000,
      }),
    }
    const result = await inferForkAction(provider, ['alice/widget'], 'acme/widget')
    assert.equal(result.fork, false)
    assert.equal(result.error, undefined)
  })
})
