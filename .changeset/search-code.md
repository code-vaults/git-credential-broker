---
"gcb-core": patch
---

Add a code search action: `search:code` (`contents: read`). The broker injects `--repo` and rejects
`repo:` / `org:` / `user:` qualifiers in query terms and search qualifier flags, so a repo-scoped
search cannot escape the authorized `--repo` scope (with `allowPublicRead` a verified public
repository outside the allowlist may still be searched).

Add optional `publicClientId` support for a scope-less public-read OAuth App. `gcb authorize --public`
stores its rotated token in `public.refresh` beside `user.refresh`; compose mounts it when present.
`allowPublicRead` prefers that token on both routes. With it, `search:code` may omit `--repo` on both
routes; the host route may instead use `--as-user <login>` naming a public-only account. A global
search keeps its repository qualifiers, while `--repo` searches still reject them. The host
fallback accepts only the named account's own credential, never an inherited token.
