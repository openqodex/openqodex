---
"openqodex": patch
---

Three code graph fixes:

- In a file with a syntax error, such as a string left open, a key written on the broken lines no longer reaches the graph's saved records through a list of names, a field or a parameter. A long function name that a broken line only calls stays readable.
- Reading `this.field` in a static method with a computed name, such as `static [Symbol.iterator]()`, no longer counts as reading the instance's field.
- A deleted function is no longer said to be renamed to a helper inside a route handler that has the same body.
