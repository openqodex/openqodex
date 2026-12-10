---
"openqodex": patch
---

Providers under `providers:` in `~/.openqodex/config.yaml` now claim a `key_env` in the order the file lists them. Before, a provider named with digits came first, even when it was written below another provider. A conflict message no longer says that a refused provider sends the key.
