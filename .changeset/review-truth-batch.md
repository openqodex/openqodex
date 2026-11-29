---
"openqodex": patch
---

OpenQodex now rebuilds a modified JSON file's old side from the retained diff, up to 5 MB. When the old side exceeds 5 MB or does not parse, OpenQodex reviews the file in parts. A modified JSON file is no longer credited as a structural summary without its old side.

osv-scanner advisories now match a lockfile entry only by the exact package name and version inside that entry. Adding a dependency beside a vulnerable one, or a package whose name contains its name, no longer reports the untouched advisory. A newly added lockfile still reports every advisory, at line 1 when no entry matches. In a modified lockfile, an advisory that matches no changed line appears under "Outside the changed lines". Its note says that no changed line matched it.

Scans and reviews now raise `brakeman:settings-file` when a change touches `config/brakeman.ignore` in any folder. A rename-only change moving a file to `config/brakeman.ignore` is now reviewed instead of skipped.
