---
"openqodex": patch
---

Four fixes for reviews on a hosted model.

- A lockfile advisory that was already on the base branch is no longer reported as new. The scanners now compare the advisories of the base lockfile with the head lockfile.
- A reviewer that nears its limit of 40 model calls in a turn is now told how many calls remain. The last call asks for the answer with no tool use, so the turn ends with an answer and not a failure. A host can now say that its input token count leaves out cached tokens, and OpenQodex adds them in.
- A deleted range that holds only blank lines or lines of a generated lockfile no longer counts against coverage. The report notes how many ranges were skipped.
- A review of several units now gets a summary built from all of them. The largest code changes come first, and the summary says how many other files changed.
