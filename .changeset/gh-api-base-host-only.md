---
"gcb-host": patch
---

Catalogued `gh` actions now consume a host's `apiBaseUrl` through gh's isolated `api_host` configuration (gh 2.100.0 or newer for an override), require a host-only API base, and refuse unsupported paths before dispatch; direct App HTTP calls keep accepting custom API paths.
