---
"openqodex": patch
---

Antigravity now reviews on macOS without `allow_reviewers: [antigravity]` in `~/.openqodex/config.yaml`. Name it in `review.reviewers` or run `review --reviewer antigravity`. An existing `allow_reviewers` entry is still accepted, with no warning. A project's config file still cannot carry `allow_reviewers`. Auto still never picks Antigravity, and `init` still never proposes it. Antigravity now accepts agy 1.5.22 or any newer version, such as 1.10.0 or 2.0.0. An older version is refused, with a line to update agy or use another reviewer.
