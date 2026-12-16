---
"openqodex": minor
---

Raise review precision and token efficiency with staged review refinements, mid-review checkpoint resume, zero-token report reuse, and cross-run finding diffs:

- Tighten finder materiality and precision guidance, require reason-first verifier judgments, and prefer caller-first neighbourhood context.
- Trim distant unrelated hunks (> 120 lines away or past 12 KB of extra hunks) from verifier briefs while treating deleted-line evidence hunks as mandatory own context.
- Save completed finder units and verifier batches to guarded mid-review checkpoints under `~/.openqodex/checkpoints/` so an incomplete staged review resumes completed work automatically (bypass with `--fresh`).
- Add `openqodex review --reuse` to reopen the last verified report with 0 tokens when the change, policy, block threshold, mode, and version still match, and report new, recurring, and resolved finding counts compared to the previous verified review.
- Fix `scripts/check-self-update.mjs` for 0.30.0+ user-scope repo instruction files and add offline verifier-replay and prefix-cache probe helpers under `benchmark/lib/`.
