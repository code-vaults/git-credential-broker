---
"gcb-host": patch
---

Write host-channel action audit records to a separate host-resolved audit file (`hostAuditPath`, defaulting beside the host config), with the same common action fields and retention settings, bounded fields, pre-dispatch refusals excluded and no cross-process lock.
