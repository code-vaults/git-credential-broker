---
"gcb-core": minor
"gcb-client": minor
"gcb-host": minor
---

Move the flat pull-request lifecycle onto catalogued PR actions and the explicit `gcb gh pr` route,
including review threads, status reports, inline review comments, replies, comment edits and thread
resolution. The flat flags now run as `gcb gh pr --…`; top-level `gcb pr` is only the selected
primary's catalog shorthand. Requests go through the action catalog, fixed JSON bodies and GraphQL
ownership guards.
