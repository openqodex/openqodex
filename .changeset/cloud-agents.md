---
"openqodex": patch
---

OpenQodex now gives a review in a Claude Code cloud session when the project names a reviewer that is not there.

- In a Claude Code cloud session, when no reviewer on the project's list can start, a separate Claude Code reviews the change instead. The first line after the verdict says which reviewer was assigned and why it was unavailable. The push check counts the review and names the switch.
- On your own machine the project's list stays strict. When the agent you are in could review, `review` prints a one-time command for it.
- "Full review unavailable" now puts the command that works first when an agent runs it. It also names logins that need no browser on that machine. The `review --agent` command it prints no longer carries `--committed`, which that command refuses.
- Scanners and the package installers OpenQodex starts now receive the certificate settings `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` and `REQUESTS_CA_BUNDLE`. A file inside a git repository is ignored. Semgrep's rule download needs `SSL_CERT_FILE` or `REQUESTS_CA_BUNDLE`. Files that OpenQodex downloads itself, such as scanner releases, need `NODE_EXTRA_CA_CERTS`. Before this, Semgrep could not install behind a proxy with its own certificate.
- When Semgrep fails without its rules, the report names `semgrep.dev` as the host to allow.
- The Claude Code reviewer accepts a login from `CLAUDE_CODE_OAUTH_TOKEN`. No scanner and no other reviewer gets that token.
