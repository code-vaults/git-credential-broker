/**
 * `compose` — print a Docker sidecar definition for the broker.
 *
 * The broker runs in its own container with the private key mounted read-only, no published ports,
 * no capabilities and a read-only root filesystem; the only surface it shares with anything else is
 * the socket directory. The released image contains the package, so there is no checkout to copy
 * and nothing to build on the host.
 *
 * The mount targets are constants from `deployment.ts`, shared with `init --mode sidecar`, so the
 * paths recorded in `broker.config.yml` and the paths this file mounts cannot drift apart.
 */
import fs from 'node:fs'
import path from 'node:path'

import { PACKAGE_VERSION, fail, parseArgs, say, warn } from 'gcb-core'

import {
  inferMode,
  loadConfig,
  resolveConfigPath,
  deploymentDir,
  PUBLIC_TOKEN_FILE,
  SIDECAR,
  USER_TOKEN_FILE,
} from '../config.ts'

/** Everything `compose` needs, resolved. */
export interface ComposeInput {
  /** Host directory holding broker.config.yml, app.pem and log/. */
  readonly dir: string
  /** Host configuration file; defaults to `${dir}/broker.config.yml`. */
  readonly configPath?: string
  /** Host directory the pushing container already mounts, where the socket will appear. */
  readonly socketDir: string
  /** `uid:gid` the sidecar runs as; must match the container that needs the socket. */
  readonly user: string
  /** Base image; the released host image contains the `gcb` binary. */
  readonly image: string
  /** Compose service and container name. */
  readonly name: string
  /**
   * Host directory holding the broker's code, as `stage` exports it. When given, the sidecar runs
   * that code with the image's Node instead of running the image's installed binary: no registry
   * access at boot, and the commit that runs is the one you reviewed.
   */
  readonly code?: string
}

/** Where a code-mounted sidecar expects the broker. */
export const CODE_DIR = '/opt/gcb'

/** A volume scalar as YAML, with compose's dollar escaping applied first. */
function yamlVolume(host: string, container: string, mode?: string): string {
  const raw = `${host}:${container}${mode === undefined ? '' : `:${mode}`}`
  const escaped = raw.replace(/\$/g, () => '$$')
  // Plain YAML is fine until a path has a space, '#' or another indicator; JSON quoting is valid YAML.
  return /^[A-Za-z0-9_./:@%+=,~-]+$/.test(raw) ? escaped : JSON.stringify(escaped)
}

/** Follow a selected config symlink; a missing file is the only fallback. */
function selectedConfigFile(configPath: string): string {
  try {
    return fs.realpathSync(configPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return configPath
    }
    throw error
  }
}

/**
 * Render the compose file.
 *
 * @param input - The resolved options.
 * @returns The YAML, newline-terminated.
 */
export function renderCompose(input: ComposeInput): string {
  const socketDir = input.socketDir.replace(/\/+$/, '')
  const configPath = input.configPath ?? `${input.dir}/broker.config.yml`
  // Follow a selected symlink: the directory bind exposes the link, not a target outside it.
  const configFile = selectedConfigFile(configPath)
  const mountedConfigPath = path.posix.join(
    path.posix.dirname(SIDECAR.configPath),
    path.basename(configFile),
  )
  // One shell word; compose interpolates $ before sh runs, so a literal dollar is doubled.
  const mountedConfigArg = `'${mountedConfigPath.replace(/'/g, "'\\''")}'`.replace(
    /\$/g,
    () => '$$',
  )
  const fromCode = input.code !== undefined

  const origin = fromCode
    ? `# It runs the code mounted read-only from ${input.code}, which is whatever \`stage\` put there —
# see the STAGED.json beside it for the commit. stage does not install dependencies or build:
# run \`yarn install\` in that directory first, then the source entry point runs here.`
    : `# The image contains gcb-host and the command below runs its installed \`gcb\` binary.
# To pin a reviewed commit instead, render this file with --code <directory>.`

  // The egress lines belong to both renders: a --code deployment is a sidecar too, and without them it
  // would carry no proxy variables at all, so the daemon would go direct and hang rather than refuse.
  const egress = `
      # Egress. The socket needs no proxy; the broker's calls to api.github.com and github.com do.
      - http_proxy=\${http_proxy:-\${HTTP_PROXY:-}}
      - https_proxy=\${https_proxy:-\${HTTPS_PROXY:-}}
      - no_proxy=\${no_proxy:-\${NO_PROXY:-}}
      # The daemon refuses to start with a proxy variable and without this one.
      - NODE_USE_ENV_PROXY=1
      # Runtime override: a URL pins a proxy, an empty value goes direct, unset keeps the above.
      - GCB_PROXY=\${GCB_PROXY-default}`

  const environment = `
    environment:${egress}`

  // A bind mount for a path that does not exist becomes a directory, and the broker would then read a
  // directory instead of a token — for every action, not only the personal ones. Emit it once `authorize`
  // has written the file, and say what to run until then. The lock directory is mounted beside it so
  // the container can serialize a renewal against a host-side `gcb authorize`.
  const token = `${input.dir}/${USER_TOKEN_FILE}`
  const lock = `${token}.lock`
  const hasToken = fs.existsSync(token)
  if (hasToken) {
    fs.mkdirSync(lock, { recursive: true, mode: 0o700 })
  }
  const userRefreshMount = hasToken
    ? `\n      # The authorized person's refresh token: mounted writable because GitHub rotates it on\n      # every exchange.\n      - ${yamlVolume(token, SIDECAR.userTokenPath, 'rw')}\n      # The lock directory for that token; both sides must see the same one.\n      - ${yamlVolume(lock, `${SIDECAR.userTokenPath}.lock`, 'rw')}`
    : '\n      # No user.refresh yet: run `gcb authorize` and render this again. A mount' +
      '\n      # for a path that does not exist would become a directory, and the broker would read that.'
  const publicToken = `${input.dir}/${PUBLIC_TOKEN_FILE}`
  const publicLock = `${publicToken}.lock`
  const hasPublicToken = fs.existsSync(publicToken)
  if (hasPublicToken) {
    fs.mkdirSync(publicLock, { recursive: true, mode: 0o700 })
  }
  const publicRefreshMount = hasPublicToken
    ? `\n      # The public-read OAuth App refresh token, rotated on every exchange.\n      - ${yamlVolume(publicToken, SIDECAR.publicTokenPath, 'rw')}\n      # The lock directory for that token; both sides must see the same one.\n      - ${yamlVolume(publicLock, `${SIDECAR.publicTokenPath}.lock`, 'rw')}`
    : '\n      # No public.refresh yet: run `gcb authorize --public` and render this again.'
  const start = fromCode
    ? `exec node --conditions=development ${CODE_DIR}/packages/host/bin/gcb.js daemon --config ${mountedConfigArg}`
    : `exec gcb daemon --config ${mountedConfigArg}`
  const command = `      - sh
      - -c
      - |
        case "$\${GCB_PROXY-default}" in
          default) ;;
          "") unset http_proxy https_proxy all_proxy no_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY NODE_USE_ENV_PROXY ;;
          *) export http_proxy="$$GCB_PROXY" https_proxy="$$GCB_PROXY" no_proxy=localhost,127.0.0.1 NODE_USE_ENV_PROXY=1 ;;
        esac
        ${start}`

  const codeMount = fromCode
    ? `
      # The code, read-only, from the commit you reviewed and staged.
      - ${yamlVolume(input.code, CODE_DIR, 'ro')}`
    : ''

  return `# Docker sidecar for gcb-host@${PACKAGE_VERSION}
#
# The broker holds the only long-lived secret, so it runs isolated: the key is mounted
# read-only, there are no published ports, no capabilities, and the root filesystem is
# read-only. The socket directory is the only thing shared with the container that pushes.
#
#   docker compose -f <this file> up -d
#
${origin}
#
# IMPORTANT: this file fixes where the sidecar sees things, so broker.config.yml must have been
# written for it. Create it with:
#
#   gcb init --mode sidecar --cert <key.pem> --allow <owner/repo> \\
#     --client-id <id> --app-id <id> --dir ${input.dir}
#
# which records exactly these paths (both commands read them from one definition):
#
#   socketPath     ${SIDECAR.socketPath}
#   privateKeyPath ${SIDECAR.keyPath}
#   auditPath      ${SIDECAR.auditPath}
#
# A config written with --mode host records host paths and the sidecar will not start.
services:
  ${input.name}:
    image: ${input.image}
    container_name: ${input.name}
    restart: unless-stopped
    user: "${input.user}"
    read_only: true
    tmpfs:
      - /tmp
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true${environment}
    command:
${command}
    volumes:${codeMount}
      # The directory, not the file: an atomic replacement on the host must be visible for reload.
      # Keep broker.config.yml in its own subdirectory to keep this mount narrow; init's default
      # layout puts it beside app.pem/user.refresh/public.refresh, which this mount also exposes read-only.
      - ${yamlVolume(path.dirname(configFile), path.dirname(SIDECAR.configPath), 'ro')}
      - ${yamlVolume(`${input.dir}/app.pem`, SIDECAR.keyPath, 'ro')}
${userRefreshMount}
${publicRefreshMount}
      - ${yamlVolume(`${input.dir}/log`, SIDECAR.auditDir)}
      - ${yamlVolume(socketDir, SIDECAR.socketDir)}
# The socket appears at ${socketDir}${SIDECAR.socketPath.slice(SIDECAR.socketDir.length)} on the host. Point the pushing
# environment at the same socket with:
#   gcb setup --socket <that path as the pusher sees it>
`
}

/** Usage text for `compose`. */
export const COMPOSE_USAGE = `Usage: gcb compose [options]

Print a Docker sidecar definition for the broker (to stdout). Pair it with a config written by
\`init --mode sidecar\`, whose paths this file fixes.

  --dir <path>        Host directory holding broker.config.yml, app.pem and log/ (default: the config's directory)
  --config <path>     The sidecar's config, checked before anything is printed
                      (default: $GIT_BROKER_CONFIG, else ./broker.config.yml)
  --socket-dir <path> Host directory the pushing container already mounts
  --code <path>       Run code mounted from this host directory instead of the installed binary
                      (as \`stage\` exports it); nothing is fetched or built at boot
  --user <uid:gid>    UID the sidecar runs as (default: this user)
  --image <name>      Base image (default: ghcr.io/code-vaults/gcb-host:<version>)
  --name <name>       Service and container name (default: gcb)
  -h, --help          Show this help
`

/**
 * Run the `compose` command.
 *
 * @param argv - Arguments after the command name.
 * @returns The process exit code.
 */
export function runCompose(argv: readonly string[]): number {
  const args = parseArgs(argv, { booleans: ['help'] })
  if (args.has('help') || args.has('h')) {
    say(COMPOSE_USAGE)
    return 0
  }
  if (argv.some(argument => argument === '--package' || argument.startsWith('--package='))) {
    fail('--package is not supported; pin the released image with --image instead')
  }
  const explicitConfig = args.value('config')
  const dirArg = args.value('dir')
  const configPath = path.resolve(
    explicitConfig === undefined
      ? dirArg === undefined
        ? resolveConfigPath()
        : path.join(dirArg, 'broker.config.yml')
      : resolveConfigPath(explicitConfig),
  )
  const configFile = selectedConfigFile(configPath)
  const dir = path.resolve(dirArg ?? deploymentDir(configFile))
  const socketDir = args.value('socket-dir')
  if (!socketDir) {
    fail('--socket-dir is required (a host directory the pushing container already mounts)')
  }

  // Check before emitting. A config written for the other deployment produces a sidecar that
  // starts and then cannot find its own private key, which is a confusing way to find out.
  if (fs.existsSync(configFile)) {
    const mode = inferMode(loadConfig(configFile))
    if (mode !== 'sidecar') {
      fail(
        `${configFile} was written with --mode host; re-run ` +
          '`gcb init --mode sidecar ...` before using compose',
      )
    }
  } else {
    warn(`no configuration at ${configFile} yet; create it with \`init --mode sidecar\` first`)
  }

  // POSIX only, and guaranteed to exist by the refusal above: the file this prints binds host paths
  // and a socket directory, neither of which works from a Windows host. Asserting it here rather
  // than defaulting to a made-up uid — a wrong `user:` line is a silent misconfiguration.
  const uid = process.getuid?.()
  const gid = process.getgid?.()
  if (uid === undefined || gid === undefined) {
    fail('compose needs a POSIX uid and gid')
  }
  const user = args.value('user') ?? `${uid}:${gid}`

  say(
    renderCompose({
      dir,
      configPath: configFile,
      socketDir,
      user,
      image: args.value('image') ?? `ghcr.io/code-vaults/gcb-host:${PACKAGE_VERSION}`,
      name: args.value('name') ?? 'gcb',
      code: args.value('code'),
    }),
  )
  return 0
}
