---
"gcb-core": patch
"gcb-client": patch
"gcb-host": patch
---

Make `repo fork` a person-only catalogued `repo:fork` action, exposed as both `gcb gh repo fork` and `gcb repo fork`, with the socket person token and named host account routes, the origin-defaulted repository and host, and the existing allowlist checks. `allowFork` does not admit repository creation, so `repo:fork` needs a direct allowlist entry. The dedicated fork-only socket and host request paths are retired.

Catalogued domains are plain shorthands through the selected primary and are accepted only when its catalog declares them, so `gcb issue`, `gcb run`, `gcb discussion` and `gcb repo` no longer have dedicated dispatch or a legacy flag-first spelling. Top-level `gcb --help` lists that primary's declared domains, explicit `--host` for `repo fork` remains accepted, and queued legacy fork requests receive an explicit retirement error.
