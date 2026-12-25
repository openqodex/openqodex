---
"openqodex": patch
---

A large review with Claude Code 2.1.323 or later no longer stops as incomplete when the reviewer reads back its own saved search results or web pages. A review stopped midway now removes those files from Claude Code's folder, unless its `projects` folder is a link (#645). Thanks to @cjangrist for finding the cause.
