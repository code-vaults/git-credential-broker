---
"gcb-core": patch
---

Add a repo-scoped code search action: `search:code` (`contents: read`). The broker injects `--repo`
and rejects `repo:` / `org:` / `user:` qualifiers in query terms and search qualifier flags, so a
search cannot escape the allowlist.
