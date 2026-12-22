---
"gcb-core": patch
"gcb-host": patch
---

Allow `actions.pr:review.denyApprove` to list repository patterns where only the `approve` event is
refused; `--request-changes` and `--comment` remain available on the app and host routes. Upgrade
both the socket daemon and `gcb host` before enabling it: an older process ignores the field.
