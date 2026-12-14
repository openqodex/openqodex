---
"openqodex": patch
---

`verdicts.json` now marks only the kept candidate as `"finding"`, `"observation"` or `"possible"` when multiple confirmed candidates share one `findingKey`, and marks the deduplicated candidates `"duplicate"` with `folded_into` naming the kept candidate.
