/** `config` — inspect, edit and validate the broker configuration. */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'

import { fail, parseArgs, say } from 'gcb-core'

import { changeAllow, changeDenyApprove, CONFIG_OPERATIONS } from '../config-mutations.ts'
import { inferMode, loadConfig, resolveConfigPath } from '../config.ts'

export const CONFIG_USAGE = `Usage: gcb config check|edit|allow|deny-approve|operations [options]

Validate or edit the broker configuration, or change one allowlist or action-policy entry.

  check                       Validate the file without changing it
  edit                        Open it in $VISUAL/$EDITOR and validate the saved file
  allow add <host> <repo>     Append one exact owner/name entry (no glob, URL, wildcard or .git)
  allow remove <host> <repo>  Remove one exact owner/name entry (no glob, URL, wildcard or .git)
  deny-approve add|remove [--host <host>] <repo>
                              Add or remove one pr:review.denyApprove pattern; without --host the
                              top-level policy is edited, with --host that host's policy is edited
                              (whole-segment wildcards such as */* or acme/* are allowed, ".git"
                              suffix rejected)
  operations [--json]         Print the typed configuration mutation catalog and reload metadata
  --host <host>               Target one host block for deny-approve (default: top-level policy)
  --config <path>             Config file (default: $GIT_BROKER_CONFIG, else ./broker.config.yml)
  --json                      Machine-readable output for operations
  -h, --help                  Show this help
`

export function runConfig(argv: readonly string[]): number {
  const args = parseArgs(argv, { booleans: ['help', 'json'] })
  if (args.has('help') || args.has('h')) {
    say(CONFIG_USAGE)
    return 0
  }
  const configValues = args.values('config')
  if (args.has('config') || configValues.length > 1) {
    fail('--config may only be given once and needs a value')
  }
  const configArg = configValues[0]
  if (configArg === '') {
    fail('--config needs a value')
  }
  const hostValues = args.values('host')
  if (args.has('host') || hostValues.length > 1) {
    fail('--host may only be given once and needs a value')
  }
  const host = hostValues[0]
  if (host === '') {
    fail('--host needs a value')
  }
  for (const name of args.names) {
    if (
      name !== 'config' &&
      name !== 'host' &&
      name !== 'json' &&
      name !== 'help' &&
      name !== 'h'
    ) {
      fail(`unknown option --${name}`)
    }
  }
  const command = args.positionals[0]
  if (
    command !== 'check' &&
    command !== 'edit' &&
    command !== 'allow' &&
    command !== 'deny-approve' &&
    command !== 'operations'
  ) {
    fail('usage: gcb config check|edit|allow|deny-approve|operations [--config <path>]')
  }
  if (command === 'operations') {
    if (host !== undefined) {
      fail('--host is only supported by config deny-approve')
    }
    if (args.positionals.length !== 1) {
      fail('usage: gcb config operations [--json]')
    }
    if (args.has('json')) {
      say(JSON.stringify({ operations: CONFIG_OPERATIONS }))
    } else {
      for (const operation of CONFIG_OPERATIONS) {
        say(
          `${operation.id}\t${operation.usage}\tpolicySensitive=${String(operation.policySensitive)} reload=${operation.reload} restartRequired=${String(operation.restartRequired)}`,
        )
      }
    }
    return 0
  }
  if (args.has('json')) {
    fail('--json is only supported by config operations')
  }
  if (command !== 'deny-approve' && host !== undefined) {
    fail('--host is only supported by config deny-approve')
  }
  if (command !== 'allow' && command !== 'deny-approve' && args.positionals.length !== 1) {
    fail(`usage: gcb config ${command} [--config <path>]`)
  }

  const path = resolveConfigPath(configArg)
  if (command === 'edit') {
    if (!existsSync(path)) {
      fail(`cannot edit missing config ${path}`)
    }
    const editor = process.env['VISUAL'] ?? process.env['EDITOR']
    if (editor === undefined || editor.trim() === '') {
      fail('config edit needs $VISUAL or $EDITOR')
    }
    // Edit in place: this path needs write access to the file; some editors also need its directory.
    // `$VISUAL`/`$EDITOR` is a shell command in git's own semantics; `$@` keeps the path intact.
    const result = spawnSync('/bin/sh', ['-c', `${editor} "$@"`, editor, path], {
      stdio: 'inherit',
    })
    if (result.error !== undefined) {
      fail(`cannot run editor ${JSON.stringify(editor)}: ${result.error.message}`)
    }
    if (result.status !== 0) {
      const how =
        result.status === null
          ? `signal ${String(result.signal)}`
          : `status ${String(result.status)}`
      fail(`editor exited with ${how}`)
    }
  }

  if (command === 'allow') {
    try {
      say(changeAllow(path, args.positionals))
    } catch (error) {
      fail((error as Error).message)
    }
    return 0
  }

  if (command === 'deny-approve') {
    if (args.positionals.length !== 3) {
      fail(
        'usage: gcb config deny-approve add|remove [--host <host>] <owner/name> [--config <path>]',
      )
    }
    try {
      say(changeDenyApprove(path, args.positionals[1]!, host, args.positionals[2]!))
    } catch (error) {
      fail((error as Error).message)
    }
    return 0
  }

  try {
    const config = loadConfig(path)
    const hosts = Object.keys(config.hosts)
    say(`ok: ${path} (${inferMode(config)})`)
    say(`hosts: ${hosts.join(', ')}`)
    return 0
  } catch (error) {
    fail((error as Error).message)
  }
}
