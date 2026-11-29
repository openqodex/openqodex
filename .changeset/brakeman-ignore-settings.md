---
"openqodex": patch
"@openqodex/review": patch
---

Scans and reviews now raise `brakeman:settings-file` when a change touches `config/brakeman.ignore` in any folder. A rename-only change moving a file to `config/brakeman.ignore` is now reviewed instead of skipped.
