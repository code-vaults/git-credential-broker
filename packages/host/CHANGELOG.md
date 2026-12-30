# gcb-host

## 0.13.2

### Patch Changes

- [#209](https://github.com/code-vaults/git-credential-broker/pull/209) [`3dcd6ec`](https://github.com/code-vaults/git-credential-broker/commit/3dcd6ec1d5278a1d0e63677d69c7b454f3320ec2) Thanks [@JounQin](https://github.com/JounQin)! - fix: decide a public read before fork admission and treat unavailable visibility or fork checks as provider errors
- Updated dependencies []:
  - gcb-core@0.13.2

## 0.13.1

### Patch Changes

- [#207](https://github.com/code-vaults/git-credential-broker/pull/207) [`04412a0`](https://github.com/code-vaults/git-credential-broker/commit/04412a00a0622a49b3b537a81f9a4cd37498ef74) Thanks [@JounQin](https://github.com/JounQin)! - fix: bound fork admission checks for unlisted repositories
- Updated dependencies [[`04412a0`](https://github.com/code-vaults/git-credential-broker/commit/04412a00a0622a49b3b537a81f9a4cd37498ef74)]:
  - gcb-core@0.13.1

## 0.13.0

### Minor Changes

- [#205](https://github.com/code-vaults/git-credential-broker/pull/205) [`8cded8c`](https://github.com/code-vaults/git-credential-broker/commit/8cded8c0f41d5706250e207bfb648be146aa93ab) Thanks [@JounQin](https://github.com/JounQin)! - Move the pull-request lifecycle onto catalogued `gcb gh pr` subcommands, including review threads,
  status reports, inline review comments, replies, comment edits and thread resolution. The flat
  `gcb gh pr --…` flags are removed without a compatibility layer; top-level `gcb pr` is only the
  selected primary's catalog shorthand. Requests go through the action catalog, fixed JSON bodies
  and GraphQL ownership guards.

- [#203](https://github.com/code-vaults/git-credential-broker/pull/203) [`5468812`](https://github.com/code-vaults/git-credential-broker/commit/5468812ea5b900cb852cf3dde3b0c0598e4dbd68) Thanks [@JounQin](https://github.com/JounQin)! - Add the catalogued `gcb gh advisory view <ghsa>` read action, which calls GitHub's repository
  security advisory REST endpoint through the fixed action catalog with the
  `repository_advisories: read` permission; it works with the app identity when that permission is
  granted, and with a person identity (`--as-user` or the host `gh` account) for unpublished
  advisories.

### Patch Changes

- Updated dependencies [[`8cded8c`](https://github.com/code-vaults/git-credential-broker/commit/8cded8c0f41d5706250e207bfb648be146aa93ab), [`5468812`](https://github.com/code-vaults/git-credential-broker/commit/5468812ea5b900cb852cf3dde3b0c0598e4dbd68)]:
  - gcb-core@0.13.0

## 0.12.5

### Patch Changes

- [#195](https://github.com/code-vaults/git-credential-broker/pull/195) [`4be4fcb`](https://github.com/code-vaults/git-credential-broker/commit/4be4fcbdaa33afd43dcd1d59fcf3c908023bbb6f) Thanks [@JounQin](https://github.com/JounQin)! - Forward catalogued commands without a native handler to `gcb gh`; `gcb search code`, `gcb auth status`, and `gcb repo file|compare` now work without the explicit `gh` word, while native commands and flag-only lifecycle forms keep their existing dispatch.

- [#201](https://github.com/code-vaults/git-credential-broker/pull/201) [`5b15cce`](https://github.com/code-vaults/git-credential-broker/commit/5b15ccedb730da3dce1b98a51e9f36608c1f5915) Thanks [@JounQin](https://github.com/JounQin)! - Catalogued `gh` actions now consume a host's `apiBaseUrl` through gh's isolated `api_host` configuration (gh 2.100.0 or newer for an override), require a host-only API base, and refuse unsupported paths before dispatch; direct App HTTP calls keep accepting custom API paths.

- [#197](https://github.com/code-vaults/git-credential-broker/pull/197) [`36a965c`](https://github.com/code-vaults/git-credential-broker/commit/36a965c8e7e1d26417151dc24cf3319f7f8c27f7) Thanks [@JounQin](https://github.com/JounQin)! - Make `repo fork` a person-only catalogued `repo:fork` action, exposed as both `gcb gh repo fork` and `gcb repo fork`, with the socket person token and named host account routes, the origin-defaulted repository and host, and the existing allowlist checks. `allowFork` does not admit repository creation, so `repo:fork` needs a direct allowlist entry. The dedicated fork-only socket and host request paths are retired.
  
  Catalogued domains are plain shorthands through the selected primary and are accepted only when its catalog declares them, so `gcb issue`, `gcb run`, `gcb discussion` and `gcb repo` no longer have dedicated dispatch or a legacy flag-first spelling. Top-level `gcb --help` lists that primary's declared domains, explicit `--host` for `repo fork` remains accepted, and queued legacy fork requests receive an explicit retirement error.
- Updated dependencies [[`4be4fcb`](https://github.com/code-vaults/git-credential-broker/commit/4be4fcbdaa33afd43dcd1d59fcf3c908023bbb6f), [`36a965c`](https://github.com/code-vaults/git-credential-broker/commit/36a965c8e7e1d26417151dc24cf3319f7f8c27f7)]:
  - gcb-core@0.12.5

## 0.12.4

### Patch Changes

- [#192](https://github.com/code-vaults/git-credential-broker/pull/192) [`6b679eb`](https://github.com/code-vaults/git-credential-broker/commit/6b679eb60eb15aa0decfc7d219ebeab697fed09f) Thanks [@JounQin](https://github.com/JounQin)! - Add a code search action: `search:code` (`contents: read`). The broker injects `--repo` and rejects
  `repo:` / `org:` / `user:` qualifiers in query terms and search qualifier flags, so a repo-scoped
  search cannot escape the authorized `--repo` scope (with `allowPublicRead` a verified public
  repository outside the allowlist may still be searched).
  
  Add optional `publicClientId` support for a scope-less public-read OAuth App. `gcb authorize --public`
  stores its rotated token in `public.refresh` beside `user.refresh`; compose mounts it when present.
  The app broker socket route requires that token for a global `search:code`, and an explicit
  `--as-user` (bare or named) cannot run a global search. Repository-scoped public reads admitted
  outside the allowlist use the public token when available and refuse bare `--as-user`; the socket
  route's app identity may fall back to a metadata-only token when the public token is absent.
  Authorization and renewal refuse a public token whose token response reports scopes, so a dedicated
  scope-less OAuth App is required.
  Allowlisted repositories and fork-admitted actions that are not repository-optional keep the ordinary app/person/host
  account path; repository-optional searches are not admitted by `allowFork`. The host route does
  not admit `allowPublicRead` and remains available for `--as-user <login>` host-account operations.
  On GitHub Enterprise Server the public OAuth token cannot be used because `publicClientId` is
  `github.com`-only; the socket metadata-only fallback still applies where the App is installed. The token write-back
  updates the contents before truncating, so a failed rotation does not leave an empty file that looks
  like an unconfigured token. A named `--as-user <login>` account is not a global-search fallback. A
  global search keeps its repository qualifiers, while `--repo` searches still reject them.
- Updated dependencies [[`6b679eb`](https://github.com/code-vaults/git-credential-broker/commit/6b679eb60eb15aa0decfc7d219ebeab697fed09f)]:
  - gcb-core@0.12.4

## 0.12.3

### Patch Changes

- [#188](https://github.com/code-vaults/git-credential-broker/pull/188) [`c15b297`](https://github.com/code-vaults/git-credential-broker/commit/c15b297888b12a3029cdc1042247ff9f01e141ba) Thanks [@JounQin](https://github.com/JounQin)! - Add a typed host configuration-mutation catalog and `gcb config deny-approve add|remove` for
  `pr:review.denyApprove`, including top-level and per-host scopes. The operations share the existing
  locked, YAML-preserving, validated and atomic `config allow` write path. They remain host-side `gcb`
  commands and are not exposed through the broker socket or `gcb host`. `init` updates to an existing
  config share the same target lock, so they cannot overwrite a concurrent policy update.
- Updated dependencies []:
  - gcb-core@0.12.3

## 0.12.2

### Patch Changes

- [#185](https://github.com/code-vaults/git-credential-broker/pull/185) [`50c1310`](https://github.com/code-vaults/git-credential-broker/commit/50c1310f0a60fca743137495f1995276c2e80c22) Thanks [@JounQin](https://github.com/JounQin)! - Allow `actions.pr:review.denyApprove` to list repository patterns where only the `approve` event is
  refused; `--request-changes` and `--comment` remain available on the app and host routes. Upgrade
  both the socket daemon and `gcb host` before enabling it: an older process ignores the field.
  Allowlist and action-policy repository patterns ending in `.git` are now rejected at config load,
  matching the suffix normalization used for repository paths.
- Updated dependencies [[`50c1310`](https://github.com/code-vaults/git-credential-broker/commit/50c1310f0a60fca743137495f1995276c2e80c22)]:
  - gcb-core@0.12.2

## 0.12.1

### Patch Changes

- [#180](https://github.com/code-vaults/git-credential-broker/pull/180) [`250b485`](https://github.com/code-vaults/git-credential-broker/commit/250b485300283eae92c6fec5c09b989bd903980a) Thanks [@i1stG](https://github.com/i1stG)! - Write dispatched host-channel action audit records to an explicitly configured, host-resolved `hostAuditPath` file, with the same common action fields and retention settings as the daemon, pre-dispatch and provider-check refusals excluded, and no cross-process lock. If the configured host audit file cannot be opened when first needed, the action is refused; after the first open, audit writes and rotations are best-effort and a failed write does not change the action result. Records are written after gh returns and the channel answer write is attempted; a host exit before recording leaves no record for that attempt, so verify GitHub before retrying. `exit_code` is the gh exit code and `returned_code` is the status returned to the caller, or `null` if writing the answer failed.
- Updated dependencies []:
  - gcb-core@0.12.1

## 0.12.0

### Minor Changes

- [#177](https://github.com/code-vaults/git-credential-broker/pull/177) [`4e7646f`](https://github.com/code-vaults/git-credential-broker/commit/4e7646ffe59f8e8aca54900701adeb46fbdebae6) Thanks [@JounQin](https://github.com/JounQin)! - Add the read-only forge panel reads to the `gcb gh` action catalog (gcb#176): `pr inspect` (fixed GraphQL, GitHub-native JSON, `--brief` subset; superseded check runs are replaced by the highest database id per stable workflow identity `(name, app, workflow, event)`, while same-named checks from different workflows/apps remain distinct, and duplicate job names inside one workflow/app/event are intentionally one check identity; cross-repository closing issues are limited to the PR repository or an allowlisted repository), `repo file` (fixed raw contents read), `repo compare` (fixed unified diff between pinned full commits) and read-only `auth status` (the sole `auth` exception; fixed `--no-refresh` and `--active` keep gh from refreshing its stored credential and limit readiness to the selected account, requiring gh 2.103.0+; the app-broker person route may renew the broker's own authorized-person token before gh runs; the host route requires a named account, resolves it from its own gh configuration rather than an inherited token, and also uses `--no-refresh` for its account-token lookup when gh supports it, failing closed if the version cannot be determined; hostname bound to the policy host). `repo file` and `repo compare` refuse a truncated result on both routes, a host-route stream that would exceed the escaped result-envelope budget, and non-UTF-8 output. The reads use the existing allowlist, identity routes, caps and timeouts; the socket daemon's existing action audit is unchanged, while auditing host-channel actions is intentionally out of scope for this change and is a separate follow-up (gcb#178). `auth status` is repository-less and requires `--as-user`. The DSH mapping stays in idsh.

### Patch Changes

- Updated dependencies [[`4e7646f`](https://github.com/code-vaults/git-credential-broker/commit/4e7646ffe59f8e8aca54900701adeb46fbdebae6)]:
  - gcb-core@0.12.0

## 0.11.5

### Patch Changes

- [#171](https://github.com/code-vaults/git-credential-broker/pull/171) [`37c007d`](https://github.com/code-vaults/git-credential-broker/commit/37c007d1958e3785f6e1b7aa792f80586260eefb) Thanks [@JounQin](https://github.com/JounQin)! - Retire a host-broker marker whose path the sweep no longer serves, and tell the client when a
  waiting request's checkout may have moved outside the roots or deeper than `--depth` instead of
  leaving the timeout unexplained.
- Updated dependencies []:
  - gcb-core@0.11.5

## 0.11.4

### Patch Changes

- [#166](https://github.com/code-vaults/git-credential-broker/pull/166) [`49e733d`](https://github.com/code-vaults/git-credential-broker/commit/49e733d6cd49b9e20e382041ebe3cbd79d0cf018) Thanks [@JounQin](https://github.com/JounQin)! - Check `allowFork` through authenticated credentials instead of the unauthenticated public API: the
  host uses its `gh` account, and the app provider uses the installation on the fork (rejecting a fork
  without one). Both require a public fork and a public matched parent/source.
- Updated dependencies []:
  - gcb-core@0.11.4

## 0.11.3

### Patch Changes

- [#162](https://github.com/code-vaults/git-credential-broker/pull/162) [`d462a04`](https://github.com/code-vaults/git-credential-broker/commit/d462a0463a56fbec82cd8206b62e4a47e8d81436) Thanks [@JounQin](https://github.com/JounQin)! - Centralize the gh token environment variables and host classification. GHES action execution now
  uses `GH_ENTERPRISE_TOKEN` instead of the ignored `GH_TOKEN`, and the host account selectors share
  one token-key helper.

- [#164](https://github.com/code-vaults/git-credential-broker/pull/164) [`5530573`](https://github.com/code-vaults/git-credential-broker/commit/553057312ca3512720e6eeb259f93ba2926a6fb6) Thanks [@JounQin](https://github.com/JounQin)! - Reload the host broker's configuration on watch/poll/SIGHUP, as the app daemon already does, and let
  `allowFork` cover lifecycle `gcb pr create` on the parent of an allowlisted fork.
- Updated dependencies []:
  - gcb-core@0.11.3

## 0.11.2

### Patch Changes

- [#160](https://github.com/code-vaults/git-credential-broker/pull/160) [`36bb817`](https://github.com/code-vaults/git-credential-broker/commit/36bb817c6683356638929797f3c1808cf84b4e43) Thanks [@JounQin](https://github.com/JounQin)! - Refuse `--as-user <login>` when `~/.config/gh-<login>` is logged in as another active user, instead
  of silently performing the person action as that other account.
- Updated dependencies []:
  - gcb-core@0.11.2

## 0.11.1

### Patch Changes

- [#157](https://github.com/code-vaults/git-credential-broker/pull/157) [`03d1a95`](https://github.com/code-vaults/git-credential-broker/commit/03d1a959580f6cc76f6ea479ecafd614265b4ab6) Thanks [@JounQin](https://github.com/JounQin)! - Add `pr:review-edit <number> <id> --body`: update the body of an existing pull request review
  through the fixed `PUT /repos/{owner}/{repo}/pulls/{pull_number}/reviews/{review_id}` endpoint.
- Updated dependencies [[`03d1a95`](https://github.com/code-vaults/git-credential-broker/commit/03d1a959580f6cc76f6ea479ecafd614265b4ab6)]:
  - gcb-core@0.11.1

## 0.11.0

### Minor Changes

- [#154](https://github.com/code-vaults/git-credential-broker/pull/154) [`ee1a932`](https://github.com/code-vaults/git-credential-broker/commit/ee1a932a177abff27781f33414e9dff0ac58daa7) Thanks [@JounQin](https://github.com/JounQin)! - `gcb doctor` also reports the `gh` found on PATH and the host broker's status file, including a stale
  pid.

- [#156](https://github.com/code-vaults/git-credential-broker/pull/156) [`5977e71`](https://github.com/code-vaults/git-credential-broker/commit/5977e71f7e27fb1b35e4c83a3f569f4fad5a2833) Thanks [@JounQin](https://github.com/JounQin)! - Allow `hosts.<host>.actions.<name>.deny` to deny a catalogued action on one host; a top-level
  `actions` deny still applies to every host.

### Patch Changes

- Updated dependencies [[`5977e71`](https://github.com/code-vaults/git-credential-broker/commit/5977e71f7e27fb1b35e4c83a3f569f4fad5a2833)]:
  - gcb-core@0.11.0

## 0.10.0

### Minor Changes

- [#150](https://github.com/code-vaults/git-credential-broker/pull/150) [`96829bf`](https://github.com/code-vaults/git-credential-broker/commit/96829bfd3ae2b169eb6c05fb75d593b08541ef2f) Thanks [@JounQin](https://github.com/JounQin)! - Allow the broker configuration to deny a catalogued action with `actions.<name>.deny: true`;
  both the app broker and the host route refuse it before running gh.

- [#151](https://github.com/code-vaults/git-credential-broker/pull/151) [`9964a33`](https://github.com/code-vaults/git-credential-broker/commit/9964a33c84f0267110424f2ea9edbfe37bec74db) Thanks [@JounQin](https://github.com/JounQin)! - Add `actionRateLimit`: at most N catalogued actions per host in a rolling minute per host per broker process; omitted means unlimited.

- [#149](https://github.com/code-vaults/git-credential-broker/pull/149) [`3d936af`](https://github.com/code-vaults/git-credential-broker/commit/3d936afc2bf8ca41f1ddb3d8140d8150401f127a) Thanks [@JounQin](https://github.com/JounQin)! - Rotate the audit log by size and retain a bounded number of segments via `auditMaxBytes` and
  `auditKeep` (defaults: 10 MiB and 5).

- [#137](https://github.com/code-vaults/git-credential-broker/pull/137) [`af188bd`](https://github.com/code-vaults/git-credential-broker/commit/af188bd195df2cac8de8a314c1f31fddab6456d8) Thanks [@JounQin](https://github.com/JounQin)! - Remove the unused `allowInsecureHttp` and `userTokens` configuration options. Credentials are
  HTTPS-only, and person routes use the token written by `gcb authorize`; there is no per-owner token
  fallback.

### Patch Changes

- Updated dependencies [[`96829bf`](https://github.com/code-vaults/git-credential-broker/commit/96829bfd3ae2b169eb6c05fb75d593b08541ef2f), [`9964a33`](https://github.com/code-vaults/git-credential-broker/commit/9964a33c84f0267110424f2ea9edbfe37bec74db), [`3d936af`](https://github.com/code-vaults/git-credential-broker/commit/3d936afc2bf8ca41f1ddb3d8140d8150401f127a), [`08d4ef4`](https://github.com/code-vaults/git-credential-broker/commit/08d4ef407c44141b45a67bfe95ba92122d5f2de9), [`af188bd`](https://github.com/code-vaults/git-credential-broker/commit/af188bd195df2cac8de8a314c1f31fddab6456d8)]:
  - gcb-core@0.10.0

## 0.9.0

### Minor Changes

- [#142](https://github.com/code-vaults/git-credential-broker/pull/142) [`d26ea16`](https://github.com/code-vaults/git-credential-broker/commit/d26ea16a5c0df22e4865ee3947009a3be1266297) Thanks [@i1stG](https://github.com/i1stG)! - Allow host-broker requests made outside a checkout to use the shared
  `~/.gcb-host/channel`; they still require an explicit `--repo` and the same allowlist and account
  checks. The channel is a pre-created, host-owned 0700 directory; the broker validates it and does
  not create or chmod it.

- [#136](https://github.com/code-vaults/git-credential-broker/pull/136) [`bcc1373`](https://github.com/code-vaults/git-credential-broker/commit/bcc1373cedabeca2d267bd07ab85db15e98895a2) Thanks [@JounQin](https://github.com/JounQin)! - Add `gcb push` (explicit host-executed push; a deliberate exception to native Git): the host broker pushes an exact commit with its own gh account, or its SSH
  agent/key when the selected remote uses SSH. A destination fork is allowed when `allowForkPush` verifies its parent/source against the allowlist;
  the command takes a git-style remote and branch, and the request carries the repository, remote,
  branch, exact commit, optional force/lease expectation, account and proxy; `--force` and `--force-with-lease` are explicit. Other push arguments are not passed through; no token or container-controlled remote URL enters the host push.
  The container runs its own `pre-push` hook; the host never runs container-owned hooks.

- [#144](https://github.com/code-vaults/git-credential-broker/pull/144) [`e55194f`](https://github.com/code-vaults/git-credential-broker/commit/e55194f7a09fe64edf08f20c4cfff9afa7b13326) Thanks [@JounQin](https://github.com/JounQin)! - Serialize refresh-token renewal and `gcb authorize` with a shared `user.refresh.lock` directory, and
  replace the token under the lock. Re-authorizing a running sidecar no longer requires stopping it.

### Patch Changes

- Updated dependencies [[`d26ea16`](https://github.com/code-vaults/git-credential-broker/commit/d26ea16a5c0df22e4865ee3947009a3be1266297), [`bcc1373`](https://github.com/code-vaults/git-credential-broker/commit/bcc1373cedabeca2d267bd07ab85db15e98895a2)]:
  - gcb-core@0.9.0

## 0.8.1

### Patch Changes

- [#133](https://github.com/code-vaults/git-credential-broker/pull/133) [`53eafd7`](https://github.com/code-vaults/git-credential-broker/commit/53eafd732e4cbc7e282ce801c588288912f2603e) Thanks [@JounQin](https://github.com/JounQin)! - `compose` now emits the released `ghcr.io/code-vaults/gcb-host:<version>` image and runs its installed
  `gcb daemon` binary. It no longer generates an `npx --package gcb-host` command or accepts `--package`.
  The `--code` staged-code mode is unchanged.
- Updated dependencies []:
  - gcb-core@0.8.1

## 0.8.0

### Patch Changes

- [#132](https://github.com/code-vaults/git-credential-broker/pull/132) [`338d969`](https://github.com/code-vaults/git-credential-broker/commit/338d969a5431652cd7783d0889b32eb7d2a180c3) Thanks [@JounQin](https://github.com/JounQin)! - Add `gcb authorize --broker-container` for the sidecar deployment: it explicitly allows writing the
  refresh token inside the broker container's mounts, with a warning, instead of requiring a copy through
  `/tmp`. It must not be used when the target is shared with the agent container.
- Updated dependencies [[`9ae646c`](https://github.com/code-vaults/git-credential-broker/commit/9ae646c2df2d6c9fc0f8b4e73e1e597e8cba9063), [`5d93ad4`](https://github.com/code-vaults/git-credential-broker/commit/5d93ad4f05d54150afd66bcb2b531e70a38c86a8), [`d311cb0`](https://github.com/code-vaults/git-credential-broker/commit/d311cb09b88766f3fce6f7877d6da81d205526a0)]:
  - gcb-core@0.8.0

## 0.7.1

### Patch Changes

- [#122](https://github.com/code-vaults/git-credential-broker/pull/122) [`aeaa644`](https://github.com/code-vaults/git-credential-broker/commit/aeaa644c387af82afaafa91ad13da49f5265acbc) Thanks [@JounQin](https://github.com/JounQin)! - `gcb host status` now records the selected configuration path at daemon startup, before the lazy
  `loadConfig`, so a daemon started with `--config` (or `GIT_BROKER_CONFIG`, or an existing default)
  never reports `config: null`. A config-less daemon still reports null. An empty `GIT_BROKER_CONFIG`
  is treated as unset instead of resolving to the current directory.
- Updated dependencies []:
  - gcb-core@0.7.1

## 0.7.0

### Minor Changes

- [#103](https://github.com/code-vaults/git-credential-broker/pull/103) [`c040d5e`](https://github.com/code-vaults/git-credential-broker/commit/c040d5e73f7eede891800f1cae8ad9b3903dbab6) Thanks [@JounQin](https://github.com/JounQin)! - Add `gcb config allow add|remove <host> <owner/name>` for one exact entry. Globs, URLs,
  wildcards and a `.git` suffix are refused. It edits the entry with `parseDocument`, so comments and
  formatting survive, keeps LF or CRLF line endings, rejects mixed endings, validates the result with
  the same loader as the daemon, and replaces the file atomically. It also rejects host keys that
  differ only by case, which would otherwise leave one block silently unreachable. It serializes
  allow updates with a target-keyed lock, refuses to remove the last entry, and reports one line with
  `entry=… reload=unconfirmed signal=unavailable`: the daemon watches the config directory, but the
  command does not signal it, and restart-only keys still need a restart. `config edit` stays an
  in-place editor and needs no directory write. A lock left by a crash fails closed and names the path
  for an operator to remove.

- [#119](https://github.com/code-vaults/git-credential-broker/pull/119) [`80e697f`](https://github.com/code-vaults/git-credential-broker/commit/80e697fe2183952f5612a7f29d2a6ba3830e489e) Thanks [@JounQin](https://github.com/JounQin)! - Record the resolved config path, working directory and package version in a fixed host-private
  `~/.gcb-host/status.json` (not beside a config and not in the container-writable channel marker), and
  add `gcb host status` (JSON, no options, no config argument). The status file is written at daemon startup
  with `config: null`, updated after a successful config load, is read/written with
  `readJson`/`writeJsonAtomic`, and is never read from the caller's cwd.

- [#108](https://github.com/code-vaults/git-credential-broker/pull/108) [`f596356`](https://github.com/code-vaults/git-credential-broker/commit/f596356b30413001c9dee30621b978cb2bd69e88) Thanks [@JounQin](https://github.com/JounQin)! - Serve host-broker channels for submodules nested in a checkout, while keeping the one-level scan
  bounded. Read `.git` pointers as bounded, non-blocking regular files. Check the App installation
  before an app-routed action and refuse an uninstalled target with a `--as-user` hint, and add
  `allowFork` so an allowlisted public fork can authorize a catalogued action on its public
  parent/source after GitHub verifies the relationship.

### Patch Changes

- [#104](https://github.com/code-vaults/git-credential-broker/pull/104) [`68eb0ff`](https://github.com/code-vaults/git-credential-broker/commit/68eb0ff8080226f2f6eb1d03ba9517da5278b7c2) Thanks [@JounQin](https://github.com/JounQin)! - Report requests left in a working file by a host broker that exited, instead of leaving them to
  disappear silently. Recovery never executes the action again: it writes an explicit outcome-unknown
  error for the caller to verify before retrying, and keeps an answer that was already written.
  A claim whose recorded owner is still alive is never recovered, regardless of age, and the recovery
  error is published only if no result exists, so it cannot overwrite a real answer.

- [#113](https://github.com/code-vaults/git-credential-broker/pull/113) [`5c35831`](https://github.com/code-vaults/git-credential-broker/commit/5c358312b303da5b590a6b333c313854cbda7169) Thanks [@i1stG](https://github.com/i1stG)! - Close the remaining `--jq` environment leak: gh already receives a whitelisted environment with the
  token in its isolated config, but a proxy URL carrying a username or password was still visible as
  `HTTPS_PROXY`. Such a proxy now makes `--jq` fail, so the expression
  cannot read proxy credentials. The host-broker route rejects `--jq` entirely, because its gh
  program inherits the selected host account environment.
- Updated dependencies [[`d247ec5`](https://github.com/code-vaults/git-credential-broker/commit/d247ec5cdd624e1c45376f887ae25405bdbeb1c9), [`b83dd51`](https://github.com/code-vaults/git-credential-broker/commit/b83dd51e012f7566202b5d31c8dca7a9580087e5), [`70eff30`](https://github.com/code-vaults/git-credential-broker/commit/70eff304474522fba9b0383d90918bbe9470abdb), [`68eb0ff`](https://github.com/code-vaults/git-credential-broker/commit/68eb0ff8080226f2f6eb1d03ba9517da5278b7c2), [`80e697f`](https://github.com/code-vaults/git-credential-broker/commit/80e697fe2183952f5612a7f29d2a6ba3830e489e), [`eee2074`](https://github.com/code-vaults/git-credential-broker/commit/eee207439cb643d1d0f49895609bb17f6bbda639), [`f596356`](https://github.com/code-vaults/git-credential-broker/commit/f596356b30413001c9dee30621b978cb2bd69e88)]:
  - gcb-core@0.7.0

## 0.6.0

### Patch Changes

- Updated dependencies [[`9ad2d26`](https://github.com/code-vaults/git-credential-broker/commit/9ad2d26139b8fd4e6875ce2279494f2b29ad8e0b), [`fdf3ff6`](https://github.com/code-vaults/git-credential-broker/commit/fdf3ff6779080573cd6fcae62e7b8156898352c2), [`51054d0`](https://github.com/code-vaults/git-credential-broker/commit/51054d0042306c6e14bf141e2fef0b53426c62af)]:
  - gcb-core@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies [[`51f0a65`](https://github.com/code-vaults/git-credential-broker/commit/51f0a65babcb9585a9ef56a5eeb754c9adc54bf0), [`5dedb25`](https://github.com/code-vaults/git-credential-broker/commit/5dedb25dbb47fd61f85bed444f1744214addcc22), [`705c139`](https://github.com/code-vaults/git-credential-broker/commit/705c13916643a4951476240b84f732feb236b964), [`e5bd34e`](https://github.com/code-vaults/git-credential-broker/commit/e5bd34ecabda5510763eef6e8689f6c3c14b0316), [`914535b`](https://github.com/code-vaults/git-credential-broker/commit/914535be1fb6223a0f055c2730fcaf304d976991)]:
  - gcb-core@0.5.0

## 0.4.0

### Minor Changes

- [#78](https://github.com/code-vaults/git-credential-broker/pull/78) [`75af9c8`](https://github.com/code-vaults/git-credential-broker/commit/75af9c8427ab72602ae43f6a82ab4458b3549ecf) Thanks [@JounQin](https://github.com/JounQin)! - Let a person submit a pull request review through the broker: bare `--as-user` uses the broker's
  authorized person through the app broker, while `--as-user <login>` writes a typed host request,
  checked against the broker allowlist, that runs `gh pr review` without a shell. `--approve`,
  `--request-changes` and `--review-comment` are the review events. `pr:edit` also supports the
  same person identities, so a pull request's title, body or base can be changed through the broker.
  The catalog also gains `issue:edit` and `issue:comment`, with the same app/person identity
  handling.

### Patch Changes

- Updated dependencies [[`75af9c8`](https://github.com/code-vaults/git-credential-broker/commit/75af9c8427ab72602ae43f6a82ab4458b3549ecf)]:
  - gcb-core@0.4.0

## 0.3.0

### Minor Changes

- [#72](https://github.com/code-vaults/git-credential-broker/pull/72) [`f542788`](https://github.com/code-vaults/git-credential-broker/commit/f5427886c2b684a1f94576be59d938929f94bdfb) Thanks [@JounQin](https://github.com/JounQin)! - Add `gcb doctor`: validate the configuration, print its SHA-256 digest, the active audit path when
  the daemon answers `ping`, the last `config` audit record, and the socket state.

- [#73](https://github.com/code-vaults/git-credential-broker/pull/73) [`afcbf78`](https://github.com/code-vaults/git-credential-broker/commit/afcbf7893b004dc4e92457ad11084b28534fbe0a) Thanks [@JounQin](https://github.com/JounQin)! - Add `gcb host` as the typed host broker: besides creating pull requests/issues and forking, it now
  fulfils review replies. `--as-user <login> --reply-to` writes a typed reply request; the host broker validates the
  repository/number/comment id, runs `gh api` with the selected account, and returns the reply URL.
  An explicit `--repo` on a create/reply request is checked against the broker allowlist and needs no
  checkout of that repository.

### Patch Changes

- Updated dependencies [[`afcbf78`](https://github.com/code-vaults/git-credential-broker/commit/afcbf7893b004dc4e92457ad11084b28534fbe0a)]:
  - gcb-core@0.3.0

## 0.2.0

### Minor Changes

- [#61](https://github.com/code-vaults/git-credential-broker/pull/61) [`165a95d`](https://github.com/code-vaults/git-credential-broker/commit/165a95d0f0d2b2ceac3222fc038d661373eb3375) Thanks [@JounQin](https://github.com/JounQin)! - Reload `broker.config.yml` without restarting: use a directory watch plus a 5-second safety poll,
  accept `SIGHUP`, keep the last good snapshot on a parse/validation failure, and swap providers
  atomically. The generated sidecar mounts the configuration directory at
  `/etc/git-cred-broker/config` and passes the matching `--config`; the key and refresh token stay
  outside that mount. `socketPath`, `socketMode` and `auditPath` still need a restart.

### Patch Changes

- Updated dependencies []:
  - gcb-core@0.2.0

## 0.1.0

### Minor Changes

- [#50](https://github.com/code-vaults/git-credential-broker/pull/50) [`a7efb20`](https://github.com/code-vaults/git-credential-broker/commit/a7efb204e2fe75baf08f624e4f12951657961adf) Thanks [@JounQin](https://github.com/JounQin)! - Add `gcb pr --as-user <login>` to create a pull request through the host opener using that person's
  `~/.config/gh-<login>` configuration; `gcb issue create --as-user <login>` uses the same route.
  `--via-host` is gone: the login names the route and the account. The selected directory must exist before the request is made.

- [#55](https://github.com/code-vaults/git-credential-broker/pull/55) [`c47a3a5`](https://github.com/code-vaults/git-credential-broker/commit/c47a3a5ea58593b8b1427571426db4e3316e1612) Thanks [@JounQin](https://github.com/JounQin)! - Make the pull-request identity explicit: app installation token by default, `--as-user` without a
  login for the broker's authorized user token, and `--as-user <login>` for the host-opener route.

- [#56](https://github.com/code-vaults/git-credential-broker/pull/56) [`f4c8d71`](https://github.com/code-vaults/git-credential-broker/commit/f4c8d71679e8ca754c6f1fc870d64c61af13ea91) Thanks [@JounQin](https://github.com/JounQin)! - Add `gcb repo fork [owner/name]`: create a fork under a person's account with `--as-user` (broker
  authorized user or host opener). The app identity cannot own a fork, so it is refused.

### Patch Changes

- [#46](https://github.com/code-vaults/git-credential-broker/pull/46) [`3475d35`](https://github.com/code-vaults/git-credential-broker/commit/3475d359849ed6ffd7f0c3fec07e5a8e99c1ab0b) Thanks [@JounQin](https://github.com/JounQin)! - Add `gcb config edit` to open the broker configuration in `$VISUAL`/`$EDITOR` and validate the
  saved file.

- [#60](https://github.com/code-vaults/git-credential-broker/pull/60) [`ceaf2be`](https://github.com/code-vaults/git-credential-broker/commit/ceaf2be9da7449fbd12800be02c4abbe5a42a382) Thanks [@JounQin](https://github.com/JounQin)! - Classify invalid-proxy pull-request refusals with the request op in the audit log, and stop counting an
  empty comment body as omitted lines in `pr --threads`.

- [#57](https://github.com/code-vaults/git-credential-broker/pull/57) [`28fa646`](https://github.com/code-vaults/git-credential-broker/commit/28fa64613db41314afc3512c6923630158d367a5) Thanks [@JounQin](https://github.com/JounQin)! - Fail loudly when `pr --threads` gets no review-thread report instead of printing nothing; a malformed,
  structurally incomplete, or missing-field GraphQL response is no longer reported as "no review
  threads". Refused pull-request actions are audited as `pull-request`, not `credential`.
- Updated dependencies [[`a7efb20`](https://github.com/code-vaults/git-credential-broker/commit/a7efb204e2fe75baf08f624e4f12951657961adf), [`c47a3a5`](https://github.com/code-vaults/git-credential-broker/commit/c47a3a5ea58593b8b1427571426db4e3316e1612), [`f4c8d71`](https://github.com/code-vaults/git-credential-broker/commit/f4c8d71679e8ca754c6f1fc870d64c61af13ea91)]:
  - gcb-core@0.1.0

## 0.0.3

### Patch Changes

- [#44](https://github.com/code-vaults/git-credential-broker/pull/44) [`c67103a`](https://github.com/code-vaults/git-credential-broker/commit/c67103a4c67f28197c7c79c8f9339b302281ac78) Thanks [@JounQin](https://github.com/JounQin)! - Add `gcb config check` to validate the broker configuration without starting the daemon.

- [#48](https://github.com/code-vaults/git-credential-broker/pull/48) [`728cad6`](https://github.com/code-vaults/git-credential-broker/commit/728cad6296cb19e9665fdeb9d0b7126cdfd5767f) Thanks [@JounQin](https://github.com/JounQin)! - Terminate a timed-out `gh` action with `SIGTERM` first, then `SIGKILL` after a two-second grace
  period. The group keeps being chased until a TERM-ignoring descendant is gone.
- Updated dependencies []:
  - gcb-core@0.0.3

## 0.0.2

### Patch Changes

- [#43](https://github.com/code-vaults/git-credential-broker/pull/43) [`92a28e4`](https://github.com/code-vaults/git-credential-broker/commit/92a28e4ed8d1048ec1d712ea47ea3c32dc65f18a) Thanks [@JounQin](https://github.com/JounQin)! - Default `gcb probe` and `gcb logs` to `github.com`, name the rendered sidecar file
  `docker-compose.yml` in the deployment directory, and document the deployment layout and the
  `--user` requirement.

- [#40](https://github.com/code-vaults/git-credential-broker/pull/40) [`25b46e3`](https://github.com/code-vaults/git-credential-broker/commit/25b46e33aabf29540df1aeddb72e43947f9a4da8) Thanks [@JounQin](https://github.com/JounQin)! - Read one pull request review with `gcb pr review --number <n> --id <id>`.

  When `--jq` is used, the action token is kept in the isolated gh config instead of the
  environment, so the expression cannot print it.

- Updated dependencies [[`25b46e3`](https://github.com/code-vaults/git-credential-broker/commit/25b46e33aabf29540df1aeddb72e43947f9a4da8)]:
  - gcb-core@0.0.2

## 0.0.1

### Patch Changes

- [#33](https://github.com/code-vaults/git-credential-broker/pull/33) [`4bab834`](https://github.com/code-vaults/git-credential-broker/commit/4bab834c781e6175b6b6e588ad542fa09d532be7) Thanks [@JounQin](https://github.com/JounQin)! - Prepare the first public release of the renamed packages.
- Updated dependencies [[`4bab834`](https://github.com/code-vaults/git-credential-broker/commit/4bab834c781e6175b6b6e588ad542fa09d532be7)]:
  - gcb-core@0.0.1
