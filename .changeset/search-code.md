---
"gcb-core": patch
"gcb-client": patch
"gcb-host": patch
---

Add a code search action: `search:code` (`contents: read`). The broker injects `--repo` and rejects
`repo:` / `org:` / `user:` qualifiers in query terms and search qualifier flags, so a repo-scoped
search cannot escape the authorized `--repo` scope (with `allowPublicRead` a verified public
repository outside the allowlist may still be searched).

Add optional `publicClientId` support for a scope-less public-read OAuth App. `gcb authorize --public`
stores its rotated token in `public.refresh` beside `user.refresh`; compose mounts it when present.
Both routes require that token for a global `search:code` (the host route is selected with
`--host-channel`, which also works with an explicit `--repo` for repository-scoped reads), and an
explicit `--as-user` (bare or named) cannot run a global search. Repository-scoped public reads
admitted outside the allowlist use the public token when available and refuse explicit `--as-user`
(bare or named), so a public exception never uses a credential that may reach private repositories;
the socket route's app identity may fall back to a metadata-only token when the public token is
absent, while the host route requires the public token and cannot use this exception on GitHub
Enterprise Server because `publicClientId` is `github.com`-only. Allowlisted repositories and
fork-admitted non-search actions keep the ordinary app/person/host account path;
repository-optional searches are not admitted by `allowFork`. The token write-back
updates the contents before truncating, so a failed rotation does not leave an empty file that looks
like an unconfigured token. A named `--as-user <login>` account is not a global-search fallback. A
global search keeps its repository qualifiers, while `--repo` searches still reject them.
