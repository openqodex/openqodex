---
"openqodex": minor
---

Antigravity can review a change, as an experimental reviewer with weaker proof of isolation, on macOS with agy 1.5.22. It stays off until you turn it on for your own machine with `allow_reviewers: [antigravity]` in `~/.openqodex/config.yaml`; a project's config file that carries that key now stops every command that reads it. Name it in `review.reviewers` as `tool: antigravity`, with an optional `model` (the default is `gemini-4-neon-high`), or run `review --reviewer antigravity`. Auto never picks it and `init` never proposes it.

It reviews a copy of the snapshot with the repository's agent rule files left out, with a fresh settings folder that gives it only a file-reading tool, and with every permission it asks for refused. A tool it was not given, a read outside the copy, or a change to the copy ends the review as incomplete. It cannot list or search files, so `--all` passes it over. The report, the receipt, the HTML and the push hooks say "weaker proof" for every review it makes.

Any reviewer's boundary breach now ends the review as incomplete: the review is no longer retried after one, and a list no longer moves to its next entry.

`antigravity` is now a reviewer's name, as `claude` and `codex` are, so a keyed provider can no longer be named `antigravity`. A config with such a provider stops with that line; rename the provider.
