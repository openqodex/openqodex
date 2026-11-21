---
"openqodex": minor
---

`openqodex review --reviewer antigravity` (or `reviewer: antigravity` in `~/.openqodex/config.yaml`) now runs the review with Google's Antigravity CLI (`agy` 1.5.13 or newer) on Gemini 4 Neon. The reviewer can only read files in the review copy and never gets web tools. The review does not start when your agy configuration holds hooks or MCP servers other than the two `openqodex init` writes. `auto` tries it after Claude Code and Codex, and first when the command runs inside Antigravity.
