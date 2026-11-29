---
"openqodex": patch
---

OpenQodex now rebuilds a modified JSON file's old side from the retained diff, up to 5 MB. When the old side exceeds 5 MB or does not parse, OpenQodex reviews the file in parts. A modified JSON file is no longer credited as a structural summary without its old side.

osv-scanner advisories now anchor to bounded lockfile entries by token-boundary package name and version. Adding a sibling dependency or a superstring package name no longer counts untouched advisories as candidates. Newly added lockfiles still count unmatched advisories at line 1. In modified lockfiles, advisories matching no changed line appear under "Outside the changed lines". Their note explains that no changed line matched.

Scans and reviews now raise `brakeman:settings-file` when a change touches `config/brakeman.ignore` in any folder. A rename-only change moving a file to `config/brakeman.ignore` is now reviewed instead of skipped.
