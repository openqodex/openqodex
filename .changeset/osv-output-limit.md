---
"openqodex": patch
---

osv-scanner no longer fails on a repository whose lockfiles together report more than 16 MB: it scans them in smaller groups, and names a lockfile that passes the limit alone.
