---
"openqodex": patch
---

The Codex reviewer can be pinned to a model: set `OPENQODEX_CODEX_MODEL` and the review runs `codex exec -m <model>`. Before, it always used Codex's default model. Claude Code and Codex reviews also report their cache reads and cache writes apart from their input tokens, and Codex its reasoning tokens, so the report can price each kind.
