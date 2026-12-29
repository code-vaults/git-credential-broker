---
"gcb-core": minor
"gcb-client": minor
"gcb-host": minor
---

Add the catalogued `gcb gh advisory view <ghsa>` read action, which calls GitHub's repository
security advisory REST endpoint through the fixed action catalog and requires a person identity,
including the host `gh` account with `--as-user <login>`.
