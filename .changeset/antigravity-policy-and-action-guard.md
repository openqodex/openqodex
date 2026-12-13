---
"openqodex": patch
---

Hardened the Antigravity reviewer on macOS: refuse to start when the managed policy file `/Library/Application Support/Antigravity/admin_settings.json` exists or cannot be checked, and keep Antigravity off in the GitHub Action unless the workflow sets `OPENQODEX_ANTIGRAVITY=1`.
