# Telemetry

OpenQodex sends anonymous usage data. It is on by default. This page lists every field that is sent and every way to turn it off.

## What is sent

One event when a command ends: the command name, its exit code, how long it took, the names of the flags you passed, and, when it failed, the kind of error and its line in the OpenQodex program. Flag values and error messages are not sent.

One event the first time OpenQodex runs on a machine.

Two events for `init`: which agents it set up, and how the first review ended.

One event after a review and after a scan: the verdict, the review mode, the time of each step, which built-in scanners ran or failed, how many files and lines changed, how many findings there were by severity, which agent reviewed, its version, its model and effort, token counts (fresh and cached), and cost when reported.

One event when a push check runs on a real push in a repository with an OpenQodex settings file: which hook checked it, whether it passed, noted or stopped the push, why, whether the repository blocks on severity, and how long the check took. Non-push commands and repositories without a settings file send nothing, and hooks never create an install id.

Every event also has: the OpenQodex version, your operating system and its major version, the processor type, the Node major version, the agent you ran the command from, whether the command ran in a terminal, how OpenQodex was started, a random id for this install, and the age of that id in days.

Every value is a yes or no, a whole number, a word from a fixed list in the OpenQodex program, a version number rebuilt from its digits, or the hash of the install id. A model name that is not on the list of public models is sent as `other`.

Each event also carries a random event id and the time it happened, to the millisecond. PostHog needs both to store it.

### Every event

| Field | Value |
|---|---|
| `installId` | A hash of the random install id. |
| `installAgeDays` | Whole days since the install id was made. |
| `$process_person_profile` | Always `false`: PostHog makes no person profile. |
| `$lib` | Always `openqodex`. |
| `openqodexVersion` | The OpenQodex version. |
| `platform`, `arch` | Node's name for the operating system and the processor type. |
| `os` | `macOS`, `Linux`, `Windows` or `other`. |
| `osMajor` | The major version of the operating system kernel. |
| `nodeMajor` | The major version of Node. |
| `wsl` | Whether the command ran in WSL. The name of the WSL system is not sent. |
| `hostAgent` | The agent you ran the command from: `claude`, `codex`, `cursor`, `antigravity` or `none`. |
| `runner` | `launcher` when the OpenQodex launcher started it, else `package`. |
| `tty` | Whether the output went to a terminal. |

### `command.completed`

One event per command. `hook check`, `hook pre-push-global` and `mcp` send none.

| Field | Value |
|---|---|
| `command` | The command name, such as `review`, `init`, `recap` or `comment`. |
| `sub` | The sub-command, such as `finalize`, `pre-push` or `forget`, from a fixed list. |
| `exitCode` | 0, 1, 2, 130 or 143. Exit 1 means findings blocked a push. |
| `durationMs` | How long the command took, in milliseconds. |
| `threw`, `interrupted` | Whether the command stopped on an error, or was stopped by Ctrl-C. |
| `errorKind` | `input` for a problem with what you gave it, else `internal`. |
| `errorClass`, `errorCode` | The kind of error and its system code, from fixed lists. |
| `errorLine`, `errorColumn` | Where in the OpenQodex program the error happened. |
| `flags` | The names of the flags you passed. Their values are not sent. |
| `format` | The output format: `terminal`, `markdown`, `json` or `sarif`. |

### `install.first_use`

Sent once for each OpenQodex home, by the background process that creates its install id. A command with usage data off creates no id, so it sends no event. It has only the fields of every event.

### `init.completed` and `init.first_review`

| Field | Value |
|---|---|
| `ended` | How setup ended: `written`, `unchanged`, `unconfirmed`, `cancelled` or `stopped`. |
| `agents` | The agents chosen for setup, such as `claude-code` or `codex`. `ended` says whether setup wrote their files. |
| `scope` | `user` or `project`. |
| `hook` | `pre-push` or `none`. |
| `mcp` | Whether the setup chosen registers the code graph's MCP server. |
| `inRepo`, `interactive` | Whether `init` ran in a git repository, and in a terminal. |
| `exitCode` | The exit code of setup. |
| `result` | How the first review ended: `finished`, `incomplete`, `skipped` or `unavailable`. |
| `reviewerReady` | Whether a reviewer could start. |
| `skipReason` | Why the first review was skipped: `flag`, `no_repo` or `no_change`. |

### `review.completed` and `scan.completed`

| Field | Value |
|---|---|
| `mode` | `reviewer` for a separate reviewer process, `agent` for the agent you are in. |
| `scope` | `change`, `target` or `all`. The branch name or pull request link is not sent. |
| `fromInit` | Whether `init` started the review. |
| `ended` | `finished`, `incomplete`, `unavailable`, `nothing`, `interrupted` or `error`. |
| `cleanupFailed` | Whether the review was written and the removal of its temporary copy then failed. |
| `verdict` | `passed`, `blocked` or `incomplete`. |
| `exitCode` | The exit code. |
| `nothing` | For a scan: whether there was no change to scan. |
| `demo` | For a scan: whether `openqodex demo` ran it. |
| `reviewer`, `reviewerVersion` | The reviewer (`claude`, `codex`, `cursor`, `antigravity`, `keyed` or `other`) and its version number. A keyed provider sends no version. |
| `modelRequested` | The model the config or the command line asked for, `default` when none, `other` when it is not a known public Claude, OpenAI or Gemini model. |
| `modelReported` | The model the reviewer said it used, `unknown` when it named none, `mixed` when it named more than one. |
| `effortRequested` | The reasoning effort asked for, or `default`. |
| `reviewersPassed` | How many listed reviewers could not start, or failed, before the one that reviewed. With reviewers side by side, only the lead's place counts: its own reviewer from `review.side_by_side`, and each stand-in from `review.reviewers`. Left out when no reviewer gave a record. |
| `seats`, `seatsComplete` | With reviewers side by side: how many were asked, and how many of them finished. Left out with one reviewer. Left out too when the set gave no report: `ended` is then `unavailable`, `nothing`, `interrupted` or `error`. |
| `staged`, `web` | Whether the review ran in stages, and whether the reviewer had web tools. |
| `reviewMode`, `reviewModeSource` | The change review mode (`staged` or `one-step`) and what picked it (`config`, `flag` or `auto`). |
| `sessions`, `rounds`, `turns` | How many reviewer sessions, answers and turns the review took. `turns` counts runs for Codex and Antigravity, and calls for a keyed provider. With reviewers side by side, all three are the lead's only. |
| `inputTokens`, `outputTokens` | The total input and output token counts the reviewer reported. |
| `freshInputTokens`, `cacheReadTokens`, `cacheWriteTokens` | The fresh, cache-read and cache-write input tokens the reviewer reported. Left out when unreported. |
| `costMicroUsd` | The cost the reviewer reported, in millionths of a US dollar. Left out when the reviewer reports no cost. |
| `totalMs`, `changeMs`, `scanMs`, `graphMs`, `briefMs`, `reviewerMs`, `finalizeMs` | The time of each step, in milliseconds. |
| `files`, `additions`, `deletions` | How many files and lines the change has. |
| `candidates`, `findings`, `possible`, `observations`, `outsideChange`, `belowThreshold`, `notReviewed`, `dropped`, `lowConfidence` | How many entries each list of the report has. |
| `findingsBySeverity`, `findingsByOrigin` | Finding counts by severity and by source (reviewer or scanner). In a review, a scanner finding is one the reviewer confirmed from a scanner result. |
| `candidatesTotal`, `candidatesDisposed` | How many scanner findings the reviewer was given and answered. |
| `hunks`, `hunksCovered`, `missingCount` | How many changed parts there were, how many the reviewer was given, and how many gaps the review has. |
| `graph` | The state of the code graph: `ok`, `partial`, `off`, `skipped` or `failed`. |
| `blockOn` | The severity that blocks a push. |
| `scannersRan`, `scannersFailed`, `scannersNotInstalled`, `scannersInstalling`, `scannersDisabled` | The built-in scanners by what happened to each. |
| `scannerMs` | How long each built-in scanner ran. |
| `scannerFailures` | Why each built-in scanner failed, from a fixed list such as `timeout` or `exit`. |
| `customScanners`, `customScannersFailed` | How many custom scanners ran and failed. Their names are not sent. |
| `reportDir`, `blockOnFlag` | Whether `--report-dir` and `--block-on-severity` were given. |

### `push.checked`

One event per real push checked in a repository with an OpenQodex settings file. Non-push commands and repositories without a settings file send none. Hooks never create an install id.

| Field | Value |
|---|---|
| `source` | Which check ran: `agent`, `git_config` or `git_file`. |
| `outcome` | How the check ended: `passed`, `noted` or `stopped`. |
| `reason` | Why the check made that decision: `reviewed`, `not_reviewed`, `earlier_version`, `incomplete`, `other_settings`, `blocked_findings`, `cannot_tell` or `skipped`. |
| `blocking` | Whether the repository sets `block_on_severity`. |
| `durationMs` | How long the push check took, in milliseconds. |

## What is never sent

Code. Diffs. File names and paths. Repository, branch and remote names. Finding text. The brief and the reviewer's answer. Error messages. The names of custom scanners. A model name that is not a known public model: it is sent as `other`. Your user name, your email address and your machine name. OpenQodex reads no login file and no account id.

## The id

The background process creates a random id in `~/.openqodex/telemetry/id` the first time it sends. Each OpenQodex home has its own id. Events carry a hash of it. It is not linked to you, your account or your repository. Delete the file to get a new id. An `init --uninstall` that removes the `openqodex` launcher from `~/.openqodex/bin` removes the id file too. Other files in that folder stay.

## Where it goes

By default, events go to PostHog, an analytics service, at `eu.i.posthog.com` in the EU. PostHog receives each request from your IP address, as every server does. PostHog works out an approximate location from it: country, city and time zone. The OpenQodex project in PostHog discards the IP address itself, so it is not stored. The variable `OPENQODEX_TELEMETRY_HOST` sends the events to another address instead. That address must use `https`, or `http` on `localhost` or `127.0.0.1`.

## How it is sent

When a command ends, it starts a separate background process and gives it the events. That process reads the config files and the id, makes one request and stops. It reads the repository's config files even after `--report-dir`, which otherwise keeps OpenQodex out of `.openqodex/`. Your command does not wait for it. If the request fails, the events are dropped. Nothing is kept on disk but the id.

## Turn it off

- For a repository: add `openqodex_telemetry: 0` to `.openqodex/config.yaml`. Commit it, and it is off for everyone who works there. It counts in the folder the command runs in, in every parent folder, and in the repository git works on. That repository can be elsewhere when `GIT_DIR` or `GIT_WORK_TREE` is set. If git cannot say which repository that is, nothing is sent. A folder reached through a link counts with the parent folders of both the link and its target. For `openqodex demo`, the folder it creates counts too.
- For your machine: set `OPENQODEX_TELEMETRY=0` or `DO_NOT_TRACK=1` in your shell profile. This works with every version of OpenQodex.
- For your machine, in a file: add `openqodex_telemetry: 0` to `~/.openqodex/config.yaml`. An OpenQodex older than 0.25.0 that reads the same file does not know the key. It prints a warning and pauses its own automatic updates.

The key takes these values. `0`, `false` and `off` turn usage data off. `1`, `true` and `on` leave it on. Any other value turns it off. A config file that is not a list of keys and values turns it off too. In a project's config file, OpenQodex also prints a warning. The variable `OPENQODEX_TELEMETRY` works the same way: any value other than `1`, `true` or `on` turns usage data off.

When it is off, nothing is sent and no id is created. `openqodex doctor` shows whether it is on.

Usage data is always off in CI, in test runners (`VITEST`, `JEST_WORKER_ID`), in the GitHub Action, with `--offline`, with `--dry-run`, and for commands the reviewer runs. CI and test-runner markers count when set, even to an empty value.

semgrep runs with its own metrics switched off.
