---
"gcb-host": patch
---

Write host-channel action audit records to a separate `host-<basename>` file beside the daemon's `auditPath`, using the same action fields and retention settings without a cross-process lock.
