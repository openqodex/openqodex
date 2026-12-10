---
"openqodex": patch
---

Key ownership under `providers:` in `~/.openqodex/config.yaml` now follows the file's written order rather than JavaScript object key order, so a refused provider named with digits written below an earlier valid provider can no longer claim that provider's `key_env` ahead of it. When a refused provider holds a `key_env`, the conflict message for a later provider no longer claims the refused provider sends the key.
