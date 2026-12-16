---
"openqodex": patch
---

Harden repository containment in the gitleaks and shellcheck scanner adapters:

- Gate `.gitleaks.toml`, `gitleaks.toml`, and `.gitleaksignore` through safe regular-file in-repo reads (`O_NOFOLLOW`, `O_NONBLOCK`, 1 MiB cap), refuse `[extend] path` in any TOML spelling (including quoted dotted keys such as `"extend.path"`), report a status note when an untrusted root config is ignored, and always pass an explicit temporary `--config` snapshot so gitleaks cannot follow links or implicitly load an untrusted staged config.
- Pass `--norc` to `shellcheck` so untrusted `.shellcheckrc` files cannot enable `external-sources=true` or set `source-path=/` to read files outside the repository, and update scanner settings documentation accordingly.
