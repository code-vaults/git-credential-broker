---
"gcb-core": minor
"gcb-client": minor
"gcb-host": minor
---

Add the read-only forge panel reads to the `gcb gh` action catalog (gcb#176): `pr inspect` (fixed GraphQL, GitHub-native JSON, `--brief` subset; checks are grouped by stable workflow identity `(name, app, workflow, event)`, the current run and attempt are selected by the highest check-run database id, and every job in that execution — including same-named sibling jobs — counts, while same-named checks from different workflows/apps remain distinct), `repo file` (fixed raw contents read), `repo compare` (fixed unified diff between pinned full commits) and read-only, non-refreshing `auth status` (the sole `auth` exception, fixed `--no-refresh`, gh 2.103.0+, hostname bound to the policy host). `repo file` and `repo compare` refuse a truncated result on both routes, a host-route stream that would exceed the escaped result-envelope budget, and non-UTF-8 output. They use the existing allowlist, identity routes, audit, caps and timeouts; `auth status` is repository-less and requires `--as-user`. The DSH mapping stays in idsh.
