---
"openqodex": patch
---

Fix five wrong answers of the code graph:

- Calls into a TypeScript workspace package are found when its `outDir` and `rootDir` sit in a build config that its `tsconfig.json` references.
- A property typed by an interface with a call signature keeps its possible call when it is copied and run with `call` or `apply`.
- `openqodex graph references` no longer warns about a file that only imports a type and exports it again.
- `openqodex graph references` lists only code that names the type. Go types and Python classes that match it by their methods stay in `implementers`.
- A change to only a route's path no longer reports the functions defined inside its handler as removed.
