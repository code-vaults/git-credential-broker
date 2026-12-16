---
"gcb-core": minor
"gcb-client": minor
"gcb-host": minor
---

Add the read-only forge panel reads to the `gcb gh` action catalog (gcb#176): `pr inspect` (fixed GraphQL, GitHub-native JSON, `--brief` subset; superseded check runs are replaced by the highest database id per stable workflow identity `(name, app, workflow, event)`, while same-named checks from different workflows/apps remain distinct, and duplicate job names inside one workflow/app/event are intentionally one check identity), `repo file` (fixed raw contents read), `repo compare` (fixed unified diff between pinned full commits) and read-only `auth status` (the sole `auth` exception; fixed `--no-refresh` keeps gh from refreshing its stored credential and requires gh 2.103.0+; the app-broker person route may renew the broker's own authorized-person token before gh runs; the host route requires a named account and also uses `--no-refresh` for its account-token lookup when gh supports it, failing closed if the version cannot be determined; hostname bound to the policy host). `repo file` and `repo compare` refuse a truncated result on both routes, a host-route stream that would exceed the escaped result-envelope budget, and non-UTF-8 output. They use the existing allowlist, identity routes, audit, caps and timeouts; `auth status` is repository-less and requires `--as-user`. The DSH mapping stays in idsh.
