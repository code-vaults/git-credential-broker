---
'gcb-core': minor
'gcb-client': minor
'gcb-host': minor
---

Add the read-only forge panel reads to the `gcb gh` action catalog (gcb#176): `pr inspect` (fixed GraphQL, GitHub-native JSON, `--brief` subset), `repo file` (fixed raw contents read) and read-only, non-refreshing `auth status` (the sole `auth` exception, fixed `--no-refresh`, gh 2.103.0+, hostname bound to the policy host). They use the existing allowlist, identity routes, audit, caps and timeouts; `auth status` is repository-less and requires `--as-user`. The DSH mapping stays in idsh.
