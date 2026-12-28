# Code review in Claude Code

OpenQodex gives you code review in Claude Code before you push. You ask for a review in Claude Code, or run one command in your terminal, and OpenQodex prints one report. It runs on your own Claude Code login, with no other key, account or server.

## What you get

OpenQodex is open source AI code review.
`openqodex review` checks commits not yet pushed and uncommitted work.
It runs scanners that fit the changed files.
A scanner checks code without a model, such as gitleaks or semgrep.
Only scanner findings on changed lines remain.
OpenQodex starts a separate Claude Code reviewer on your own login.
The reviewer reads a frozen copy of the change.
A brief is the starting text OpenQodex sends each reviewer session.
One finder process reads each [unit](#rows-parts-and-units) of the change, with the code around it.
A unit is a few small files, one part of a big file, or one structural summary.
A fresh verifier process checks every candidate the finders raise.
Only confirmed defects become findings.
So does a confirmed break of a written rule in a chosen convention file, with the rule cited.
For each finder problem it confirms, the verifier also says what happens when you ignore it.
When nothing breaks, the report leaves the problem out, such as a stale TODO or an unused variable.
This never hides a scanner's finding, a security problem, or a `critical` or `major` problem.
It also never hides a broken written rule, or behaviour your code or docs declare as intended.
A scanner's style, naming, wording and test items appear as observations.
A changed doc line that the code contradicts is a finding when following it gives a wrong result.
When a session finds one mistake at several places, the report shows it once and names every place.
Observations do not affect the verdict.
Neither does a defect the code already had before the change, which is listed apart.
Every scanner finding is checked too.
Scripts check each answer before OpenQodex prints the report.

## Large changes

No limit on file size, file count, line length or diff size decides what is reviewed.
Time and budget bound the review.
This section defines the words the other pages use for large changes.
The legacy single pass (`review.stages: false`) has no parts, structural summaries or coverage labels.
Its limits are under [`review.stages`](config.md#every-key).

### Rows, parts and units

A row is one rendered line of the diff, as a brief or delivery page shows it.
A changed range is a run of added or modified lines, or one deletion.
OpenQodex cuts a large changed range into measured parts.
Each part holds at most 4,000 rendered rows (`DELIVER_LINES`).
Each part holds at most 120 KB of rendered diff (`MAX_UNIT_DIFF_BYTES`).
A part of a source file holds at most 14 KB.
KB means 1,024 bytes here.
Headers count towards both limits.
A finder or verifier brief also shows up to three unchanged lines on each side of a changed range.
Those lines are for reading: they count towards neither limit, and they never count as reviewed.
A unit is the work one finder session receives.
A unit holds a few small files of one kind, one part or one structural summary.
Small source files share a unit up to 12 KB of diff, four files and 16 changed ranges. Tests, docs and build files share units of their own kind, until their diff reaches 30 KB. Units grow past this when a change needs more sessions than its time holds.
Each finder brief holds at most 256 KB (`MAX_BRIEF_BYTES`), its instructions included.
A range stays unread when its brief cannot fit that bound even alone.
The record names each such range.
The removed lines of a replacement go to one part, and the other parts point to it.
A deleted binary file is one changed range with no lines, because the deletion is the change.

### Delivery pages

A delivery page is a message that carries changed lines a session has not yet seen.
A finder or single-pass session gets one with each correction round, at most two.
Verifier sessions get none.
A delivery page holds at most 4,000 rows and 512 KB, context included.
A range too long for one page continues on the next page.

### Long lines

A line of 2,000 bytes or fewer travels whole.
A line over 2,000 bytes travels as fragments of at most 2,000 bytes each.
A fragment never splits a UTF-8 character, so some fragments are shorter.
Each fragment is labelled with its file, line number and bytes, such as `app.min.js: line 7, bytes 2,001 to 4,000 of 50,000,000`.
A removed line is labelled with its old path and old line number, such as `app.min.js: old line 7, bytes 1 to 2,000 of 6,000`.
A brief carries a long line whole when the line fits its part.
A line bigger than one part is cut into smaller parts until each fits a brief.
When the brief's fixed text alone exceeds its bound, the line stays unread and the record names it.
No line is too long to review; only time and budget bound it.
A line counts as given only when every fragment reached a reviewer.
A long line's fragments may continue on the next delivery page.
A reviewer's own read of a cut line credits only the bytes the read returned.
A read with no recorded byte ranges credits none of a line over 2,000 bytes.
A file that is not UTF-8 text is reviewed by bytes, and a read credits none of its long lines.
A byte that is not valid UTF-8 shows as the replacement character.
Missing bytes are listed beneath their changed range.
The receipt counts ranges, not gaps.

### Big patches

OpenQodex keeps up to 5 MB of a change's patch text in memory.
From that point on, file patches stream to temporary files.
The CLI writes them under `tmp/<change id>/diff/` in the OpenQodex home, `~/.openqodex` by default.
Only your user can read them.
They are removed when the review ends, whether it passed or failed.
Ctrl-C or a stop signal removes them too.
Nothing removes the files left behind by a process killed outright, such as with `kill -9`.
A patch over 5 MB is read from disk in bounded pages, never whole.
Removed lines come from the same patch, so they stay reviewable.

### Structural summaries

A structural summary is text that code builds from a parsed file and sends instead of its source lines.
Its machine label in `report.json` is `digest`.
OpenQodex builds one for a JSON file with a changed range bigger than one part.
The file must parse as JSON, and its file name does not matter.
It also builds one for a dependency store whose changed files together exceed one part.
A dependency store is a folder of downloaded packages.
A path is in a store when it lies inside a folder named `node_modules`, `.pnpm-store`, `.pnpm` or `site-packages`.
Three stores count only as a two-folder pair: `.yarn/cache`, `.cargo/registry` and `.m2/repository`.
So `.yarn` or `.cargo` alone is not a store.
`vendor` is not a store.
Every other file is cut into parts.

A JSON summary gives the top-level shape, its first 50 keys and its depth.
It lists each changed value under 200 characters in full, with its path and line.
Longer values are grouped by path, with the first 120 characters of each.
Records are matched by content first, then by position.
It counts added, removed and changed records for each group of records.
It lists record shapes, and shows each record of an unusual shape up to 2,048 bytes.
It also lists type changes and numeric outliers.
Group descriptions stop at 50 of each kind, and every changed value is still listed.
For a modified JSON file, OpenQodex rebuilds the old side from the retained diff up to 5 MB.
When the old side exceeds 5 MB or does not parse, OpenQodex cuts the file into parts instead.

A store summary gives the store folder, file counts by status, total lines and bytes, and content kinds.
It lists the first 50 manifests and the first 50 files marked generated or minified.
A manifest names a package and its version, from `package.json`, `PKG-INFO`, `METADATA`, `Cargo.toml` or a `.pom` file.
It lists the ten largest files.
Each file entry gives its changed ranges.
A text file under 30 lines appears in full.

A long summary continues on further pages, and each page goes to its own unit.
A JSON page never splits an entry or an unusual record.
A store's file list continues across pages, and each page repeats the store summary.
Each summary page credits only its own changed ranges.
A store file whose text cannot be read is not credited as reviewed unless it was deleted or the reviewer opens it.
When a JSON summary cannot be split into pages that fit, the file is cut into parts instead.
A summary page whose brief still exceeds the 256 KB brief bound stays unread.
The record names each changed range on that page.

A named omission says which lines a summary grouped or shortened, and why.
Named omissions appear in the reviewer's brief and in the saved summary file.
The reviewer can read any range of the source with its tools.
A verifier gets the summary entries its candidates cite, and two source lines either side of each cited line.
Evidence must still quote real source text.

### Verifier briefs

A verifier session gets six candidates at a time, from any changed file, and a few more when they sit on the same lines.
Its brief holds the parts with candidate lines first, then cited removed lines, then the nearest other parts.
The same 256 KB brief bound applies.
Each part left out gets one heading, such as `(part 3, lines 801 to 1200, not shown; read with your tools)`.
Left-out whole ranges share one line, which ends with `and N more` when it is long.
A batch whose candidate parts cannot fit together is split in two.
A candidate whose own part cannot fit alone is recorded as not verified.

## Install

Run this in your own terminal:

```
npx openqodex init
```

Or ask Claude Code to run `npx -y openqodex@<version> init --yes --agent claude-code` (the README gives the current version): the same install, with no question.

`init` finds Claude Code, Cursor, Codex CLI, Cline and Goose on your machine. It prints a compact plan and asks once. In the default user scope, it writes these for Claude Code:

- the skill, in `~/.claude/skills/openqodex/SKILL.md`.
- the push gate hook, merged into `~/.claude/settings.json`.
- permission rules in `~/.claude/settings.json`, so Claude Code runs `review` and `review --all` without asking you.
- a short review section in the repository's `CLAUDE.md` (fresh installs write nothing into `~/.claude/CLAUDE.md`).

`agents` lists every file, the project scope and the uninstall.

Other ways to install:

- The Claude Code plugin. The openqodex/openqodex repository holds a plugin marketplace with an `openqodex` plugin. The plugin carries the skill and the push gate hook. Its hook calls `npx -y openqodex@<version>`.
- The skill alone: `npx skills add openqodex/openqodex -g`. This writes the skill but no hook, launcher or scanner download.

OpenQodex needs Node 22 or newer and git. It runs on macOS and Linux. On Windows, use WSL.

## Run a review

Say to Claude Code:

```
review my change with openqodex
```

The skill tells Claude Code to run one command, `openqodex review`, wait for it, and show you the receipt it prints: the verdict, the deciding findings, counts for any remaining items, and the absolute path of `report.html`. Then Claude Code asks "Fix all, or tell me which?" and fixes only the findings you name. Claude Code does not review the change itself and starts no subagent. In your own terminal, run `~/.openqodex/bin/openqodex review`, the full path `init` prints.

A review uses your own Claude Code plan. It can take minutes. On the 2026-10-09 benchmark run, a review of a small change took about two minutes with Claude Code. `review` prints a line every 15 seconds while the reviewer works. `~/.openqodex/bin/openqodex review --all` reviews the whole repository instead of one change.

## What the reviewer can and cannot do

The reviewer is a fresh Claude Code process (`claude -p`) with no memory of your session. The reviewer:

- reads a frozen copy of the change in `~/.openqodex/checkouts/`, never your folder. Secrets the scanners found are redacted in every file of that copy first. Every file remains readable regardless of size.
- has the read, search and list tools, plus Claude Code's WebSearch and WebFetch. It has no shell, no edits, no MCP server and no subagent.
- edits nothing and runs none of the repository's code.
- loads none of your Claude Code settings, hooks, plugins, memory or `CLAUDE.md` files as agent instructions. Repository files chosen in `review.instructions_files` are quoted as convention data in the brief. See [Convention files](config.md#convention-files).
- gets only the environment variables Claude Code needs to run and find its login. Other tokens in your shell, such as `GITHUB_TOKEN` or `NPM_TOKEN`, never reach it.

Every reviewer brief explains the frozen copy and says that `[redacted]` is a real value hidden by OpenQodex, never a placeholder or a missing value. To allowlist a known public value, add an `[allowlist]` section to the repository's root `.gitleaks.toml`: `paths` holds path regular expressions and `regexes` holds patterns matching values. Keep the default rules with `[extend]` and `useDefault = true`. The allowlist removes both the matching gitleaks candidates and their redaction, so the reviewer sees those values. See the [gitleaks example](scanners.md#gitleaks).

The verifier refutes placeholder claims where the copy reads `[redacted]`. It cannot yet distinguish a mask from the literal `"[redacted]"` committed by the repository. That literal gets no finding about being a placeholder until the redaction provenance follow-up records which file and line OpenQodex masked.

Claude Code's own permission rules refuse a read outside the frozen copy. OpenQodex also checks every tool call the reviewer makes. A refused attempt outside the copy, or on a tool the reviewer was not given, is listed on the receipt and does not fail the review. A read outside the copy or a successful call to a tool it was not given makes the review incomplete. A call with no result recorded still counts as a read. The report lists the files the reviewer read.

Web search is on by default. A reviewer that reads private code and untrusted text from the change, and can open web addresses, can be talked into putting that code into a web address. Set this in the project's `.openqodex/config.yaml` to remove the web tools:

```yaml
review:
  reviewer_web: off
```

Claude Code sends the brief and files it reads to the model your Claude Code login uses.
OpenQodex and the built-in scanners send no code anywhere.
`security` lists every network call.

With no `review.reviewers` in the project's config file, a review you run from Claude Code uses Claude Code, even when Codex is installed and logged in too. A list there wins over that: its first entry that can start reviews, whichever agent you run it from, with a fallback when one hits a limit (`config`). `--reviewer codex` picks Codex for one run.

## The push gate

`init` adds one `PreToolUse` hook to Claude Code. It matches the `Bash` tool and runs only for `git push` commands. For a plain `git push` (also after one leading `cd <folder> &&`, with the folder as a full path or one starting with `./` or `../`, judged in that folder, and with its output trimmed, as in `2>&1 | tail -5`) the hook looks for the record `review` wrote for the commits your current branch adds to the remote. Uncommitted work does not count. With no remote or base branch to compare with, it looks for a review of your current work instead. For any other push command it says it cannot tell. The git pre-push hook below gets every branch a push sends from git. It never scans, never starts a review, and never approves a push for you.

By default the gate only warns:

- A complete review of this change that passed: the gate says nothing.
- No review of this change: one line asking you to run `openqodex review`.
- An incomplete review of this change: one line saying so. It never blocks.

The gate blocks only when `.openqodex/config.yaml` sets `review.block_on_severity`. Then it denies a push with no review of the change, so Claude Code runs the review and tries again. It also denies a push whose review is blocked, with the counts and the absolute path of `report.html`, and tells Claude Code to ask you which findings to fix. `config` explains how to block pushes at a severity.

`OPENQODEX_SKIP=1` in the environment lets the push through and says so. It is your switch, not your agent's.

Inside a repository, `init` also adds a git pre-push hook, so every push from the repository is checked for a review, from an agent or by hand. `--hook none` leaves it out.

## Review a pull request or a branch

To review a pull request or a branch that is not your current work:

```
~/.openqodex/bin/openqodex review '#42'
~/.openqodex/bin/openqodex review <branch>
```

After an `npx` install, run commands through the launcher, `~/.openqodex/bin/openqodex`. A global install puts the bare `openqodex` on your `PATH`.

OpenQodex fetches the pull request or the branch, checks it out in a temporary folder and reviews what it added since it left its base. Your working folder is not touched. When `gh` is installed, OpenQodex asks it for the pull request's base. A review of a branch or a pull request names its target, so Claude Code asks you before each one.

## The same review in a GitHub Action

The OpenQodex GitHub Action runs the review on a pull request when the workflow gives it your Anthropic API key. It runs the full `openqodex review`: the scanners and a separate Claude Code reviewer, with script checks of its answer. The job summary shows the report, and the findings go to GitHub code scanning. The reviewer's web tools are off there.

Add the key as a repository secret named `ANTHROPIC_API_KEY`, and set it on the OpenQodex step only. Each review spends your repository's own API credit at Anthropic's prices. Without a key, and with no other reviewer that can run in the job, the Action runs the scanners only (`openqodex scan`), which is not a review. `github-action` gives the workflow and every input.

## What it does not do yet

- The reviewer needs Claude Code or Codex, installed and logged in, or a keyed provider set up on your machine. Without one, `review` prints "Full review unavailable", says what is missing, saves the unchecked scanner findings to a file it names, and names the command with which the agent you are in reviews the change itself (`review --agent`).
- A review on your own key goes through a keyed provider you set up on your machine (`config` docs, Keyed providers).

## Where the report goes

Claude Code shows you the receipt OpenQodex printed: the verdict (`passed` or `blocked`), the deciding findings with why each matters, any possible issues with their open questions, one-line counts for any lower-severity findings or other not-counted items, and the absolute paths of `report.html` and `report.md`.

Open `report.html` in a browser to read the review. It shows the decision line, what OpenQodex read, scanned, reviewed and caught, each finding with its cited code lines, the problem, why it matters, the fix and its source, and the coverage, scanners and blast radius below. The page uses one small built-in script, makes no outside request, and stays readable with scripts off. Then tell Claude Code which findings to fix, by number, or say "fix all".

Coverage lists every changed file and how each of its ranges reached the reviewer.
Each range has one coverage label:

- `brief`: the lines reached a finder in its starting brief.
- `page`: the lines arrived on a [delivery page](#delivery-pages).
- `read`: the reviewer's successful tool reads covered the range.
- `structural summary`: a [structural summary](#structural-summaries) covered the range.
- `not examined`: nothing covered the range.

When two of these cover one range, the brief, summary or page is credited before tool reads.
Each interval is listed once.
`brief`, `page` and `read` are full coverage, and there is nothing to do.
`structural summary` means a parser read the range, and the reviewer saw its shape, values and counts.
The summary names what it left out.
When an exact value matters, the reviewer can read the file with its tools.
You can open the saved summary file, described below.

Every unexamined range has its own entry in the report.
The receipt prints no coverage labels.
When the change has changed ranges, it counts them on one line:

- `Examined: all N changed ranges.` when no range is left unexamined;
- `Not examined: N of M changed ranges, in K files.` when an incomplete review left ranges unexamined;
- `Examined: N of M changed ranges.` when a complete review left ranges unexamined.

When scanners ran, an `Examined` line ends with their count, such as `Examined: all 18 changed ranges. 15 scanners ran.`
`report.md` prints `Changed ranges: N of M examined.` under "What was reviewed".
When the review recorded coverage labels, its "Changed ranges by file" list gives each range with its label, such as `app/server.py: 5-6 read, 8 read`.
`report.html` shows the same list.
A one-step review records no coverage labels, so its reports have no such list.

The same review is in `.openqodex/reviews/<time>-<id>/` in your repository, as `report.html`, `report.md`, `report.json` and `report.sarif`.
A staged review also saves `units.json`: every changed range, its measured parts and their units.
A review with structural summaries also saves `digests/<unit id>.md` for each summary page.
Each such file holds the summary, its processed ranges and its named omissions, with secrets redacted.
These files are for you to read, and they credit no coverage.
`.openqodex/.gitignore` keeps the reports out of git.
Changed-line coverage is stored as intervals, without a line-count ceiling.

### What complete means

A review is complete when its record lists nothing as missing.
The record lists as missing:

- a changed range the reviewer was never shown;
- no reviewer process started;
- a failure, such as a timeout, or a unit no finder examined;
- the snapshot changed while the reviewer read it;
- a scanner candidate with no disposition;
- an answer still failing its checks after the correction rounds;
- finder candidates the verifiers did not verify;
- a budget refusal, or no model call made, for a model reviewer;
- a read outside the snapshot, or outside the review's scopes;
- a successful call to a tool the reviewer was not given.

`review --all` reports range coverage but never requires it.
Complete does not mean nothing was missed.
An incomplete review prints "Review incomplete" and exits 2.

## Next

- `agents`: every file `init` writes for each coding agent.
- `config`: block pushes at a severity, exclude paths, switch scanners off.
- `security`: what runs, what is sent where, and where files go.
