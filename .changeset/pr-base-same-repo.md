---
"openqodex": patch
---

`openqodex review '#<number>'` now takes the pull request's base from `gh` only when `gh`'s pull request is on the github.com repository the head was fetched from. Otherwise the review uses the next base source and says so in one line.
