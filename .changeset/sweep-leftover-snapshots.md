---
"openqodex": patch
---

A review now removes leftover snapshots over a day old, whichever repository made them. A snapshot over a day old goes even if a review still uses it. A snapshot under a day old is kept. A leftover with a snapshot's name and no valid marker goes only when it is empty or holds only a broken marker. One that still holds its files is kept. After the sweep, git forgets removed work trees for at most 5 seconds. Repositories it skips are left to git's own housekeeping. Any other folder in `~/.openqodex/checkouts/` is left alone. The sweep never follows a link and never removes anything outside that folder. A killed removal now deletes the marker file last, so it no longer leaves an unmarked folder. The Go linter's cache now keeps its 8 most recently used folders, plus any used in the last 10 minutes. A review's snapshot cache is removed when its scan ends.
