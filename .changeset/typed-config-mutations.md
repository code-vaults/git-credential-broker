---
"gcb-host": patch
---

Add a typed host configuration-mutation catalog and `gcb config deny-approve add|remove` for
`pr:review.denyApprove`, including top-level and per-host scopes. The operations share the existing
locked, YAML-preserving, validated and atomic `config allow` write path. They remain host-side `gcb`
commands and are not exposed through the broker socket or `gcb host`. `init` updates to an existing
config share the same target lock, so they cannot overwrite a concurrent policy update; fresh `init`
creation writes the complete file under a private name, publishes it with an exclusive hard link, and
retries under that lock if a configuration appears concurrently.
