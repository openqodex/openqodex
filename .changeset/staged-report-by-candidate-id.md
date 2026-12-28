---
"openqodex": patch
---

An observation whose title quotes a secret the scanners found is no longer listed as a finding, which could block the push. When the finding shown is the one that named the duplicate, the duplicate's `folded_into` in `verdicts.json` now names that finding; it was null. Two candidates in one file with the same title and confidence now each keep their own outcome and their own line in `low_confidence`.
