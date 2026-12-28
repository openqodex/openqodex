<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/readme-banner-dark.png">
  <img alt="OpenQodex. Code review before the push. npx openqodex init" src="https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/readme-banner-light.png" width="1280">
</picture>

# OpenQodex

[![npm version](https://img.shields.io/npm/v/openqodex)](https://www.npmjs.com/package/openqodex)
[![licence](https://img.shields.io/badge/licence-Apache--2.0-blue)](https://github.com/openqodex/openqodex/blob/main/LICENSE)
[![CI](https://github.com/openqodex/openqodex/actions/workflows/ci.yml/badge.svg)](https://github.com/openqodex/openqodex/actions/workflows/ci.yml)
[![Discussions](https://img.shields.io/github/discussions/openqodex/openqodex)](https://github.com/openqodex/openqodex/discussions)

[OpenQodex](https://openqodex.com) is an open source alternative to CodeRabbit. It reviews your code before you push, with the model you choose, on the Claude Code or Codex plan you already pay for.

It runs the scanners that fit your change and maps the code that depends on it. Then it starts a separate reviewer that has no memory of the session that wrote the code. It can review GitHub pull requests too, from your laptop or in your own CI.

It works in Claude Code, Codex, Cursor, Cline and Goose. It is free under Apache 2.0, with no OpenQodex account.

[Website](https://openqodex.com) · [Docs](https://openqodex.com/docs) · [Benchmark](https://openqodex.com/benchmark) · [FAQ](https://openqodex.com/faq) · [Hosted pricing](https://openqodex.com/pricing) · [Changelog](https://github.com/openqodex/openqodex/blob/main/packages/cli/CHANGELOG.md)

## Install

You need:

- Node 22 or newer, and git, on macOS or Linux.
- A reviewer. That is Claude Code or Codex, installed and logged in, or [a model on your own API key](https://openqodex.com/docs/config). On macOS, Antigravity can review too.

**In your terminal**, from your repository:

```
npx openqodex init
```

It shows its plan and asks once before it writes. Then it reviews your current change. `npx openqodex init --dry-run` lists every file and writes nothing.

For the next review, tell your agent "review my change with openqodex". Or run `~/.openqodex/bin/openqodex review`. An `npx` install puts no `openqodex` on your `PATH`.

**From a coding agent**, the same install with no question:

```
npx -y openqodex@latest init --yes --agent <host>
```

`<host>` is `claude-code`, `codex`, `cursor`, `cline` or `goose`.

**In Codex**, run that line in your own terminal, because its default sandbox gives commands no network. Then open `/hooks` in Codex and trust the OpenQodex hook.

### For coding agents: what the install does

| Question | Fact |
|---|---|
| What does it write in the repository? | `.openqodex/`, a review section in `CLAUDE.md` or `AGENTS.md`, and a git pre-push hook. Cursor also gets a rule file. |
| What does it write in the home folder? | `~/.openqodex/`, a skill, and the code graph's MCP server where the agent supports it. Claude Code and Codex get a push hook. Claude Code also gets permission rules, so it can run a review without asking. Cline gets a rule file. |
| Does it edit code? | No. The reviewer edits nothing and runs none of the repository's code. |
| Does it block a push? | No, it warns. It blocks only when `review.block_on_severity` is set in `.openqodex/config.yaml`. |
| Where does the code go? | To the model service of the reviewer. OpenQodex has no server of its own. |
| What else goes out? | Anonymous usage data, never code. `OPENQODEX_TELEMETRY=0` turns it off. The dependency check sends dependency names and versions to osv.dev. `--offline` stops that. By default, the reviewer can also search the web. `review.reviewer_web: off` stops that. After a push it can also post one public comment on your `github.com` pull request, under your account. `review.pr_comment: off` stops that. |
| Does it update itself? | Yes, it checks npm once a day and can install a new release. `~/.openqodex/bin/openqodex update --off` stops that. |
| How long does a review take? | Minutes. Run it in the background and wait until it exits. |
| How is it removed? | `~/.openqodex/bin/openqodex init --uninstall`. It keeps files you edited. Delete `~/.openqodex/` to remove the scanners too. |

The [agent guide](https://openqodex.com/for-agents) lists every file and what each message means.

<!-- benchmark-results:start -->
## Benchmark

We ran OpenQodex on Martian, Validation Bench and ReviewBench.

### [Martian](https://github.com/withmartian/code-review-benchmark)

On Martian, OpenQodex caught 80.9% of the high-severity bugs, the highest of the 16 tools listed. It also caught more known bugs than CodeRabbit and Greptile.

Sorted here by bugs caught. Equal figures share a place. These places reflect this table's sort, not an official Martian ranking.

| # | Tool | Bugs caught | High severity | Precision | F1 | Run date |
|---:|---|---:|---:|---:|---:|---|
| **1** | **OpenQodex 0.32.0 (our run)** | **63.7%** | **80.9%** | **23.4%** | **34.2%** | **2026-12-28** |
| 2 | GitHub Copilot v2 | 63.3% | 68.5% | 33.2% | 43.6% | 2026-06-24 |
| 3 | Augment | 60.8% | 68.5% | 49.5% | 54.5% | 2026-01-22 |
| 3 | Cubic v2 | 60.8% | 64.8% | 56.8% | 58.7% | 2026-03-13 |
| 5 | CodeRabbit | 59.5% | 64.8% | 28.6% | 38.6% | 2026-01-22 |
| 5 | Qodo extended v2 | 59.5% | 68.5% | 58.4% | 58.9% | 2026-03-29 |
| 7 | Sourcery | 50.0% | 57.4% | 36.1% | 41.9% | 2026-03-07 to 2026-03-08 |
| 8 | GitLab Duo Code Review | 48.1% | 50.0% | 45.0% | 46.5% | 2026-04-23 to 2026-04-24 |
| 9 | Cursor Bugbot | 45.6% | 61.1% | 51.8% | 48.5% | 2026-01-22 |
| 10 | Greptile v5 | 44.9% | 66.7% | 34.1% | 38.8% | 2026-06-26 |
| 11 | Macroscope | 41.1% | 53.7% | 48.9% | 44.7% | 2026-03-09 |
| 12 | CodeAnt v2 | 35.4% | 38.9% | 30.4% | 32.7% | 2026-03-25 |
| 13 | Kodus v2 | 34.2% | 37.0% | 52.4% | 41.4% | 2026-03-12 |
| 14 | Baz | 32.9% | 38.9% | 44.8% | 38.0% | 2026-01-22 |
| 15 | KG | 15.2% | 14.8% | 54.5% | 23.8% | 2026-02-02 |
| 16 | Graphite | 7.0% | 7.4% | 73.3% | 12.7% | 2026-01-23 to 2026-01-24 |

- Bugs caught is the share of the 158 known bugs a tool found. High severity is the same for the 54 bugs marked High. Precision is the share of a tool's issues that match a known bug. F1 blends bugs caught and precision.
- We ran our own row. The other rows are the benchmark's published runs. One judge model, GPT-5.2, scored them all.
- Our row is published npm OpenQodex 0.32.0 with Claude Code 2.1.358 and Claude Opus 5.6 at medium effort, run on 2026-12-28. It is the mean of 3 runs (98, 102 and 102 of 158 known bugs), which caught 62.0% to 64.6%. OpenQodex reviewed 49 of the 50 pull requests per repeat (one incompatible pull request counts as empty on all 50, and 2 of the 147 reviews were incomplete).
- Before this run, we had seen 26 of the 50 pull requests while tuning and read judge notes on 2 more on 2026-12-04. On the 22 whose known bugs we never opened, OpenQodex caught 58.1%, CodeRabbit 58.1% and Greptile v5 45.2%.
- The benchmark also lists general coding agents. This table compares code review tools.

[How it was measured](https://openqodex.com/benchmark) · [Aggregate data file](https://github.com/openqodex/openqodex/blob/main/benchmark/index/martian-board.json) · [Our own planted-bug results](https://openqodex.com/docs/benchmark-results)

### [Validation Bench](https://github.com/greptileai/validation-bench)

Validation Bench is Greptile's public benchmark of code review tools.

Published rows are ranked 1 to 10 on 168 PRs across 3 runs. OpenQodex is our own unranked self-run on 149 PRs (1 run), with different judges.

| # | Tool | F1 | Serious bugs caught | Precision | PRs | Runs | Run date |
|---:|---|---:|---:|---:|---:|---:|---|
| 1 | Greptile v6 (Apex) | 82.4% | 83.3% | 81.5% | 168 | 3 | 2026-12-21 |
| 2 | Greptile v6 (Plus) | 81.3% | 76.2% | 87.1% | 168 | 3 | 2026-12-21 |
| 3 | Greptile v6 (Base) | 76.3% | 69.8% | 84.1% | 168 | 3 | 2026-12-20 |
| *Self-run* | **OpenQodex 0.32.0 release candidate (our run)** | **71.5%** | **60.5%** | **87.3%** | **149** | **1** | **2026-12-27** |
| 4 | Devin Review (Normal) | 69.5% | 54.5% | 95.9% | 168 | 3 | 2026-12-15 |
| 5 | Greptile v5 (Apex) | 58.2% | 44.8% | 83.2% | 168 | 3 | 2026-12-21 |
| 6 | Greptile v5 (Plus) | 57.2% | 43.3% | 84.1% | 168 | 3 | 2026-12-21 |
| 7 | Greptile v5 (Base) | 45.4% | 30.5% | 88.3% | 168 | 3 | 2026-12-21 |
| 8 | Qodo (CLI · Auto) | 40.4% | 27.0% | 79.8% | 168 | 3 | 2026-12-01 to 2026-12-15 |
| 9 | Copilot CLI (Sonnet 5.5) | 21.1% | 12.3% | 73.2% | 168 | 3 | 2026-12-21 |
| 10 | CodeRabbit (CLI · deep) | 20.5% | 11.9% | 73.8% | 168 | 3 | 2026-12-15 |

- Serious bugs are the ones the benchmark marks P0 or P1. Precision is the share of a tool's comments that match a known bug or that two judge models both confirm. F1 blends the two.
- We ran our own row on the 0.32.0 release candidate (commit 758765c1, not the published release), on 149 PRs (1 run), with Claude Opus 5.6 at medium effort, judged by Claude Opus 5.6 and GPT-6.2 Sol. The benchmark keeps Claude Opus 5.6 results in a separate table because that model may have seen these PRs in training. The other rows are the benchmark's published results on its 168 PRs (3 runs each), judged by Claude Opus 5.5 and GPT-6.2 Sol. The benchmark lists general coding agents too.
<!-- benchmark-results:end -->

## Common questions

### What does it cost?

OpenQodex is free. A review uses your Claude Code or Codex plan, or your own API key. Hosted pull request review is a separate product: 200 private pull requests a month are free on your ChatGPT plan or API key, then it is $99 a month for the whole team ([pricing](https://openqodex.com/pricing)).

### Will it bury me in noise?

On Martian above, 23.4% of the issues OpenQodex raised matched a known bug. An issue with no match counts against precision there, even when the problem is real. To see less, set `review.severity_threshold: major` and the report leaves out findings below major. It still lists findings at or above `review.block_on_severity`, added suppression comments and changed scanner settings files.

### Why not use Claude Code's or Codex's own review?

You can use both. OpenQodex lets you choose which model reviews, whichever agent wrote the code, or run two or three side by side. It also runs the scanners that fit your change, from 22 built in, and gives the reviewer a map of the code that depends on it.

### Is the AI marking its own work?

By default, the reviewer is a fresh process with no memory of the session that wrote the code. You can also have a different model review it. In [our test on 35 real pull requests](https://qodex.ai/blog/gpt-6-3-astra-review), GPT-6.3 Astra found 20 known issues that Claude Opus 5.5 missed, and Opus found 5 that Astra missed.

### Do I still need a person to review?

Yes. No review finds every problem, and the reviewer does not run your app or your tests. The report names each stage that did not run.

### Does it look past the diff?

Yes. A code graph shows the reviewer what calls your change and what your change calls, in TypeScript, JavaScript, Python, Go, Ruby and Java. It covers one repository. When an answer may be incomplete, it says so and why.

### How slow is it?

In [our test on 35 real pull requests](https://qodex.ai/blog/gpt-6-3-astra-review), the median review took 2.4 minutes with Claude Opus 5.5, 9.1 with GPT-6.3 Astra and 10.2 with Gemini 4 Neon, all at high effort. That was openqodex 0.29.3, in December 2026. OpenQodex stops the reviewer after 30 minutes.

### Does it ever finish, or does it loop?

One command runs one review and ends with a verdict. Your agent then asks which findings to fix, and fixes only the ones you name. A second review of the same code can give different results, so you decide when to stop.

### Will it use up my plan?

Reviews count toward your plan's normal limits. We have not measured how many reviews a plan covers. When a reviewer hits its limit, the review starts again with the next one in your list. A model on your own API key takes over only with `fallback: true` in `~/.openqodex/config.yaml`.

### Where does my code go?

To the model service of each reviewer you use. The built-in scanners send no code. One of them sends the names and versions of your dependencies to osv.dev.

### Which Git hosts does it work with?

Review before a push works with any Git host, including GitHub, GitLab, Bitbucket and Azure DevOps. Reviewing a pull request by its number and the Action are for GitHub. Hosted review covers GitHub and GitLab.com.

## A review example

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/review-dark.svg">
  <img alt="The verdict of an OpenQodex review of the demo repository, with two of its findings: one a scanner found, one the reviewer found" src="https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/review-light.svg" width="960">
</picture>

This is real output from openqodex 0.22.0 on 2026-11-21. The reviewer was Claude Code 2.1.330 with claude-opus-5-5. The code is our demo repository, which has bugs planted on purpose.

The review reported 15 findings. Two of them are in the picture:

- Critical: SQL injection in the search endpoint, at `app/search.py:14`. semgrep found it and the reviewer checked it.
- Major: the pagination offset skips the first page, at `app/server.py:23`. The reviewer found it.

`npx openqodex demo /tmp/openqodex-demo` builds a demo repository with 15 planted bugs and scans it. Then run `~/.openqodex/bin/openqodex review` in that folder.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/pipeline-dark.svg">
  <img alt="The stages of a review: your change, scanners, the changed-line filter, code graph context, finder sessions, the quote check, verifier sessions, and the receipt and report" src="https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/pipeline-light.svg" width="960">
</picture>

1. Scanners run on the files you changed. OpenQodex drops findings off the changed lines, in test fixtures and in rules you switched off.
2. The code graph gives each part of the change the code that calls it and the code it calls. It is built on your machine, with no model.
3. Finder sessions read each part of the change and propose candidates, each with a quoted line as evidence.
4. A script checks every quote against the code. Verifier sessions then confirm or refute each candidate and each scanner finding, with a reason.
5. Scripts check that every scanner finding was answered and every changed line was given to a reviewer. Then you get a short summary with the verdict, and the full report as HTML, Markdown, JSON and SARIF.

Your agent can ask the code graph questions too, such as `npx openqodex graph callers <name>` ([code graph](https://openqodex.com/docs/graph)).

## Where it runs

| Coding agent | Starts a review | Can be the reviewer | Push gate |
|---|---|---|---|
| Claude Code | yes | yes | yes |
| Codex CLI | yes | yes | yes, after you trust the hook in Codex |
| Cursor | yes | no | no, a rule asks Cursor to review |
| Cline | yes | no | no, a rule asks Cline to review |
| Goose | yes | no | no, the hints ask Goose to review |

A push gate is a hook that looks for a review before your agent runs `git push`. In Cursor, Cline and Goose, set up one of the reviewers listed under Install as well.

**Choose the reviewer** in `.openqodex/config.yaml`. OpenQodex tries the list from the top:

```yaml
review:
  reviewers:
    - tool: codex
    - tool: claude
      model: opus
```

The [configuration page](https://openqodex.com/docs/config) covers API keys, side by side review and Antigravity.

**Pull requests:**

- `~/.openqodex/bin/openqodex review '#42'` reviews a GitHub pull request from your laptop.
- The [GitHub Action](https://openqodex.com/docs/github-action), `openqodex/openqodex@v0`, reviews pull requests in your own workflow. It needs `ANTHROPIC_API_KEY`, or a self-hosted runner with Claude Code or Codex logged in. Without a reviewer, it runs the scanners only, or fails the job under `review: required`. Its page has the settings each reviewer needs.
- The [Node library](https://openqodex.com/docs/library) reviews a change on your own server, with your own model.

## Built-in scanners

OpenQodex has 22 built-in scanners. Most run when your change holds a file they read. Each one that needs a download gets it on first use, pinned to one version.

| What it checks | Built-in scanners |
|---|---|
| Secrets in code | 1 |
| Security problems in code | 3 |
| Dependencies with known vulnerabilities | 2 |
| Lint | 5 |
| GitHub Actions workflows | 2 |
| Dockerfiles, Terraform, Kubernetes and CloudFormation | 6 |
| SQL and database migrations | 3 |

Every supported lockfile in the repository is checked against osv.dev at every review and scan of a change. Advisories outside the changed lines are shown, never counted.

You can add a compatible open source scanner by its GitHub link. OpenQodex runs it only after you approve it with `npx openqodex trust` ([custom scanners](https://openqodex.com/docs/custom-scanners)). The [scanner list](https://openqodex.com/docs/scanners) names all 22 and what each one does not check.

## Privacy and limits

The reviewer sends your change to the model service of its login: Claude Code, Codex or Antigravity. A model on your own API key gets it at the address you set up, and the review prints that address first.

`--offline` skips semgrep, osv-scanner, kubeconform and cargo-deny, the built-in scanners that use the network. The reviewer still sends your change to its model service. The [privacy page](https://openqodex.com/docs/privacy) lists each network use, and the [telemetry page](https://openqodex.com/docs/telemetry) lists every usage data field.

What it does not do:

- Cursor, Cline and Goose cannot be the reviewer.
- Codex cannot review from inside its own sandbox. Run the review in your terminal instead.
- With no reviewer, `review` prints "Full review unavailable" and saves the scanner findings unchecked. It also names a fallback, in which your coding agent reviews its own change.
- No test runs on Windows or WSL.
- Some scanners need Ruby, Go or Cargo, which OpenQodex does not install.

## Open source and hosted

OpenQodex runs on your machine, in your own CI and on your own servers. It has no account, no key and no server of its own. Nothing that is open today becomes paid later.

[Qodex](https://qodex.ai?utm_source=openqodex&utm_medium=readme) makes OpenQodex. Its hosted version reviews pull requests on GitHub and GitLab.com for your team. [See the pricing](https://openqodex.com/pricing) or [start free](https://agents.qodex.ai/login/pr-review?utm_source=openqodex&utm_medium=readme&utm_campaign=readme-hosted).

[![Made by Qodex](https://raw.githubusercontent.com/openqodex/openqodex/main/.github/assets/made-by-qodex.svg)](https://qodex.ai?utm_source=openqodex&utm_medium=readme)

## Docs and community

The docs ship inside the package. `npx openqodex guide <topic>` prints one page in your terminal.

- [Quickstart](https://openqodex.com/docs/quickstart), [agent guide](https://openqodex.com/for-agents) and [commands](https://openqodex.com/docs/cli)
- [Configuration](https://openqodex.com/docs/config) and [what init writes for each agent](https://openqodex.com/docs/agents)
- [Security](https://openqodex.com/docs/security) and [all pages](https://openqodex.com/docs)

OpenQodex is on the way to 1.0. Commands, flags and the configuration file can change between minor releases. The [changelog](https://github.com/openqodex/openqodex/blob/main/packages/cli/CHANGELOG.md) lists the changes in each release.

Contributions are welcome. Ask questions in [GitHub Discussions](https://github.com/openqodex/openqodex/discussions) and report bugs in [GitHub Issues](https://github.com/openqodex/openqodex/issues). Report a vulnerability in private, as the [security policy](https://github.com/openqodex/openqodex/blob/main/SECURITY.md) says, never in a public issue.

Licensed under [Apache 2.0](https://github.com/openqodex/openqodex/blob/main/LICENSE). The [NOTICE](https://github.com/openqodex/openqodex/blob/main/NOTICE) file gives the scanners' licences.

[![openqodex/openqodex MCP server](https://glama.ai/mcp/servers/openqodex/openqodex/badges/score.svg)](https://glama.ai/mcp/servers/openqodex/openqodex) [![GitHub contributors](https://img.shields.io/github/contributors/openqodex/openqodex)](https://github.com/openqodex/openqodex/graphs/contributors)
