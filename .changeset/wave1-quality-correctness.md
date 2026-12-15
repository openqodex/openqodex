---
"openqodex": patch
---

Deterministic review quality and correctness fixes:

- Tighten checked refutation validation: accept `repo instructions:` refutations only when repo instructions or convention files were supplied and cited, validate deleted-file line citations against old-side diff ranges, and reject self-citations of the candidate's own line in `reason` and `relied_on`.
- Prevent pre-verify folding from collapsing distinct nearby defects within 3 lines (Issue #612), co-locate nearby finder candidates in the same verifier batch, and include normalized title in `findingKey()` for uncited lens findings so distinct defects at the same range do not collide.
- Hide scanner-origin observations below `review.severity_threshold` into `below_threshold` while preserving finder observations and explicit repo-rule findings.
- Deduplicate caller snippets and multi-file neighbourhood symbols in staged briefs, and scope `impactBlock` to each unit or verifier batch with a one-line omitted count.
- Preserve distinct `checkFindAnswer` rejection causes (invalid title, invalid claim, invalid location, reversed line range, evidence not found) in dropped and `low_confidence` records.
- Share one absolute run deadline across CLI reviewer failover attempts (Issue #608) and enforce a shared fair concurrency pool across parallel `side_by_side` seats.
