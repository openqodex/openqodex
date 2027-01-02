# Configuration

OpenQodex uses two configuration files: the project config and the machine config.

| Name | Path | What it holds |
|---|---|---|
| project config | `.openqodex/config.yaml` | Team rules for one repository: reviewers, severity threshold, exclusions, disabled rules and custom scanners. |
| machine config | `~/.openqodex/config.yaml` | Personal settings for this machine: update switch, pull request comment switch, keyed providers and telemetry switch. |

Neither file overrides the other. Run `openqodex config` to print both files with each value's source.

## Project config, .openqodex/config.yaml

OpenQodex reads the project config at `.openqodex/config.yaml` in the repository. Every key is optional. With no file, the defaults apply, and OpenQodex warns without blocking. This file also opts a repository in: the push checks inside Claude Code and Codex act only when it (or `.openqodex.yaml`) exists.

- `.openqodex.yaml` at the root, the 0.1.0 location, is still read when `.openqodex/config.yaml` does not exist. With both, OpenQodex reads `.openqodex/config.yaml` only and warns.
- `--config <path>` reads another file instead of either.

An unknown key prints a warning and is ignored. A name in `scanners.disable` that this version does not know is ignored too, with a warning that names the scanner it is near, since a newer version may know it. Any other value of the wrong type or outside its list, an unknown `block_on_severity` included, stops the run with exit 2 and names the key.

`init`, and the first review in a repository, write `.openqodex/config.yaml` with `version: 1` set and every other key as a comment that shows its default. The default lives in OpenQodex, so a release that changes one reaches every repository that never set the key. To set a key, remove the `# ` at the start of its line and of the lines of the blocks above it. A file `init` wrote up to 0.8.1 holds every default as a set value. OpenQodex never rewrites it, and when a later release changes a default it still holds, it says so in a warning.

## Every key

<!-- config-keys:start -->
| Key | Default | What it does |
| --- | --- | --- |
| `version` | `1` | The file format version. 1 is the only one. |
| `min_version` | `null` | The oldest openqodex that may read this file, such as 0.9.0; an older one stops with exit 2 and names the version it needs. |
| `review.severity_threshold` | `minor` | Findings below this severity stay out of the report; one at or above block_on_severity is always shown. |
| `review.block_on_severity` | `null` | Exit 1 and deny the push when a finding on a changed line is at or above this severity; null never blocks. |
| `review.paths.exclude` | `[]` | Globs of files left out of the change. |
| `review.disabled_rules` | `[]` | Globs on a finding's citation, such as gitleaks:generic-api-key or lens:react-*. |
| `review.default_base` | `null` | The branch or ref to diff against when the branch has no upstream; null uses the remote's default branch. |
| `review.include_fixtures` | `false` | Keep scanner findings in test fixtures, mocks and snapshots. |
| `review.instructions_files` | `[]` | Repo-relative convention paths or globs the owners chose for the reviewer. Empty reads none. |
| `review.stages` | `true` | Staged review, the default, splits the change into units. A unit holds a few small files of one kind, one measured part or one [structural summary](claude-code-review.md#structural-summaries). One fresh finder session reads each unit. Fresh verifiers then check the candidates, six at a time. `false` selects the legacy single pass, without parts, structural summaries or coverage labels. The single pass brief carries at most 200 KB of diff text. Only the single pass has that cap. Its delivery pages hold at most 4,000 rows and 512 KB, as in the staged review. Both routes cut a line over 2,000 bytes into fragments. The single pass does not require a replaced line's old text; its pages still carry pure deletions in fragments. `--agent` and `--all` always run one pass. |
| `review.deep` | `false` | Run a second, selective finder pass on each unit that holds code. It adds time and token usage. It applies only when the review runs staged. A one-step review, `--all` and `--agent` ignore it. |
| `review.reviewers` | `[]` | The reviewers to try, top to bottom, each a `tool` (claude, codex or antigravity) with an optional `model` and `effort`, or a keyed `provider` with a `model`. A provider reviews only when the developer set it up in their own ~/.openqodex/config.yaml; this file never holds its address or key. One that cannot start here is passed over with its reason; one whose model hits a limit or cannot serve stops the review, which starts again on the next entry. Empty: the agent you run the review from, then Claude Code, then Codex. `openqodex guide config` lists the values each tool takes. |
| `review.side_by_side` | `[]` | Two or three reviewers that each review the whole change at the same time, on their own. Each entry takes the shape of a `review.reviewers` entry. Any reviewer's finding counts, and the report names who found each one. `review.reviewers` then names who takes a seat whose reviewer cannot review. Empty: one reviewer. |
| `review.reviewer_web` | `on` | `off` removes the reviewer's web tools: Claude Code's WebSearch and WebFetch, Codex's cached web search. `--reviewer-web` wins for one run. |
| `review.pr_comment` | `on` | `off` stops OpenQodex from commenting on any pull request in this repository. |
| `scanners.disable` | `[]` | Built-in scanners to switch off, by name. |
| `scanners.custom` | `[]` | Open source scanners to add by GitHub link; each runs only after openqodex trust. |
| `graph.enabled` | `true` | Show the callers and importers of the changed code in the brief. |
| `graph.budget_ms` | `10000` | Time the code graph may take, in milliseconds. |
| `graph.max_files` | `4000` | New parses per build: files past this count wait for a later build. Facts already cached are not counted. |
| `graph.max_file_bytes` | `524288` | Files larger than this, in bytes, are left out of the code graph. |
| `graph.max_cache_mb` | `512` | The size bound of .openqodex/graph/, in MB; the oldest builds and facts no kept build names are removed first. |
| `graph.max_heap_mb` | `1536` | Heap bound for the code graph, in MB. Past it, every stage stops and returns a partial graph. |
| `openqodex_telemetry` | `1` | 0 stops the anonymous usage data for this repository: nothing is sent. `openqodex guide telemetry` lists what is sent. |
<!-- config-keys:end -->

`openqodex_telemetry` is not in the config file `init` writes; add the line yourself. `telemetry` lists the other ways to turn usage data off.

## A full example

```yaml
version: 1
review:
  severity_threshold: minor
  block_on_severity: critical
  paths:
    exclude: ["vendor/**", "**/*.min.js", "*.min.js"]
  disabled_rules: ["gitleaks:generic-api-key", "lens:react-*"]
  default_base: develop
  include_fixtures: false
scanners:
  disable: [brakeman]
  custom:
    - source: https://github.com/Bearer/bearer
      run: bearer scan {target} --format sarif --output {report} --quiet --disable-version-check
      target: repo
graph:
  enabled: true
```

## Convention files

`review.instructions_files` defaults to `[]`. Only the files the owners list are supplied to the reviewer. There is no automatic discovery during a review.

```yaml
review:
  instructions_files: ["CONTRIBUTING.md", "docs/style.md"]
```

Paths are relative to the repository. Globs use `*`, `**` and `?`. They match tracked regular files in lexical order within each entry. Untracked and ignored files need an explicit path. A source list over 4 MB or 50,000 paths is refused as a whole and noted. Files follow the configured order, with duplicates supplied once. A file is at most 32 KB, and the chosen files together are at most 64 KB. A missing path, link, folder, path outside the repository or file past either cap is skipped whole. The receipt and report notes name every omission. A glob with no match is silent.

`init` prints a one-line hint when convention candidates exist and selects nothing on its own. A review with an empty list also prints a hint when candidates exist. Files holding only shipped OpenQodex sections or an unchanged shipped rule file do not count as candidates. An agent must ask the developer before adding paths to `review.instructions_files`.

The brief quotes the chosen files after `.openqodex/custom-instructions.md`. Only conventions that apply to the changed code count. Stated scopes and exceptions apply. Custom instructions win on conflict; a later file never silently overrides an earlier one.

A written rule is a statement the code can be checked against, such as "every tenant-scoped query goes through the permission gate". A change that breaks one is a finding, not an observation. The finding keeps the category of the problem, such as security or bug, and cites the rule: the file, the heading it sits under, and the rule's exact words. The report prints it as `Rule: AGENTS.md > Data access: "<the rule>"`, and `report.json` keeps it under `rule` with the commit or work tree the file was read from. Before confirming, the verifier checks any exception the file states, such as "except in tests". A citation whose quoted words or heading are not in the file it cites is dropped from its finding, and a note on the finding says why. The finding stays. A quote of fewer than three words never counts as a citation. The heading is matched in any case, with or without a trailing colon, and may be the rule id that starts it, such as `R-7` for `## R-7: No raw SQL`. Curly quotes, emphasis and backticks do not have to match. A convention that is a wish or a matter of taste, such as style, naming, doc wording or test coverage, does not count as a written rule. A staged review leaves such an item out, unless a scanner raised it or your custom instructions ask for it. A one-step review may list it as an observation.

Exact shipped OpenQodex team and instruction sections, current and previous, are removed from the quoted copy, with a note. An unchanged shipped Cursor or Cline rule file is omitted whole, with a note when chosen. Edited files and edited text between those markers stay. A changed launcher command also makes a shipped rule file an owner-edited file. The manifest binds to each supplied file's original bytes and source. Finalize checks only that selection, so changing a skipped file does not invalidate the review.

Local reviews read the developer's own work tree. The Action reads from the commit used for config. The library reads from the merge base inside the review's scopes. Code exclusions do not exclude chosen settings files. Conventions added to the base branch after divergence are not seen by the library. Supplied files and omissions appear in report notes, including the HTML and Markdown reports.

## Keys from the hosted review

The keys mirror the `.qodex.yaml` file of the hosted Qodex review where the meaning is the same, so one file can serve both.

- `pr_review` is read as `review`, with a warning. A file with both is refused.
- These keys are used by the hosted review only. Each prints a warning naming it and is ignored: `review.enabled`, `review.block_pr_merge`, `review.allow_approve`, `review.authors`, `review.base_branches`, `review.style_placement_threshold` and the whole `probes` block. `review.base_branches` there picks which pull requests are reviewed; `review.default_base` is the local key for the branch a change is compared with.

## Changes between versions

Each rename, removal and default change of a key, and the move of the file, is one row below. OpenQodex reads an old name or place with a warning. `openqodex config migrate` prints the rewrite these rows ask for and writes nothing; `openqodex config migrate --write` writes it and keeps every comment. Nothing rewrites the file unasked, and a rewrite that would change what the config does is refused.

<!-- config-changes:start -->
| Change | Since | What happens |
| --- | --- | --- |
| `.openqodex.yaml` moved to `.openqodex/config.yaml` | 0.2.0 | The old file is still read while the new one is absent. `config migrate` moves it. |
| `pr_review` renamed to `review` | 0.1.0 | It is the hosted name of the review block. Read as `review`, with a warning; a file with both is refused. `config migrate` renames it. |
| `review.enabled` of the hosted review | | Ignored, with a warning. `config migrate` keeps it, so one file can serve both. |
| `review.block_pr_merge` of the hosted review | | Ignored, with a warning. `config migrate` keeps it, so one file can serve both. |
| `review.allow_approve` of the hosted review | | Ignored, with a warning. `config migrate` keeps it, so one file can serve both. |
| `review.authors` of the hosted review | | Ignored, with a warning. `config migrate` keeps it, so one file can serve both. |
| `review.base_branches` of the hosted review | | Ignored, with a warning. `config migrate` keeps it, so one file can serve both. |
| `review.style_placement_threshold` of the hosted review | | Ignored, with a warning. `config migrate` keeps it, so one file can serve both. |
| `probes` of the hosted review | | Ignored, with a warning. `config migrate` keeps it, so one file can serve both. |
| `review.severity_threshold` default `info` to `minor` | 0.2.0 | A file an earlier `init` wrote with every default set that still holds `info` gets a warning. A file at the old place that leaves it unset gets one too. |
<!-- config-changes:end -->

## Severity

OpenQodex uses one scale: `critical`, `major`, `minor`, `nitpick`, `info`. Scanner severities map onto it:

- critical to `critical`
- high to `major`
- medium to `minor`
- low to `nitpick`
- info to `info`

## version

`1`, the only version. Optional.

## min_version

A version such as `0.9.0`. Optional. An older OpenQodex stops with exit 2 and one line that names the version this repository needs and says to run `openqodex update`. Set it when the config uses something only a newer version reads. Versions 0.8.1 and earlier do not know the key: they warn that it is unknown and go on.

## review.severity_threshold

One of `critical`, `major`, `minor`, `nitpick`, `info`. The default is `minor`, the same as the hosted review.

A finding below this severity is left out of the report's findings and counted in `below_threshold` instead. Set `info` to see everything. A finding at or above `block_on_severity` is always shown, whatever this is set to. Scanner results the agent did not review are never hidden by it.

## review.block_on_severity

One of `critical`, `major`, `minor`, `nitpick`, `info`. The default is unset.

- Unset: OpenQodex warns and never blocks. No command exits 1. The push gate never denies a push.
- Set: the verdict is `blocked` when a finding on a changed line is at or above this severity. `scan` and `review` exit 1. The push gate denies a push unless a finished review of the current change passed. One exception: a review of the current change that did not finish, made under the current reviewer settings, never blocks the push. The hook prints one line saying the review is incomplete.

Findings outside the changed lines never count toward the verdict.

## review.paths.exclude

A list of globs. The default is an empty list. A matching file is left out of the change. The brief does not show it, and no finding in it is kept. Scanners do not receive it as a changed file. A scanner that reads a whole project, such as brakeman or golangci-lint, may still read it.

A big file needs no exclusion.
The default staged review cuts a large changed range into measured parts.
Each part holds at most 4,000 rendered rows and 120 KB of rendered diff, and a part of a source file at most 14 KB.
A big JSON file or dependency store can get a [structural summary](claude-code-review.md#structural-summaries) instead.
A structural summary is text that code builds from the parsed file.
Smaller JSON changes are shown as rows.
Use exclusions only when you want a file left out of the review.

A renamed file has two paths, and each is matched on its own. A file renamed out of an excluded path is reviewed as a new file, with none of the excluded file's removed lines. A file renamed into an excluded path is reviewed as a deleted file.

Globs match the path from the repository root, with forward slashes:

- `*` matches any characters except `/`.
- `**` matches any characters, `/` included.
- `?` matches one character except `/`.

There is no negation and no character class.

A glob may be at most 1,024 characters, here, in `review.disabled_rules` and in a custom scanner's `paths`. A longer one could not be matched in bounded time, so OpenQodex refuses the file and names the key; it never treats such a glob as matching nothing.

A `**/` prefix does not match a file at the repository root. `**/*.min.js` matches `web/app.min.js` but not `app.min.js`. To match both, list `**/*.min.js` and `*.min.js`.

## review.disabled_rules

A list of globs matched against a finding's citation, `<source>:<rule>`. A matching finding is dropped. The default is an empty list.

- `gitleaks:generic-api-key` drops one gitleaks rule.
- `semgrep:python.lang.*` drops a family of semgrep rules.
- `lens:react-*` drops agent findings that cite a review pattern whose name starts with `react-`.
- `custom:bearer:*` drops every finding of the custom scanner named `bearer`.

## review.default_base

A branch or ref, or `null`. The default is `null`.

With no `--base` and no `--uncommitted`, OpenQodex compares the change with the branch's upstream. When the branch has no upstream, it uses this value: the ref as written, else the branch of that name on `origin`. With `null`, it uses the remote's default branch. A value that names nothing in the repository stops the run and says so.

## review.include_fixtures

`true` or `false`. The default is `false`.

With `false`, scanner findings in test fixtures, mocks, stubs, fakes and snapshots are dropped. A path counts when one of its folders is `fixtures`, `__fixtures__`, `mocks`, `__mocks__`, `snapshots`, `__snapshots__`, `fakes`, `stubs` or `testdata`. It also counts when the file name holds `.fixture.`, `.mock.` or `.stub.` (or their plurals), or ends in `.snap`. Test files themselves are not dropped.

## scanners.disable

A list of built-in scanner names to switch off. The names are `semgrep`, `gitleaks`, `sqllint`, `osv-scanner`, `actionlint`, `hadolint`, `shellcheck`, `ruff`, `brakeman`, `rubocop`, `bandit`, `oxlint` and `golangci`. A disabled scanner is listed in the report as disabled. A name this version does not know is ignored, with a warning that names the scanner it is near, or every name when none is near.

## scanners.custom

A list of custom scanners. Each one needs two keys:

```yaml
scanners:
  custom:
    - source: https://github.com/Bearer/bearer
      run: bearer scan {target} --format sarif --output {report} --quiet --disable-version-check
      target: repo
```

A custom scanner never runs until you approve it with `openqodex trust`. `custom-scanners` explains the step.

### source

The GitHub link of the scanner's repository, `https://github.com/<owner>/<repo>`. Required.

### run

The command line. Required. OpenQodex splits it into words and starts the first word as the program. It never runs the line through a shell, so pipes, `&&` and `$VAR` have no effect.

Three placeholders are filled in:

- `{report}`: the file the scanner writes its report to.
- `{target}`: the files to scan. See `target`.
- `{repo}`: the repository root.

### name

The scanner's name in the report, as `custom:<name>`. The default is the repository name from `source`. Letters, digits, dot, dash and underscore only. Two entries cannot share a name.

### version

The release to use, such as `0.58.1`. The default is the latest release at the time you run `openqodex trust`.

### format

`sarif` or `json-map`. The default is `sarif`. `json-map` reads any JSON report through a `map` block.

### map

Required when `format` is `json-map`. Each value is a dotted path into the report, with `[n]` for a list index.

- `items`: the path to the list of results. `.` means the report itself is the list. Required.
- `file`: the file path in one result. Required.
- `line`: the start line. Required.
- `end_line`: the end line. Optional.
- `rule`: the rule id. Required.
- `severity`: the scanner's severity. Optional.
- `message`: the message. Required.
- `reference`: a link for the rule. Optional.
- `severity_map`: maps the scanner's severity words to `critical`, `high`, `medium`, `low` or `info`. A word not in the map reads as `medium`.

`custom-scanners` has a worked example.

### paths

A list of globs. The scanner runs only when a changed file matches one, and receives only matching files. The default is every changed file.

### target

`changed` or `repo`. The default is `changed`.

- `changed`: `{target}` is the changed files.
- `repo`: `{target}` is the repository root.

Either way, only findings on changed lines are kept.

### timeout_seconds

A whole number of seconds. The default is `120`.

### install

How OpenQodex gets the scanner. The default downloads the GitHub release asset that fits your machine. Use one of these forms instead:

- `install: path`: use the program already on your `PATH`. Nothing is downloaded.
- `install: { asset: <name> }`: the release asset to download, when OpenQodex cannot pick one.
- `install: { binary: <path> }`: the program's path inside the asset, when it is not at the top.
- `install: { sha256: <hex> }`: the expected sha256 of the asset, in lowercase hex.
- `install: { npm: <package@version> }`: install the scanner from npm.
- `install: { uv: <package==version> }`: install the scanner from PyPI through uv.

`asset`, `binary` and `sha256` combine. `npm` and `uv` stand alone.

## graph

The code graph lists the callers and importers of the code a change touches, for the brief, with what it could not see. `graph` explains it.

The brief lists a function, class or type the change deletes as removed, with each call site that still reaches it. When exactly one file of the change now defines it with the same name and kind, or exactly one definition gained the same body under another name, and no call site still reaches the old place, it is listed as moved to that file and does not raise the risk. A public name the change stops exporting, or binds to another definition, is listed with the places that used it.

- `graph.enabled`: `true` or `false`. The default is `true`.
- `graph.budget_ms`: the time the graph may take, in milliseconds, checked between files in every stage. The default is `10000`. A build past it is partial and says what it left out. Reading files stops early enough to keep 0.6 ms of it per file read, and at least 5% of it, so the calls of the files read are still resolved.
- `graph.max_files`: the most files one build parses. Files whose facts are already in `.openqodex/graph/` do not count. In a repository of more than 1,500 source files, a review of a change reads at most 1,200 files besides the changed ones, until `openqodex graph build` has kept the facts of every file and `graph.budget_ms` is enough to read them. The default is `4000`.
- `graph.max_file_bytes`: a file larger than this, in bytes, is left out of the graph. The default is `524288`.
- `graph.max_cache_mb`: the size bound of `.openqodex/graph/`, in MB. The oldest builds and facts no kept build names are removed first; builds in use are never removed. The default is `512`.
- `graph.max_heap_mb`: the memory the graph may take, in MB. Past it no more files are read, and the graph says how many it left out. The bound holds after the files are read too: past it, the calls not yet resolved stay unresolved, the framework plugins not yet run are skipped, the export surface is not compared, and the graph is partial and says so. The default is `1536`: a whole build of a 14,000-file repository from cached facts needs about 1 GB.

## Reviewers

`review.reviewers` says who reviews a change, for the whole team, in the order to try them. Each entry is a `tool`, `claude`, `codex` or `antigravity`, with an optional `model` and `effort`, or a keyed `provider` with a `model` (see Keyed providers below):

```yaml
review:
  reviewers:
    - tool: claude
      model: opus
      effort: high
    - tool: codex
      model: gpt-5.5
      effort: high
  reviewer_web: on
```

- `tool: claude` is Claude Code. `model` is an alias (`fable`, `opus`, `sonnet`, `haiku`, also with a suffix such as `sonnet[1m]`) or a full model id. `effort` is `low`, `medium`, `high`, `xhigh` or `max` (default `medium`). Claude Code gets them as `--model` and `--effort`, so a model set here wins over `ANTHROPIC_MODEL`. Without a model, Claude Code takes `ANTHROPIC_MODEL`, else its own default.
- `tool: codex` is Codex. `model` is a Codex model id. `effort` is `low`, `medium`, `high` or `xhigh` (default `medium`); `minimal` is refused, because OpenAI refuses web search at that effort. Codex gets them as `-m` and `-c model_reasoning_effort`. Without a model, Codex uses its own default: the reviewer runs without your Codex `config.toml`.
- `tool: antigravity` is Antigravity (`agy`), on macOS with `agy` 1.5.22 or newer. `model` is an Antigravity model id; without one it uses `gemini-4-neon-medium`. It takes no `effort`. It reads by exact path only, so `--all` passes it over. `security` says how it is kept apart. Auto never picks it, and `init` never proposes it.

A value a tool cannot take, or one that starts like a flag, stops `review` with one line that names the file and the key, such as `review.reviewers[0].effort`.

How `review` tries the list:

1. Before anything starts, it passes over each entry that cannot start on this machine, with one line saying why: the agent is not installed, not logged in, or refused. A Codex entry is also passed over when the login's own list of models (`codex debug models`) does not hold its model. When that list cannot be read, the entry is tried.
2. The first entry left reviews. When its reviewer hits a usage, rate or plan limit, or says its model does not exist, is not allowed for this login or is overloaded, `review` stops every reviewer session, drops their answers and starts the whole review again on the next entry. The next entry gets a fresh conversation within the run's remaining time budget. A timeout or a crash does not move to the next entry: it ends the run as before, since the next entry would most likely fail the same way. An overload Codex retries and recovers from within the same turn is not a failure. An entry that read or used anything outside the review copy, or during which the copy changed, is never dropped this way: the review ends incomplete and says why, as any review does.
3. When no entry is left, the review is unavailable, and `review` names every entry and why. When an entry had started, `reviewer.json` in the run's folder says a reviewer started, and `usage.json` keeps the calls those runs made.

On your own machine, `review` never starts a reviewer the list does not name. When no listed entry can start, `review` exits 2. If the agent you run it from could review, `review` also prints a one-time `--reviewer` command for it. That run does not count for the push check.

A Claude Code cloud session is the one exception. Claude Code sets `CLAUDE_CODE_REMOTE=true` there. When no listed entry can start, a separate Claude Code process reviews the change instead. The first line after the verdict names the assigned reviewer, says it was unavailable, and gives the reason. The review counts for the push check, and the push hook names the switch. `review` does not switch after a listed entry has started. It does not switch with `--reviewer`, `--config`, `--report-dir` or `review.side_by_side`.

The report's reviewer line names the entry that reviewed, and each entry tried before it, with why.

With no list, or `reviewers: []`, `review` picks the agent you run it from, then Claude Code, then Codex, as before lists existed.

With no `review.reviewers` key at all, a review adds one line to its receipt and to the report's notes: the reviewer the automatic order picked, and that `openqodex init` pins the reviewers for the whole team. The line is left out with `reviewers: []`, which is the team's choice, with `--reviewer`, `--report-dir` or `--config`.

On the command line, `--reviewer <tool>` or `--reviewer <tool>:<model>`, with `--reviewer-effort`, or `--reviewer <provider>:<model>`, replaces the list for one run, with no fallback. `--reviewer auto` ignores the list.

On a fresh repository install, `init` writes a reviewer list into the new project config. It includes Claude Code (`model: opus`, `effort: medium`) and Codex (`gpt-6.3-astra` or its first listed model, `effort: medium`). The installer's agent comes first, then any ready login. Edit the project config afterwards to change models, effort or order. When `.openqodex/config.yaml` already exists with no reviewer list, `init` leaves it untouched and prints a hint. On the next local `review`, OpenQodex adds default reviewers or missing models and medium effort once. That happens only outside CI without `--config`, `--report-dir`, `--reviewer`, or `--side-by-side`. Explicit values and legacy `.openqodex.yaml` files are never changed. When an existing list omits `model` or `effort`, `init` also fills in those defaults. OpenQodex prints one line when it updates `.openqodex/config.yaml`. Review and commit the updated file. `init` sets `min_version` to `0.24.0` on a fresh file, so older versions stop instead of ignoring the list. An existing `min_version` is never changed.

`review.reviewer_web` is `on` or `off`. The default is `on`: the reviewer gets Claude Code's WebSearch and WebFetch, or Codex's cached web search. `off` removes them. A reviewer that reads private code and untrusted text and can open web addresses can be talked into sending the code out, so set `off` if you do not accept that (`security`). `--reviewer-web` on the command line wins for one run.

The list and `reviewer_web` are part of the config: a review briefed under one list does not finalize under another, and a review made under one list or `reviewer_web` does not satisfy the push hooks under another. In the GitHub Action they come from the pull request's base commit, like every other key; with `config-from: head`, a pull request can choose its own reviewer.

## Reviewers side by side

`review.side_by_side` names two or three reviewers. Each reviews the whole change at the same time, on its own. Each entry takes the shape of a `review.reviewers` entry:

```yaml
review:
  side_by_side:
    - tool: claude
      model: opus
    - tool: codex
  reviewers:
    - tool: claude
      model: sonnet
```

- Any reviewer's finding counts. You do not need two reviewers to agree.
- When two reviewers report the same defect, the report shows it once. It names both reviewers, and the higher severity wins.
- `below_threshold` counts a finding that `review.severity_threshold` hides one time, however many reviewers found it. A finding one reviewer rates below the threshold and another lists is shown, not counted there.
- The receipt adds a `Reviewers:` block: who finished, who did not, and why. Each finding ends with the names of the reviewers who found it, in square brackets.
- The report says each reviewer's time and cost. `report.html` adds who found each finding, and the candidates one reviewer raised and another dropped, also when the raised finding is below `review.severity_threshold`.
- One reviewer that fails, times out or cannot start never stops the others. Its findings are kept when it gave an answer, and the report says why it did not finish.
- A reviewer that reads or runs anything outside the review copy makes the review incomplete, as with one reviewer.
- When one reviewer blocks and another passes, the review is blocked.
- The reviewers share one time budget: `--timeout` and the 30 minute cap count for all of them together.
- `review.reviewers` keeps its meaning: it names who takes the place of a reviewer that cannot start or hits a limit. Without `review.reviewers`, nobody takes its place.
- Two entries of one tool, such as two Claude Code models, share one login and its limits. `openqodex doctor` says so.
- A keyed provider works here too, under the same rules as in `review.reviewers`. Its provider line prints before its first request. Its line in the receipt names the address it sent the change to.
- An entry cannot appear twice. Two entries of one tool need different models: an effort cannot tell them apart. One entry, or four, stops `review` with a line that names the key.

Each reviewer's own files go to `seats/<n>-<name>/` in the run's folder: `reviewer.json`, `rounds.json`, `verdicts.json`, `ledger.json`, `usage.json`, `submission.json`, `trace.json` and its briefs. The top-level `reviewer.json` lists every reviewer, how it ended and its folder. A folder keeps the name of the reviewer asked for, even when another took its place. `usage.json` holds every call, each with the reviewer that made it.

On the command line, `--reviewer claude:opus,codex` names two or three reviewers side by side, for one run, with nobody to take a place. One `--reviewer` name turns the set off for that run. `--reviewer-effort` goes with one reviewer only: write the effort in the config for a set.

The set is part of the reviewer policy. A review made without the set does not satisfy the push hooks once the set is added, and the other way around. A config without `review.side_by_side` keeps the policy it had, so earlier reviews still count. A review run with one reviewer, such as `--reviewer codex`, or with another set, does not satisfy the push hooks under the set, and neither does a review finished with `review --agent`. When only some reviewers finish, that alone does not block the push. The findings of those that finished still apply. If the push goes on, the hook says how many reviewers finished.

Set `min_version` to the release that reads `review.side_by_side` in a project that sets it. An older openqodex warns that the key is unknown, ignores the set and reviews with one reviewer. With `min_version`, it stops and names the version it needs.

## Keyed providers

A keyed provider is a model you reach with your own key: OpenRouter, DeepSeek, a LiteLLM proxy, or any address that speaks the OpenAI chat format. It reviews only when you set it up on your own machine.

A keyed provider reviews with the same steps and the same checks as Claude Code.
It differs in these ways.
It has no web search.
It takes no effort setting.
It has no spend cap. The call limit and the time limit bound a review.
The cost is shown only when the provider reports it.
A long review can pass a small model's context limit. The review then moves to the next reviewer. With none left, the full review is unavailable.
Prompt caching depends on the provider. A review may cost more than on a plan login.
It cannot review the whole repository (--all) yet.
Your code goes to the provider you set up. Its retention rules are that provider's.
Secrets the scanners found are removed before anything is sent.

OpenQodex runs every tool call itself, so the record of what the reviewer read is complete.

### Set one up on your machine

Add `providers` to the machine config at `~/.openqodex/config.yaml`, never to the project config. Put the key in an environment variable. The file names the variable, never the key.

```yaml
providers:
  openrouter:            # built in: https://openrouter.ai/api/v1, key in OPENROUTER_API_KEY
  deepseek:              # built in: https://api.deepseek.com, key in DEEPSEEK_API_KEY
  litellm:               # built in: http://localhost:4000, key in LITELLM_API_KEY if it needs one
  work-llm:              # your own name and address
    base_url: https://llm.example.com/v1
    key_env: WORK_LLM_KEY
    models: [gpt-4.1, "claude-*"]
    fallback: true
```

- A built-in name alone switches it on. `false` switches it off.
- `base_url`: the address. It must start with https. Plain http is allowed only for localhost, 127.0.0.1 and [::1]. A built-in name keeps its own address, except `litellm`, which you may move.
- `key_env`: the variable that holds the key. `key_env: none` sends no key. Variables such as `GITHUB_TOKEN` are refused. A vendor's own variable, such as `OPENROUTER_API_KEY`, goes only to that vendor's address. One variable goes to one address.
- `max_output_tokens`: the longest answer, from 256 to 200000. The default is 8192. OpenQodex sends it as `max_tokens`. Some providers refuse `max_tokens` and ask for `max_completion_tokens`. OpenQodex then sends the refused request once more with `max_completion_tokens`. It keeps that name for the rest of the review.
- `models`: the models a repository may name for this provider. A name may end in `*`. Left out, any model.
- `repos`: the repositories that may name this provider, as paths. Each path is absolute or starts with `~/`, your home folder. A path may end in `/*` or `/**`. Left out, any repository.
- `fallback: true`: this provider may take over when an entry above it in a project's list could not start or could not serve. Without it, it reviews only when a run starts with it: the list's first entry, or `--reviewer`.
- `allow_env_proxy: true`: use a proxy set in the environment. Without it, a run with such a proxy does not use the provider.

### Name it in a project

```yaml
review:
  reviewers:
    - provider: openrouter
      model: deepseek/deepseek-chat
    - tool: claude
      model: opus
```

An entry names a `tool` or a `provider`, not both. A provider entry needs a `model` and takes no `effort`. Or run one review with `--reviewer openrouter:deepseek/deepseek-chat`.

A project's file can never set a provider's address or key. A file that does, or that holds `providers`, stops every command that reads it:

```
.openqodex/config.yaml sets review.reviewers[0].base_url.
A repository cannot set a provider's address or key.
Define the provider in ~/.openqodex/config.yaml on your machine.
Then name it here with provider: <name>.
```

A list that names a provider set up on no machine is passed over there, with the reason. Set `min_version` to the release that reads provider entries, so an older openqodex stops and names the version it needs.

### What a review says

Before the first request, one line names the provider and its address. `--quiet` does not hide it.

```
openqodex: this review sends the change to openrouter at https://openrouter.ai/api/v1. It uses the key in OPENROUTER_API_KEY.
```

The receipt and the report name the reviewer, the provider and its host: "Reviewer: deepseek-chat through deepseek (api.deepseek.com), by key." A provider that takes no key is named without "by key". After a takeover, the receipt adds the entry it took over from, and why.

A rate limit, an overload or a dropped connection is retried, up to three times a call and sixteen times a review, within the review's time limit. Each request is its own record in `usage.json`. A provider that still cannot serve hands the review to the next entry, under the rule of `fallback`.

### When the home folder is not trusted

Provider settings are read only from a home no repository can write. When `OPENQODEX_HOME` points inside a git repository or the review snapshots, or at a file, or the home or its `config.yaml` is a link, not yours, writable by others, or behind a folder you cannot open, keyed providers are off. A review whose list or `--reviewer` names a provider then prints four lines that say why and how to fix it. Everything else in the file works as before.

## Machine config, ~/.openqodex/config.yaml

The machine config in your home folder holds personal settings for this machine. `OPENQODEX_HOME` moves it with the rest of `~/.openqodex/`.

- `update`: `on` or `off`. The default is `on`. `off` stops the daily version check. `openqodex update --off` and `--on` write it.
- `pr_comment`: `on` or `off`. The default is `on`. `off` stops pull request comments for this machine. It needs version 0.30.0 or newer; an older version pauses updates until you remove it.
- `openqodex_telemetry`: `1` (`true`, `on`) or `0` (`false`, `off`). The default is `1`. `0` stops anonymous usage data for every repository on this machine.
- `providers`: the keyed providers this machine may review with, each with its address and key variable name. Default: none. See Keyed providers above.
- `allow_reviewers`: a list of reviewers this machine turns on. No reviewer needs it today. Old entries such as `[antigravity]` are still accepted with no warning. It is read only from a trusted home folder, and a project config carrying it stops every command.
- `skip_version`: a version such as `0.9.2`. No default. `openqodex update --rollback` writes it so updates skip that release and older ones. An invalid value pauses automatic updates until it is fixed.

Up to 0.23.0 this file also held `reviewer`, `reviewer_web`, `reviewer_model` and `reviewer_effort`. The project config's `review.reviewers` and `review.reviewer_web` replace them. While they stay there, `review` and `doctor` warn and show the lines to add to the project config. `reviewer`, `reviewer_model` and `reviewer_effort` are not read. A personal `reviewer_web: off` still turns web tools off unless `--reviewer-web on` is given. These keys never pause automatic updates.

A project config key placed in the machine config, such as `review` or `scanners`, prints a warning naming the project config path. It is ignored and leaves automatic updates on.

Any other unknown key is ignored and named with the nearest known key, such as `updat` with `update`. An unknown key leaves automatic updates on. A malformed file or an invalid `update` value turns updates off until fixed. Run `openqodex config` or `openqodex doctor` to print each setting with its source.

