---
"openqodex": patch
---

Three fixes for keyed providers and side-by-side reviews.

- Providers at different URL origins can no longer share one key variable, even on the same host.
- Provider keys are now removed from a successful OpenAI chat reply, including its tool call arguments.
- When the host's event handler fails in a side-by-side review, every reviewer now stops at once.
