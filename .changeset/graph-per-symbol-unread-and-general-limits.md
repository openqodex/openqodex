---
"openqodex": minor
---

Make code graph uncertainty point at specific symbols and state repo-wide limits once:

- Search unread source files in process (including oversize files up to 16 MB and non-git inventory builds) for every changed, removed and first-hop caller symbol and its renamed exports. List exact unread file paths per symbol when found, keep explicit per-symbol warnings for names a text search cannot settle (default exports, structural interfaces, constructors, language-implicit methods, non-ASCII or operator names), and report searched unread files with no name hits once under shared limits.
- Separate repo-wide limits (`unknown.general` in `impact.json`, `general` and `unreadFiles` in packet `callers/<key>.json` headers) from symbol-specific `seeds[].reasons` without changing any `floor` value or breaking existing graph query and corpus guarantees. Consumers parsing `impact.json` should read both `seeds[].reasons` and the indexed entries in `unknown.general`.
