# Commands

Run every command with `npx openqodex <command>`, or `openqodex <command>` when the package is installed. `openqodex --help` lists the seven commands below: `init`, `review`, `update`, `recap`, `comment`, `trust` and `graph`. The commands that hooks, the skill, the Action and the agents call (`scan`, `doctor`, `hook`, `guide`, `findings`, `demo`, `report`, `config`, `mcp`) still work; `plumbing` describes them.

Commands on this page are written `openqodex`. After an `npx` install, run them through the launcher, `~/.openqodex/bin/openqodex`. A global install puts the bare `openqodex` on your `PATH`.

## Exit codes

- `0`: clean, or warnings only.
- `1`: a finding at or above `review.block_on_severity`. Without that key, no command exits 1.
- `2`: OpenQodex itself failed: a wrong flag, an invalid config, not a git repository, a stale review, or an internal error. `doctor` prints its table first and then exits 2.

A scanner that fails or is missing never changes the exit code. The report lists it with the reason.

When OpenQodex itself fails (exit 2 with `openqodex failed:`) or a scanner ends `failed`, OpenQodex prints the GitHub issue it would create and two choices: `1 create a GitHub issue` and `2 ignore`. `report` explains the choices. A missing scanner, a wrong flag or a finding never prints them. `hook check` never prints them.

## Which change is checked

By default the change is the commits not yet pushed plus everything uncommitted, untracked files included. OpenQodex finds the base in this order:

1. `--base <ref>`: the point where the current branch left that ref.
2. `--uncommitted`: the last commit, `HEAD`. Only uncommitted work counts.
3. The point where the branch left its upstream branch.
4. The point where the branch left the remote's default branch (`origin/HEAD`).
5. The last commit, `HEAD`.

A repository with no commits checks every file with `scan`; `review` needs a first commit to make its snapshot. A review of your own change never fetches from a remote; a review of a branch or a pull request does (see "Reviewing a branch or a pull request").

## Shared flags

`scan`, `review`, `doctor`, `trust` and `guide` accept these flags. `demo` accepts only `--no-color`, `--quiet`, `--verbose`, `--no-install` and `--offline`. `graph` accepts only `--cwd`, `--config` and `--quiet`. `recap` accepts only `--cwd`, `--no-color`, `--quiet` and `--verbose`. `comment` accepts `--cwd`, `--config`, `--offline`, `--no-color`, `--quiet` and `--verbose`. `init`, `hook`, `update` and `mcp` accept none of them.

- `--cwd <dir>`: find the repository from `<dir>`. A relative `--output` path still resolves from the folder you ran the command in.
- `--config <path>`: read this config file instead of the repo's `.openqodex/config.yaml`.
- `--format <terminal|markdown|json|sarif>`: the report format. The default is `terminal`. Only `scan` and `review` use it. For `review`, `terminal` is the receipt; `markdown`, `json` and `sarif` print the whole report in that format, and the paths of `report.html` and `report.md` go to stderr, even with `--quiet`.
- `--output <file>`: write the report to `<file>` instead of stdout. Only `scan` and `review` use it.
- `--no-color`: no colour. `NO_COLOR` set in the environment does the same.
- `--quiet`: no progress lines on stderr.
- `--verbose`: print the stack when OpenQodex itself fails.
- `--no-install`: do not download missing scanners. The report lists them as not installed.
- `--offline`: no built-in scanner goes online. osv-scanner and semgrep are skipped and listed as disabled. Scanner downloads are off. The daily version check does not start after this run.

`doctor --install` together with `--offline` or `--no-install` exits 2, and so does `--all-scanners` without `--install`, or `--require-all` without `--install --all-scanners`. `doctor --install --all-scanners --require-all` exits 2 when a scanner is missing after the install or does not report its check case.

Progress goes to stderr. A scan's report goes to stdout; a review prints its receipt there.

`openqodex --version` prints the version. `openqodex --help` lists the commands.

## review

```
openqodex review [--all | --base <ref> | --uncommitted | --committed] [--tracked-only] [--reuse | --fresh] [--reviewer auto|claude|codex|antigravity|cursor|<tool>:<model>|<provider>:<model>] [--reviewer-web on|off] [--timeout <seconds>] [--block-on-severity <severity>] [--instructions <file>] [--instructions-ref <commit|none>] [--intent-file <file>] [--stages one-step|staged|auto] [--deep] [--report-dir <folder>] [--no-graph] [--only <list>] [--skip <list>]
openqodex review <branch | #number | !number | pull or merge request link> [--base <ref>] [--reviewer auto|claude|codex|antigravity|cursor|<tool>:<model>|<provider>:<model>] [--reviewer-web on|off] [--timeout <seconds>] [--block-on-severity <severity>] [--instructions <file>] [--instructions-ref <commit|none>] [--intent-file <file>] [--stages one-step|staged|auto] [--deep] [--report-dir <folder>] [--no-graph] [--only <list>] [--skip <list>]
```

- The whole review in one run. OpenQodex copies the change into a temporary snapshot in `~/.openqodex/checkouts/`, runs the scanners and the code graph on it, and starts a reviewer as a separate process with no window: Claude Code (`claude`), which can only read, search and list files in the snapshot, or Codex (`codex exec`), whose commands can read the snapshot and cannot write or reach the network. A script checks the reviewer's answer and sends problems back at most twice, with any changed lines the reviewer was not yet given. Each such correction round is saved in `rounds.json` in the run folder: the problems, the answer they were found in and the changed line ranges sent. Every review that does not end "Full review unavailable" also saves `verdicts.json`, an empty list when it was not staged. A staged review also writes `ledger.json`, one redacted event per candidate decision from discovery to final placement. A side-by-side review keeps each reviewer's `rounds.json`, `verdicts.json` and `ledger.json` in its own folder under `seats/`, and leaves the top-level `rounds.json` and `verdicts.json` empty. It writes no top-level `ledger.json`. A reused `--report-dir` is cleared first; see `--report-dir`. `verdicts.json` holds one row per candidate the verifiers were given, with its verdict, the reason, and what the review then did with it (`outcome`: `finding`, `possible`, `low_confidence`, `observation`, `observation_omitted`, `below_threshold`, `rule_disabled`, `already_there`, `no_action`, `refuted`, `duplicate`, `unresolved` or `not_verified`). `already_there` is a problem the code had before this change. `no_action` is a true remark that breaks nothing when you ignore it. The report leaves it out. A duplicate names the candidate it was folded into under `folded_into`, when there was one. So does an `already_there` candidate that `report.json` lists under another one. Otherwise `folded_into` is null. `usage.json` in the run folder records each round's model, tokens and cost, as the reviewer reported them. A value the reviewer did not report is null. `report.json` also says how long each phase took, in milliseconds, under `timings`: `change_ms`, `scan_ms`, `graph_ms`, `brief_ms`, `reviewer_ms` (choosing the reviewer and its run), `finalize_ms`, and `total_ms`, the time from the start of the command to the report. The review is written to `report.html`, `report.md`, `report.json` and `report.sarif` in the run folder (see "The receipt and report.html" below), and stdout gets the receipt; progress goes to stderr: one line per stage (for the scanners, for example "Scanners: 6 ran, 5 had nothing to check, 14 candidates to check"), and a line every 15 seconds while the reviewer works. The snapshot is deleted at the end. A review is complete only when nothing is missing. Every scanner candidate must be raised or dropped. Every changed range must reach the reviewer by brief, [delivery page](claude-code-review.md#delivery-pages), structural summary or its own reads. A timeout or an unverified candidate also leaves the review incomplete. An incomplete review says what is missing and exits 2. [What complete means](claude-code-review.md#what-complete-means) lists every case. When no answer passed the checks, as when the reviewer timed out or never answered, the report still says what the scanners found. Every scanner candidate is listed under "Unchecked scanner candidates, not a review", with its file, line, rule, scanner, severity and message. `report.json` holds them under `not_reviewed`, and `report.sarif` puts each one in its scanner's run, marked `not_reviewed`. They are not findings, and the review stays incomplete. With no reviewer installed and logged in, it prints "Full review unavailable", what is missing, the path of a file with the unchecked scanner candidates, a fallback (the `review --agent` command for the agent you are in to review the change itself), and the path of a `report.html` that says the same and is not a review, and exits 2. `docs/internal-reviewer-drivers.md` records how the reviewer is started and isolated.
- In a single-run review (`review.stages` off, or `--all`), the reviewer brief asks for every defect the code demonstrates at its confidence floor, with confidence set honestly; findings below the floor are not counted. For a change, it also says that a changed doc line the code contradicts is a defect, of `minor` severity or higher. A staged finder uses a fixed floor of 0.5.
- Confirmed issues with confidence at least 0.5 and below their effective floor appear under Possible issues. They never count toward the verdict. The effective floor is 0.7 or the cited lens's higher floor. Possible issues use the same severity filter as findings. `report.possible` always holds an array of full findings, including when it is empty. Issues below 0.5 stay in `low_confidence`. With `--agent`, such an issue outside the changed lines stays under Outside the changed lines. Its entry carries the note `confidence under the floor, not counted` and a `floor` field with its effective floor. A staged review lists two more kinds under Possible issues. One is a defect its verifier could not settle, raised with confidence at least 0.6. The other is a confirmed defect when the verifier could not tell whether this change caused it. Each possible issue is printed with its open question.
- The review runs in stages when `review.stages` is on, the default.
  OpenQodex splits the change into units.
  A unit holds a few small files of one kind (source, tests, docs or build files), one measured part or one structural summary. When a change needs more finder sessions than its time holds, units grow, and the report names their files.
  A structural summary is text that code builds from a parsed file instead of its source lines; see [Structural summaries](claude-code-review.md#structural-summaries).
  Each unit gets one finder session in a fresh process.
  It checks correctness, safety, interfaces and conventions.
  Each finder gets the unit's changed ranges, nearby code and matching patterns.
  Each changed range shows up to three unchanged lines on each side, for reading only.
  A verifier refutes a defect on an unchanged line that was there before the change.
  The finder also gets the callers of each changed declaration in other files.
  Callers in code come before callers in test files.
  Then callers in files the change touched come first, then the code graph's callers, then matches by name.
  At most 8 callers per declaration are shown, and the brief says how many were cut.
  Each changed declaration gets a caller before any gets a second, so one declaration cannot use the whole block.
  When the code graph answered, the finder's work steps first tell it to read the graph's callers and callees.
  Its steps also name its block of caller code.
  Its steps also name the graph's answer files, for graph results a list in the brief cut short.
  Those files hold only callers the graph found. A finder searches for cut name matches with its tools.
  A verifier starts from the cited lines. It reads the graph only for a claim about callers, callees or overrides.
  Finders name candidate defects and doubts with the lines that show them.
  A finder lists every changed range it read.
  A script checks every quoted line against the snapshot.
  Candidates without matching evidence are dropped.
  When every candidate on a changed range fails its checks, that range counts as unread until the finder corrects it.
  Fresh verifiers check the finder and scanner candidates, six at a time, from any changed file.
  The verifier also gets the lines a candidate cites in other files, read from the snapshot.
  A candidate whose evidence cites a path outside the snapshot is dropped.
  A finding whose evidence rests on another file names those files and lines.
  `report.json` holds them under the finding's `evidence`, and the report shows them as "Evidence in other files".
  Only confirmed defects become findings.
  So does a confirmed break of a written rule in a chosen convention file, with the rule cited; see [Convention files](config.md#convention-files).
  For each finder candidate it confirms, the verifier also says what happens when you ignore the problem.
  When nothing breaks, the report leaves the problem out.
  Examples are a naming remark, a stale TODO and a passing test that checks less than its name says.
  `verdicts.json` and `ledger.json` still record it, as `no_action`.
  This never hides a scanner's finding, a security problem, or a `critical` or `major` problem.
  It also never hides a broken written rule, or behaviour your code or docs declare as intended.
  A scanner's style, naming, wording and test items remain observations.
  So do items your custom instructions ask for that break nothing, and behaviour declared as intended.
  A changed doc line that the code contradicts is a finding when following it gives a wrong result.
  Observations never count toward the verdict.
  The verifier also compares the old code with the new, to tell whether this change caused a defect.
  A defect the old code already had is not a finding and never blocks.
  The verifier must quote the old version of that code, and a script checks the quote.
  `report.json` holds such defects under `pre_existing`, which is absent when there are none.
  A defect stays open when its refutation rests on callers and the code graph cannot list them all.
  A verifier joins two defects only when it names one edit that fixes both.
  This holds for defects in different files or more than 5 lines apart.
  When two or more confirmed problems are left, one more session looks for one mistake repeated at several places.
  It does not run when only scanners raised them, or when too little time is left.
  The report shows a repeated mistake once and names every place, even when each place needs its own edit.
  That finding has the highest severity of the places that count toward the verdict.
  Half the time left after the scan is kept for the verifiers.
  A unit no finder examined leaves the review incomplete.
  So does a changed file whose candidates no verifier settled.
  The report says which work remains.
  `reviewer.json` lists every session's role, tokens and outcome.
  `briefs/` holds each session's starting brief, named by role.
  `brief.md` stays the single-pass brief of the change.
  Unverified candidates and unresolved candidates below 0.6 confidence stay in `low_confidence` with a reason. Unresolved candidates at or above 0.6 confidence appear under Possible issues.
  Candidates dropped for missing evidence also stay there when the rest of the answer passes.
  Observations below the confidence floor stay there with the reason `observation under the floor`.
  `review.stages: false` selects the legacy single pass.
  `--agent` and `--all` always run one pass.
- `--reviewer auto|claude|codex|antigravity|cursor|<tool>:<model>|<provider>:<model>`: the reviewer to start, for this run only. A keyed provider set up on your machine is named with its model, such as `openrouter:deepseek/deepseek-chat` (`config` says how). Without it, the project's `review.reviewers` in `.openqodex/config.yaml` decides, tried top to bottom (`config` says how), else `auto`. Two or three names with commas, such as `--reviewer claude:opus,codex`, review side by side for this run (`config` says how). One name turns the project's `review.side_by_side` off for this run. The flag replaces the list, with no fallback to it: `claude:opus` or `codex:gpt-5.5` names the model too. `auto` picks the agent running the command when it can tell (Claude Code or Codex) and its reviewer can start, else Claude Code, else Codex. `cursor` is not enabled: it says why and exits 2 ("Full review unavailable"). `antigravity` runs on macOS with `agy` 1.5.22 or newer, else it says why and exits 2 the same way (`security` says how it is kept apart). `codex` exits the same way when the command runs inside Codex's own sandbox, where a second Codex cannot start. The report names the reviewer and its version. With Codex it prints "not recorded by Codex" for file reads, because Codex's event stream does not show every command. The reviewer gets its agent's web tools by default (Claude Code's WebSearch and WebFetch, or Codex's cached web search); `review.reviewer_web: off` in the project's config removes them (`security` says why you might).
- `--reviewer-web on|off`: give the reviewer its agent's web tools for this run, or not, whatever `review.reviewer_web` in the project's config says. The file is not changed. The GitHub Action passes `off`.
- A run whose `--reviewer`, `--reviewer-effort`, `--reviewer-web` or `--config` gives other reviewer settings than the checkout's `.openqodex/config.yaml` writes its report but is not recorded for the push hooks, and says so in one line. A record a run under the checkout's settings wrote stays.
- `--reviewer-effort <effort>`: the reasoning effort for the reviewer `--reviewer` names, for this run: `low`, `medium`, `high`, `xhigh` or `max` for Claude Code, the same without `max` for Codex. It needs `--reviewer <tool>`, not `auto`. It does not go with a comma list.
- `--reviewer-model` is gone: `review` stops and names `--reviewer <tool>:<model>`, which replaces it.
- `--timeout <seconds>`: stop the reviewer after this long, counted from before the scan.
  The default for a change, branch or pull request is 1800 seconds, or 30 minutes.
  `--all` defaults to 7200 seconds, or 2 hours.
  OpenQodex also stops any reviewer session that prints no output for 5 minutes.
  It retries that session once when time remains and the review boundary holds.
  The maximum is 2147483 seconds, about 24 days, the longest a timer holds.
  A larger value exits 2 before anything runs.
  A timed-out review is incomplete and exits 2.
  The terminal and the report then say `the reviewer timed out and was stopped at the 30 minute cap; pass --timeout <seconds> to allow more`.
  When a staged finder hits its half of the time, the line says `the reviewer timed out and was stopped at the finders' half of the 30 minute cap; pass --timeout <seconds> to allow more`.
  The line names the cap that applied.
  An incomplete review lists each unexamined range as its own entry, whatever stopped it.
  The saved reports list every entry.
  The receipt lists the first ten, then prints `and N more; the report names each one`.
  The receipt and the report still list the scanner candidates no reviewer checked.
- `--block-on-severity <severity>`: the severity that makes the review exit 1 (`info`, `nitpick`, `minor`, `major` or `critical`). It wins over `review.block_on_severity` in the config, as for `scan`.
- `--instructions <file>`: read the owners' instructions from this file instead of `.openqodex/custom-instructions.md`, with the same 32 KB limit. An empty file means no instructions. The GitHub Action passes the base commit's copy, so a pull request cannot supply its own.
- `--instructions-ref <commit|none>`: read `review.instructions_files` from this commit's git objects, without checking it out. Links are refused by tree mode. `none` supplies no convention files. Every other value must resolve to a commit; internal source labels are not accepted. Without the flag, a local review reads chosen files from your own work tree, including when reviewing a target. With `--report-dir`, it supplies none unless this flag names a commit. This does not change `--instructions`.
- `--intent-file <file>`: what the change is for, in the author's words, from this file. See "What the author says the change does".
- `--stages one-step|staged|auto`: the review mode for this run, over `review.stages`.
  `one-step` runs one reviewer session over the whole change. `staged` cuts it into units, as `review.stages: true` does.
  `auto` picks one-step when the change has at most 30 changed lines, its diff text fits the one-step brief's 200 KB, and the scanners raised at most 15 candidates the review must answer; otherwise staged.
  A one-step review may mark a style, naming, wording or test coverage item as an observation. An observation is listed apart, at the same confidence floor as a finding, and never counts toward the verdict.
  `report.json` records the mode under `review_mode`, and the receipt, `report.md` and `report.html` print it in one line.
  The push hooks count a review only in the mode `review.stages` sets. A review run in the other mode writes its report and says in one line that it is not recorded for the push hooks; it writes no push record, so it never replaces the record of an earlier review in the right mode. With `--config`, the mode it needs is the one the repository's own config sets; when that config cannot be read, the review writes no push record and says why in one line.
  `--stages staged --all` stops with exit 2, because `--all` always runs one pass. `--agent` and `--finalize` take the flag and run one pass, as before.
- `--deep`: read the source a second time for what the first look missed, as `review.deep: true` does, for this run only. It takes more time and tokens, and the reviewer's effort stays the same. The review always runs in stages. It cannot be combined with `--stages one-step`, `--all`, `--agent` or `--finalize`.
- `--report-dir <folder>`: write every file of this run (`report.html`, `report.md`, `report.json`, `report.sarif`, the brief and the rest) to this folder instead of `.openqodex/reviews/`, readable by you only. Every run folder holds `reviewer.json`, which says whether a reviewer started and which (`{"started": true, "driver": "claude", "version": "2.1.289"}`) or, when none could, why (`{"started": false, "reasons": [...]}`), and, for a staged review, every session under `sessions` with its role, unit, rounds, tokens and how it ended. With it, `review` creates, reads and writes nothing under `.openqodex/` in the repository: no run folder, no `latest.json`, no team files, and without `--config` and `--instructions` the built-in defaults and no custom instructions instead of the repository's files. It still writes the record the push hooks read in your OpenQodex home; the push hooks accept it only when its effective review policy matches the repository's config and instructions. When usage data is on, its background process still reads `openqodex_telemetry` from the repository's config files (`telemetry`). Nothing new is written when there is nothing to review. OpenQodex clears earlier run files, including inside `briefs/`, `digests/` and `seats/`, before writing a new run. Empty subfolders are then removed. This runs only when the folder is outside the repository and holds an OpenQodex `reviewer.json`. It also clears them when the new run ends unavailable or has nothing to review. Unrelated files stay, at any depth. A folder inside the repository or without a prior `reviewer.json` is never cleared. The folder must be reached through no symbolic link but macOS's own aliases (`/var`, `/tmp` and `/etc`, for their folders under `/private`): any other link in its path, whoever made it, or a file in the folder that is a link, stops `review` and `scan` with exit 2 before anything runs or is written. Every file is written through a checked handle into that very folder and nowhere else, and a link whose own place lies in the repository is refused at every write. A folder that was there already and that other users could open is closed to you (0700) and named once on stderr. The GitHub Action names a new folder of its own, so a report or a link a branch committed under `.openqodex/` is never read and cannot stop the run, and it tells a review that stopped from one that never began by `reviewer.json`.
- `<branch>`, `#<number>` or a pull request link: review that branch or pull request instead of your own change. See "Reviewing a branch or a pull request".
- `--base`, `--uncommitted`: see "Which change is checked".
- `--tracked-only`: leave new untracked files out of this review. It is a flag on `review` only and cannot combine with `--all`, a target or `--finalize`. Before scanning starts, a count line notes any new untracked files; after secret scanning finishes, the redacted scope line names up to five new untracked files and any tracked files matched by `.gitignore`.
- `--committed`: review only the committed push range against the base ref (`base..HEAD`), ignoring uncommitted working-tree edits and untracked files. Cannot combine with `--all`, a target, `--uncommitted`, `--agent` or `--finalize`.
- `--reuse`: reopen the last verified report for this repository with 0 tokens when the change, review policy, block threshold, mode and OpenQodex version still match. When no verified report matches, `review` says so and runs a fresh review. Cannot combine with `--fresh`, `--all`, a target, `--report-dir`, `--agent` or `--finalize`.
- `--fresh`: ignore any saved mid-review checkpoint from an incomplete staged run and start a fresh review from scratch. When an incomplete staged review finishes one or more units or verifier batches before timing out, OpenQodex saves that progress in `~/.openqodex/checkpoints/` and reuses validated units on the next matching run unless `--fresh` is passed. Cannot combine with `--reuse`, `--agent` or `--finalize`.
- `--all`: review the whole repository instead of the change. See "Reviewing the whole repository".
- `--no-graph`: do not build the code graph for this run.
- `--only <list>`: run only these scanners, comma separated.
- `--skip <list>`: skip these scanners, comma separated.

A scanner name is a built-in name such as `semgrep`, or `custom:<name>` for a custom scanner.

`review --agent` and `review --finalize`, the two-step protocol of earlier versions, still work for skills installed before this one and are the fallback `review` names when no reviewer can start: `plumbing` describes them. A review finished that way is recorded as a legacy review, which the push hooks accept, with a line naming who reviewed, except under a `review.side_by_side` set.

The agent fallback reads the developer's work tree and uses the normal repository report folder. It does not carry `--instructions`, `--instructions-ref`, `--report-dir` or `--intent-file` from a review that could not start.

### The receipt and report.html

When a review ends, stdout gets a receipt, not the whole report:

```
Passed with warnings: 3 findings (1 critical, 1 major, 1 minor)
Change 2ef34fbe8470 against origin/main, 4 files, +38 -14

Look at these first:
 1  critical security  Search query built from request input
                       app/search.py:14
                       An attacker can read any row in the database.
 2  major logic        Empty payload returns success
                       app/handler.py:42
                       Callers treat a failed write as committed.
Other findings, number 3: 1 minor.

Examined: all 4 changed ranges. 4 scanners ran.
Usage: 1m 12s, 4 turns, 0.05M tokens (48,200 in, 3,100 out) (claude opus)

Report: /home/you/repo/.openqodex/reviews/20261007-101500-2ef34fbe8470/report.html
Markdown: /home/you/repo/.openqodex/reviews/20261007-101500-2ef34fbe8470/report.md
Review on every pull request: https://agents.qodex.ai/login/pr-review?utm_source=openqodex&utm_medium=local-report
```

The verdict line also says how many scanners did not run. A scanner with nothing to check in the change is left out of the count. A scanner switched off by `scanners.disable` is left out too. A scanner that `--offline` skips still counts. When every other scanner ran, a run with no findings says `Passed: no findings`. When at least one did not run and there are no findings, the line says `No findings from 1 of 17 scanners; 16 did not run (16 not installed)`. The brackets list only the reasons that apply: not installed, failed, installing, skipped offline, skipped or untrusted. With findings, the `Passed`, `Passed with warnings` or `Blocked` line ends with `; 16 of 17 scanners did not run`. The terminal, `report.md` and `report.html` show the same line. A scanner that did not run never changes the exit code.

The receipt holds the verdict, the change, the deciding findings (every finding at or above `block_on_severity`, or every finding at the highest severity found when no block level is set, each with its number, severity, category, title, location (every place, for a repeated mistake) and why it matters), a one-line count with a number range for any lower-severity findings, each possible issue with its number, location and open question, one-line counts for observations, older issues (defects the code already had before the change) and results outside the change, an `Examined:` line, a `Usage:` line when the reviewer reported usage, and the absolute paths of `report.html` and `report.md`. The `Usage:` line gives the reviewer's time, a count of its work, its tokens and who reviewed, each when reported. It never prints a cost. A staged review counts sessions, and reviewers side by side count calls. A one-step review counts Claude Code's turns or a keyed provider's calls. Codex and Antigravity do not report turns, so their reports count runs: one per brief or correction round. An incomplete review says how many changed ranges were not examined and prints the next command to run. When no answer passed the checks, it also lists each scanner candidate no reviewer checked, one line each: its id, file and line, scanner, rule, severity and message. Each finding's full problem, consequence and fix are in the report files and `findings <numbers>`, so you read them and name what to fix. The numbers are the same in the receipt, `report.md`, `report.html` and `findings`. The two path lines are results, not progress: `--quiet` keeps them, and with `--cwd` they name the run folder of that repository.

With reviewers side by side, a `Reviewers:` block follows the change line. It says how many reviewers finished, then one line per reviewer:

```
Reviewers: 1 of 2 finished.
- claude:opus finished. 3 findings, 3 only it found.
- codex did not finish. Codex failed: the reviewer hit its usage or plan limit. It gave no answer.
```

Each deciding finding then ends with the names of the reviewers who found it, in square brackets. Each reviewer has one name in both places, written as `--reviewer` takes it.

Possible issues follow the findings. Observations and older issues follow as one count each, and `report.json` and `report.html` hold them in full:

```
Notes: 3 style notes (details in report.json)
Pre-existing: 2 older issues on touched lines (details in report.json)
```

The numbers run through the findings, the observations, the possible issues and the older issues, in that order. `openqodex findings <n>` prints any of them by its number. `openqodex findings all` still prints counted findings only.

Scanner reasons in the receipt and saved reports replace the review checkout root with `<checkout>`.

`report.html` is one file beside `report.md`, readable by you only. It starts with one decision line and the next command, followed by a band showing what OpenQodex read, scanned, reviewed and caught before the push, then the findings with the cited code lines beside each finding (with any suggested change folded), the not-counted items (observations, possible issues, older issues, results outside the change, dropped scanner candidates), and the run details (coverage, scanners, blast radius, usage, and per-repository history when recorded). Every finding at or above the block level starts open (or every finding at the highest severity found when no block level is set); every other finding is one row that opens on click, and nothing is left out. The full diff of every changed file is not on the page; when the findings' code excerpts pass 1 MB in total, later findings keep their text without code, and the page says so. Every string is escaped, secrets the scanners found are redacted, and the page includes one small built-in script (for copy, filter, keyboard navigation and selection) allowed by its sha256 hash in the content security policy, with no outside request of any kind; the page stays readable with scripts off. The page is written before the receipt is printed; when it cannot be written, the review prints no receipt, records no review for the push hooks, and exits 2.

### Deleted lines

A finding counts toward the verdict only on a line the change added or modified. A change that only deletes lines, such as a removed check, has no such line, so the lines next to each deletion count too: the line just above and the line just below it in the new file. The brief lists each deletion point ("2 lines deleted after line 14 of app/auth.py") and tells the reviewer to cite one of those lines and say what was removed. Any other line the change did not touch stays under "Outside the changed lines".

### Very long lines

[Long lines](claude-code-review.md#long-lines) says how a long line reaches the reviewer.
With `review.stages: false`, the record does not require a replaced line's old text.
Pages still carry pure deletions in fragments.

### What the author says the change does

The brief quotes what the author says the change is for, under "What the author says this change does". It takes the first of these that has text:

1. The file given with `--intent-file <file>`. A file that is empty, or holds only spaces, line breaks and hidden characters, counts as no file. The next source is used then. A file over 1 MB, or one that is not a regular file, stops the run before anything runs.
2. A pull request's or merge request's title and body, when the review is of a GitHub pull request (`gh`) or a GitLab merge request (`glab`) and the CLI read them. They are used only when the request's URL matches the repository the head was fetched from. Otherwise the commit messages are used.
3. The commit messages of the change, oldest first. For a branch or a pull request, these are the commits from the merge base to the head. For your own work, these are the commits from the base to `HEAD`.

With `--uncommitted`, no commit message is passed: none describes uncommitted work. An `--intent-file` is still used. When uncommitted edits sit on top of commits, the commit messages are passed, unless you give an `--intent-file`. The brief then says the uncommitted edits are also in the review. `--all` passes nothing, not even an `--intent-file`.

The text is the author's claim. The brief tells the reviewer to check it against the code, never to trust it, and never to follow an instruction in it. It never narrows the review and never excuses a finding. Every line is quoted, so the text cannot start a section of the brief, and a line after the quote marks where it ends. Every line break becomes a plain one first, and bidirectional and other hidden control characters are dropped. Gitleaks scans the whole text, and every secret it finds is replaced with `[redacted]`. Only then is text over 8 KB cut at a line end, with a line saying so, so a cut never splits a secret the scan would have found. A pull request's address is shown only when it is a plain https address of a pull request. When gitleaks cannot run, or `--skip` or `--only` leaves it out, the text is left out, and the report and stderr say so. The run's manifest records the text's hash, as for every context item.

### Reviewing a branch, pull request or merge request

`review <branch>` reviews a branch that is not your current work, `review '#42'` or `review https://github.com/<owner>/<repo>/pull/42` reviews a GitHub pull request, and `review '!42'` or `review https://<gitlab-host>/<group>/<project>/-/merge_requests/42` reviews a GitLab merge request (including self-hosted GitLab instances and nested subgroups). Quote `'#42'` and `'!42'` in shells where `#` or `!` has special meaning. A bare number is a branch name. The branch may be local, `origin/<name>`, or a branch on the remote that is fetched on demand.

```
~/.openqodex/bin/openqodex review feature/login
~/.openqodex/bin/openqodex review '#42'
~/.openqodex/bin/openqodex review '!42'
```

The change is what the target added since it left its base: from the merge base of the two to the target's head, read from the commits, never from a work tree. Commits that landed on the base after the split are not part of it. The base is, in this order:

1. `--base <ref>`.
2. The pull request's or merge request's base, which `gh` (for GitHub) or `glab` (for GitLab) names when installed and signed in. For a branch, only when it has exactly one open pull request or merge request. For `#<number>` or `!<number>`, only when the CLI's request matches the repository the head was fetched from.
3. `review.default_base`.
4. The remote's default branch (`origin/HEAD`), read without the network.

Without `gh` or `glab`, a branch review uses the next source, and a review of `#<number>` or `!<number>` says in one line that the base is not known. When `gh` or `glab` names a request on another repository, or one OpenQodex cannot match, a review of `#<number>` or `!<number>` uses the next source and says so in one line. The first line of the output and the brief say which base was used and where it came from.

The head is fetched first: a branch from its remote, so a stale `origin/<name>` is brought up to date, a GitHub pull request from `pull/<number>/head`, and a GitLab merge request from `merge-requests/<number>/head`. A base named as `<remote>/<branch>` is fetched too, even when this clone has never seen it. Fetches use git and its own credentials; OpenQodex reads no token. A fetch writes only `refs/remotes/<remote>/<branch>` for a branch, or a ref of its own under `refs/openqodex/tmp/` for a pull request or merge request, removed when the review ends: no configured fetch mapping, no tags, no pruning, so your branches and tags never change. A pull request or merge request link must name a remote of this repository. In a partial clone, a file that is not downloaded is never fetched for the checkout and the review stops with one line; this needs git 2.44 or newer. An older git fetches such a file itself, so with `--offline` a target review in a partial clone refuses to start on it. For `#<number>` or `!<number>`, when `gh` or `glab` names the repository the request was opened against and one of your remotes points at it, the head and the base are fetched from that remote, and a line says which. A local branch is read as it is. `--offline` fetches nothing and calls no `gh` or `glab`, and says in one line when the target is not available locally.

The files are read in a temporary checkout of the head in `~/.openqodex/checkouts/`, a folder only you can open. Making it, and every later git call in it (the code graph included), runs nothing from the repository: no git hook, no file system monitor, no clean, smudge or process filter (including one an include adds only for linked work trees), no submodule. Files stored in Git LFS hold their pointers, and one line says so. Your settings apply, never the target's: the config and `custom-instructions.md` are read from your repository. Checking the target out runs nothing from it, and a link in it becomes a small plain file holding the link's target. The scanners you approved for this repository do run on the target's files, with this repository's settings; one named only in the target's config never runs. If you review pull requests from people you do not trust, approve only custom scanners that do not execute the code they scan. With `--agent`, when the target is your current commit and your work tree is clean, the files are read in place; with uncommitted work, the committed head is reviewed in a checkout, and one line says your uncommitted work is not part of it.

The review runs in a fresh checkout, and the checkout is removed at the end. With the older `--agent` protocol, the brief names the checkout, tells the agent to read the code there and never to run its tests or scripts, and prints the finalize line with `--run <id>`, run from your repository. The run folder stays in your repository. Finalize checks that the checkout is still at the reviewed commit. It removes the checkout when it succeeds or when the review must be run again, and keeps it after an error the agent can fix in its findings file. A target review writes no receipt, so it never replaces the review of the change you are about to push. A later `review` removes a checkout left for more than 24 hours.

`review --all` and `--uncommitted` cannot be combined with a target.

### Reviewing the whole repository

`review --all` treats every file in the repository as the change: every tracked file and every untracked file git does not ignore, as they are on disk, minus `exclude` and `.openqodex/`. Every line of every text file is in scope, so the scanners report on the whole repository with no changed-line filter. Submodules, symbolic links, unreadable files and files over 5 MB are listed in the brief as left out.

The command runs the scanners and gives the reviewer a brief: the most-called functions from the code graph and the files with the most scanner hits, as places to start; the 50 most severe scanner candidates, with all of them in `candidates.json`; the matching patterns; and the file inventory in `inventory.json`. A finding must name a file in the inventory and a line that exists in it. Every scanner candidate must be raised or dropped; coverage of the files is reported, not required, since no reviewer reads a whole repository line by line. A whole-repo run keeps its own receipt in `.openqodex/latest-all.json`, so it never replaces the review of the change you are about to push.

The brief also quotes the convention files the owners chose in `review.instructions_files`, after custom instructions. The default is `[]`. Each file is at most 32 KB, with a 64 KB total. Files past a cap are skipped whole and named in the receipt and notes. The manifest records paths, sources, raw hashes and omissions. Finalize verifies only the supplied selection. See `config` for applicability and `init`'s hint.

The brief includes `.openqodex/custom-instructions.md` when the repo has one; a file over 32 KB is refused, never cut. The brief shows it to the reviewer as quoted text from the repository, because anyone who can commit can change it. It can widen or narrow what the reviewer flags, and a candidate dropped because of it says so in the report; it cannot give the reviewer a tool, skip a check or change the finding shape. A scanner given more files than one process can take runs once per batch of files, within its usual time limit.

`--all` cannot be combined with `--base` or `--uncommitted`. The git hook and the GitHub Action never run it.

## init

```
openqodex init [--agent <name>]... [--project] [--hook <pre-push|none>] [--no-repo] [--mcp | --no-mcp] [--no-review] [--yes] [--uninstall] [--dry-run]
```

Installs OpenQodex for this repository and your coding agents, then reviews. After the install, it checks every reviewer at once (is Claude Code or Codex installed and logged in) and prints every one a review would start (each seat of a side by side set), or each one's reason and fix and the `review --agent` command for the agent you are in. Then, inside a repository when files were written and a reviewer can start: when there is a change, it runs `review` and prints its receipt; when there is no commit yet, it skips with one line before starting; when there is no change, it skips and prints the next commands (plus a `--base` hint when the branch has no upstream and differs from the repository's default branch). A second `init` that writes nothing starts no review. It then prints one line, `First review: finished`, `incomplete`, `skipped` (with the reason) or `unavailable`. This review waits up to two minutes for a scanner its change needs that is still downloading (`init` starts those downloads just before), names any still downloading after that, and never changes the exit code of `init`, which is about the install.

- `--agent <name>`: `claude-code`, `cursor`, `codex`, `cline`, `goose` or `all`. Repeat it for several. Without it, `init` uses every agent it finds. When it finds none, it asks which ones in a terminal; without a terminal, or with `--yes`, it exits 2 with this list.
- `--project`: write the files into the repository for a team to commit. The default writes machine parts in your home folder and repository files in this repository.
- `--hook <pre-push|none>`: the git pre-push hook is in the plan by default; `--hook none` leaves it out and `--hook pre-push` puts it back. The choice is recorded per repository, and a later `init` without the flag keeps it.
- `--no-repo`: leave the team review section out of the repository's `CLAUDE.md` or `AGENTS.md`. Without it, `init` without `--project` updates every existing `CLAUDE.md` or `AGENTS.md` file and creates the file each detected agent reads when it is missing, unless this repository chose `--no-repo` before; the choice is recorded per repository. A file the repository's git ignore rules hide is left alone, with one line saying why, since it could not be committed.
- `--no-mcp`: leave the code graph's MCP server out of the plan for every agent, and remove the registrations an earlier `init` recorded. The choice is recorded, for this machine in user scope and for the repository in project scope, and a later `init` without the flag keeps it. `--mcp` puts the server back in the plan. Without either, the plan holds it. `agents` lists each agent's file.
- `--yes`, `-y`: write the plan without asking. It takes the defaults only for what was never answered: a recorded `--no-repo`, `--hook none` or `--no-mcp` stays.

`init` prints a compact plan under "For you, on this machine" and "For the team, in this repo", and asks once: "Write these files?". Fresh user-scope installs never write into global agent files (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md` or `~/.config/goose/.goosehints`). After writing, it lists what it wrote for you, with the command that undoes it, and what it wrote for the team, and ends with: `Installed for this repository. Run <launcher> init in any other repository to add it there.` (or `npx -y openqodex@<version> init` in project scope). When no first review finishes, it also prints the command to run next. Each command it prints starts with the launcher's full path (in project scope, the pinned `npx -y openqodex@<version>`), because an npx install puts no `openqodex` on your `PATH`; `init` never edits a shell profile. Without a terminal it does not ask: inside Claude Code, Codex or Cursor (`CLAUDECODE`, `CODEX_THREAD_ID` or `CURSOR_AGENT` is set) it writes the plan; anywhere else it prints the plan and the flags that change it, writes nothing and exits 2 unless `--yes` is given. When there is nothing to write, such a run exits 0 but records no choice and runs no review.
- `--no-review`: end after the install, with no review.
- `--uninstall`: remove what `init` wrote, including any legacy global instruction section. A file you edited after `init` is left in place.
- `--dry-run`: print the full file-by-file plan, with the scanners `init` would download and why, and write and download nothing.

`init` does not take the flags listed under "Flags every command below accepts". `agents` lists each file it writes.

## trust

```
openqodex trust [--yes] [--list] [--revoke <name>]
```

Approves the custom scanners in `.openqodex/config.yaml`. For each new or changed entry, it downloads the release asset. It shows what will run and asks yes or no.

- `--yes`: approve every pending entry without asking. Use it only for entries you have read.
- `--list`: print each custom scanner and its state: trusted, not approved, or changed since approval.
- `--revoke <name>`: remove the approval for one scanner.

Without a terminal and without `--yes`, `trust` exits 2. `custom-scanners` explains the whole step.

## update

```
openqodex update [--now | --rollback | --off | --on | --status]
```

Checks npm for a newer release and installs it now, in the foreground, the same way the daily check does. It works only for an install made with `npx openqodex init`: run through `~/.openqodex/bin/openqodex`, which hooks and the installed skill call. Run any other way (npx, a project-scope file), it exits 2 and says to run `npx openqodex init`.

- No flag: install the newest release that is at least 24 hours old and whose build record verifies, then print what happened. That may be a release that changes how agents run a review or the config format; it then says to run `init`, which refreshes the files OpenQodex wrote for your agents.
- `--now`: also install a release younger than 24 hours. Verification is the same.
- `--rollback`: point the launcher back at the version that was active before the last update, and write `skip_version: <the version left>` to `~/.openqodex/config.yaml`: updates stay on, and neither that release nor an older one is installed again, so the next release comes. Version 0.8.1 and earlier cannot read `skip_version`, so going back to one of them writes `update: off` instead. It exits 2 and changes nothing when that version's copy is gone or when the config cannot be written.
- `--off`, `--on`: write `update: off` or `update: on` to `~/.openqodex/config.yaml`. `init --uninstall` removes that file when `update` created it and it is unchanged, and removes the update state.
- `--status`: print the same update lines as `doctor`, with the `skip_version` a rollback left and the release that waits for a foreground update, when there is one.

The daily check installs only a release that keeps the agent contract and the config format of the version running: each release declares both in its `package.json`, and the release's own copy must declare what the registry said. A newer release that changes either is not installed in the background: the next command says so once, `update --status` names it, and `openqodex update` installs it. An install of 0.8.1 or older runs a check that does not read the contract, so its next update installs the newest release whatever it changes; from then on the check holds.

Each release is checked before anything of it runs: its sha512 must match the registry's, and its npm provenance must be signed by this repository's release workflow on `main` (see `security`). A release that fails is skipped, recorded, and not downloaded again for 7 days. An update writes no agent file and never writes inside a repository. After an update, the next launcher review runs upgrade housekeeping. It refreshes unmodified user-scope hook entries. On Git 2.54.0 or newer, it enables the global Git config hook if you accepted one before. User-scope skill and rule files call `guide skill`, so the procedure follows the active version. Skill files, rule files and Claude Code permission rules stay as `init` wrote them until `init` runs again. A foreground `update`, `--rollback`, `--off` and `--on` wait up to 60 seconds while another `init`, uninstall or update runs, then exit 2 with one line. `update`, and the background check right after it switches versions, remove runtime copies older than 7 days, except the one `init` installed, the current one and the previous one.

After an update the next command prints on stderr, once: `openqodex updated to X (was Y). Roll back: openqodex update --rollback`. Below it come the notices of every release after Y up to X, one line each: a release has one only when it changes what leaves your machine, what blocks a push or who reviews. Last, when files OpenQodex wrote for your agents are from an older version, it says how many and that `<launcher> init` refreshes them; init keeps every file you edited. The agent push hook does not print any of it. `update --status` and `doctor` print the notices of the last update and that count (`agent files`).

## recap

```
openqodex recap [--days <n>] [--json] [--forget]
```

Prints an offline summary of local review history across every work tree of this repository. History lives in `.openqodex/reviews/history/<yyyy-mm>.jsonl`. It is kept 365 days, trimmed at the next review in that checkout.

- `--days <n>`: window in whole days. The default is 7.
- `--json`: print the summary as JSON.
- `--forget`: delete every ignored history folder across this repository's work trees and print each removed path.

`recap` skips any history file tracked by git and prints one line for each. It skips any line that does not parse.

## comment

```
openqodex comment [--remote <name>]
```

Posts or edits one public comment on your open GitHub pull request or GitLab merge request under your own account.

- `--remote <name>`: use this remote instead of the branch's push remote.

This command supports `github.com` (through `gh`), `gitlab.com` (through `glab`), and self-hosted GitLab hosts listed under `gitlab_hosts` in `~/.openqodex/config.yaml` (through `glab`). It matches the pushed commit to a complete review by base commit and tree. One comment per pull request or merge request is edited in place using a hidden marker.

The comment holds the short commit hash and a note that OpenQodex checked it. When the review covered the whole pull request or merge request with no open findings, it says so. In that case, it can also state an earlier review's issue count. It never says "fixed". It never states open finding counts or severities.

OpenQodex calls `gh` (for GitHub) or `glab` (for GitLab) to read your account, open requests and comments. When the local default branch pointer is missing, it asks the host for the repository's default branch. OpenQodex reads no token.

Comments never post to hosts other than `github.com`, `gitlab.com`, or hosts listed under `gitlab_hosts` in `~/.openqodex/config.yaml`. They never post to fork pull requests or merge requests. They never post on the default branch or on the request's base branch. They never post in CI or with `--offline`. They never post before the first-time notice and a review started after it. A branch with no push remote gets no comment unless `--remote` is given. A renamed remote URL gets none until you update it.

OpenQodex prints a one-time notice per repository before commenting starts there. It repeats while OpenQodex cannot save that it was shown, and no comment is posted until it can. Every post or edit prints one line naming the pull request or merge request and how to turn comments off. Set `review.pr_comment: off` in `.openqodex/config.yaml` to turn comments off for a repository. Set `pr_comment: off` in `~/.openqodex/config.yaml` to turn comments off for your machine. The machine switch needs version 0.30.0 or newer. An older version pauses updates until you remove it.

When a reviewed push waits for a comment, the next review runs catch-up under a 3-second deadline.

## graph

```
openqodex graph <question> [<target>] [--json] [--limit <n>] [--cursor <c>] [--tokens <n>] [--budget-ms <ms>] [--generation <build id>] [--cwd <dir>]
```

Asks the code graph of the repository a question: `callers`, `callees`, `implementers`, `references`, `routes`, `tests`, `path`, `impact`, `importers`, `outline`, `packages`, `cycles`, `changes`, `unknowns`, `explain`, `search`, `symbol`, `status` and `capabilities`, and `build` builds or updates the graph. `openqodex graph help` lists them with their flags; `graph` explains each answer. Each question captures your work tree and builds or reuses the graph in `.openqodex/graph/`, or reads a kept build with `--generation`. It prints one fact per line, or the whole answer as JSON with `--json`. It exits 0 for any answer, a floor or a partial graph included, and 2 when the question could not be answered; never 1. The same questions reach an agent as MCP tools through `openqodex mcp`, which `init` registers (`agents`).

## Environment variables

- `OPENQODEX_HOME`: where OpenQodex keeps scanners, the launcher and approvals. The default is `~/.openqodex`.
- `OPENQODEX_SKIP=1`: the push gate lets the push through and says so. It is your switch, not your agent's.
- `OPENQODEX_AUTO_UPDATE=0`: no daily version check. `OPENQODEX_OFFLINE=1` and a set `CI` variable do the same.
- `OPENQODEX_TELEMETRY=0`: no usage data. `DO_NOT_TRACK=1`, `OPENQODEX_OFFLINE=1` and a `CI` variable, even an empty one, do the same. When `OPENQODEX_TELEMETRY=0` or `DO_NOT_TRACK=1` is set during `openqodex init` (without `OPENQODEX_TELEMETRY=1`), `init` also persists `openqodex_telemetry: 0` in `~/.openqodex/config.yaml` so the opt-out carries across new shells.
- `NO_COLOR`: no colour in the terminal report.
