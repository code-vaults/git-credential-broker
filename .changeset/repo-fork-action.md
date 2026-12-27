---
"gcb-core": patch
"gcb-client": patch
"gcb-host": patch
---

Make `repo fork` a person-only catalogued `repo:fork` action, exposed as both `gcb gh repo fork` and `gcb repo fork`, with the socket person token and named host account routes, the origin-defaulted repository and host, and the existing allowlist checks. The dedicated fork-only socket and host request paths are retired.
