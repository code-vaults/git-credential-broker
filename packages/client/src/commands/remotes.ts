/** Resolve a checkout's remotes to the repository and host the broker route needs. */
import { execFileSync } from 'node:child_process'

/** What a remote's URL says: the owner, repository and host key, for a GitHub-shaped URL. */
export interface RemoteRepo {
  readonly owner: string
  readonly repo: string
  /** The host key: `host:port` for HTTP(S), or the host alone for SSH and git URLs. */
  readonly host: string
}

/**
 * Run a git command in a directory, and answer with everything it said.
 *
 * Everything, not the first line: `git remote get-url` answers with one, and `git remote` with all
 * of them, and a helper that quietly dropped the rest would report one remote for a checkout with
 * two.
 *
 * @param args - The arguments, without `git`.
 * @param cwd - Where to run it.
 * @returns The output, or undefined when git refused.
 */
function git(args: readonly string[], cwd: string): string | undefined {
  try {
    const out = execFileSync('git', [...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const trimmed = out.replace(/\s+$/, '')
    return trimmed === '' ? undefined : trimmed
  } catch {
    return undefined
  }
}

/**
 * The remotes this checkout knows, in the order git lists them.
 *
 * @param cwd - The directory to ask.
 * @returns The names, possibly empty.
 */
export function listRemotes(cwd: string): string[] {
  return (git(['remote'], cwd) ?? '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
}

/**
 * What repository a remote points at.
 *
 * HTTPS and SSH spell the same thing differently, and both end in `owner/repo`, optionally with a
 * `.git`.
 *
 * @param name - The remote name.
 * @param cwd - The directory to ask.
 * @returns The owner, repository and host, or undefined when there is no such remote or the URL is
 *   not one.
 */
export function remoteRepo(name: string, cwd: string, push = false): RemoteRepo | undefined {
  // `--push` for a head: git lets a remote fetch from one place and push to another, and the branch a
  // pull request comes from lives where it was pushed. The base asks the other question.
  const url = git(['remote', 'get-url', ...(push ? ['--push'] : []), name], cwd)
  if (url == null) {
    return undefined
  }

  // A URL has an authority and then a path; the scp form has a host and then one. Anything else — a local
  // path, a `file:` URL, a host with no dot — is refused rather than read as an owner that happens to be a
  // port number or a directory name.
  let path: string | undefined
  let host: string | undefined
  const scheme = /^([a-z+]+):\/\//i.exec(url)?.[1]?.toLowerCase()
  if (scheme == null) {
    const scp = /^(?:[^@/]+@)?([^/:]+\.[^/:]+):(.+)$/.exec(url)
    if (scp !== null && scp[1] != null && scp[2] != null) {
      host = scp[1]
      path = scp[2]
    }
  } else {
    const rest = url.replace(/^[a-z+]+:\/\//i, '').replace(/^[^@/]*@/, '')
    const slash = rest.indexOf('/')
    const authority = slash < 0 ? '' : rest.slice(0, slash)
    const hostname = authority.split(':')[0] ?? ''
    if (slash >= 0 && hostname.includes('.')) {
      // An HTTP(S) port is part of the host key the broker matches; an SSH or git port is not.
      host = scheme === 'http' || scheme === 'https' ? authority : hostname
      path = rest.slice(slash + 1)
    }
  }
  if (path == null || host == null) {
    return undefined
  }

  const cleaned = path
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
  const [owner, repo, ...rest] = cleaned.split('/').filter(part => part !== '')
  if (owner == null || repo == null || rest.length > 0) {
    return undefined
  }
  return { owner, repo, host: host.toLowerCase() }
}

/**
 * The URL a remote points at, for saying what was wrong with it.
 *
 * @param name - The remote name.
 * @param cwd - The directory to ask.
 * @returns The URL, or undefined when there is no such remote.
 */
export function remoteUrl(name: string, cwd: string): string | undefined {
  return git(['remote', 'get-url', name], cwd)
}
