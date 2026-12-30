---
"gcb-core": minor
"gcb-client": minor
"gcb-host": minor
---

Move the pull-request lifecycle onto catalogued `gcb gh pr` subcommands, including review threads,
status reports, inline review comments, replies, comment edits and thread resolution. The flat
`gcb gh pr --…` flags are removed without a compatibility layer; top-level `gcb pr` is only the
selected primary's catalog shorthand. Requests go through the action catalog, fixed JSON bodies
and GraphQL ownership guards.
