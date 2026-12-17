---
"gcb-host": patch
---

Write dispatched host-channel action audit records to an explicitly configured, host-resolved `hostAuditPath` file, with the same common action fields and retention settings as the daemon, pre-dispatch and provider-check refusals excluded, and no cross-process lock. If the configured host audit file cannot be opened when first needed, the action is refused; after the first open, audit writes and rotations are best-effort and a failed write does not change the action result.
