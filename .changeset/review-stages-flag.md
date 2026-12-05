---
"openqodex": patch
---

`openqodex review --stages one-step|staged|auto` picks the review mode for one run. `auto` runs one-step for a change of at most 30 changed lines whose diff fits the one-step brief and that has at most 15 scanner candidates to answer, and staged otherwise. With no flag, every review runs as before. The report and the receipt say which mode ran and what chose it. A one-step review can mark a style or naming item an observation, listed apart and never counted. The push hooks count a review only in the mode `review.stages` sets.
