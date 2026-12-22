---
"gcb-core": patch
"gcb-host": patch
---

Allow `actions.pr:review.denyApprove` to list repository patterns where only the `approve` event is
refused; `--request-changes` and `--comment` remain available on the app and host routes. Upgrade
both the socket daemon and `gcb host` before enabling it: an older process ignores the field.
Allowlist and action-policy repository patterns ending in `.git` are now rejected at config load,
matching the suffix normalization used for repository paths.
