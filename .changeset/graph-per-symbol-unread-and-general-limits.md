---
"openqodex": minor
---

Make code graph uncertainty point at specific symbols and state repo-wide limits once:

- The graph now searches the text of files it did not read, up to 16 MB each, for the names of changed symbols, removed symbols and their direct callers. A warning names the files to open, those with the symbol's own name first.
- A symbol that code can use without writing its name keeps its own warning, which says why. Examples are a default export, an interface, a constructor and a Ruby setter.
- When a route file was not read, one shared line names it, since a route there can run a handler without writing its name.
- Limits shared by many symbols are now listed once, in `unknown.general` of `impact.json`. Each entry in `seeds[].general` is an index into that list. `seeds[].reasons` is shorter, so read both. No `floor` value changes.
