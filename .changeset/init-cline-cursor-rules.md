---
"openqodex": patch
---

Stop fresh `openqodex init` from writing the machine-wide Cline rule file and from editing `.git/info/exclude`; write the Cline rule in `.clinerules/openqodex.md` and keep user-scope Cursor and Cline rules out of commits with a local `.gitignore` beside each rule. Switching to `init --project` removes that ignore rule, so the team can commit the files. A user-scope `init` leaves a team's project-scope rule as it is.
