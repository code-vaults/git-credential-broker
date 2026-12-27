/**
 * Container-side entry point: the git credential helper and the socket-backed commands.
 *
 * The host commands are not imported here; installing `gcb-client` never pulls `yaml`.
 */
import { CLIENT_COMMANDS, GH_ACTIONS, parseArgs } from 'gcb-core'
import type { CommandBackend } from 'gcb-core'

import {
  GH_CATALOG,
  primaryCatalogDomains,
  resolvePrimary,
  type Primary,
  type PrimaryCatalog,
} from './primary.ts'

export { runHelper } from './helper.ts'

/**
 * The catalogued subcommands of one domain, for the help text.
 *
 * The dispatch below reads the same table, so this cannot list a subcommand that does not run and a
 * new action shows up in the help without a second edit.
 *
 * @param domain - The command before the colon, e.g. `pr`.
 * @returns The subcommands, joined for one usage line.
 */
function cataloguedSubcommands(domain: string): string {
  return Object.values(GH_ACTIONS)
    .filter(action => action.command[0] === domain)
    .map(action => action.command[1])
    .join('|')
}

/** The catalog the client dispatches against for the selected primary. */
function selectedCatalog(primary?: Primary): PrimaryCatalog | undefined {
  if (primary !== undefined) {
    return primary.catalog
  }
  const envPrimary = resolvePrimary()
  return envPrimary === undefined ? GH_CATALOG : envPrimary.catalog
}

/** The catalogued section of the top-level help. */
function catalogHelp(catalog: PrimaryCatalog | undefined): string {
  const domains = catalog?.domains
  if (domains === undefined || domains.size === 0) {
    return 'The selected primary declares no catalogued domains.'
  }
  if (catalog === GH_CATALOG) {
    const lines = [...domains].map(
      domain => `  ${domain.padEnd(10)} ${cataloguedSubcommands(domain)}`,
    )
    return `Catalogued gh actions (shorthands for gcb gh)\n${lines.join('\n')}`
  }
  return [
    'Catalogued domains declared by the selected primary',
    ...[...domains].map(domain => `  ${domain}`),
    'Run `gcb <domain> --help` for the commands the selected primary provides.',
  ].join('\n')
}

/** Top-level client help for the selected primary. */
export function clientHelp(catalog: PrimaryCatalog | undefined): string {
  return `gcb-client — container-side git credential helper and broker client.

Usage: gcb <command> [options]

Commands
  setup      Configure this environment's git to use the broker
  probe      Ask the broker what it would do for a repository, without pushing
  logs       Read a workflow job's log through the broker
  pr         Use the broker's pull-request lifecycle
  push       Push the current branch from the host, without a token here
  gh         Run a catalogued GitHub action through the broker

${catalogHelp(catalog)}

As a git credential helper
  gcb get|store|erase    # what git calls; store and erase are no-ops

Environment
  GIT_BROKER_SOCKET       Broker socket path
  GIT_BROKER_REQUIRE=1    Fail closed instead of behaving as if not installed when unconfigured
  GIT_BROKER_SOCKET_FILE  Where to read the socket path from when no variable is set
  GCB_PROXY               Per-push broker proxy: a URL, or empty for direct
  GCB_PRIMARY             CLI that runs catalogued shorthands (default: gh)

Host commands such as init/stage/compose/diagnose are in gcb-host.`
}

/** Help for the default gh catalog, kept for callers that import it directly. */
export const CLIENT_HELP = clientHelp(GH_CATALOG)

/**
 * Keep the legacy flag-first `gcb repo` spelling working for the built-in gh catalog.
 *
 * The native repo handler used to parse flags before the command, so `gcb repo --no-proxy fork`
 * worked. Custom primaries still receive their arguments unchanged.
 *
 * @param rest - Arguments after `repo`.
 * @returns The arguments with the command moved to the front, when it is a catalogued one.
 */
function normalizeLegacyRepoArgs(rest: readonly string[]): readonly string[] {
  if (rest.length === 0) {
    return rest
  }
  const parsed = parseArgs(rest, { booleans: ['help', 'no-proxy'] })
  const candidate = parsed.positionals[0]
  if (
    candidate === undefined ||
    rest[0] === candidate ||
    !Object.hasOwn(GH_ACTIONS, `repo:${candidate}`)
  ) {
    return rest
  }
  const index = rest.indexOf(candidate)
  return [candidate, ...rest.slice(0, index), ...rest.slice(index + 1)]
}

/** Ask the selected action's own scan, rather than a second interpretation of its argv. */
async function actionAsksHelp(
  domain: string,
  sub: string | undefined,
  argv: readonly string[],
): Promise<boolean> {
  if (sub === undefined || sub.startsWith('-')) {
    return argv.includes('--help') || argv.includes('-h')
  }
  return (await import('./commands/gh.ts')).actionHelpRequested(`${domain}:${sub}`, argv)
}

export async function runClient(argv: readonly string[], primary?: Primary): Promise<number> {
  const choose = async (): Promise<Primary> =>
    primary ?? (await import('./primary.ts')).primaryFromEnv()
  const catalog = selectedCatalog(primary)
  const [command, ...rest] = argv
  switch (command) {
    case 'setup':
      return (await import('./commands/setup.ts')).runSetup(rest)
    case 'probe':
      return (await import('./commands/probe.ts')).runProbe(rest)
    case 'logs':
      return (await import('./commands/logs.ts')).runLogs(rest)
    case 'pr': {
      // The catalog is the one source for an action, so the shorthand asks it rather than keeping a
      // second list: a subcommand the catalog does not have stays with the flag-only lifecycle.
      // Bare `pr` asks the catalog too, where `run` needs no branch: the flag-only path would only
      // tell it that --repo is required. Without a declared `pr` domain, native help is the fallback.
      const prDeclared = catalog?.domains.has('pr') === true
      if (rest.length === 0) {
        if (prDeclared) {
          return (await choose()).run(['pr'])
        }
        return (await import('./commands/pr.ts')).runPr(['--help'])
      }
      const sub = rest[0]
      if (
        sub === 'review' &&
        rest.some(argument => argument === '--id' || argument.startsWith('--id='))
      ) {
        return (await import('./commands/pr.ts')).runPr(rest.slice(1))
      }
      if (
        sub === 'create' &&
        (await import('./commands/gh.ts')).actionHasAsUser('pr:create', rest)
      ) {
        // `pr create` is the catalogued action, but `--as-user` is the flag-only lifecycle's flag.
        // Accept the obvious spelling instead of making the caller discover that `create` must go.
        return (await import('./commands/pr.ts')).runPr(rest.slice(1))
      }
      if (prDeclared && sub !== undefined && Object.hasOwn(GH_ACTIONS, `pr:${sub}`)) {
        if (await actionAsksHelp('pr', sub, rest)) {
          return (await import('./commands/gh.ts')).runGh(['pr', ...rest], {
            unreachableExitCode: 3,
          })
        }
        return (await choose()).run(['pr', ...rest], { unreachableExitCode: 3 })
      }
      return (await import('./commands/pr.ts')).runPr(rest)
    }
    case 'push':
      return (await import('./commands/push.ts')).runPush(rest)
    case 'gh':
      return (await import('./commands/gh.ts')).runGh(rest)
    default: {
      if (command !== undefined && catalog === GH_CATALOG && GH_CATALOG.domains.has(command)) {
        const normalized = command === 'repo' ? normalizeLegacyRepoArgs(rest) : rest
        const sub = normalized[0]
        const normalizedArgv = [command, ...normalized]
        if (await actionAsksHelp(command, sub, normalized)) {
          return (await import('./commands/gh.ts')).runGh(normalizedArgv)
        }
        if (sub === undefined || !Object.hasOwn(GH_ACTIONS, `${command}:${sub}`)) {
          return (await import('./commands/gh.ts')).runGh(normalizedArgv)
        }
        return (await choose()).run(normalizedArgv)
      }
      if (command !== undefined) {
        if (catalog?.domains.has(command) === true) {
          return (await choose()).run(argv)
        }
      }
      process.stderr.write(`gcb: unknown client command \`${command ?? ''}\`.\n`)
      return 1
    }
  }
}

export const clientBackend: CommandBackend = {
  role: 'client',
  get commands() {
    return [
      ...CLIENT_COMMANDS,
      ...primaryCatalogDomains().filter(
        domain => !CLIENT_COMMANDS.some(command => command === domain),
      ),
    ]
  },
  get help() {
    return clientHelp(selectedCatalog())
  },
  run: runClient,
}
