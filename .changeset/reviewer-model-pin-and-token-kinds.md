---
"openqodex": patch
---

The Codex reviewer can be pinned to a model: set `OPENQODEX_CODEX_MODEL` and the review runs `codex exec -m <model>`. Before, it always used Codex's default model. Claude Code, Codex and Antigravity reviews also record, for each round in `usage.json`, their cache reads apart from their input tokens (and Claude Code and Codex their cache writes), and Codex and Antigravity their thinking tokens, so each kind can be priced.
