---
"gcb-host": patch
---

Write dispatched host-channel action audit records to an explicitly configured, host-resolved `hostAuditPath` file, with the same common action fields and retention settings as the daemon, pre-dispatch and provider-check refusals excluded, and no cross-process lock. An unavailable destination refuses the action.
