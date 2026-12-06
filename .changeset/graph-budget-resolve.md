---
"openqodex": patch
---

On a large repository, a code graph cut short by its time budget now still finds the callers in the files it read. Reading stops early enough to leave time to resolve the files read. Before, the budget ran out while reading and no caller reached the review.
