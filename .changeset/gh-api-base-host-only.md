---
"gcb-host": patch
---

Catalogued `gh` actions now consume a host's `apiBaseUrl` through gh's isolated `api_host` configuration, require a host-only API base for gh, and refuse unsupported paths before dispatch; direct App HTTP calls keep accepting custom API paths.
