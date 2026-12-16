/**
 * Minimum gh release checks for fixed actions that need a newer flag.
 *
 * `gcb gh auth status` is read-only and must not let `gh` refresh its stored credentials, so it
 * always passes `--no-refresh`; that flag arrived in gh 2.103.0 with expiring credentials. The
 * version is checked before the action runs instead of falling back to a refreshing read on an
 * older gh.
 */

/**
 * Parse a `gh version X.Y.Z` output.
 *
 * @param output - What `gh --version` printed.
 * @returns The version parts, or undefined when the output names no gh version.
 */
export function parseGhVersion(output: string): readonly [number, number, number] | undefined {
  const match = /gh version (\d+)\.(\d+)\.(\d+)/.exec(output)
  if (match === null) {
    return undefined
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

/**
 * Whether a `gh --version` output meets a minimum `X.Y.Z` release.
 *
 * @param output - What `gh --version` printed.
 * @param minimum - The required minimum release.
 * @returns True only when the output names a gh version at or above the minimum.
 */
export function ghVersionAtLeast(output: string, minimum: string): boolean {
  const actual = parseGhVersion(output)
  const required = /^(\d+)\.(\d+)\.(\d+)$/.exec(minimum)
  if (actual === undefined || required === null) {
    return false
  }
  const expected = [Number(required[1]), Number(required[2]), Number(required[3])] as const
  for (let index = 0; index < 3; index += 1) {
    const left = actual[index] ?? 0
    const right = expected[index] ?? 0
    if (left !== right) {
      return left > right
    }
  }
  return true
}

/**
 * Explain that an action needs a newer gh release.
 *
 * @param actionName - The action name.
 * @param minimum - The minimum gh release the action requires.
 * @param output - What `gh --version` printed.
 * @returns A one-line message naming the requirement and what was found.
 */
export function ghVersionRequirementMessage(
  actionName: string,
  minimum: string,
  output: string,
): string {
  const found =
    output
      .split('\n')
      .map(line => line.trim())
      .find(line => line.length > 0) ?? 'no version output'
  return `${actionName} requires gh ${minimum} or newer; found ${found}`
}
