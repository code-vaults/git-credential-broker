---
"gcb-host": patch
---

Write host-channel action audit records to an explicitly configured, host-resolved `hostAuditPath` file, with the same common action fields and retention settings, bounded fields, pre-dispatch refusals excluded, one host broker owner and no cross-process lock. An unavailable destination refuses the action; a post-action audit failure preserves the result with an `auditError` warning.
