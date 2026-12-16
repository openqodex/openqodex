---
"openqodex": minor
---

Add the opt-in `review.deep` setting. A refused optional reconciliation pass no longer makes the review incomplete:

- `review.deep: true` runs a second, selective finder pass on each unit that holds code. It is off by default. It runs only in a staged review. It adds time and token usage.
- A budget refusal of the optional reconciliation pass no longer makes the review incomplete.
