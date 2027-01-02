# Privacy

This page is the privacy policy for OpenQodex: the `openqodex` package on npm, its skill, its plugins for Claude Code, Codex and Cursor, its GitHub Action and its pre-commit hook. `security` and `telemetry` give the details behind each line.

## What OpenQodex collects

Anonymous usage data. The events hold the OpenQodex version, your operating system, the agent and model that reviewed, timings, scanner names, counts and token counts, with a random id for the install. `telemetry` lists every field and every way to turn it off. No event holds code, a path, a repository name or finding text. OpenQodex has no account and no server of its own; the events go to PostHog in the EU. PostHog works out an approximate location from the IP address of each request: country, city and time zone. The OpenQodex project in PostHog discards the IP address itself, so it is not stored. This covers OpenQodex and its built-in scanners. Claude Code, Codex and any custom scanner you approve follow their own policies. semgrep runs with its own metrics switched off.

## Who reviews your code

By default, the review runs in a reviewer process OpenQodex starts on your machine: Claude Code or Codex, on your own login. That process sends the brief and what the reviewer reads to the model your login uses. OpenQodex adds no other model and needs no other key. By default the reviewer can also search the web, and Claude Code can open web pages; `review.reviewer_web: off` in the project's config file removes that. The same file's `review.reviewers` sets the order in which OpenQodex tries agents and models; which one reviews depends on what can start on each machine and login. When an entry hits a usage or rate limit, or its model cannot serve, the review starts again on the next entry, after the first reviewer may already have sent the brief and what it read. So one review can send code to every model service its list names: Anthropic for a Claude Code entry (or the cloud provider your Claude Code login uses), OpenAI for a Codex entry. Without a list, the reviewer is the agent you run the review from, else Claude Code, else Codex.

A project's list can also name a keyed provider, which reviews only when you set it up in `~/.openqodex/config.yaml`. The change and what the model reads then go to the address in your own file, with the key in the variable that file names. Before the first request, the review prints that address. Secrets the scanners found are removed first. What the provider keeps is that provider's policy.

In a Claude Code cloud session, a reviewer on the project's list may be missing. When none of them can start, a separate Claude Code process reviews the change instead. The brief and what it reads then go to the model service of that session's Claude login. The report names the switch. `config` says when this happens.

On macOS, a list entry or `--reviewer antigravity` can make Antigravity (`agy` 1.5.22 or newer) the reviewer. It then sends the brief and what it reads to the model service of your Antigravity login. `security` says how it is kept apart.

With `review.side_by_side`, or a comma list in `--reviewer`, two or three reviewers each get the brief and what they read. One review then sends code to the model service of each of them.

When no reviewer can start, `review` names a fallback, `review --agent`. In that fallback, the coding agent you are in reviews the change itself, on the model that agent already uses. So the session that wrote the code also reviews it. The report says which agent reviewed.

In the GitHub Action, the review runs on `pull_request` and `push` events only. It starts when the step has `ANTHROPIC_API_KEY` and the config's reviewer list allows Claude Code. It also starts with a listed Codex logged in on the runner, or under `review: required`. Then the Action tries the config's reviewer list in order, and the first reviewer that can start reviews. With no list, the reviewer is Claude Code. A Claude Code entry runs on the key, or on a Claude Code login on the runner. A Codex entry runs only on a Codex login on the runner. The change under review is the pull request's change. On a `push` event, `github-action` names the base it starts from. With `ANTHROPIC_API_KEY`, Claude Code sends the change under review, as the brief and the files it reads, to Anthropic's API. `ANTHROPIC_BASE_URL` set on the step can send a key review to another endpoint. Claude Code on the runner's login sends them to Anthropic, or to the cloud provider that login uses. Codex sends them to OpenAI, under the runner's Codex login. When the list names both, one review can send code to both. The reviewer's web tools are off there.

## Every network use

OpenQodex and the built-in scanners send no code anywhere. They use the network for these things only:

- Scanner downloads on first use, into `~/.openqodex/tools/`. GitHub release files are checked against sha256 sums pinned in the package. semgrep, bandit, SQLFluff and Checkov come from PyPI through uv, with a Python 3.11 that uv downloads. brakeman and rubocop come from RubyGems. These package installs are pinned by version.
- Semgrep rule packs. semgrep fetches `p/default`, `p/security-audit` and `p/secrets` from the Semgrep registry on each run.
- The dependency check. At every review and scan of a change, osv-scanner reads every supported lockfile in the repository. It skips the paths you exclude. It sends the names and versions of the dependencies in them to osv.dev. It never sends code.
- Kubernetes schemas. When the change holds a Kubernetes manifest, kubeconform downloads the JSON schema of each kind it meets from raw.githubusercontent.com, at one commit pinned in the package, so the requests name the kinds you use. It never sends a manifest. Each schema is cached and fetched once.
- The RustSec advisory database. When the change holds a `Cargo.lock`, cargo-deny fetches the database from github.com with git into `~/.openqodex/cache/cargo-deny/`. Nothing about your code or your crates is sent. Cargo itself runs offline.
- Custom scanners. `openqodex trust` reads the scanner's release from the GitHub API and downloads the asset.
- The problem report, only when you choose it. When OpenQodex fails, a scanner breaks, or you run `openqodex report`, it prints the GitHub issue it would create and two choices. Nothing is sent unless you press 1 or run `openqodex report --send-last`. The issue holds the OpenQodex version, the command and its arguments with paths and secrets taken out, the part that failed, a scrubbed error line, the scanner statuses and your platform. It never holds code, file names, paths, repository names, config or secrets.
- The daily version check, for an install made with `init`. It sends GET requests to `registry.npmjs.org` only, with nothing about you, your code or your repository. `security` describes what it checks before it installs a release.
- Usage data. When a command ends, a background process sends anonymous events to `eu.i.posthog.com`. It never sends code, paths or names. `telemetry` lists the fields. `openqodex_telemetry: 0` in `.openqodex/config.yaml` turns it off.
- A review of a branch or a pull request. git fetches it from your own remote with git's own credentials, and the GitHub CLI, when it is installed and signed in, is asked for the pull request's base. OpenQodex reads no token.
- Pull request comments (`github.com` only). After a push, `comment` and the next review can post one public comment under your account. Through `gh`, OpenQodex reads your login, open pull requests, comments and the default branch when missing locally. The comment holds a short commit hash and, when clean across the whole pull request, any earlier issue count. It never posts on other hosts, forks, the default branch, CI, `--offline` or before the notice. OpenQodex reads no token.

`--offline` skips osv-scanner, semgrep, kubeconform and cargo-deny and turns scanner downloads and the version check off. It also stops usage data for that run.

The plugins, the GitHub Action and the pre-commit hook fetch the `openqodex` package from npm to run it. In its review mode the Action also installs Claude Code from npm, unless the runner already has the pinned version.

The GitHub Action uploads its findings to code scanning in your own repository on GitHub: each finding's message, file path and line numbers, as a SARIF file. Set `upload-sarif: false` in the workflow to turn that off.

## Custom scanners

A custom scanner named in `.openqodex/config.yaml` is a command that runs on your machine with your permissions. It never runs until you approve that exact entry with `openqodex trust`, and an edited entry needs a new approval. After approval, a custom scanner does whatever its own command does, including any network use. OpenQodex does not control it.

## What stays on your machine

Scanners, caches, your approvals and `~/.openqodex/prepared.json` stay under `~/.openqodex/`. The install id is in `~/.openqodex/telemetry/id`. Each review writes its brief, findings, reports and local history under `.openqodex/` in your repository. Review history is kept 365 days, trimmed at the next review in that checkout. When gitleaks finds a secret in the change, OpenQodex removes it from the brief, every report file and the terminal.

## Contact

Questions about this page: siddhant@qodex.ai. Report a vulnerability through GitHub's private vulnerability reporting on the openqodex/openqodex repository, never in a public issue.
