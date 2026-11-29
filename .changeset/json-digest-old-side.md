---
"openqodex": patch
"@openqodex/review": patch
---

OpenQodex now rebuilds a modified JSON file's old side from the retained diff, up to 5 MB. When the old side exceeds 5 MB or does not parse, OpenQodex reviews the file in parts. A modified JSON file is no longer credited as a structural summary without its old side.
