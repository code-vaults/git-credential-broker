/**
 * Host-side configuration mutations: a closed catalog of known fields, applied through the same
 * lock, YAML-preserving edit and validated atomic replace as `config allow`.
 */
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  chownSync,
  linkSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'

import { isMap, isScalar, isSeq, parseDocument, type Document, type YAMLMap } from 'yaml'

import { loadConfigText, readConfigText } from './config.ts'
import { parseAllowEntry } from './policy.ts'

/** One typed configuration mutation this build supports. */
export interface ConfigOperation {
  readonly id: string
  readonly usage: string
  readonly summary: string
  /** Policy-shaping changes must stay behind an operator confirmation in any exposing broker. */
  readonly policySensitive: boolean
  /** Both the socket daemon and `gcb host` watch the file for these fields. */
  readonly reload: 'watch'
  readonly restartRequired: false
}

/**
 * The catalog exposed by `gcb config operations --json`.
 *
 * Keep this in one place: a host integration discovers supported mutations by operation id instead
 * of comparing gcb versions, and the CLI help and docs describe the same operations.
 */
export const CONFIG_OPERATIONS = [
  {
    id: 'allow.add',
    usage: 'gcb config allow add <host> <owner/name>',
    summary: 'Append one exact owner/name entry to a host allowlist.',
    policySensitive: true,
    reload: 'watch',
    restartRequired: false,
  },
  {
    id: 'allow.remove',
    usage: 'gcb config allow remove <host> <owner/name>',
    summary: 'Remove one exact owner/name entry from a host allowlist.',
    policySensitive: true,
    reload: 'watch',
    restartRequired: false,
  },
  {
    id: 'action-policy.deny-approve.add',
    usage: 'gcb config deny-approve add [--host <host>] <owner/name>',
    summary: 'Add one owner/repo pattern to pr:review.denyApprove (global or per-host).',
    policySensitive: true,
    reload: 'watch',
    restartRequired: false,
  },
  {
    id: 'action-policy.deny-approve.remove',
    usage: 'gcb config deny-approve remove [--host <host>] <owner/name>',
    summary: 'Remove one owner/repo pattern from pr:review.denyApprove (global or per-host).',
    policySensitive: true,
    reload: 'watch',
    restartRequired: false,
  },
] as const satisfies readonly ConfigOperation[]

/** How long an update waits for another config update to finish. */
const LOCK_WAIT_MS = 5_000

/**
 * Sleep without yielding the event loop; this command is synchronous by design.
 *
 * @param ms - Milliseconds to wait.
 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Whether a pid is still alive.
 *
 * @param pid - The pid to probe.
 * @returns True when the process exists.
 */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to another user; ESRCH is the only dead answer.
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/**
 * Describe a lock-creation failure without exposing an internal temp name.
 *
 * @param path - The config path the user named.
 * @param directory - Its directory.
 * @param error - The underlying filesystem error.
 * @returns The error to throw.
 */
function lockError(path: string, directory: string, error: unknown): Error {
  const code = (error as NodeJS.ErrnoException).code ?? 'error'
  const detail =
    code === 'EACCES' || code === 'EROFS'
      ? `${directory} must be writable`
      : `${code}: ${(error as Error).message}`
  return new Error(`cannot lock ${path}: ${detail}`)
}

/**
 * Resolve the real file a config path names, keeping a missing-file message useful.
 *
 * @param path - The configured path, which may be a symlink.
 * @returns The target path.
 */
function configTarget(path: string): string {
  try {
    return realpathSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`cannot read config ${path}: ${(error as Error).message}`, { cause: error })
    }
    throw error
  }
}

/**
 * Serialize one read/update/replace sequence on a config file.
 *
 * Shared by the typed config mutations and `init` updates to an existing config.
 *
 * @param path - The configuration path.
 * @param fn - The update to run while holding the lock.
 * @returns Whatever the update returns.
 */
export function withConfigLock<T>(path: string, fn: (target: string) => T): T {
  const target = configTarget(path)
  const lock = `${target}.lock`
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    // Write the pid to a private temp name, then hard-link it into place. link(2) is atomic and
    // the lock is never visible empty, unlike open-then-write.
    const temporary = `${lock}.${String(process.pid)}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, String(process.pid), { mode: 0o644, flag: 'wx' })
      linkSync(temporary, lock)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw lockError(path, dirname(target), error)
      }
      let pid: number | undefined
      try {
        pid = Number(readFileSync(lock, 'utf8'))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          continue
        }
        throw error
      }
      const usablePid = Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff
      if (!usablePid) {
        let age = 0
        try {
          age = Date.now() - statSync(lock).mtimeMs
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            continue
          }
          throw error
        }
        // Only a lock from an older writer can be empty now; give it a moment, then fail closed.
        if (age <= 1_000 && Date.now() < deadline) {
          sleepSync(50)
          continue
        }
        throw new Error(`stale lock ${lock}; remove it if no gcb command is running`, {
          cause: error,
        })
      }
      if (pidAlive(pid)) {
        if (Date.now() >= deadline) {
          throw new Error(`another gcb command is updating ${path}; retry after it finishes`, {
            cause: error,
          })
        }
        sleepSync(50)
        continue
      }
      // Recovering a stale lock by unlink/rename races the holder's release and a new acquirer,
      // and the loser can delete a lock the winner just created. Fail closed instead; removing the
      // file is a deliberate operator action once no gcb command is running.
      throw new Error(`stale lock ${lock}; remove it if no gcb command is running`, {
        cause: error,
      })
    } finally {
      rmSync(temporary, { force: true })
    }
  }
  try {
    return fn(target)
  } finally {
    rmSync(lock, { force: true })
  }
}

/**
 * Read, mutate, revalidate and atomically replace a configuration file.
 *
 * The callback edits the YAML document in place and returns the success line. Nothing is written
 * unless the complete resulting document passes the same validation as `config check`.
 *
 * @param path - The configuration path named by the caller.
 * @param mutate - The document edit to apply.
 * @returns The callback's success message.
 */
function updateConfigFile(
  path: string,
  mutate: (document: Document, path: string) => string,
): string {
  return withConfigLock(path, target => {
    const before = readConfigText(target)
    if (before.includes('\r\n') && /(^|[^\r])\n/u.test(before)) {
      throw new Error(`config ${path} has mixed line endings; normalize it to LF or CRLF first`)
    }
    const document = parseDocument(before, {
      schema: 'core',
      uniqueKeys: true,
      prettyErrors: true,
    })
    if (document.errors.length > 0) {
      throw new Error(
        `config ${path} is not valid YAML: ${document.errors.map(error => error.message).join('; ')}`,
      )
    }
    const message = mutate(document, path)
    const serialized = document.toString()
    const newline = before.includes('\r\n') ? '\r\n' : '\n'
    const after =
      newline === '\n' ? serialized : serialized.replace(/\r?\n/gu, '\n').replace(/\n/gu, '\r\n')
    loadConfigText(after, path)
    const original = statSync(target)
    const mode = original.mode & 0o777
    const temporary = `${target}.${String(process.pid)}.${randomUUID()}.tmp`
    try {
      // wx is O_EXCL: a pre-created symlink at this name fails rather than chooses the target.
      writeFileSync(temporary, after, { flag: 'wx', mode })
      // Write an exact mode: the create mode is filtered by umask on some shares.
      chmodSync(temporary, mode)
      try {
        chownSync(temporary, original.uid, original.gid)
      } catch {
        // Ownership is best-effort metadata; the mode still matches the original.
      }
      renameSync(temporary, target)
    } finally {
      rmSync(temporary, { force: true })
    }
    return message
  })
}

/**
 * Find one configured host by its case-insensitive key.
 *
 * @param document - The parsed YAML document.
 * @param path - The configuration path, for messages.
 * @param host - The host the caller named.
 * @returns The key as written and its map node.
 */
function findHost(
  document: Document,
  path: string,
  host: string,
): { readonly key: string; readonly node: YAMLMap } {
  const hostsNode = document.getIn(['hosts'], true)
  if (!isMap(hostsNode)) {
    throw new Error(`no hosts in ${path}`)
  }
  const pair = hostsNode.items.find(
    item => isScalar(item.key) && String(item.key.value).toLowerCase() === host.toLowerCase(),
  )
  if (pair === undefined || !isMap(pair.value)) {
    throw new Error(`no host ${JSON.stringify(host)} in ${path}`)
  }
  const key = String((pair.key as { value: unknown }).value)
  return { key, node: pair.value }
}

/**
 * Return the `pr:review` policy map under `actions`, creating missing maps for an add.
 *
 * @param document - The parsed YAML document.
 * @param root - The top-level document map or one host map.
 * @param base - The error location, e.g. `actions` or `hosts."github.com".actions`.
 * @param create - Whether absent `actions`/`pr:review` maps should be created.
 * @returns The policy map, or undefined when it is absent and not being created.
 */
function reviewPolicyNode(
  document: Document,
  root: YAMLMap,
  base: string,
  create: boolean,
): YAMLMap | undefined {
  let actionsNode: unknown = root.get('actions', true)
  if (actionsNode === undefined) {
    if (!create) {
      return undefined
    }
    actionsNode = document.createNode({})
    root.set('actions', actionsNode)
  }
  if (!isMap(actionsNode)) {
    throw new Error(`${base} must be an object`)
  }
  let reviewNode: unknown = actionsNode.get('pr:review', true)
  if (reviewNode === undefined) {
    if (!create) {
      return undefined
    }
    reviewNode = document.createNode({})
    actionsNode.set('pr:review', reviewNode)
  }
  if (!isMap(reviewNode)) {
    throw new Error(`${base}.pr:review must be an object`)
  }
  return reviewNode
}

/**
 * Normalize the entries of a YAML sequence for case-insensitive duplicate/removal matching.
 *
 * @param node - The sequence node.
 * @returns Lower-cased trimmed strings, or undefined for a non-scalar item.
 */
function sequenceEntries(node: YAMLMap, field: string): (string | undefined)[] {
  const value = node.get(field, true)
  if (value === undefined) {
    return []
  }
  if (!isSeq(value)) {
    throw new Error(`${field} must be a list`)
  }
  return value.items.map(item =>
    isScalar(item) ? String(item.value).trim().toLowerCase() : undefined,
  )
}

/** Remove or add one repository in a sequence field, with field-specific empty-list behavior. */
function editSequence(
  document: Document,
  parent: YAMLMap,
  field: string,
  label: string,
  action: 'add' | 'remove',
  repository: string,
  emptyList: 'refuse' | 'delete-field',
): void {
  const node = parent.get(field, true)
  if (node !== undefined && !isSeq(node)) {
    throw new Error(`${label}.${field} must be a list`)
  }
  const normalized = sequenceEntries(parent, field)
  const wanted = repository.toLowerCase()
  const matches = normalized.filter(entry => entry === wanted)
  if (action === 'add') {
    if (matches.length > 0) {
      throw new Error(`${repository} is already in ${label}.${field}`)
    }
    if (isSeq(node)) {
      node.add(repository)
    } else {
      parent.set(field, document.createNode([repository]))
    }
    return
  }
  if (matches.length === 0 || !isSeq(node)) {
    throw new Error(`${repository} is not in ${label}.${field}`)
  }
  const kept = node.items.filter((_item, index) => normalized[index] !== wanted)
  if (kept.length === 0) {
    if (emptyList === 'refuse') {
      throw new Error(`refusing to remove: this would leave the allowlist empty for ${label}`)
    }
    parent.delete(field)
  } else {
    node.items = kept
  }
}

/**
 * Add or remove one exact allowlist entry on a host.
 *
 * @param path - The configuration file.
 * @param positionals - `allow`, `add|remove`, host, `owner/name`.
 * @returns The success line.
 */
export function changeAllow(path: string, positionals: readonly string[]): string {
  if (positionals.length !== 4) {
    throw new Error('usage: gcb config allow add|remove <host> <owner/name> [--config <path>]')
  }
  const action = positionals[1]!
  const host = positionals[2]!
  const repository = positionals[3]!.trim()
  if (action !== 'add' && action !== 'remove') {
    throw new Error('usage: gcb config allow add|remove <host> <owner/name> [--config <path>]')
  }
  const parsed = parseAllowEntry(repository)
  if (parsed === null || parsed.owner === '*' || parsed.repo === '*') {
    throw new Error(
      `repository must be one exact owner/name without a wildcard or .git, got ${JSON.stringify(repository)}`,
    )
  }

  return updateConfigFile(path, (document, currentPath) => {
    const { key: hostKey, node: hostNode } = findHost(document, currentPath, host)
    editSequence(document, hostNode, 'allow', hostKey, action, repository, 'refuse')
    return `allow ${action} ${host} ${repository}: written; entry=${repository} reload=unconfirmed signal=unavailable (run gcb doctor; a restart is needed for socketPath, socketMode or auditPath)`
  })
}

/**
 * Add or remove one `pr:review.denyApprove` pattern, globally or on one host.
 *
 * @param path - The configuration file.
 * @param action - `add` or `remove`.
 * @param host - Host key, or undefined for the top-level policy.
 * @param rawRepository - The repository pattern to add or remove.
 * @returns The success line.
 */
export function changeDenyApprove(
  path: string,
  action: string,
  host: string | undefined,
  rawRepository: string,
): string {
  if (action !== 'add' && action !== 'remove') {
    throw new Error(
      'usage: gcb config deny-approve add|remove [--host <host>] <owner/name> [--config <path>]',
    )
  }
  const repository = rawRepository.trim()
  const parsed = parseAllowEntry(repository)
  if (parsed === null) {
    throw new Error(
      `repository must be an owner/repo pattern (a whole segment may be "*") without .git, got ${JSON.stringify(repository)}`,
    )
  }
  return updateConfigFile(path, (document, currentPath) => {
    let root: YAMLMap
    let base: string
    let scope: string
    if (host === undefined) {
      const contents = document.contents
      if (!isMap(contents)) {
        throw new Error(`invalid config (${currentPath}): top level must be an object`)
      }
      root = contents
      base = 'actions'
      scope = 'global'
    } else {
      const found = findHost(document, currentPath, host)
      root = found.node
      base = `hosts.${found.key}.actions`
      scope = `hosts.${found.key}`
    }
    const policyNode = reviewPolicyNode(document, root, base, action === 'add')
    if (policyNode === undefined) {
      throw new Error(`${repository} is not in ${base}.pr:review.denyApprove`)
    }
    editSequence(
      document,
      policyNode,
      'denyApprove',
      `${base}.pr:review`,
      action,
      repository,
      'delete-field',
    )
    return `deny-approve ${action} ${repository}: written; scope=${scope} entry=${repository} reload=unconfirmed signal=unavailable restart=not-required`
  })
}
