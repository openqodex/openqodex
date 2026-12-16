---
"openqodex": minor
---

Improve review precision, correctness, and signal-to-noise across deletion delivery, lockfile advisories, verifier calibration, and review-wide reconciliation:

- Derive deletion points from the same `-U3` diff retained in `Change.diffs` and carry exact `oldStart` coordinates through `units.ts` and `conversation.ts`, preventing shifted `-U0` vs `-U3` pure deletions from failing delivery and leaving a review incomplete.
- Consolidate surviving `osv-scanner` advisories sharing a lockfile, package, version, line range, and compatible upgrade bucket into one remediation finding listing all advisory IDs, highest severity, and minimum compatible fix version (after base-advisory diffing, disabled-rule filtering, and `cargo-deny` cross-scanner deduplication).
- Tighten confirmed finding prose to atomic one-claim `2/1/1` sentence limits (`problem` <= 2, `consequence` <= 1, `fix` <= 1) with one active verifier tightening round before falling back to advisory notes.
- Remove raw finder `severity` and `confidence` from verifier briefs for independent calibration, stop refuting real public-API, contract, feature-flag, or test-double defects solely for lacking an in-snapshot caller, and include the verifier's specific open question on unresolved `possible` items.
- Add bounded review-wide post-verification causal reconciliation across verifier batches and doc-to-code duplicates, merging only findings that share the exact same root cause and minimal fix while preserving merged locations in `evidence`.
