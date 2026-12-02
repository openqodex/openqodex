---
"openqodex": patch
---

`init --uninstall --agent <name>` now keeps the setup another agent still uses. While one agent stays set up, the repository's `.openqodex/` team files, the git pre-push hook and its choice stay. That holds in either scope. While one stays in user scope, the team sections and the `--no-repo` and `--no-mcp` choices stay too. The plan lists each one as kept and names the agents that use it. Removing the last agent removes them all. An agent counts as set up only while its files are as OpenQodex wrote them. A foreign file, an edited one or a folder at its path does not count. A user-scope uninstall no longer removes the project-scope Cursor rule, and a project-scope uninstall no longer removes the user-scope one. A project-scope uninstall no longer removes the team section.
