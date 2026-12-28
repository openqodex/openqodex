---
"openqodex": minor
---

In a staged review, a finder now raises every doubt it can tie to a line of code, and a verifier judges it. Before, the finder had to rule out each change it did not raise.

- When every candidate on a changed range quotes code that is not there, the finder is asked again. If it cannot do better, the review is incomplete for that range.
- The report's summary now has one sentence per unit of the change, for up to three units.
- The finders of one review start with the same text, and so do its verifiers. A model provider that caches prompts can reuse that text.
- A Claude Code reviewer now keeps its prompt cache for 5 minutes. Set `CLAUDE_CODE_PROMPT_CACHE_TTL` to `1h` to keep it for an hour (Claude Code 2.1.242 or later).
