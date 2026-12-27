/**
 * The CLI adapter that runs a catalogued action.
 *
 * The action catalog names `gh` commands today. A primary is the small seam between dispatch and
 * that CLI, so selecting another forge CLI later does not require editing every command module.
 */
import { GH_ACTIONS, fail } from 'gcb-core'

/** Options a primary passes through to the action runner. */
export interface PrimaryRunOptions {
  readonly unreachableExitCode?: number
  readonly identity?: 'app' | 'user'
}

/** The catalogued actions a primary exposes to the top-level shorthand. */
export interface PrimaryCatalog {
  /** Top-level domains this primary interprets, e.g. `search`. */
  readonly domains: ReadonlySet<string>
  /** Whether this primary has the full action name, e.g. `search:code`. */
  hasAction(actionName: string): boolean
}

/** One CLI that can run a catalogued action. */
export interface Primary {
  /** The configured name, e.g. `gh`. */
  readonly name: string
  /** The actions this primary exposes; test doubles may omit it when only recording `run`. */
  readonly catalog?: PrimaryCatalog
  /** Run one catalogued action. */
  run(argv: readonly string[], options?: PrimaryRunOptions): Promise<number>
}

export const GH_CATALOG: PrimaryCatalog = {
  domains: new Set(
    Object.values(GH_ACTIONS)
      .map(action => action.command[0])
      .filter((domain): domain is string => domain !== undefined),
  ),
  hasAction: actionName => Object.hasOwn(GH_ACTIONS, actionName),
}

/** The `gh` adapter. */
export const GH_PRIMARY: Primary = {
  name: 'gh',
  catalog: GH_CATALOG,
  run: async (argv, options) => (await import('./commands/gh.ts')).runGh(argv, options),
}

/** The adapters available in production. */
const DEFAULT_PRIMARIES: Readonly<Record<string, Primary>> = { [GH_PRIMARY.name]: GH_PRIMARY }

/**
 * Resolve the configured primary.
 *
 * Only `gh` is implemented; an unknown name fails closed instead of falling back to a different CLI
 * that would interpret the argv differently.
 *
 * @param env - The environment to read `GCB_PRIMARY` from.
 * @param primaries - The available adapters, keyed by name.
 * @returns The selected primary.
 */
export function primaryFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  primaries: Readonly<Record<string, Primary>> = DEFAULT_PRIMARIES,
): Primary {
  const selected = resolvePrimary(env, primaries)
  if (selected === undefined) {
    const configured = env['GCB_PRIMARY'] ?? GH_PRIMARY.name
    const available = Object.keys(primaries).join(', ')
    fail(`unsupported primary ${JSON.stringify(configured)}; available: ${available}`)
  }
  return selected
}

/**
 * Resolve the configured primary without terminating the process.
 *
 * @param env - The environment to read `GCB_PRIMARY` from.
 * @param primaries - The available adapters, keyed by name.
 * @returns The selected primary, or undefined when the configured name is not registered.
 */
export function resolvePrimary(
  env: NodeJS.ProcessEnv = process.env,
  primaries: Readonly<Record<string, Primary>> = DEFAULT_PRIMARIES,
): Primary | undefined {
  const configured = env['GCB_PRIMARY'] ?? GH_PRIMARY.name
  return Object.hasOwn(primaries, configured) ? primaries[configured] : undefined
}

/**
 * Top-level catalog domains for the configured primary.
 *
 * A registered primary exposes its own catalog, or no forwarded domains when it has none. An
 * unknown primary falls back to the `gh` catalog so help and native commands stay available; the
 * executable path still fails closed when it selects the unknown primary.
 *
 * @param env - The environment to read `GCB_PRIMARY` from.
 * @param primaries - The available adapters, keyed by name.
 * @returns The catalog domains the selected primary exposes.
 */
export function primaryCatalogDomains(
  env: NodeJS.ProcessEnv = process.env,
  primaries: Readonly<Record<string, Primary>> = DEFAULT_PRIMARIES,
): readonly string[] {
  const selected = resolvePrimary(env, primaries)
  if (selected !== undefined) {
    return [...(selected.catalog?.domains ?? [])]
  }
  return [...GH_CATALOG.domains]
}
