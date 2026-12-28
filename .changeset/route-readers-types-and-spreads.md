---
"openqodex": patch
---

The Hono route reader now lists a route on a parameter whose type stands for Hono, such as an alias or an interface, and reports an unknown when it cannot follow the type (#359). The Hono and Nest readers no longer read a route's method, path or controllers as certain when a spread in the same object may change them (#364).
