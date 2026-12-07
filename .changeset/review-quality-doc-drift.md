---
"openqodex": minor
---

The reviewer now sees more of the code a change touches. When two hunks of a change sit in one function with unchanged lines between them, the brief shows those lines in a new "Flow context" block. In a staged review, the block also shows where a changed file in one review unit calls a changed file in another unit.

The brief now lists docs, comments, schemas and code that name what the change touches. A new "Docs and surfaces this change touches" block holds them. It covers flags, environment variables, routes, config keys, error codes and names. For example, when a change renames a CLI flag, the brief shows the README line that still documents the old flag. The block also shows an unchanged doc comment above a changed declaration, even when it sits outside the diff context. The index is built by a script on your machine, and no model picks what it holds.

In a staged review, each review unit now gets the lenses that fit its own files. A docs unit keeps its doc lens even when code units match more lenses. Two new lenses check documentation and configuration. `doc-drift` checks that a doc's flags, defaults, paths and examples match the code. `config-default-drift` checks that a config file, an environment template or a schema matches the code that reads it.

The reviewer now reports a doc or comment that the code contradicts as a finding, cited on the changed line. A comment-only hunk on or directly above a declaration now needs an analysis entry that checks the comment is still true. A staged verifier may keep a candidate as an observation when a doc or comment states that behavior on purpose. That verdict must quote the doc or comment line, and a script checks that the line exists in the snapshot. A security finding is never downgraded this way.

The review benchmark in the repository has a new `doc-drift` suite: six planted cases in TypeScript, Python and Go, and two clean controls. `docs/benchmark.md` says how to run it.
