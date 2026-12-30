import { ProviderConfigError } from 'gcb-core'
import type { Provider } from 'gcb-core'

import { parseAllowEntry, type AllowEntry } from './policy.ts'

/** How many allowlist entries may be checked at once while inferring fork admission. */
export const FORK_INFERENCE_CONCURRENCY = 8

/**
 * How long fork inference may delay an answer before it counts as a failed check.
 *
 * The check runs before the broker knows whether an action is a public read or an ordinary
 * allowlisted one, so an unbounded walk of a large allowlist made an unlisted repository look like
 * a hung broker. Exceeding this budget is reported the same way as any other fork-check error.
 */
export const FORK_INFERENCE_BUDGET_MS = 8_000

/** Limits for {@link inferForkAction}; the defaults are the production values. */
export interface ForkInferenceOptions {
  /** Maximum checks in flight at once. */
  readonly concurrency?: number
  /** Overall deadline for the whole inference, in milliseconds. */
  readonly budgetMs?: number
}

/** What fork inference decided. */
export interface ForkInferenceResult {
  /** Whether one allowlist entry is confirmed as a public fork of the repository. */
  readonly fork: boolean
  /** The first provider refusal, kept so a public fallback can still report it. */
  readonly error?: ProviderConfigError
}

/**
 * Check whether an action on `full` may be admitted through an allowlisted public fork.
 *
 * The allowlist entries are checked concurrently and the walk stops at the first match or when the
 * overall budget expires. A provider that ignores the cancellation signal cannot hold the answer
 * past the budget: the race still settles, and the abandoned call is left to its own timeout.
 *
 * @param provider - The host's provider; it must implement `isForkOf`.
 * @param allow - The configured allow entries.
 * @param full - The requested repository as `owner/repo`.
 * @param options - Test-only overrides for concurrency and budget.
 * @returns Whether a fork entry matched, plus the first provider error seen.
 */
export async function inferForkAction(
  provider: Provider,
  allow: readonly unknown[],
  full: string,
  options: ForkInferenceOptions = {},
): Promise<ForkInferenceResult> {
  const isForkOf = provider.isForkOf?.bind(provider)
  if (isForkOf == null) {
    return { fork: false }
  }
  const entries: AllowEntry[] = []
  for (const raw of allow) {
    const entry = parseAllowEntry(raw)
    if (!entry || entry.owner === '*' || entry.repo === '*') {
      continue
    }
    if (`${entry.owner}/${entry.repo}` === full) {
      continue
    }
    entries.push(entry)
  }
  if (entries.length === 0) {
    return { fork: false }
  }

  const concurrency = Math.max(1, options.concurrency ?? FORK_INFERENCE_CONCURRENCY)
  const budgetMs = options.budgetMs ?? FORK_INFERENCE_BUDGET_MS
  const controller = new AbortController()
  let next = 0
  let matched = false
  let firstError: ProviderConfigError | undefined
  let resolveMatch!: () => void
  const matchSignal = new Promise<void>(resolve => {
    resolveMatch = resolve
  })

  const workers = Array.from({ length: Math.min(concurrency, entries.length) }, async () => {
    while (!matched && !controller.signal.aborted) {
      const entry = entries[next]
      next += 1
      if (entry == null) {
        return
      }
      try {
        const ok = await isForkOf(entry.owner, entry.repo, [full], {
          signal: controller.signal,
        })
        if (ok && !controller.signal.aborted) {
          matched = true
          controller.abort()
          resolveMatch()
          return
        }
      } catch (error) {
        if (!matched && !controller.signal.aborted && firstError == null) {
          if (error instanceof ProviderConfigError) {
            firstError = error
          }
        }
      }
    }
  })

  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      controller.abort()
      resolve()
    }, budgetMs)
  })
  try {
    await Promise.race([Promise.all(workers), deadline, matchSignal])
  } finally {
    clearTimeout(timer)
  }

  if (matched) {
    return { fork: true }
  }
  if (controller.signal.aborted && firstError == null) {
    return {
      fork: false,
      error: new ProviderConfigError('GitHub timed out during the fork check; retry later'),
    }
  }
  return firstError == null ? { fork: false } : { fork: false, error: firstError }
}
