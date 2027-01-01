---
"openqodex": patch
---

Stop fresh `openqodex init` from writing the machine-wide Cline rule file and from editing `.git/info/exclude`; write the Cline rule in `.clinerules/openqodex.md` and keep user-scope Cursor and Cline rules out of commits with a local `.gitignore` beside each rule.
