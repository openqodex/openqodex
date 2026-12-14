---
"openqodex": minor
---

Faster reviews with medium effort by default and a 5-minute silence stop.

- Default reviewer effort is now medium for Claude Code, Codex, and Antigravity. Explicit effort values in `.openqodex/config.yaml` stay unchanged.
- A local review prints a one-time stderr note per repository when settings pin high effort. The note names the edit to switch to medium.
- A local review adds missing default reviewers, models, or medium effort to `.openqodex/config.yaml` once. It prints one line when it writes defaults.
- Staged reviews now run one finder session per unit instead of two.
- OpenQodex stops a reviewer session that prints no output for 5 minutes. It retries that session once when time remains and the review boundary holds.
- Claude Code reviews stream partial message events so long replies reset the 5-minute silence timer.
- The default review time limit is 30 minutes for a change, branch, or pull request. The default limit for `--all` stays 2 hours.
- Review usage data adds `freshInputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `costMicroUsd`, `reviewMode`, and `reviewModeSource`.
