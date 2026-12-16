---
"openqodex": minor
---

Add opt-in `review.deep` setting and keep optional reconciliation refusals non-fatal:

- Add `review.deep: true` (default `false`) to run a selective second finder pass on code units during staged reviews only, with extra time and token usage.
- A budget refusal of the optional reconciliation pass no longer makes the review incomplete.
