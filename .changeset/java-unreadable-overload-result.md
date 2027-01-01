---
"openqodex": patch
---

Java code graph no longer drops same-named overloads with unreadable return types (such as unbounded type parameters or primitive arrays) when resolving chained calls, leaving those chains unresolved while still resolving past void and primitive overloads (#256).
