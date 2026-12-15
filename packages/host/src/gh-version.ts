/**
 * Check the configured gh's release before an action that needs a fixed newer flag runs.
 *
 * The check uses the same executable, arguments prefix and environment as the action itself, so a
 * wrapper passed to `gcb host --command` is measured too. It is a plain `--version` invocation:
 * read-only, no credential use, and bounded like a small probe.
 */
import { spawn } from 'node:child_process'

import { ghVersionAtLeast, ghVersionRequirementMessage } from 'gcb-core'

/** Options for one gh release check. */
export interface GhVersionCheckOptions {
  /** The action name, for the error message. */
  readonly action: string
  /** The minimum release the action requires. */
  readonly minimum: string
  /** The gh executable (or configured wrapper). */
  readonly command: string
  /** Arguments before `--version` (the host broker's `--arg` prefix). */
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly timeoutMs: number
}

/**
 * Run `gh --version` and compare the result with the action's minimum release.
 *
 * @param options - Executable, environment, deadline and minimum.
 * @returns A problem message when the version cannot be determined or is too old, else undefined.
 */
export function checkGhVersion(options: GhVersionCheckOptions): Promise<string | undefined> {
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(options.command, [...options.args, '--version'], {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve(`could not run gh --version: ${(error as Error).message}`)
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const finish = (message: string | undefined): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      resolve(message)
    }
    const kill = (): void => {
      if (child.pid === undefined) {
        return
      }
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
    const timer = setTimeout(
      () => {
        timedOut = true
        kill()
      },
      Math.max(1, options.timeoutMs),
    )
    const collect = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
      const text = chunk.toString('utf8')
      if (stream === 'stdout') {
        stdout = (stdout + text).slice(0, 16_000)
      } else {
        stderr = (stderr + text).slice(0, 16_000)
      }
    }
    child.stdout?.on('data', (chunk: Buffer) => collect('stdout', chunk))
    child.stderr?.on('data', (chunk: Buffer) => collect('stderr', chunk))
    child.on('error', error => finish(`could not run gh --version: ${error.message}`))
    child.on('close', code => {
      if (timedOut) {
        finish(`gh --version timed out after ${options.timeoutMs}ms`)
        return
      }
      if (code !== 0) {
        const detail = (stderr.trim() || stdout.trim()).slice(0, 300)
        finish(`gh --version exited ${String(code)}${detail === '' ? '' : `: ${detail}`}`)
        return
      }
      if (!ghVersionAtLeast(stdout, options.minimum)) {
        finish(ghVersionRequirementMessage(options.action, options.minimum, stdout || stderr))
        return
      }
      finish(undefined)
    })
  })
}
