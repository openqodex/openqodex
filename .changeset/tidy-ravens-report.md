---
"openqodex": patch
---

Every review that does not end "Full review unavailable" now writes `verdicts.json`, an empty list when the review was not staged. A review into a reused `--report-dir` now replaces the earlier run's `rounds.json` and `verdicts.json`. A review that ends "Full review unavailable" removes them.
