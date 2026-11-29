---
"openqodex": patch
---

Python code graph: clear an unannotated class field's inferred type when another assignment gives it a value of unknown type, while ignoring literal `None` placeholders so lazy-initialized fields keep a certain call edge to their concrete class.
