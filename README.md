<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/readme-banner-dark.png">
  <img alt="OpenQodex: open source AI code review, before you push and on pull requests" src="https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/readme-banner-light.png" width="1280">
</picture>

# OpenQodex

[![npm version](https://img.shields.io/npm/v/openqodex)](https://www.npmjs.com/package/openqodex)
[![licence](https://img.shields.io/badge/licence-Apache--2.0-blue)](https://github.com/openqodex/openqodex/blob/main/LICENSE)
[![CI](https://github.com/openqodex/openqodex/actions/workflows/ci.yml/badge.svg)](https://github.com/openqodex/openqodex/actions/workflows/ci.yml)
[![Discussions](https://img.shields.io/github/discussions/openqodex/openqodex)](https://github.com/openqodex/openqodex/discussions)

[OpenQodex](https://openqodex.com) is open source AI code review, an alternative to CodeRabbit and Greptile under Apache 2.0. Choose your review model or use your existing ChatGPT subscription through Codex, or Claude Code. A separate reviewer checks every change your agent writes, before you push to GitHub, GitLab, Bitbucket or any other Git host. It also reviews pull requests in your own CI, through the GitHub Action. `~/.openqodex/bin/openqodex review '#42'` reviews one from your laptop. It has no server of its own. It runs on your machine, your CI runners or your own server. A code graph gives your agent a map of your codebase. Works in Claude Code, Codex, Cursor, Cline and Goose.

## Install

```
npx openqodex init
```

`init` sets up this repository and asks once to write its files. It writes the team reviewer list at medium effort and runs the first review. Run `npx openqodex init` in any other repository to add it there. In your terminal, run `~/.openqodex/bin/openqodex review`. An `npx` install puts no `openqodex` on your `PATH`.

For agents, the same install with no question:

```
npx -y openqodex@latest init --yes --agent <host>
```

`<host>` is `claude-code`, `codex`, `cursor`, `cline` or `goose`. In its default sandbox, Codex gives commands no network, so run this line in your own terminal. The [quickstart](https://github.com/openqodex/openqodex/blob/main/docs/quickstart.md) has a prompt to paste into your agent. AI agents: read the [agent guide](https://github.com/openqodex/openqodex/blob/main/docs/for-agents.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/review-dark.svg">
  <img alt="The verdict of an OpenQodex review of the demo repository, with two of its findings: one a scanner found, one the reviewer found" src="https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/review-light.svg" width="960">
</picture>

A review of the demo repository with openqodex 0.22.0, on 2026-11-21. The reviewer was Claude Code 2.1.330 with claude-opus-5-5.

[Website](https://openqodex.com) · [Docs](https://github.com/openqodex/openqodex/blob/main/docs/index.md) · [FAQ](https://openqodex.com/faq) · [Pricing](https://openqodex.com/pricing) · [Benchmark](https://github.com/openqodex/openqodex/blob/main/docs/benchmark-results.md) · [Changelog](https://github.com/openqodex/openqodex/blob/main/packages/cli/CHANGELOG.md) · [Discussions](https://github.com/openqodex/openqodex/discussions)

Looking for a hosted version? [Get the pricing here](https://openqodex.com/pricing), or [sign up for Qodex](https://agents.qodex.ai/login/pr-review?utm_source=openqodex&utm_medium=readme&utm_campaign=readme-hosted).

## What you get: a review before every push

- `openqodex review` reviews your change in one command. Your change is the commits you have not pushed plus everything uncommitted.
- It runs the scanners that fit the files you changed, and keeps their findings on the lines you changed. A scanner is a program that checks code without a model, such as gitleaks or semgrep.
- Every supported lockfile in the repository is checked against osv.dev at every review and scan of a change. Advisories outside the changed lines are shown, never counted.
- Fresh reviewers check the change: separate Claude Code or Codex processes on your own login, with no memory of your session. A model on your own API key, or Antigravity on macOS, can review too ([reviewer options](https://github.com/openqodex/openqodex/blob/main/README.md#reviewer-options)).
- A script checks every line a reviewer quotes as evidence against the code. Verifiers confirm or refute every candidate and every scanner finding.
- At the end, it prints a receipt: the verdict, the deciding findings, counts for any remaining items, and the path of `report.html`. It also writes `report.md`, `report.json` and `report.sarif`. Here is an [example report](https://github.com/openqodex/openqodex/blob/main/tests/golden/expected/claude/run/report.md).
- You choose what gets fixed. Your agent asks "Fix all, or tell me which?" and fixes only the findings you name.
- The push gate warns by default. It blocks only when `.openqodex/config.yaml` sets `review.block_on_severity`.
- It runs only in repositories you opt in. A repository opts in with `.openqodex/config.yaml`, which `openqodex init` writes there. Elsewhere your agents do not review before a push, and the push gate says nothing.
- `openqodex recap` summarizes your local review history offline across work trees. History is kept 365 days, trimmed at the next review in that checkout.
- After a push, `openqodex comment` and catch-up can post one public check comment on your `github.com` pull request (through `gh`) or your `gitlab.com` or self-hosted GitLab merge request (through `glab`, with self-hosted hosts listed under `gitlab_hosts` in `~/.openqodex/config.yaml`). It posts under your account and reads no token. The comment holds a short commit hash and, when clean across the whole pull request or merge request, any earlier issue count. It skips other hosts, forks, the default branch, CI, `--offline` and runs before the first-time notice. Set `review.pr_comment: off` in `.openqodex/config.yaml` or `pr_comment: off` in `~/.openqodex/config.yaml` to turn it off.

## What you get: pull request and merge request review in your own CI

- `~/.openqodex/bin/openqodex review '#42'` reviews a GitHub pull request and `~/.openqodex/bin/openqodex review '!42'` reviews a GitLab merge request from your laptop. Pull request and merge request links (including self-hosted GitLab) work too.
- The GitHub Action reviews pull requests in your own workflow: `uses: openqodex/openqodex@v0`.
- For GitLab CI and self-hosted GitLab, [GitLab CI](https://github.com/openqodex/openqodex/blob/main/docs/gitlab-ci.md) ships a hardened runner script (`scripts/gitlab-ci-review.sh`) and template (`.gitlab/openqodex.yml`) with GitLab Code Quality report output, optional MR comments, self-hosted LLM provider support and offline runner mode.
- The Action tries the config's reviewer list in order, and the first reviewer that can start reviews. With no list, it is Claude Code.
- Claude Code can start with `ANTHROPIC_API_KEY` set on the step.
- On a self-hosted runner, a logged-in Claude Code or Codex can review with no key. The Action page names the settings each needs.
- With `review: off`, the Action runs the scanners only.
- With no reviewer that can start, the Action runs the scanners only.
- GitHub gives pull requests from forks, and Dependabot's, no repository secrets. Without a reviewer on the runner's own login, they get the scanners only. Under `review: required`, the job fails without a complete review. It passes when the config's exclusions leave nothing to review.
- When the review completes, the job summary shows its report. Code scanning shows the uploaded findings on the pull request's changed lines. Code scanning on a private repository needs a GitHub Code Security licence.
- The Node library reviews a change on your own server, with your own model ([library](https://github.com/openqodex/openqodex/blob/main/docs/library.md)).
- The [GitHub Action page](https://github.com/openqodex/openqodex/blob/main/docs/github-action.md) has the workflows.

## What you get: a code graph

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/graph-dark.svg">
  <img alt="A map of 78 files of the openqodex repository in six packages, drawn from its code graph, with the callers of runReview highlighted" src="https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/graph-light.svg" width="960">
</picture>

A picture drawn from real `openqodex graph` output on this repository, on 2026-11-21. The tool answers in text and JSON. It has no graph viewer.

- The graph maps every function, class and type, and every call and import between them. It is built on your machine, with no model.
- A review gives the reviewer what your change reaches in the graph: callers, callees, uses and importers.
- Languages: TypeScript, TSX, JavaScript, Python, Go, Ruby and Java. Framework readers: Express, Hono, Nest, React, Next.js, FastAPI, Go net/http, gin, Django, Rails and JUnit. They add routes and tests.
- You or your agent can ask it questions, such as who calls a function, what a change could affect, or which tests reach it. The [code graph page](https://github.com/openqodex/openqodex/blob/main/docs/graph.md) lists every question.
  ```
  npx openqodex graph callers <name>
  npx openqodex graph impact <name>
  npx openqodex graph tests <name>
  ```
- An MCP server is a local tool server that your agent starts. `init` gives your agent the graph questions through one. For the Cline VS Code extension and for Goose, `init` prints the entry for you to add.
- Every answer says when it may be incomplete, and why. Zero callers on such an answer never means unused.

## Where it runs

| Coding agent | Starts a review | Can be the reviewer | Push gate |
|---|---|---|---|
| Claude Code | yes | yes | yes |
| Codex CLI | yes | yes | yes, after you trust the hook in Codex |
| Cursor | yes | no | no, a rule asks Cursor to review |
| Cline | yes | no | no, a rule asks Cline to review |
| Goose | yes | no | no, the hints ask Goose to review |

In Cursor, Cline and Goose, the review needs another reviewer: Claude Code or Codex installed, or one of the [reviewer options](https://github.com/openqodex/openqodex/blob/main/README.md#reviewer-options) below. Each project picks its reviewers, in order, with a model for each, in `.openqodex/config.yaml`: when one hits a usage limit, the review starts again with the next ([configuration](https://github.com/openqodex/openqodex/blob/main/docs/config.md#reviewers)). A push gate is a hook that looks for a review before your agent runs `git push`. [What init writes for each agent](https://github.com/openqodex/openqodex/blob/main/docs/agents.md) says how each gate works.

## Reviewer options

| Option | What it does | How to turn it on |
|---|---|---|
| Your own API key | A model you reach with your own key reviews: OpenRouter, DeepSeek, a LiteLLM proxy, or another https address that speaks the OpenAI chat format. The review prints the provider and its address before the first request. | Add it under `providers` in `~/.openqodex/config.yaml`. A built-in name alone switches it on. Your own address needs `base_url` and `key_env`. Then name it in `review.reviewers` as `provider: <name>` with a `model`, or run `review --reviewer <name>:<model>`. It takes over from an earlier reviewer only with `fallback: true`. |
| Side by side | Two or three reviewers review the change at the same time, each on its own. A finding from any of them counts. | `review.side_by_side` in `.openqodex/config.yaml`, or `review --reviewer claude:opus,codex` for one run. |
| Antigravity | Antigravity (`agy`) reviews, on macOS only, with agy 1.5.22 or newer. | Name it as `tool: antigravity` in `review.reviewers`, or run `review --reviewer antigravity`. |
| Review mode | `staged`, the default, splits the change into units that fresh sessions read. `one-step` runs one reviewer session over the whole change. `auto` picks one-step for a small change and staged otherwise. | `review --stages` with `one-step`, `staged` or `auto`, for one run. |
| What the change is for | The reviewer gets the commit messages, or a pull request's title and body, and is told to check that text against the code. | On by default. `review --intent-file <file>` passes your own text instead, such as for uncommitted work, which has no commit message. |

A project's `.openqodex/config.yaml` can never set a provider's address or key: those stay in `~/.openqodex/config.yaml` on your own machine. A run whose `--reviewer` or `--stages` differs from the project's config writes its report, but the push gate does not count it. [Configuration](https://github.com/openqodex/openqodex/blob/main/docs/config.md#reviewers) has every key, and [commands](https://github.com/openqodex/openqodex/blob/main/docs/cli.md) has every flag.

## Configuration

| Name | Path | What it holds |
|---|---|---|
| project config | `.openqodex/config.yaml` | Team rules for one repository: reviewers, severity threshold, exclusions, disabled rules and custom scanners. |
| machine config | `~/.openqodex/config.yaml` | Personal settings for this machine: update switch, pull request comment switch, keyed providers and telemetry switch. |

Neither file overrides the other. Run `~/.openqodex/bin/openqodex config` to print both files with each value's source. The [configuration guide](https://github.com/openqodex/openqodex/blob/main/docs/config.md) lists every key.

<!-- benchmark-results:start -->
## Benchmark

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/benchmark-dark.svg">
  <img alt="Planted bugs: Claude Code review with claude-opus-5-5. Issue recall 150/153 (98.0%), Location recall 153/153 (100.0%), Precision 254/302 (84.1%) to 301/302 (99.7%), Clean rate 5/6 (83.3%)." src="https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/benchmark-light.svg" width="960">
</picture>

The chart shows one accepted run: Claude Code with claude-opus-5-5 on openqodex 0.15.0, run on 2026-10-27. Each number adds up 3 repeats of every case, and repeats of one case can give different results. The table shows selected accepted runs. [The full results](https://github.com/openqodex/openqodex/blob/main/docs/benchmark-results.md) list every accepted OpenQodex run. Runs of Claude Code without OpenQodex are a control. They are not on that page and stay in [`benchmark/index`](https://github.com/openqodex/openqodex/tree/main/benchmark/index).

| Reviewer | Model | Cases | Issue recall | Precision | Clean rate | Cost per review | openqodex | Run date |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Claude Code (claude-graph-on) | claude-opus-5-5 | Planted bugs, dev split, scoring rules 11 | 150/153 (98.0%) | 249/295 (84.4%) to 295/295 (100.0%) | 6/6 (100.0%) | $0.4371 | 0.15.0 | 2026-10-27 |
| Claude Code (claude-graph-on) | claude-opus-5-5 | Planted bugs, dev split, scoring rules 12 | 150/153 (98.0%) | 254/302 (84.1%) to 301/302 (99.7%) | 5/6 (83.3%) | $0.4248 | 0.15.0 | 2026-10-27 |
| Claude Code (claude-graph-on) | claude-opus-5-5 | Planted bugs, dev split, scoring rules 7 | 129/153 (84.3%) | 142/146 (97.3%) to 146/146 (100.0%) | 6/6 (100.0%) | $0.0870 | 0.12.0 | 2026-10-12 |
| Codex (codex-graph-on) | gpt-6.1-sol | Planted bugs, dev split, scoring rules 7 | 115/153 (75.2%) | 125/146 (85.6%) to 146/146 (100.0%) | 6/6 (100.0%) | not measured | 0.12.0 | 2026-10-12 |
| Scanner only (scan) | no model | Planted bugs, dev split, scoring rules 1 | 32/51 (62.7%) | 35/45 (77.8%) to 40/45 (88.9%) | 1/2 (50.0%) | not measured | 0.12.0 | 2026-10-11 |
| Scanner only (scan) | no model | Planted bugs, dev split, scoring rules 2 | 32/51 (62.7%) | 36/41 (87.8%) to 41/41 (100.0%) | 2/2 (100.0%) | not measured | 0.19.0 | 2026-11-17 |
| Scanner only (scan) | no model | Planted bugs, dev split, scoring rules 3 | 32/51 (62.7%) | 36/41 (87.8%) to 41/41 (100.0%) | 2/2 (100.0%) | not measured | 0.31.1 | 2026-12-24 |

AACR-Bench is a set of real pull requests. Its own evaluator gives the board numbers below.

| Reviewer | Model | Cases | Issue recall | Semantic precision | Semantic recall | Semantic F1 | Noise rate | Line precision | Line recall | Cost per review | openqodex | Run date |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Library (model-gpt-6.1-sol-graph-on) | gpt-6.1-sol | AACR-Bench, dev split, dev-laptop subset, scoring rules 7 | not yet ruled | 22.8% | 5.2% | 8.5% | 77.2% | 49.4% | 11.3% | $0.0839 | 0.12.0 | 2026-10-12 |

[Full results and how to read them](https://github.com/openqodex/openqodex/blob/main/docs/benchmark-results.md)
<!-- benchmark-results:end -->

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/pipeline-dark.svg">
  <img alt="The stages of a review: your change, scanners, the changed-line filter, code graph context, finder sessions, the quote check, verifier sessions, and the receipt and report" src="https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/pipeline-light.svg" width="960">
</picture>

1. Scanners run on the files you changed. OpenQodex drops findings off the changed lines, in test fixtures and in rules you switched off.
2. The code graph gives each part of the change the code that calls it and the code it calls.
3. Finder sessions read each part of the change and propose candidates, each with a quoted line as evidence.
4. A script checks every quote against the code. Verifier sessions then confirm or refute each candidate and each scanner finding, with a reason.
5. Scripts check that every scanner finding was answered and every changed line was given to a reviewer. Then the receipt and the report are written.

## Privacy

The built-in scanners, as OpenQodex runs them, send no code. OpenQodex starts semgrep with its metrics switched off. The reviewer sends your change to the model service of its login: Claude Code, Codex or Antigravity. A keyed provider sends it to the address you set up on your machine, and the review prints that address first.

`--offline` skips semgrep, osv-scanner, kubeconform and cargo-deny, the built-in scanners that use the network. It also stops scanner downloads. The reviewer still sends your change to its model service. An approved custom scanner still runs its own command. The [privacy page](https://github.com/openqodex/openqodex/blob/main/docs/privacy.md) lists each network use of this version. The [telemetry page](https://github.com/openqodex/openqodex/blob/main/docs/telemetry.md) says more.

OpenQodex sends anonymous usage data, never code. `openqodex_telemetry: 0` in `.openqodex/config.yaml`, `OPENQODEX_TELEMETRY=0` or `DO_NOT_TRACK=1` turns it off ([details](https://github.com/openqodex/openqodex/blob/main/docs/telemetry.md)).

## Built-in scanners

OpenQodex has 22 built-in scanners. Most scanners run when your change holds a file they read. Some also read the project or folder around a changed file. Each scanner that needs a download gets it on first use, pinned to one version.

| What it checks | Built-in scanners |
|---|---|
| Secrets in code | 1 |
| Security problems in code | 3 |
| Dependencies with known vulnerabilities | 2 |
| Lint | 5 |
| GitHub Actions workflows | 2 |
| Dockerfiles, Terraform, Kubernetes and CloudFormation | 6 |
| SQL and database migrations | 3 |

The [scanner list](https://github.com/openqodex/openqodex/blob/main/docs/scanners.md) gives each scanner, its version, the files it reads and what it does not check.

You or your agent can also add a compatible scanner by its GitHub link in `.openqodex/config.yaml`. It must write SARIF, or one JSON document that a `map` block turns into findings. `npx openqodex trust` shows what will run and asks you yes or no. OpenQodex runs it only after that approval. The [custom scanner guide](https://github.com/openqodex/openqodex/blob/main/docs/custom-scanners.md) explains every key.

## What it does not do yet

- No login reviewer other than Claude Code, Codex or Antigravity. Antigravity runs on macOS only. A keyed provider reviews on a key instead. Cursor cannot be the reviewer. `cursor-agent` 2025.09.18 offered no way to limit it to reading.
- Without a reviewer, `review` prints "Full review unavailable" and exits 2. It saves the scanner findings, unchecked, to `unchecked-candidates.json`. It also names a fallback command, `review --agent`. In that fallback, your coding agent reviews its own change.
- Inside the Codex sandbox, a second Codex process does not start. So Codex cannot be the reviewer there. OpenQodex tested this with codex-cli 0.160.0 on macOS.
- No key needed. A keyed provider stays off until you add one on your machine.
- No Homebrew formula, no install script and no Docker image in this version. Install through npm.
- No offline copy of the vulnerability databases. osv-scanner checks every lockfile through osv.dev. cargo-deny downloads the RustSec advisory database.
- No review finds every problem. The report names each stage that did not run.

## Open source and hosted

OpenQodex is free and open source under Apache 2.0. It runs on your machine, in your own CI and on your own servers. It has no account, no key and no server of its own. Nothing that is open today becomes paid later.

[Qodex](https://qodex.ai?utm_source=openqodex&utm_medium=readme) makes OpenQodex. Looking for a hosted version? [Get the pricing here](https://openqodex.com/pricing), or [sign up for Qodex](https://agents.qodex.ai/login/pr-review?utm_source=openqodex&utm_medium=readme&utm_campaign=readme-hosted).

[![Made by Qodex](https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/made-by-qodex.svg)](https://qodex.ai?utm_source=openqodex&utm_medium=readme)

## Requirements

- Node 22 or newer, and git.
- macOS or Linux. CI runs the gate on Node 22, on macOS and on Ubuntu Linux. No test runs on Windows or WSL.
- For a full review: Claude Code or Codex, installed and logged in. OpenQodex needs no account. No key needed. On macOS, Antigravity (agy 1.5.22 or newer) can be the reviewer when you name it ([reviewer options](https://github.com/openqodex/openqodex/blob/main/README.md#reviewer-options)).
- Or a [keyed provider](https://github.com/openqodex/openqodex/blob/main/docs/config.md#keyed-providers) set up on your machine, with its key. Select it with `--reviewer <provider>:<model>`, or in the project's reviewer list. It reviews a change. A review of the whole repository (`--all`) still needs Claude Code or Codex.
- Some scanners need a language runtime that OpenQodex does not install. brakeman and rubocop need Ruby. golangci-lint needs Go. cargo-deny needs Cargo.

## Documentation

The docs ship inside the package. `npx openqodex guide <topic>` prints one page in your terminal.

- [Quickstart](https://github.com/openqodex/openqodex/blob/main/docs/quickstart.md), [agent guide](https://github.com/openqodex/openqodex/blob/main/docs/for-agents.md) and [commands](https://github.com/openqodex/openqodex/blob/main/docs/cli.md)
- [Configuration](https://github.com/openqodex/openqodex/blob/main/docs/config.md) and [what init writes for each agent](https://github.com/openqodex/openqodex/blob/main/docs/agents.md)
- [GitHub Action](https://github.com/openqodex/openqodex/blob/main/docs/github-action.md), [Node library](https://github.com/openqodex/openqodex/blob/main/docs/library.md) and [security](https://github.com/openqodex/openqodex/blob/main/docs/security.md)
- [All pages](https://github.com/openqodex/openqodex/blob/main/docs/index.md)

## Status, security and licence

OpenQodex is on the way to 1.0. Commands, flags and the configuration file can change between minor releases. The [changelog](https://github.com/openqodex/openqodex/blob/main/packages/cli/CHANGELOG.md) lists the changes in each release.

Report a vulnerability through GitHub's private vulnerability reporting, as the [security policy](https://github.com/openqodex/openqodex/blob/main/SECURITY.md) says. Never open a public issue for one. Licensed under [Apache 2.0](https://github.com/openqodex/openqodex/blob/main/LICENSE). The [NOTICE](https://github.com/openqodex/openqodex/blob/main/NOTICE) file gives the scanners' licences.

## Community

Contributions are welcome. Ask questions and share ideas in [GitHub Discussions](https://github.com/openqodex/openqodex/discussions). Report bugs and request features in [GitHub Issues](https://github.com/openqodex/openqodex/issues).

[![openqodex/openqodex MCP server](https://glama.ai/mcp/servers/openqodex/openqodex/badges/score.svg)](https://glama.ai/mcp/servers/openqodex/openqodex) [![GitHub contributors](https://img.shields.io/github/contributors/openqodex/openqodex)](https://github.com/openqodex/openqodex/graphs/contributors)
