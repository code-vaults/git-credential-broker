---
"gcb-core": patch
"gcb-client": patch
"gcb-host": patch
---

Forward catalogued commands without a native handler to `gcb gh`; `gcb search code`, `gcb auth status`, and `gcb repo file|compare` now work without the explicit `gh` word, while native commands and flag-only lifecycle forms keep their existing dispatch.
