---
"openqodex": minor
---

Local review history, `openqodex recap`, review housekeeping, and pull request check comments.

- Every review runs a fast prepare step for upgrade housekeeping (replacing the background helper, capped at 3 tries) and starts the daily update check early so a broken review can still update itself.
- Every review cleans up after itself: appends an append-only local history line to `.openqodex/reviews/history/<yyyy-mm>.jsonl` (no code, paths or finding text; kept 365 days), prunes home records past 30 days, and runs pull request comment catch-up when a reviewed push waits.
- `openqodex recap [--days <n>] [--json] [--forget]` summarizes local review history offline across all work trees of a repository.
- Rejected `review --finalize` attempts no longer write a failed line to local history. `openqodex recap` now counts that review once.
- `openqodex comment [--remote <name>]` posts or edits one public hidden-marker comment on the current branch's open `github.com` pull request under your account, matched by reviewed change identity, starting with the first review after the one-time notice per repository.
- Turn pull request comments off per repository with `review.pr_comment: off` in `.openqodex/config.yaml`, or per machine with `pr_comment: off` in `~/.openqodex/config.yaml` (version 0.30.0 or newer).
- Pull request comments stay off whenever the repository config, `--config` file, or machine config sets `off`.
- When the live base commit is missing locally, the comment uses neutral checked text.
- Unknown keys in `~/.openqodex/config.yaml` now warn and leave automatic updates on instead of pausing them.
- `init --uninstall` removes `~/.openqodex/prepared.json` with the rest of what OpenQodex wrote.
