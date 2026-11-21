---
"openqodex": minor
---

`openqodex init --agent antigravity` now sets up Google's Antigravity CLI (`agy`): the openqodex skill, a one-line review section in `~/.gemini/AGENTS.md`, a push gate hook in `~/.gemini/config/hooks.json` and the code graph's MCP server in `~/.gemini/config/mcp_config.json`. With `--project` the same files go in the repository's `.agents/` folder. init finds Antigravity by `agy` on `PATH` or its `~/.gemini/antigravity-cli` folder, and `--agent all` includes it. The hook denies an unreviewed `git push` in a repository that blocks, and lets every other command through. init now also merges into an empty MCP settings file, which agy creates on its first run, instead of refusing it.
