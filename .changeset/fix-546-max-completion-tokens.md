---
"openqodex": patch
---

A keyed provider on an OpenAI or Azure GPT-5 class model now reviews (issue 546). When a provider refuses `max_tokens`, OpenQodex sends the request once more with `max_completion_tokens` and keeps that name.
