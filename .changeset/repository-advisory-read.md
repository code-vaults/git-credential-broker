---
"gcb-core": minor
"gcb-client": minor
"gcb-host": minor
---

Add the catalogued `gcb gh advisory view <ghsa>` read action, which calls GitHub's repository
security advisory REST endpoint through the fixed action catalog with the
`repository_advisories: read` permission; it works with the app identity when that permission is
granted, and with a person identity (`--as-user` or the host `gh` account) for unpublished
advisories.
