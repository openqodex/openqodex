---
"openqodex": patch
---

author: @jeevanparajuli856

osv-scanner no longer fails on a repository whose lockfiles together report more than 16 MB. One lockfile that is too big by itself no longer hides the advisories of the others, and the failure names it.
