---
"openqodex": patch
---

Hardened the Antigravity reviewer driver: refuse to start when managed policy file `admin_settings.json` exists on macOS or Linux, drop the unused `AGY_ACP_FORCE_FILE_STORAGE` variable, require `agy` 1.5.30 and a desktop keyring socket at `/run/user/<uid>/bus` on Linux, and keep Antigravity off in the GitHub Action unless the workflow sets `OPENQODEX_ANTIGRAVITY`.
