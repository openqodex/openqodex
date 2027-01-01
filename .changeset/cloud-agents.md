---
"openqodex": patch
---

Cloud coding sessions now work smoothly when a project lists another reviewer or runs behind custom certificates:

- In a cloud coding session, when no reviewer on the project's list can start, `review` switches to the signed-in host agent. Every report format and the push check flag the switch right after the verdict.
- On a laptop or under `review.side_by_side`, the project's list stays strict. When the host agent is ready outside the list, `review` offers a one-time `--reviewer` command with your flags intact.
- Scanners and scanner downloads now trust valid certificate files from `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` and `REQUESTS_CA_BUNDLE` outside git work trees. Semgrep uses `SSL_CERT_FILE` for rule downloads and names `semgrep.dev` when silent failures leave rule packs missing.
- The Claude Code reviewer now passes `CLAUDE_CODE_OAUTH_TOKEN` to Claude Code only and redacts Claude credentials from saved reviewer errors and traces.
- Unavailable review output and `init` now name the right next command inside coding agents, drop `--committed` from `review --agent` with a note, and include device-auth login guidance.
