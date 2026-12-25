---
"openqodex": patch
---

`graph routes` no longer lists a Nest `@RequestMapping({ ...base, path: "x" })` route with a wrong path or method: options that hold a spread or a computed key are reported as a gap naming the handler.
