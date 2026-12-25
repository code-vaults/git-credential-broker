---
"gcb-core": patch
---

Add a repo-scoped code search action: `search:code` (`contents: read`). The broker injects `--repo`
and rejects `repo:` / `org:` / `user:` qualifiers in query terms and search qualifier flags, so a
repo-scoped search cannot escape the allowlist. `search:code` may omit `--repo` only on the host
route, when `allowPublicRead` is enabled and `--as-user <login>` names a public-only account; the
app route still requires `--repo`, and a global search keeps its repository qualifiers.
