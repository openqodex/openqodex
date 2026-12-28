---
"openqodex": minor
---

Review a change to a large repository by the files it is about:

- In a repository of more than 1,500 source files, the code graph of a change reads the changed files, what they import and the files that name them, at most 1,200 besides the changed ones. Two reviews of one change read the same files, unless a time limit stops one. `openqodex graph build` still reads every file. A review after it does too, as long as the other files stay the same and the time budget is enough to read what it kept.
- The files left out are listed as not read, and their text is searched for the changed names, so a warning still names the ones to open.
- When the search for those files runs out of time, the files it had found are kept and read first.
- A framework plugin for a language the repository does not use no longer runs, and one the time budget stopped no longer adds a line of its own to the brief.
- A Rails class in a file that was not read is said to be unread, no longer missing or outside the repository.
