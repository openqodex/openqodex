---
"openqodex": minor
---

Add the opt-in `review.deep` setting:

- `review.deep: true` runs a second, selective finder pass on each unit that holds code. It is off by default. It runs only in a staged review. It adds time and token usage.
- A budget refusal of an optional pass leaves a complete review complete. The optional passes are the reconciliation pass and the `review.deep` pass.
