---
"gcb-host": patch
"gcb-client": patch
---

Clear a checkout's host-broker marker when the sweep no longer serves it, and tell the client when a
waiting request's checkout may have moved outside the roots or deeper than `--depth` instead of
leaving the timeout unexplained.
