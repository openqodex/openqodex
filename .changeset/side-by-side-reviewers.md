---
"openqodex": minor
---

Two or three reviewers can now review one change side by side. Each reviews the whole change on its own, at the same time. Name them in a project's `review.side_by_side`, or for one run with `review --reviewer claude:opus,codex`.

Any reviewer's finding counts. A defect two reviewers report shows once, with both names and the higher severity. The receipt adds a `Reviewers:` block that says who finished and why any did not. Each finding ends with the names of the reviewers who found it. One reviewer that fails, times out or cannot start never stops the others. When one reviewer blocks, the review is blocked. The reviewers share one time budget. `review.reviewers` names who takes the place of a reviewer that cannot review. A project without `review.side_by_side` reviews as before, with the same files and the same push hook records. Set `min_version` to this release in a project that sets it.

Under a set, the push hooks count only a review the set ran. A run with one `--reviewer`, another set, or a review finished with `review --agent` does not satisfy them. A run whose `--reviewer`, `--reviewer-effort`, `--reviewer-web` or `--config` gives other reviewer settings than the checkout's is not recorded for the push hooks at all, so it never replaces a record the project's settings earned.
