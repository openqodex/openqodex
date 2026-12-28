---
"openqodex": minor
---

A staged review now plans its sessions before it starts, from the size of the change and the facts of the code graph:

- Source is read in small groups, about 12 KB of diff each, with files that call each other together. Tests, docs and build files are read in groups of their own, and a source group names its changed tests.
- The plan aims for about 2 minutes on a small change, 4 to 5 minutes on a medium one and 10 minutes on a large one. To meet that, it reads some files in bigger groups, and the report names them. Code that other code depends on keeps its small groups longest. No changed line is left out to save time, so a change of several hundred files still takes longer.
- A verifier session now checks six candidates at a time from anywhere in the change, and a few more when they sit on the same lines. Before, each group of files had its own verifier sessions, so small groups started sessions for one candidate each.
- `openqodex review --deep` reads the source a second time for what the first look missed. It takes more time and tokens, and the reviewer's effort stays as you set it. Only a staged review has this second look, so `--deep` stops with an error beside `--stages one-step`, `--agent`, `--finalize` or `--all`.
- The review, its missing tests hint and the code graph now share one rule for what a test file is. The code graph also counts files in `e2e` and `__mocks__` folders as tests.
