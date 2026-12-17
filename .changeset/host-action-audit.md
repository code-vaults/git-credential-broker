---
"gcb-host": patch
---

Write dispatched host-channel action audit records to an explicitly configured, host-resolved `hostAuditPath` file, with the same common action fields and retention settings as the daemon, pre-dispatch and provider-check refusals excluded, and no cross-process lock. If the configured host audit file cannot be opened when first needed, the action is refused; after the first open, audit writes and rotations are best-effort and a failed write does not change the action result. Records are written after gh returns and the channel answer write is attempted; a host exit before recording leaves no record for that attempt, so verify GitHub before retrying. `exit_code` is the gh exit code and `returned_code` is the status returned to the caller, or `null` if writing the answer failed.
