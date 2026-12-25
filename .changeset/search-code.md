---
"gcb-core": minor
---

Add a repo-scoped code search action: `search:code` (`contents: read`). The broker injects `--repo`
and rejects `repo:` / `org:` / `user:` qualifiers in the query, so a search cannot escape the
allowlist.
