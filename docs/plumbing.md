# Plumbing commands

`openqodex --help` lists five commands: `init`, `review`, `update`, `trust` and `graph`. The commands below still work the same way. They are hidden from `--help` because hooks, the skill, the Action, an agent or OpenQodex itself call them, not people in daily use.

## scan

For machines. Kept for the pre-commit hook and the GitHub Action, which call it, and for the git pre-push hook of earlier releases.

```
openqodex scan [--base <ref>] [--uncommitted] [--only <list>] [--skip <list>] [--block-on-severity <severity>] [--report-dir <folder>]
```

Runs the scanners on the change and prints their findings, labelled as scanner data. No model is involved and nothing is checked: it is not a review. The pre-commit hook runs this command, and so does the GitHub Action when it has no key for the review or no reviewer could start. `--block-on-severity` sets the severity that makes it exit 1, and wins over `review.block_on_severity` in the config. Its `report.json` says how long it took under `timings`: `change_ms`, `scan_ms` and `total_ms`, in milliseconds. `--report-dir <folder>` writes this scan's files (`report.md`, `report.json`, `report.sarif`, `scan.json`) to that folder instead of `.openqodex/reviews/`, and then the scan creates, reads and writes nothing under `.openqodex/` in the repository, as for `review`: without `--config` it uses the built-in defaults. When usage data is on, its background process still reads `openqodex_telemetry` from the repository's config files.

## review --agent and review --finalize

The two-step protocol of earlier versions, kept so a skill installed before the one-command review keeps working, and the fallback `review` names when no reviewer can start (only Codex or only Cursor installed, or Claude Code logged out). The brief `review --agent` prints carries the whole procedure. New skills, rules and permission rules no longer name it.

```
openqodex review --agent [--all | <target>] [...]
openqodex review --finalize [--run <id> | path]
```

- `review --agent`: run the scanners, write the brief and print it for the agent running the command. It also saves `display.json` beside the brief, readable by you only: the changed lines with the secrets the scanners found redacted, for the report's `report.html` (a review of the whole repository saves none). For every kind of run it records in `~/.openqodex/runs/` the sha256 of the run's files, `scan.json` with the secrets' fingerprints and `display.json` among them.
- `review --finalize [path]`: check the agent's findings file, write the report (`report.html` beside `report.md`) and print the receipt, as `review` does. Before it renders anything it checks the run against this machine's record of it: the change, the config, the instructions and the exact text of each run file, `scan.json` included. A run with no record or another text gets a page without code, no record for `findings` and no record for the push hooks, and one line says why. `report.html` shows the code from `display.json` only when the record holds its sha256 too, the file still has it, and it was made for this very change. Without a path it reads `agent-findings.json` in the newest report folder. With a path it finds the run by the `change_id` in that file. `--run <id>` names the run folder instead; a review of a branch or a pull request is finalized only that way.

`--finalize` exits 2 when the findings file breaks the shape (naming the first wrong field), the change or the config moved since the brief, a finding cites a scanner rule or candidate that is not in this scan, the brief was written by another openqodex version that is not installed in `~/.openqodex/runtime/`, or, for a branch or a pull request, the temporary checkout moved from the reviewed commit or is gone. When the launcher started the review, the brief's finalize command is the plain line `<launcher> review --finalize`, with `--all` and `--offline` as the review had them. When the version that runs `--finalize` is not the one that wrote the brief, and that one is installed, it hands the run to that version. It never repairs a finding.

A review finished this way is a legacy review: the agent that ran it reviewed the change itself. Its report says so on the first line after the verdict, in every format ("Reviewed by the coding agent you are using."; `reviewed_by` in `report.json`, a run property in `report.sarif`). Finalize writes a legacy record to `~/.openqodex/receipts/`, and the push hooks accept it as reviewed, with a line naming who reviewed; it never counts as a complete record.

## doctor

For you, when a scanner is missing or slow to install. The skill asks you to run `doctor --install` once when the agent runs in a sandbox.

```
openqodex doctor [--install [--all-scanners [--require-all]]] [--json]
```

Prints the Node and git versions, the repository, the config, the OpenQodex home folder and the state of each scanner. Inside a repository it lists, under "This repository needs", each scanner the repository's files call for with the reason, such as `brakeman: Rails app in backend/`, and names the rest. It lists custom scanners with their approval state.

- `--install`: download the scanners this repository's files call for (every tracked and untracked file, less `review.paths.exclude` and `scanners.disable`), and wait for all of them. Outside a repository it downloads every scanner that fits this machine.
- `--all-scanners`: with `--install`, download every scanner that fits this machine, whatever the repository holds.
- `--require-all`: with `--install --all-scanners`, for an image build. After the install, every scanner must be installed at its pinned version with its runtime, and must report the finding of its check case, a tiny input run through the real tool. Each one that does not gets one stderr line, `openqodex: missing: <scanner>: <why>`, and doctor exits 2. With `--json`, the report holds the result as `required`. `library` explains the check.
- `--json`: print the same facts as JSON: `selection` (each scanner, whether it is needed, its line), `downloads` (what `--install` downloads here, or null for every scanner) and `toolchain` (the sha256 of the pinned scanner table and its lock files).

Under "Your settings" it prints each key of the machine config (`update`, `skip_version`, `openqodex_telemetry`, `providers`) with the value in force and its source: the file, the default, or an environment variable. A project config key placed in the machine config prints a warning naming the project config path and leaves automatic updates on. Any other unknown key is named with the nearest known key and pauses updates. When the file still holds a reviewer key of 0.23.0 or older (`reviewer`, `reviewer_web`, `reviewer_model`, `reviewer_effort`), it names them and the lines to add to the project config instead.

Under "Reviewers", in a repository, it lists the project's `review.reviewers`, top to bottom, each entry with whether it can start on this machine and why not, and `reviewer_web`. With no list, it says the agent you run the review from reviews, then Claude Code, then Codex. With `--json`, the report holds them as `reviewers`.

Under "Updates" it prints the running version and whether the launcher started it, the newest version the last check saw and when, the last check, whether updates are on (and why not), and the last update error. For a version not started through the launcher (npx, a project-scope file), it says when that pinned version is behind the newest one a check saw. Without a check on this machine, it says nothing about that.

`doctor` always prints its table. It then exits 2 in these cases:

- git is missing;
- the config does not load;
- the `--cwd` folder does not exist;
- with `--require-all`, a scanner is missing or does not report its check case.

## hook

Called by the agent push hooks and the git pre-push hook that `init` writes. You run `hook install` and `hook uninstall` yourself when you want the git hook without `init`.

```
openqodex hook check
openqodex hook install [--force] [--yes]
openqodex hook uninstall
```

- `hook check`: the push gate. The Claude Code and Codex hooks call it before a shell command. It reads the hook's JSON on stdin and looks up the review of your current work. It does not know what a push sends: for any push command other than a plain `git push` (also after one leading `cd <folder> &&`, with the folder as a full path or one starting with `./` or `../`, judged in that folder, and with its output trimmed, as in `2>&1 | tail -5`), it says it cannot tell. It always exits 0.
- `hook install`: add a git pre-push hook to this repository. It also sets up the launcher in `~/.openqodex/`, which the hook calls. The hook runs `hook pre-push`, which looks up the review of exactly what the push sends, branch by branch (`agents` has the details). It prints no scanner findings and never starts a review. It stops the push (exit 1) only when the config sets `block_on_severity` and the review is missing or blocked. A lookup that fails for its own reasons never stops the push. A config in the work tree that cannot be read, such as a malformed file or a symbolic link for `.openqodex`, stops the push only when the config in a commit the remote already has, which a pushed branch starts from, sets `block_on_severity`; the hook then says what is wrong with the config.
- `hook install` refuses to replace a hook it did not write. `--force` replaces it and keeps the old hook as `pre-push.openqodex.bak`.
- `hook uninstall`: turn off the pre-push check for this repository. On older Git, it removes the OpenQodex hook or marked block and restores any saved backup. A hook you edited stays in place.

On Git 2.54.0 or newer, `hook install` writes a machine-wide config hook in your global Git config. A config hook is a Git hook configured under `hook.openqodex` in Git settings. Git runs it before every push, including in husky and lefthook repositories, without editing repository files. It stays silent in repositories without an OpenQodex settings file. Run `openqodex hook uninstall` inside a repository to turn the check off for that repository only. You can also run `git config --local hook.openqodex.enabled false` in that repository to turn it off. Run `openqodex init --uninstall` or `openqodex update --rollback` to remove the machine-wide config hook.

On Git older than 2.54.0, `hook install` writes a per-repository hook at `.git/hooks/pre-push`. With a foreign pre-push hook or husky, `hook install` asks before adding a marked OpenQodex block. Pass `--yes` to add that marked block without prompting. Without consent, `hook install` writes nothing and prints the line to add. OpenQodex adds a marked block only to plain-text hooks run by `sh`, `bash`, `dash`, `ksh` or `zsh`. For any other hook, it writes nothing, prints the line to run, and records that choice. The marked block runs first, saves standard input, and replays it to the rest of the hook. With lefthook on Git older than 2.54.0, `hook install` writes nothing and prints the line to add. The husky line is `npx -y openqodex@<version> hook pre-push "$@" || [ $? -ne 1 ]`. That passes the remote name, which picks the base for a new branch. The lefthook line leaves out `"$@"` so a remote URL cannot inject shell code. Without arguments, the hook checks pushes against `origin`. Only exit 1 stops a push. A failed lookup never blocks a push.

`init` adds the git hook by default (`--hook none` leaves it out). `agents` explains the push gate.

## guide

For agents: the skill reads the docs offline with it.

```
openqodex guide [skill | topic]
```

`guide skill`, and `guide` with no topic, print the full review procedure of the running version: the shipped skill with every command written for the runner that started it, the launcher's full path when the launcher started it, else `npx -y openqodex@<version>`. The skill `init` writes in user scope is a short stub that tells the agent to run `<launcher> guide skill` and follow what it prints. With a topic, it prints that page of these docs. An unknown topic lists the topics and exits 2.

## findings

For agents: after a review, the developer names the findings to fix by their numbers in the receipt, and the agent prints those in full with this command.

```
openqodex findings <numbers | all> [--cwd <dir>]
```

`findings 1,3` (or `findings 1 3`) prints findings 1 and 3 of the last review of this repository run on this machine, in the receipt's order: for each one its number, severity, category and title, then where it is, the problem, why it matters, the fix, the suggested change when the reviewer gave one, and the source. `findings all` prints every finding. A number the review does not have exits 2 and says how many findings it has. The last review is the one `review` (or `review --finalize`) recorded in `~/.openqodex/last-review/`, never the newest folder under `.openqodex/reviews/`, which a branch can carry. The record holds the sha256 of the `report.json` that review wrote, and `findings` prints it only while the file still has that hash. With no review on this machine yet, or a report that changed since, it exits 2 and says so. It only reads the report and prints; it takes no flag but `--cwd`, so in user scope `init` lets Claude Code run it with any numbers without asking.

## demo

For a first look: builds a repo with planted bugs to scan.

```
openqodex demo [dir]
```

Builds the demo repository in `<dir>`, or in a new temporary folder. A relative `<dir>` resolves from the folder you run the command in. The folder must be empty or new. The demo commits a clean baseline, then adds a change with planted bugs and leaves it uncommitted. It scans that change and prints the report. When some scanners are still installing, it says so and asks you to run `scan` again. The secret in the demo is generated each time and works nowhere.

## config

Prints both configuration files with each value's source, or migrates an older project config.

```
openqodex config
openqodex config migrate [--write]
```

With no subcommand, `openqodex config` prints the project config (`.openqodex/config.yaml`) and the machine config (`~/.openqodex/config.yaml`), showing each value and where it comes from. Neither file overrides the other.

`openqodex config migrate` prints each change the table in `config` ("Changes between versions") asks of this repository's project config, and the file as it would be, and writes nothing. With `--write` it writes that file: a renamed key gets its new name in place, a removed key is taken out, every comment stays, and the root `.openqodex.yaml` moves to `.openqodex/config.yaml`. A rewrite that would change what the config does is refused with exit 2. With nothing to change, it says so.

## report

Offered by OpenQodex itself after an internal failure.

```
openqodex report "<what went wrong>"
openqodex report --send-last
```

- `report "<what went wrong>"`: report a problem with OpenQodex. It prints the issue it would create and the two choices, the same as after a failure. It exits 0. Words that hold a path, a file name, a key or token, or an email address are refused with exit 2: remove them and run it again. Your user name and the repository's name are replaced with `<name>`.
- `report --send-last`: print the last issue shown in this repository again, then create it exactly as it was shown. Outside a repository it uses the last one shown outside a repository. It refuses a saved issue that is a link, is not in the saved shape, or changed after it was shown.

The issue holds only the command and its flags, a short diagnostic, the status of each scanner, the operating system, the CPU type and the Node version. For a scanner the diagnostic is its failure class only, such as `exited with code 2` or `timed out after 60 s`, never its output. For an internal error it is the error's class and first line, cut to 120 characters. Every path, file name, key or token, email address, user name and repository name is removed first, and a custom scanner is shown as `custom scanner`. It never holds code, diffs, findings, config or logs.

When the issue could not be saved, OpenQodex says so and does not offer `--send-last`.

In a terminal, press 1 or 2. Any other key, Enter, Ctrl-C or the end of input counts as 2. Without a terminal (an agent, a git hook, CI), OpenQodex prints the issue and how to create it later with `openqodex report --send-last`; doing nothing ignores it.

Choice 1 creates the issue with the GitHub CLI when `gh auth status` says you are signed in. Otherwise it opens the new issue page on GitHub with the title and body filled in, and prints the link. OpenQodex never signs you in. Choice 2 sends nothing. The issue report leaves your machine only with choice 1. The last issue shown is kept in `.openqodex/last-report.json`, which git ignores.

## mcp

Started by an agent, never by you: `init` registers it with each agent it installs into (`agents`).

```
openqodex mcp [--repo <folder>]
```

Serves the code graph's questions to the agent as MCP tools over standard input and output, for the repository of the folder it starts in, or of `--repo`. Standard output carries the protocol only; diagnostics go to standard error. `graph` describes the tools, what the server reads and how it holds one build.
