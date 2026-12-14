---
"gcb-host": patch
"gcb-client": patch
---

Retire a host-broker marker whose path the sweep no longer serves, and tell the client when a
waiting request's checkout may have moved outside the roots or deeper than `--depth` instead of
leaving the timeout unexplained.
