/**
 * A public-read OAuth App token, renewed from the token file beside the private key.
 *
 * This is a separate credential from the authorized person's token: the OAuth App requests no
 * scopes, and the token responses must not report any, so the token can only read public
 * information, and it never has to be an installation token. Only hosts configured with
 * `publicClientId` use it, and only when `allowPublicRead` applies.
 */
import { readFileSync, statSync } from 'node:fs'

import type { FetchLike, GithubAppHostConfig } from 'gcb-core'

import { publicTokenPath } from './config.ts'
import { refreshUserToken } from './device-flow.ts'
import { withTokenLock, writeTokenLocked } from './token-lock.ts'

/** Options for {@link createPublicTokenSource}. */
export interface PublicTokenOptions {
  /** The host this token serves, used in diagnostics. */
  readonly host: string
  /** The github-app host block holding `publicClientId` and `privateKeyPath`. */
  readonly cfg: Pick<GithubAppHostConfig, 'publicClientId' | 'privateKeyPath'>
  /** Clock, injectable for tests. */
  readonly now?: () => number
}

/**
 * Read or renew the public OAuth App token.
 *
 * @param options - The host configuration and clock.
 * @returns A function that returns the token, or `undefined` when no public token is configured.
 */
export function createPublicTokenSource(
  options: PublicTokenOptions,
): (fetchImpl: FetchLike) => Promise<string | undefined> {
  const { cfg, host } = options
  const now = options.now ?? (() => Date.now())
  let cached: { token: string; until: number; source: string } | undefined
  let renewing: Promise<string | undefined> | undefined

  async function token(fetchImpl: FetchLike): Promise<string | undefined> {
    while (renewing !== undefined) {
      try {
        await renewing
      } catch {
        // The winner failed; retry after its lock is released.
      }
    }
    const pending = renew(fetchImpl)
    renewing = pending
    try {
      return await pending
    } finally {
      if (renewing === pending) {
        renewing = undefined
      }
    }
  }

  async function renew(fetchImpl: FetchLike): Promise<string | undefined> {
    if (cfg.publicClientId === undefined || cfg.privateKeyPath === undefined) {
      return undefined
    }
    const path = publicTokenPath(cfg.privateKeyPath)
    try {
      statSync(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined
      }
      throw error
    }
    return withTokenLock(path, () => renewLocked(path, cfg.publicClientId!, fetchImpl))
  }

  async function renewLocked(
    path: string,
    clientId: string,
    fetchImpl: FetchLike,
  ): Promise<string | undefined> {
    const held = readFileSync(path, 'utf8').trim()
    if (held === '') {
      return undefined
    }
    const at = now()
    if (cached !== undefined && cached.until > at + 60_000 && cached.source === held) {
      return cached.token
    }
    let next
    try {
      next = await refreshUserToken(clientId, held, (url, init) => fetchImpl(url, init))
    } catch (error) {
      throw new Error(
        `could not renew the public OAuth token for ${host} from ${path}: ${(error as Error).message}`,
        { cause: error },
      )
    }
    if (typeof next.scope === 'string' && next.scope.trim() !== '') {
      throw new Error(
        `the public OAuth token for ${host} has scopes (${next.scope}); public reads require a scope-less OAuth App`,
      )
    }
    if (next.refreshToken !== undefined) {
      try {
        writeTokenLocked(path, next.refreshToken)
      } catch (error) {
        throw new Error(
          `could not store the new public OAuth refresh token in ${path}: ${(error as Error).message}; ` +
            'the previous one is no longer valid, so run gcb authorize --public again',
          { cause: error },
        )
      }
    }
    cached = {
      token: next.token,
      until: at + (next.expiresInSeconds ?? 28_800) * 1_000,
      source: next.refreshToken ?? held,
    }
    return cached.token
  }

  return token
}
