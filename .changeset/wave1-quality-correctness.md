---
"openqodex": patch
---

Deterministic review quality, trust, scope, first-run transparency, and output fixes:

- Tighten checked refutation validation: accept `repo instructions:` refutations only when repo instructions or convention files were supplied and cited, validate deleted-file line citations against old-side diff ranges, and reject self-citations of the candidate's own line in `reason` and `relied_on`.
- Prevent pre-verify folding from collapsing distinct nearby defects within 3 lines (Issue #612), co-locate nearby finder candidates in the same verifier batch, and include normalized title in `findingKey()` for uncited lens findings so distinct defects at the same range do not collide.
- Hide scanner-origin observations below `review.severity_threshold` into `below_threshold` while preserving finder observations and explicit repo-rule findings.
- Deduplicate caller snippets and multi-file neighbourhood symbols in staged briefs, and scope `impactBlock` to each unit or verifier batch with a one-line omitted count.
- Preserve distinct `checkFindAnswer` rejection causes (invalid title, invalid claim, invalid location, reversed line range, evidence not found) in dropped and `low_confidence` records.
- Share one absolute run deadline across CLI reviewer failover attempts (Issue #608) and enforce a shared fair concurrency pool across parallel `side_by_side` seats.
- Exempt control characters and em dashes inside backticked or quoted code snippets from prose validation while keeping prose checks and verified-quote `declared design:` checks strict.
- Allow up to 2 isolated stuck scanner candidates that exhaust candidate-local correction rounds to degrade cleanly into unchecked items (or `below_threshold` when below `severity_threshold`) instead of voiding a completed review or disabling confirmed blockers, while keeping systemic breakdowns, timeouts, budget refusals, boundary breaches, malformed batches, and missing finder coverage incomplete.
- Bind full review policy (`policy_hash`), OpenQodex version (`tool_version`), and canonical `reviewed_entries` (respecting the 64 KB receipt cap) into push receipts so untracked scratch files and `paths.exclude` files no longer trigger false unreviewed warnings, blocking applies only to pushed files, policy changes are caught cleanly, and canceled intermediate edits are never falsely credited.
- Print the resolved launcher command in terminal receipts and show the `findings` details hint whenever a completed review has findings (including warn-only reviews), and clarify `findings all` versus numbered IDs in usage help.
- Report review usage strictly in tokens (million tokens or exact counts) with no dollar cost or "Cost was not reported" across terminal receipts, `report.md`, `report.html`, and side-by-side seat summaries.
- Skip re-sending unchanged untracked files to the AI reviewer on repeat runs under the same policy and OpenQodex version while still running deterministic scanners on them and preserving them in receipts, print the untracked scope notice before scanning starts, add `openqodex review --committed`, and keep stated intent consistent with `--tracked-only` and `--committed`.
- Disclose the post-setup first AI review (and `--no-review`) in `init` plans and `--dry-run`, clarify `--no-repo` wording, persist `openqodex_telemetry: 0` into machine config when `OPENQODEX_TELEMETRY=0` or `DO_NOT_TRACK=1` is set during `init`, and populate full options and examples in `openqodex review --help`.
- Fix whole-repo (`--all`) coverage labels so zero-hunk reviews never falsely claim lines were delivered in the brief and instead report opened file counts honestly, and show every Critical and Major finding title and location in terminal receipts.
