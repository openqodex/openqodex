---
"openqodex": patch
---

A staged review now saves `verdicts.json` in the run folder. It holds one row per candidate the verifiers were given. Each row has the verdict, its reason and what the review then did with it. A candidate no verifier answered has a row too. The report and the exit code do not change.
