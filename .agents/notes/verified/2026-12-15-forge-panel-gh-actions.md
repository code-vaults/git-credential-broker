# Forge panel reads as catalogue `gcb gh` actions

Status: built (gcb#176). The DSH-side provider is in `../idsh` (idsh#166).

## The problem

The DSH forge panel needs to read pull-request status, diffs, file text and the signed-in user's
readiness through the broker, because an idsh deployment keeps `gh` and GitHub credentials out of
the container. An earlier direction added a separate `gcb forge` protocol with DSH-shaped types; the
agreed rework keeps the existing `gcb gh` action catalog as the one surface and returns
GitHub-native data so the DSH mapping lives in idsh, not in gcb.

## The decision

Add four fixed, read-only actions to the existing catalog and reuse two existing ones:

- `gcb gh pr inspect <number> [--repo owner/name] [--brief]` runs a fixed GraphQL read owned by
  `packages/core/src/pr-inspect.ts` and prints one JSON object on stdout. The full object carries
  GitHub's own enum spellings and derives only the fields the panel needs: `mergeReady`,
  `mergeMethods`, `branchUpdates`, `canRequestReviews`, `canRerunChecks`, `checksSummary`, the
  check list and the review-thread count. `--brief` selects a lighter fixed query and prints
  `{number,url,title,state,isDraft,headRefOid,mergeable,reviewDecision,checksSummary}` so idsh has
  the head SHA for its stale-diff check. Review threads are counted up to 100 and checks are the
  first 100; truncation flags say when either is a lower bound. The mapping follows the GitHub
  logic of DSH's stock GitHub provider (reviewer merging, rollup fallback, merge readiness by
  viewer permission and merge state) without importing DSH types. The head status-check rollup
  retains superseded runs, so check runs are keyed by their stable workflow identity (name, app,
  workflow, event) and the highest database id wins: a newer attempt replaces an older
  cancelled/failed run, while same-named checks from different workflows or apps stay distinct.
  Jobs in the same workflow, app, event and display name are intentionally one check identity;
  duplicate job names inside a workflow are not preserved as separate siblings. Status contexts
  keep only the newest per context name.
- `gcb gh repo file [--repo owner/name] --ref <full commit> --path <path>` runs the fixed raw
  contents request. The commit must be full 40/64 hex and the path a clean repository-relative
  path; stdout is gh's raw file output and a gh failure keeps its diagnostics (the client maps a
  nonzero exit to 1).
- `gcb gh repo compare [--repo owner/name] --base <full commit> --head <full commit>` runs the
  fixed compare request with the unified-diff media type. Both commits must be full 40/64 hex and
  are endpoint placeholders only (`inputOnly`), so both sides of the diff are pinned; stdout is
  the unified diff and a gh failure keeps its diagnostics (the client maps a nonzero exit to 1).
- `gcb gh auth status --hostname <host>` runs the fixed read-only
  `gh auth status --no-refresh --active --hostname <host>` with no token in its output. It is the narrow
  read-only exception to the `auth` hard deny. `--no-refresh` arrived in gh 2.103.0, so the action
  carries `minimumGhVersion: '2.103.0'`; both executors check `gh --version` before running and
  refuse an older gh rather than falling back to a refreshing read. `--no-refresh` keeps `gh`
  itself from refreshing or writing its stored credential; on the app-broker person route the
  broker may renew its own authorized-person token before running `gh` (rotating and writing the
  broker's person-token file), while the host route uses the named host account as-is and passes
  `--no-refresh` for its account-token lookup when gh supports it (2.103.0+), refusing that lookup
  if the version cannot be determined, and the named account must resolve from its own
  `gh-<login>` configuration rather than an inherited token. It has no
  repository (`noRepo`) and requires a person identity (`personOnly`): bare `--as-user` uses the
  broker's authorized person, `--as-user <login>` uses the host `gh` account, and the app identity
  is refused. The host channel refuses an omitted account for this action before dispatch.
  `--hostname` is the host when `--host` is absent; when both are given they must agree. It is
  bound to the broker host policy case-insensitively before policy checks on both broker routes
  and lowercased before it reaches gh, so `GitHub.com` and `github.com` are one canonical spelling.
- Existing `gcb gh pr list --head … --state open --limit 100 --json
  number,headRefName,headRefOid,isCrossRepository` and `gcb gh pr diff <number> --patch` remain the
  head lookup and the diff.

All four additions are ordinary actions for allowlist, rate limit, caps, timeouts and identity.
Socket-routed actions keep the daemon's existing audit; host-channel actions write an explicitly configured
host-resolved audit file (`hostAuditPath`) with the same common action fields and retention settings (gcb#178). The host broker may serve `pr inspect`/`repo file`/`repo compare` with `--as-user
<login>`; for `auth status`, bare `--as-user` goes through the app-broker person route and
`--as-user <login>` goes through the host broker with that named account, while the host channel
refuses a `personOnly` action without an account. `auth status` cannot go through the app identity
because there is no installation repository to mint a token for.

## Mechanics that keep the boundary

- The catalog owns each fixed request. `ApiSpec` gained fixed headers and segment-wise path
  placeholders; `GraphqlSpec` owns the query and declared variables. A flag that only shapes the
  request (`inputOnly`) is never forwarded to gh. No caller value can become a GraphQL document or
  REST endpoint. `repo:file` and `repo:compare` use fixed endpoints and media types, with full
  commit ids validated before substitution.
- `pr inspect` is shaped once in `gcb-core` (`shapeGhActionOutput`) and both executors apply it, so
  the app route and the host route return the same JSON. A truncated or malformed transformed
  response is an error (empty stdout, exit 1), not broken JSON; a gh failure is not transformed and
  keeps its own exit code and diagnostics in the result (the client maps any nonzero exit to 1).
  The host route also checks the shaped JSON against the result envelope's 60,000-byte escaped
  per-stream budget before `writeResult` can clamp it, returning exit 1 with empty stdout when it
  cannot fit. The host route caps each action stream at 48,000 bytes; `repo:file` and
  `repo:compare` are marked `failOnTruncation` and fail with exit 1 and empty stdout when a cut
  result would otherwise be returned as success on either route; the host route also refuses such
  a text read when either stream would exceed the 60,000-byte escaped result-stream budget. Text
  reads are also marked `requireUtf8`, so invalid UTF-8 output is refused on both routes rather
  than being returned with replacement characters. Those host-route refusals keep an existing
  stderr diagnosis (such as a timeout note), trimming a long diagnosis prefix so the refusal
  reason itself stays within the escaped stream budget.
- The catalog owns fixed arguments (`fixedArgs`, such as `--no-refresh` and `--active`) and the minimum gh release
  (`minimumGhVersion`); no caller value reaches either. A host selector (`hostFlag`) is rejected
  when it disagrees with the selected policy host in `actionHostProblem`, before policy checks and
  gh, and `buildGhArgv` lowercases it.
- A repository-less action is flagged `noRepo`: the app broker skips the repository allowlist and
  path requirement, the host broker skips repository allowlist/fork checks, and the client omits
  `--repo` and the channel `path`. The socket daemon's existing action audit is unchanged; the host
  broker writes an explicitly configured host-resolved `hostAuditPath` file and never writes the daemon's file (gcb#178).

## Verification

- `test/unit/gh-read-actions.test.ts`: catalog metadata and canonical argv for the four actions,
  request validation, full and brief `pr inspect` mapping (including stale-ready flags, reviewer
  merging, superseded check-run replacement, same-named checks from distinct workflow identities,
  status dedupe and truncation), hostname normalization/binding and gh version comparison.
- `test/unit/gh-read-host.test.ts`: the host-broker route with a fake gh serving recorded fixtures,
  allowlist refusal before gh, raw file and compare diffs, host-account selection, hostname
  binding, the gh minimum-version refusal, the escaped result-envelope budget and that host
  actions leave the daemon audit file untouched and write the separate explicit host audit file;
  pre-dispatch and provider-check refusals are not audited. The same file covers mixed-version
  daemon/host audit writers in either order, host-broker restarts, and concurrent host brokers
  with distinct audit paths where rotation touches only the host file.
- `test/unit/gh-read-client.test.ts`: both `--as-user` routes, no-repository requests, `--hostname`
  host selection and refusals, repo compare commit validation, and a direct-socket hostname
  mismatch.
- `test/unit/gh.test.ts`: app-route shaping, truncation as an error and repository-less
  `auth:status`, including its `--no-refresh` argv and older-gh refusal.
- No test reaches network or GitHub.
