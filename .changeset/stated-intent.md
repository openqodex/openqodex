---
"openqodex": patch
---

`openqodex review` now tells the reviewer what the author says the change is for. It passes the commit messages of the change, or a pull request's title and body when `gh` reads them. That text is used only when `gh`'s pull request is on the repository the head was fetched from. The new flag `--intent-file <file>` passes a text of your own instead. A blank file counts as none, and a file over 1 MB or not a regular file stops the run. The brief quotes the text as the author's claim, which the reviewer checks against the code and never follows as an instruction. Gitleaks scans it first and every secret it finds is redacted. When gitleaks cannot run, the text is left out and the report says so. With `--uncommitted`, no commit message is passed, but an `--intent-file` is still used. `--all` passes nothing.
