---
"openqodex": patch
"@openqodex/review": patch
---

Anchor osv-scanner advisories to bounded lockfile entries using token-boundary name and version matching. Adding a sibling dependency or a superstring package name to a lockfile no longer counts untouched advisories as candidates. Unmatched advisories stay counted at line 1 for newly added lockfiles, and advisories in modified lockfiles with no matched changed line appear under "Outside the changed lines" with a note explaining that no changed line matched.
