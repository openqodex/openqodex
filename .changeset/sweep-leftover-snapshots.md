---
"openqodex": patch
---

A review now removes leftover snapshots over a day old, whichever repository made them. A leftover whose marker file is gone is removed too. A snapshot under a day old is kept, so a review running elsewhere is never touched. The sweep never follows a link and never removes anything outside `~/.openqodex/checkouts/`. A killed removal now deletes the marker file last, so it no longer leaves an unmarked folder. The Go linter's cache now keeps its 8 most recently used folders, plus any used in the last 10 minutes. A review's snapshot cache is removed when its scan ends.
