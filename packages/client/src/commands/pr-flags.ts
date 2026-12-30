import { fail, parseArgs, validateArgs } from 'gcb-core'

import { baseBranchFor, qualifiedBranch, remoteRepo } from './remotes.ts'

/** Every flag the flat `pr` lifecycle understands. */
const KNOWN_FLAGS = new Set([
  'help',
  'h',
  'draft',
  'comment',
  'file',
  'line',
  'side',
  'threads',
  'reply-to',
  'edit',
  'resolve',
  'id',
  'jq',
  'proxy',
  'no-proxy',
  'socket',
  'host',
  'repo',
  'head',
  'base',
  'title',
  'body',
  'body-file',
  'number',
  'as-user',
  'status',
  'approve',
  'request-changes',
  'review-comment',
])

/** Usage text for the flat flags of `gcb gh pr`. */
export const PR_FLAGS_USAGE = `Usage: gcb gh pr [options]

Open, update or inspect a pull request through the broker, without the credential
ever reaching this side. Catalogued subcommands (gcb gh pr view, checks, comment,
...) stay available as gcb gh pr <subcommand>.

Opening (the default)
  --head <branch>      The branch holding the change                 [required]
                       May be <remote>:<branch>, e.g. origin:feat/x, to name a fork
  --base <branch>      The branch to merge into (default: main)
  --title <text>       The title                                     [required]
  --body <text>        The body, inline
  --body-file <path>   The body from a file, or '-' for stdin
  --draft              Open it as a draft
  --as-user            Act as the authorized person through the broker where the
                       action allows it; resolve always requires it
  --as-user <login>    Use that host gh account through the host broker

Acting on one
  --number <n>         The pull request number                       [required]
  --proxy <url>        Use this proxy for this request
  --no-proxy           Reach GitHub directly for this request
  --status             Report its state, mergeability and the runs for its commit
  --approve            Submit an approving review
  --request-changes    Request changes; needs --body/--body-file
  --review-comment     Leave a review comment; needs --body/--body-file
  --comment            Post an anchored review comment (also needs --file and --line)
  --file <path>        Anchor that comment to a line of this file, repository-relative
  --line <n>           The line to anchor to, in the new file unless --side says otherwise
  --side <left|right>  Which side of the diff --line counts on (default: right)
  --threads            List its review threads: their ids, whether they are resolved, and the comments
  --reply-to <id>      Reply inside the thread that comment id belongs to, with --body/--body-file
  --edit <id>          Replace the body of that review comment, with --body/--body-file
  --resolve <thread>   Mark that review thread resolved (needs --as-user; id from --threads)
  --id <review-id>     Show one existing review (with --number)
  --jq <expr>          Filter that review's JSON (with --id)
  With --number and none of the above, the title, body or base is updated.

Common
  --socket <path>      Broker socket
  --host <host>        Host as configured (default: github.com)
  --repo <owner/name>  Repository the pull request belongs to (default: origin remote)
  -h, --help           Show this help
`

/** A positive decimal identifier that survives Number() without losing precision. */
const isPositiveSafeInteger = (value: string | undefined): value is string =>
  value != null && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))

/**
 * Translate the flat `pr` flags into one catalogued action argv.
 *
 * The internal action names are implementation details; callers keep the flag surface.
 *
 * @param argv - Arguments after the `pr` domain.
 * @returns `{ help: true }` for a usage request, else the argv after the `gh` binary.
 */
export function translatePrFlags(
  argv: readonly string[],
): { readonly help: true } | { readonly argv: string[] } {
  const args = parseArgs(argv, {
    booleans: [
      'help',
      'draft',
      'status',
      'comment',
      'threads',
      'no-proxy',
      'approve',
      'request-changes',
      'review-comment',
    ],
    optionalValues: ['as-user'],
  })
  if (validateArgs(args, argv, KNOWN_FLAGS, 'gcb gh pr')) {
    return { help: true }
  }
  const positionals = args.positionals
  if (positionals.length > 0) {
    fail(`unexpected argument ${JSON.stringify(positionals[0])} for gcb gh pr`)
  }
  if (args.has('comment') && args.value('file') == null && args.value('line') == null) {
    fail('--comment only posts an anchored review comment; pass --file and --line')
  }
  if (
    args.has('comment') &&
    (args.has('approve') || args.has('request-changes') || args.has('review-comment'))
  ) {
    fail('--comment is an anchored review comment; use --review-comment for a review body')
  }
  if (args.has('no-proxy') && args.value('proxy') != null) {
    fail('--proxy and --no-proxy are mutually exclusive')
  }
  const looksLikeOption = (value: string): boolean =>
    value.startsWith('--') || /^-(?=[A-Za-z])/.test(value)
  const hasValue = (name: string): boolean => args.has(name) || args.values(name).length > 0
  const invalidValue = (name: string): boolean =>
    args.has(name) || args.values(name).some(value => value.trim() === '' || looksLikeOption(value))
  if (hasValue('host') && invalidValue('host')) {
    fail('--host needs a value (e.g. github.com)')
  }
  if (hasValue('repo') && invalidValue('repo')) {
    fail('--repo needs a value (e.g. owner/name)')
  }
  const host = args.value('host') ?? 'github.com'
  const repoArg = args.value('repo')
  let repo: string
  if (repoArg == null) {
    const found = remoteRepo('origin', process.cwd())
    if (found == null) {
      fail('--repo is required when the checkout has no usable origin remote')
    }
    if (found.host !== host.toLowerCase()) {
      fail(
        `the checkout's remote is on ${found.host}, but --host is ${host}; pass --repo or --host`,
      )
    }
    repo = `${found.owner}/${found.repo}`
  } else {
    repo = repoArg
  }
  const accounts = args.values('as-user')
  if (accounts.length > 1) {
    fail('--as-user may only be given once')
  }
  if (args.has('as-user') && accounts.length > 0) {
    fail('--as-user cannot be both bare and given a login')
  }
  const account = accounts[0]
  if (account != null && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(account)) {
    fail(`--as-user must be a GitHub login or no value, got ${JSON.stringify(account)}`)
  }

  const present = (name: string): boolean => args.has(name) || args.value(name) != null
  const action =
    args.has('approve') || args.has('request-changes') || args.has('review-comment')
      ? 'submit-review'
      : present('resolve')
        ? 'resolve'
        : present('reply-to')
          ? 'reply'
          : present('edit')
            ? 'edit'
            : args.has('threads')
              ? 'threads'
              : args.has('comment')
                ? 'comment'
                : args.has('status')
                  ? 'status'
                  : args.value('number') == null
                    ? 'open'
                    : 'update'
  const review = args.has('id') || args.value('id') != null
  const effective = review ? 'review' : action
  if (review) {
    const conflicts = [
      'status',
      'comment',
      'threads',
      'reply-to',
      'edit',
      'resolve',
      'approve',
      'request-changes',
      'review-comment',
      'file',
      'line',
      'side',
      'close',
      'draft',
      'head',
      'base',
      'title',
      'body',
      'body-file',
    ]
    if (conflicts.some(name => present(name))) {
      fail('--id only goes with --number and --jq')
    }
  }
  const number = args.value('number')
  if (number != null && !isPositiveSafeInteger(number)) {
    fail(`--number must be a positive integer, got ${JSON.stringify(number)}`)
  }
  const jq = args.value('jq')
  if ((args.has('jq') && jq == null) || (jq != null && jq.trim() === '')) {
    fail('--jq needs an expression')
  }
  if (jq != null && effective !== 'review') {
    fail('--jq only goes with --id')
  }
  const filePath = args.value('file')
  const lineArg = args.value('line')
  const side = (args.value('side') ?? 'right').toLowerCase()
  if ((filePath == null) !== (lineArg == null)) {
    fail('an anchored comment needs both --file and --line, or neither')
  }
  if (filePath != null) {
    if (effective !== 'comment') {
      fail('--file and --line anchor a comment, so they only go with --comment')
    }
    if (!Number.isInteger(Number(lineArg)) || Number(lineArg) <= 0) {
      fail(`--line must be a positive integer, got ${JSON.stringify(lineArg)}`)
    }
    if (side !== 'left' && side !== 'right') {
      fail(`--side must be left or right, got ${JSON.stringify(args.value('side'))}`)
    }
  }
  const replyTo = args.value('reply-to')
  if (effective === 'reply' && (replyTo == null || !isPositiveSafeInteger(replyTo))) {
    fail(`--reply-to needs the id of the comment being answered, got ${JSON.stringify(replyTo)}`)
  }
  const editId = args.value('edit')
  if (effective === 'edit' && (editId == null || !isPositiveSafeInteger(editId))) {
    fail(`--edit needs the id of the review comment being changed, got ${JSON.stringify(editId)}`)
  }
  const reviewId = args.value('id')
  if (effective === 'review' && !isPositiveSafeInteger(reviewId)) {
    fail(`--id needs a positive review id, got ${JSON.stringify(reviewId)}`)
  }
  const resolveId = args.value('resolve')
  if (effective === 'resolve' && (resolveId == null || resolveId.trim() === '')) {
    fail(`--resolve needs the id of the thread being resolved, got ${JSON.stringify(resolveId)}`)
  }
  const hasBody = args.value('body') != null || args.value('body-file') != null
  if (effective !== 'resolve' && effective !== 'edit' && effective !== 'open' && number == null) {
    fail(`--number is required to ${effective === 'status' ? 'inspect' : effective} a pull request`)
  }
  if (
    effective === 'update' &&
    args.value('title') == null &&
    !hasBody &&
    args.value('base') == null
  ) {
    fail('an update has to change something: pass --title, --body/--body-file or --base')
  }
  if ((effective === 'comment' || effective === 'reply' || effective === 'edit') && !hasBody) {
    fail('a comment has to say something: pass --body or --body-file')
  }
  if (effective === 'submit-review') {
    if (
      [
        'threads',
        'status',
        'reply-to',
        'edit',
        'resolve',
        'file',
        'line',
        'side',
        'draft',
        'head',
        'base',
        'title',
      ].some(name => present(name))
    ) {
      fail('--approve/--request-changes/--review-comment cannot be combined with another action')
    }
    const events = [
      args.has('approve') ? 'approve' : undefined,
      args.has('request-changes') ? 'request-changes' : undefined,
      args.has('review-comment') ? 'comment' : undefined,
    ].filter((event): event is 'approve' | 'request-changes' | 'comment' => event != null)
    if (events.length !== 1) {
      fail('choose exactly one of --approve, --request-changes or --review-comment')
    }
    const event = events[0]
    if (event !== 'approve' && !hasBody) {
      fail(
        `--${event === 'comment' ? 'review-comment' : 'request-changes'} needs --body or --body-file`,
      )
    }
  }

  const bodyArgs = (): string[] => {
    const result: string[] = []
    const body = args.value('body')
    if (body != null) {
      result.push(...optionArg('body', body))
    }
    const bodyFile = args.value('body-file')
    if (bodyFile != null) {
      if (bodyFile.startsWith('-') && bodyFile !== '-') {
        result.push(`--body-file=${bodyFile}`)
      } else {
        result.push('--body-file', bodyFile)
      }
    }
    return result
  }
  const common: string[] = repoArg == null ? [] : ['--repo', repo]
  const hostArg = args.value('host')
  if (hostArg != null) {
    common.push('--host', hostArg)
  }
  const socketArg = args.value('socket')
  if (socketArg != null) {
    common.push('--socket', socketArg)
  }
  if (args.has('no-proxy')) {
    common.push('--no-proxy')
  } else if (args.value('proxy') != null) {
    common.push('--proxy', args.value('proxy') as string)
  }
  if (account != null) {
    common.push('--as-user', account)
  } else if (args.has('as-user')) {
    common.push('--as-user')
  } else if (effective === 'resolve') {
    common.push('--as-user')
  }
  if (
    effective === 'open' &&
    account != null &&
    repoArg != null &&
    host.toLowerCase() !== 'github.com'
  ) {
    fail(
      '--as-user <login> with --repo only targets github.com; --host is not supported for create',
    )
  }
  const baseBranch = (): string | undefined => {
    const raw = args.value('base')
    if (raw == null) {
      return undefined
    }
    try {
      return baseBranchFor(raw, repo, process.cwd())
    } catch (error) {
      fail((error as Error).message)
    }
  }
  const qualified = (value: string | undefined): string | undefined => {
    if (value == null) {
      return undefined
    }
    try {
      return qualifiedBranch(value, process.cwd())
    } catch (error) {
      fail((error as Error).message)
    }
  }
  const optionArg = (name: string, value: string): string[] =>
    value.startsWith('-') ? [`--${name}=${value}`] : [`--${name}`, value]

  if (effective === 'open') {
    const head = qualified(args.value('head'))
    const title = args.value('title')
    if (!head) {
      fail('--head is required to open a pull request')
    }
    if (!title) {
      fail('--title is required to open a pull request')
    }
    return {
      argv: [
        'pr',
        'create',
        ...optionArg('head', head),
        ...optionArg('base', baseBranch() ?? 'main'),
        ...optionArg('title', title),
        ...(hasBody ? bodyArgs() : ['--body', '']),
        ...(args.has('draft') ? ['--draft'] : []),
        ...common,
      ],
    }
  }
  if (effective === 'update') {
    if (args.has('draft') || args.value('head') != null) {
      fail('an update cannot change --head or --draft')
    }
    const title = args.value('title')
    const base = baseBranch()
    return {
      argv: [
        'pr',
        'edit',
        number as string,
        ...(title == null ? [] : optionArg('title', title)),
        ...bodyArgs(),
        ...(base == null ? [] : ['--base', base]),
        ...common,
      ],
    }
  }
  if (effective === 'review') {
    return {
      argv: [
        'pr',
        'review-by-id',
        number as string,
        reviewId as string,
        ...(jq == null ? [] : ['--jq', jq]),
        ...common,
      ],
    }
  }
  if (effective === 'submit-review') {
    const event = args.has('approve')
      ? '--approve'
      : args.has('request-changes')
        ? '--request-changes'
        : '--comment'
    return {
      argv: ['pr', 'review', number as string, event, ...bodyArgs(), ...common],
    }
  }
  if (effective === 'threads') {
    return { argv: ['pr', 'threads', number as string, ...common] }
  }
  if (effective === 'status') {
    return { argv: ['pr', 'status-report', number as string, ...common] }
  }
  if (effective === 'resolve') {
    return { argv: ['pr', 'resolve', resolveId as string, ...common] }
  }
  if (effective === 'reply') {
    return {
      argv: ['pr', 'reply', number as string, replyTo as string, ...bodyArgs(), ...common],
    }
  }
  if (effective === 'edit') {
    return {
      argv: ['pr', 'review-comment-edit', editId as string, ...bodyArgs(), ...common],
    }
  }
  return {
    argv: [
      'pr',
      'review-comment',
      number as string,
      '--file',
      filePath as string,
      '--line',
      lineArg as string,
      '--side',
      side,
      ...bodyArgs(),
      ...common,
    ],
  }
}
