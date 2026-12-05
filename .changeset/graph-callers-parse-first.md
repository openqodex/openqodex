---
"openqodex": patch
---

On a repository larger than the code graph's parse cap, the graph now reads the files that name a changed declaration before the rest. Callers of the changed code are then found more often in a first review. The base versions of the changed files are read before the rest too, so removed symbols are checked on large repositories.
