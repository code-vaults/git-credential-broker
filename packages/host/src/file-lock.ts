import { randomUUID } from 'node:crypto'
/**
 * Serialize one synchronous filesystem update across processes.
 *
 * The lock is a pid file hard-linked into place so another process never observes an empty lock. A
 * lock whose owner has exited is reported rather than stolen: unlinking a stale lock can race a
 * process that just acquired it, so recovery stays an explicit operator action.
 */
import { linkSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'

const DEFAULT_LOCK_WAIT_MS = 5_000

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/**
 * Run a synchronous update while holding the lock beside `path`.
 *
 * @param path - The file being updated; its lock is `${path}.lock`.
 * @param fn - The update to run under the lock.
 * @param waitMs - How long to wait for a live holder before failing.
 * @returns Whatever `fn` returns.
 */
export function withFileLock<T>(path: string, fn: () => T, waitMs = DEFAULT_LOCK_WAIT_MS): T {
  const lock = `${path}.lock`
  const deadline = Date.now() + waitMs
  for (;;) {
    const temporary = `${lock}.${String(process.pid)}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, String(process.pid), { mode: 0o600, flag: 'wx' })
      linkSync(temporary, lock)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new Error(`could not lock ${path}: ${(error as Error).message}`, { cause: error })
      }
      let pid: number | undefined
      try {
        pid = Number(readFileSync(lock, 'utf8'))
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException).code === 'ENOENT') {
          continue
        }
        throw readError
      }
      const usablePid = Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff
      if (!usablePid) {
        let age = 0
        try {
          age = Date.now() - statSync(lock).mtimeMs
        } catch (statError) {
          if ((statError as NodeJS.ErrnoException).code === 'ENOENT') {
            continue
          }
          throw statError
        }
        if (age <= 1_000 && Date.now() < deadline) {
          sleepSync(25)
          continue
        }
        throw new Error(`stale lock ${lock}; remove it if no process is using ${path}`, {
          cause: error,
        })
      }
      if (pidAlive(pid)) {
        if (Date.now() >= deadline) {
          throw new Error(`timed out waiting for the lock on ${path}`, { cause: error })
        }
        sleepSync(25)
        continue
      }
      throw new Error(`stale lock ${lock}; remove it if no process is using ${path}`, {
        cause: error,
      })
    } finally {
      rmSync(temporary, { force: true })
    }
  }
  try {
    return fn()
  } finally {
    rmSync(lock, { force: true })
  }
}
