# Library

`openqodex` is also a library. A Node program, on Node 22 or newer, imports the scanners, the code graph, the lenses, the config parser and the renderers from the same package the command comes from, with TypeScript types.

The package has no runtime dependencies. The build bundles the workspace packages under `packages/` into it. This repository does not publish them to npm.

```
npm install openqodex
```

```ts
import { createToolResolver, parseConfig, renderMarkdown, runScanners } from "openqodex";
import { graph, lenses, render, scanners } from "openqodex";
```

Every function is a named export. The four namespaces `scanners`, `graph`, `lenses` and `render` hold the same functions, grouped by what they belong to: `scanners.runScanners` is `runScanners`. The package is ESM only: load it with `import`, not `require`.

Importing the library runs nothing. No command starts, nothing is printed, no environment variable is set, no signal handler is added and no update check runs. A function does its work only when it is called.

`reviewChange` reviews one change with the same brain as `openqodex review`: the scanners, the code graph, the lenses, the brief, the checked answer with its correction rounds, and the completion record. A server product calls it with its own model and gets back findings, the reviewer's dispositions, coverage, a completion record, the usage of every model call, the scan record and the time each phase took.

Callers that build a `Change` directly with `getChange`, `getTreeChange` or `getAdmittedTreeChange` own its retained patches. Call `cleanupDiffs(change)` in a `finally` block after the last consumer, including when work fails or is cancelled. Without `tempRoot`, spilled patches use the host temporary folder. `reviewChange` owns this cleanup for changes it builds. Identity checks may pass `idOnly: true` to avoid retaining patches or building coverage.

Read small per-file patches with `diffText(change, path)`. It returns null for a disk patch over 5 MB; walk `diffHunks(change, path, range?)` for larger patches. The optional range is `{ start, end, side?: "old" | "new" }`, with inclusive line numbers. Each yielded string is a hunk or a bounded page of one, with its line cursors. The byte index is built once per patch.

## Two profiles

A review runs in one of two profiles. The profile is declared, never guessed.

| | laptop (`openqodex review`) | server (`reviewChange`) |
|---|---|---|
| The change | the merge base worked out from your branch | `mergeBaseSha` from the host, proved in the host's clone |
| What is read | a git work tree under `~/.openqodex/checkouts` | the head commit's regular files (inside `scopes`), written under `workDir` from the clone's objects |
| Where it writes | `~/.openqodex` and the repository's `.openqodex/` | only under `workDir` |
| Scanners | installed on first use into `~/.openqodex/tools` | read from `installRoot`, filled beforehand; never installed |
| Reviewer | Claude Code or Codex, with its own read tools | the host's model, with the brain's five tools; no web, no shell |
| Budget | one deadline | `authorize` asked before every model call |
| Confidence floor | 0.7 | `confidenceFloor`, 0.7 when left out |
| Output | stdout, stderr and report files | the result object and `onProgress` lines |

## reviewChange

```ts
import { reviewChange } from "openqodex";

const result = await reviewChange(
  { clonePath, mergeBaseSha, headSha, config },
  reviewer,
  { profile: "server", workDir, installRoot, budget, tools: { web: false, shell: false }, scanners: "preinstalled", onProgress },
);
```

### Input

- `clonePath`: the host's clone. It must hold both commits and the history between them.
- `mergeBaseSha`: the merge base of the pull request, as the host's comparison gives it. It is not the target branch's tip. The library proves that both ids are full commit ids of commits in the clone and that the merge base is an ancestor of the head, then works out the change itself. A diff from the host is never an input.
- `headSha`: the commit under review.
- `config` (optional): a parsed `Config` (`parseConfig`). The defaults when left out. The library reads no config or custom-instructions file from the clone. `config.instructionsFiles`, parsed from `review.instructions_files`, names the convention files to read from the merge base's git objects. It defaults to `[]`. Only paths inside `scopes` are supplied. `review.paths.exclude` filters code, not chosen settings files. A hand-built `Config` may omit `instructionsFiles`; it defaults to `[]`. Each omitted path is named in `result.notes`.
- `instructions` (optional): the repository owners' own rules for the review, as text of at most 128 KB (more is refused, never cut). They share each finder brief's 256 KB with the context items and the diff, so long instructions leave less room for the change, and a part that cannot fit is named as unread. The brief quotes them under the owners' heading with the framing the laptop gives `.openqodex/custom-instructions.md`: they decide what to flag and what not to, and they never switch a check off, skip a candidate or change the answer's shape. Give advisory material, such as earlier comments, as `context`.
- `previousReviewedSha`, `fullReviewRequested`, `scopes` and `context` (optional): an incremental review, a review limited to folders, and context items such as lessons and earlier comments. See "Incremental, scoped and context" below.

### Options

- `profile`: `"server"`.
- `workDir`: an absolute folder the review may write in: the snapshot and the scanners' scratch. Nothing is written anywhere else. Give each review its own folder and remove it afterwards. Keep its path to 68 bytes or fewer: TFLint's plugin socket goes in `<workDir>/scratch/tmp`, which must be 80 bytes or fewer. The review never moves the socket outside `workDir`; with a longer path TFLint is not run, and the result names the length. A system temporary folder can be too long on its own (macOS's is about 50 characters), so a folder such as `/tmp/<review>` is safer.
- `installRoot`: the absolute folder the preinstalled scanners are read from (see "Preinstalling the scanners in an image"). It is only read.
- `budget`: `{ authorize, deadlineMs }`, required. See "The budget".
- `confidenceFloor` (optional): the lowest confidence a finding may have, from 0 to 1, 0.7 when left out. The brief tells the reviewer this floor and the check applies it. A lens with a higher floor of its own keeps it.
- `tools`: `{ web: false, shell: false }`. The server reviewer gets the five tools below and no other.
- `scanners`: `"preinstalled"`.
- `mode` (optional): `"one-step"`, `"staged"` or `"auto"`. See "Review mode" below. Left out, `config.stages` decides, as before, and the result has no `reviewMode`.
- `retry` (optional): a retry policy for passing failures of your model client, `{ classify, delaysMs?, perSeat? }`. See "Opt-in retry" below. Left out, every model call makes one attempt.
- `onProgress` (optional): called with one line per step.

### Review mode

`mode` is opt-in. A host that leaves it out keeps the review it has today.

- `"staged"`: one finder session reads each unit of the change, then verifiers check the candidates. This is the default when `config.stages` is true.
- `"one-step"`: one reviewer reads the whole change in one brief. It makes fewer model calls.
- `"auto"`: picks one-step when the change has at most 30 changed lines, its diff text fits the one-step brief's 200 KB, and the scanners raised at most 15 candidates the review must answer; otherwise `staged`. These are the same limits as `openqodex review --stages auto`.

`config.deep: true` adds a second, selective finder pass on each unit that holds code. It applies only when staged mode runs.

One-step mode drops model calls only. The snapshot, the scanners and the code graph still run in full, so a one-step review costs the same time and memory before the reviewer starts.

`auto` is not the default, and it does not become one. Before you make `auto` the default for production reviews, compare its findings with staged reviews on a sample of your own small pull requests. A one-step review of a small change can miss a finding that a finder and a verifier would catch.

When `mode` is passed, `result.reviewMode` is `{ mode, source, reason }`: the mode that ran, `flag` for `one-step` or `staged`, or `auto`, and for `auto` the measures it compared with their limits. It is also absent when the review stopped before a reviewer ran.

### Opt-in retry

By default `complete` gets exactly one attempt per call (see "One transport attempt per call"). With `retry`, the library retries a call that failed for a passing reason:

- `classify(error)`: your function. It gets what `complete` threw and returns `{ kind, retryAfterMs }`, where `kind` is `rate-limit`, `overloaded` or `network`, or `null` for an error that must not be retried. `retryAfterMs` is the wait your provider asked for, or `null` to use `delaysMs`. A `classify` that throws counts as `null`.
- `delaysMs` (optional): the waits between attempts when the provider gave none, `[2000, 6000, 15000]` when left out. Each of these waits is made up to a quarter longer at random; a wait the provider asked for is kept as given. The number of waits is the most retries one call gets.
- `perSeat` (optional): the most retries all sessions of one reviewer make in one review, 16 when left out. The second reviewer has its own count.

A retry is not made when the provider asks for a wait over 60 seconds, or when the wait would pass the review's deadline. Each retry asks `authorize` again, with `retryOf` set to the first attempt's `callId`, and is recorded in `usage` as a call of its own. `attempt` stays 1 on every request.

Use library retry or a retry around the whole review job, never both. Two layers of retry multiply: one rate limit can start a new review while the first one is still retrying, which doubles the spend and the load on your provider.

### Result

- `status`: `complete`, `complete_blocking` (complete, with a finding at or above `block_on_severity`), `nothing_to_review` or `incomplete`. `nothing_to_review` means the head adds no change to review (since the merge base, since `previousReviewedSha`, or inside the scopes), or changes only binary files, renames or file modes, with no line a model reviewer can read (a move to a scanner's settings file is still reviewed, because the move can turn the settings on), so no reviewer read anything. It is not a clean review: post it as skipped, never as passed.
- `reason`: why the review is incomplete, or why there was nothing to review. Unexamined ranges are shortened to their heading, the first ten entries and a count pointing to the report for the rest. A complete review has no reason.
- `reasonCode`: the same as a code a host can switch on: `nothing_to_review`, the first cause of an incomplete review (`incomplete.cause`), or null for a complete review.
- `incomplete`: present only when `status` is `incomplete`: `{ cause, causes, retryable, units }`. `causes` lists every cause found, and `cause` is the one to act on first. A cause is one of: `merge_base_unproven` (the merge base or the previous review's commit could not be proved), `missing_objects` (the clone lacks a tree or a file the review needs), `setup_failed` (another step before the reviewer failed), `reviewer_unavailable`, `secret_in_change` (a secret the scanners found is in a file name or a changed line, so it was not sent), `brief_too_big` (a part of the change does not fit a reviewer's brief beside its fixed blocks: the instructions, the context items and the code around the change), `boundary_breach` (the snapshot changed, or a tool call went outside the snapshot, the scopes or the tools), `budget_refused` (your `authorize` refused a call), `deadline_timeout`, `reviewer_failed` (a model call failed, or its reply could not be read), `answer_rejected` (the answer still failed its checks after the correction rounds), `candidates_not_disposed` and `range_not_examined` (a changed range was neither shown nor read). `retryable` is true when the same call may complete later: every cause is a deadline, a failed model call, a rejected answer, an undisposed candidate or an unread range. It is false when the same inputs fail the same way (a brief too big, a budget you refused, a clone without the objects). `units` names the staged review's units that were not examined in full, such as `u1`; it is empty for a single pass.
- `filesExamined` and `hunksExamined`: the changed files and changed ranges the reviewer was shown or read, as `coverage` counts them. A range counts once a request carrying it was sent, even when that call then failed. Both are 0 when no reviewer ran, `nothing_to_review` included.
- `finishedFiles` and `unfinishedFiles`: every changed file the review had to read, split by whether its review finished, in the change's order. For a delta review (`scope.kind` is `delta`) these are the files changed since `previousReviewedSha`. Both are null when the review stops before its reviewer step, as for `nothing_to_review` or `reviewer_unavailable`. When a file name holds a secret, no reviewer starts, but both lists are given: every file is in `unfinishedFiles`. In a staged review, a file is finished when three things hold. First, every unit holding one of its changed ranges was answered by a finder. Second, none of its ranges is left unread. Third, every candidate raised on it got a verdict from a verifier. A finder's candidate may cite a file outside the change. If no verifier ruled on it, every file of the unit that raised it is unfinished. A file whose ranges were split across two units is unfinished while either unit is: a unit the budget refused, one that ran out of time part way, or one whose finder failed. A renamed file with no other change, or a binary file, has nothing to read. Such a file counts as finished unless a candidate on it went unverified. A single pass finishes every file when the review is complete and none when it is not. A review incomplete for `boundary_breach` or `secret_in_change` finishes no file: those causes put every answer in doubt, so `finishedFiles` is empty and every file is in `unfinishedFiles`, and a host that reads only these lists reads every file again. Any other incomplete review that names no unfinished file puts every file in `unfinishedFiles`. A host can keep a stopped review's work by leaving the finished files out of the next review (`review.paths.exclude`) and reading only the unfinished ones and whatever changed since. `reason` still names the candidates that were not verified by id; these lists are the same facts per file.
- `neighbourhood`: how the code around the change reached the briefs, `{ partial, cause, droppedLinked, droppedOther }`, or null when no reviewer ran. `partial` is true when the briefs say the block is partial; `cause` is then `time` (the time cap), `bytes` (the packet's byte cap cut a name the code graph links to the change, or a diff page was over its byte budget) or `error`. `droppedLinked` counts the names the code graph links to the change (a touched declaration, a certain caller or callee) that the byte cap cut, and `droppedOther` the names found by text alone that it cut; only a linked one cut makes the block partial. The names come from the code of the changed lines: words in comments, strings, prose files and lock files are not searched for, and a config file gives only the key a line sets.
- `findings`: counted findings that passed every check, in the finding shape below.
- `possible`: confirmed issues with confidence at least 0.5 and below their effective floor. A staged review adds defects its verifier could not settle, and confirmed ones when it could not tell whether this change caused them. Each uses the same finding shape. This array is always present, including when empty. These issues never affect the verdict.
- `dispositions`: what the reviewer did with each scanner candidate: `raised` with the finding's file and line, or `dropped` with the reason and the line that shows why.
- `summary`: the reviewer's summary, or null.
- `coverage`: which changed lines the reviewer was shown, and how.
- `scannerVersions`: each scanner of the run and its version, null for one that did not run.
- `scan`: the scan record, the same object `openqodex scan` and `openqodex review` write to `scan.json` (`docs/scanners.md`, "What scan.json records"): `candidates`, the scanner findings the reviewer was given, which `dispositions` name by id; `scanners`, one summary per scanner with its status, version, raw and kept counts, duration, `stages`, `resolveMs`, `files` and, for semgrep, the rule packs it consumed; `selection`, what the selector chose for each scanner; `trail`, one entry per raw finding with the stage that dropped or kept it; `fixturesDropped` and `projects`. It is redacted like the report, and it leaves out `secretFingerprints`, which only the command's own files need. Null when the review stopped before the scanners ran.
- `trace`: every tool call the reviewer made, as the brain ran it.
- `usage`: `{ calls, totals }`. One record per model attempt: `callId`, `reviewer`, `purpose`, the model asked for and the model that answered, input, output, cache-read and cache-write tokens, the cost when the host reported one, the outcome (`ok`, `failed` or `refused`) and the measured duration. The totals add them up; a sum the host could not report is null, never zero.
- `rounds`: every correction round sent, the second reviewer's after the primary's, each `{ by, round, errors, delivered, later, answer }`: the reviewer it went to (`primary` or `second`), the answer it corrects (1 for the answer to the brief), every check that answer failed, the changed ranges the round carried, how many more it promised for a next round, and the answer the checks judged (null when it was not JSON). A finding a check rejected and the next answer left out shows here. Redacted like the report.
- `completion`: the model completion record, contract `openqodex-model-review-1`. Its `missing` array keeps one line per missing proof, including every unexamined range without shortening. Its proof is the brain's own data: the snapshot before and after, every changed range with how it was delivered, every tool call, every candidate raised or dropped, and every model attempt with its authorization and usage. Nothing in it comes from the reviewer.
- `scope`: `{ kind, reason }`. `kind` is `delta` when only what changed since `previousReviewedSha` was the reviewer's to review, else `full`; `reason` says why. Null when a proof failed first.
- `notes`: the convention files supplied, their sources, transformations and omissions, plus what the review could not hold, one plain line each: a file renamed into the scopes from outside them (reviewed as a new file), a link or a submodule the snapshot left out, a base version outside the scopes that was asked for and not read, and a second reviewer's failure that left the review complete. When `dist/graph-worker.js` is missing or its worker cannot start, a note says the code graph ran on the main thread (see "Running beside a host").
- `context`: every context item given, in order, with its hash, and why the brief left one out.
- `disagreements`: the scanner candidates one reviewer raised and the other dropped, when a second reviewer ran.
- `timings`: how long each phase of the review took, in milliseconds: `change_ms` (proving the merge base and working out the change), `scan_ms`, `graph_ms`, `brief_ms`, `reviewer_ms` (the model calls, the second reviewer's included), `finalize_ms`, and `total_ms`, the time from the call to the result, read from the clock. A phase the review did not reach is left out, except `change_ms` and `scan_ms`, which are then 0. The JSON report of a review a reviewer was given holds the same object.
- `reviewMode` (only with the `mode` option): `{ mode, source, reason }`, the same record `report.json` holds as `review_mode`. See "Review mode".
- `render`: `markdown()`, `sarif()` and `json()`, the report in each format.

An incomplete review keeps every finding already checked.

Observations remain outside `ReviewResult.findings` and `ReviewResult.possible`. So do defects the code already had before the change. The JSON report holds both in full, the second under `pre_existing`. The SARIF report holds the observations. The Markdown report prints how many there are of each. The second reviewer's possible issues are not merged into the primary result.

### The finding shape

Each finding has `file`, `lineStart`, `lineEnd`, `title`, `problem`, `consequence`, `fix`, `suggestedChange` (the reviewer's literal replacement for the cited lines, or null), `severity` (`critical`, `major`, `minor`, `nitpick` or `info`), `category`, `confidence` (0 to 1), `foundBy` (the reviewers that raised it), `source` (null for the reviewer's own finding, a scanner rule such as `semgrep:<rule>`, or `lens:<name>`) and `candidate` (the scanner candidate's id, or null). A finding whose evidence rests on lines in other files, such as a caller or a guard, also has `evidence`: those lines as `{ file, line }`. When one mistake is repeated at several places, `problem` ends with the other places. `evidence` then also holds the places in other files. It is absent when all the evidence and every repeated place are in the finding's own file. A finding that breaks a written rule of a chosen convention file also has `rule`: `{ file, heading, quote, source }`, the file's path, the heading or rule label the rule sits under (null when it has none), the rule's exact words, and the merge base commit the file was read from. When the quote or heading is not in that file, or the quote is under three words, the check keeps the finding without its `rule`, and a note on the finding gives the reason.

### Status reasons

A proof that fails ends the review as incomplete before any model call, with a reason that starts with the proof's name:

- `not a commit`: an id is not a full commit id, or names something other than a commit.
- `missing commit`: a commit is not in the clone. Fetch it.
- `history unknown`: the clone is shallow, so it cannot show that the merge base is an ancestor of the head. Fetch the history between them.
- `diverged`: the merge base is not an ancestor of the head. Pass the pull request's merge base, not the target branch's tip.
- `git failed`: git itself failed in the clone.
- `missing objects`: a tree or a file of the head is not in the clone, as in a partial clone. Fetch them; OpenQodex fetches nothing.

Every file of the snapshot is redacted and stays readable at any size.
Time and budget are the two bounds on the review.
An incomplete review names what is missing.
Reasons include a changed range the reviewer was never shown.
Others are a scanner candidate with no disposition, or an answer still failing its checks after the correction rounds.
Others are a budget refusal, a failed model call, no model call at all, or the deadline.
Others are a read outside the snapshot or the review's scopes, or a call to an undefined tool.
[What complete means](claude-code-review.md#what-complete-means) lists every reason.

### Incremental, scoped and context

- `previousReviewedSha`: the head of the last review. When it is an ancestor of the head, the reviewer is asked to review only what changed since then, while findings are still placed and checked on the whole change. A commit that merged the base branch in is never a target. When it is missing, not an ancestor, or its history is unknown, or with `fullReviewRequested: true`, the review is a full one and `result.scope` says why.
- `scopes`: folders. The change, the snapshot, the scanners, the graph, the tools, the context and the findings all stay inside them, less `review.paths.exclude`.
- `context`: items `{ kind, text, source, scopes? }`, where `kind` is `intent`, `lesson`, `comment`, `summary`, `note` or `prior_finding`. `intent` is what the author says the change does, such as the pull request's title and body: the brief shows it first and tells the reviewer it is a claim to check, not proof. Gitleaks scans an `intent` item's text and source, and every secret it finds is replaced with `[redacted]`. When gitleaks cannot run, the item is left out and `notes` says so. Items of the other kinds are redacted only of the change's own secrets: keep any other secret out of them. Each is shown to the reviewer as quoted data under one heading per kind. An item never grants a tool or changes a rule. An item over 32 KB, or more than 128 KB of items in all, is refused, not cut. An item outside the scopes is left out, and the result says so.
- `secondReviewer` (an option): a second model reviewer runs after the first, with the same brief and tools and its own correction rounds and record. Findings both raise are merged, with `foundBy` naming both. A budget refusal during it ends the whole review as incomplete. Any other failure of the second reviewer changes nothing in the first one's findings, dispositions or status; its record and a note say what happened.

## The reviewer contract

`reviewerContract` is `2`. Version 2 widened `ReviewerRole` with `finder:<unit>:<pass>` and `verifier:<n>` and `ModelPurpose` with `find` and `verify`, for the staged review; every record field it added is optional. A host that switches on the role or the purpose must accept the new values. A reviewer is one of two kinds:

- `agent`: Claude Code or Codex, started by the laptop's drivers. Not used by `reviewChange`.
- `model`: the host's model. `{ kind: "model", model, maxOutputTokens, complete(request) }`.

For a model reviewer the brain owns the loop. It builds every request, runs every tool call itself, asks the budget before every call and records the usage of every response. `complete(request)` gets `{ callId, attempt: 1, purpose, messages, tools, toolChoice?, maxOutputTokens }` and returns `{ message: { text, toolCalls }, usage }`, where `usage` is `{ model, servedModel?, inputTokens, outputTokens, cacheReadTokens?, cacheWriteTokens?, inputTokensIncludesCache?, costUsd? }` as the provider reported it for this one attempt. A reply with no tool call is the answer. The messages are in no provider's format; the host maps them to its own.

`toolChoice` is optional. Its value is `"auto"` or `"none"`. Most calls leave it out. The last call a turn may make (call 40) sets it to `"none"`. That call still sends the full `tools` list, because a provider refuses a transcript with earlier tool calls when no tools are listed. An OpenAI-compatible host passes `tool_choice: request.toolChoice` when the field is set. An Anthropic host maps `"none"` to `tool_choice: { type: "none" }`.

`inputTokensIncludesCache` is optional. Its value is `true` or `false`. Set it to `false` when the provider's `inputTokens` leaves out `cacheReadTokens` and `cacheWriteTokens`. OpenQodex then adds both into the recorded `inputTokens`. Leave it `true` or unset when `inputTokens` already holds the cached tokens. Also leave it unset when `budget.authorize` prices `usageSoFar.inputTokens` and `usageSoFar.cacheReadTokens` apart. With `false`, cached tokens are also in `usageSoFar.inputTokens`, so that budget would count them twice.

The host's adapter adds no prompt, no rule, no filter and no retry. What the reviewer says it read is never used: coverage counts only what the brain carried in a request it sent.

### One transport attempt per call

`complete` makes exactly one transport attempt. Turn your model client's retries off for review calls. A retry hidden inside `complete` is billed by the provider but recorded by OpenQodex as one call, so the usage no longer matches the bill, and the budget was asked once for two attempts. When the transport fails, throw: the brain records the call as failed. To retry passing failures, pass the `retry` option instead (see "Opt-in retry"): each retry is then asked of the budget and recorded as its own call.

### The budget

`budget.authorize(call)` is asked before every model attempt, with `{ callId, attempt, reviewer, purpose, model, maxOutputTokens, requestChars, usageSoFar }`, and `retryOf` on a retry. `attempt` is always 1. `retryOf` is present only when the `retry` option retries a failed call: it is the `callId` of that call's first attempt, so a host can count retries apart from new calls. `requestChars` is the size of the request about to be sent: the characters of its messages and its tool definitions written as JSON. With `maxOutputTokens` it bounds what the call can cost, so a host can hold a dollar cap before the call is made. When it returns false, or throws, nothing is sent and the whole review ends as incomplete, with the usage so far and the findings already checked. This holds for a correction round and for the second reviewer too. Two optional passes are an exception: `verifier:reconcile` and `finder:*:deep`. A refusal of either one leaves a complete review complete. It does not stop the required passes. It does not stop the second reviewer. A refused `finder:*:deep` call does not stop the other finders. In a staged review, a refused finder call (`reviewer` starting `finder:`) stops only the finders. No later finder call or session starts. Unreached units stay listed as not examined. Verifiers still check candidates already found, and ask `authorize` before each call. Verification runs only if the host refuses finder calls before its cap. A host that refuses all calls at its cap behaves as before. A refused verifier call stops the verifiers. To keep part of a dollar cap for verification, refuse calls whose `reviewer` starts with `finder:` once the spend passes your threshold, and allow verifier calls up to the cap. `finderShare` does this for you (see "Host helpers"). `finder:*:deep` calls count as `finder:` calls for `finderShare`. A host with only a flat dollar cap can spend that cap on deep calls, unless it refuses `finder:` calls. Key on `reviewer`, not `purpose`: a finder's first call has `purpose` `find`, but its later rounds, like a verifier's, have `purpose` `correction`. `usageSoFar` is the usage of every attempt of the review so far, across all sessions. `budget.deadlineMs` is how long the review may run, from the call to `reviewChange`: once it has passed, the budget is not asked again and no model call starts. A call without a budget throws before any work.

### The five tools

The brain runs these over the frozen snapshot, never over the clone:

- `read_file`: lines of a file, numbered as the file holds them.
- `search_code`: a regular expression over the snapshot's text files, line by line, run without backtracking. A line that holds a redacted secret is never a result.
- `list_files`: the snapshot's files, by glob.
- `read_diff_for_file`: one changed file's diff against the merge base.
- `find_callers`: the callers of a function, method or class, from the code graph built for the review.

Each call is checked before it runs. A path outside the snapshot is refused and logged as outside. With `scopes`, a path outside them is refused as outside the review's scopes, and a listing or a search returns only files inside them; the graph files the brief names, under `.openqodex-review/graph/`, stay readable. These refused attempts, and calls to tools the brain did not define, are listed in `completion.refused` and on the receipt. The model receives the refusal text and can continue the review. A read outside the snapshot or scopes, or a successful call to an undefined tool, makes the review incomplete. A link is never followed, and the snapshot's `.git` entry is never read. Every reply is at most 32 KB, cut only at a whole line, and says so when it was cut. Every reply is redacted of the secrets the scanners found. No tool starts a program. Every call is logged with its path, its range and whether its result was sent to the model in a later request.

## What the server profile never does

- It never installs a scanner, never takes one from `PATH`, and never runs a custom scanner, which needs `openqodex trust` on a laptop.
- It never writes outside `workDir`: no file in the clone's work tree, no receipt, no `last-review`, nothing in `~/.openqodex`. Scanners get `HOME` and `TMPDIR` inside `workDir`.
- It never prints, never adds a signal handler and never writes a `process.env` variable.
- It never gives the reviewer a web tool or a shell.
- It never retries a model call unless the host passes `retry`, and never calls the model after a budget refusal. In a staged review, verifiers still ask `authorize` after a refused finder call.
- The host gives config and custom instructions. Only explicitly chosen convention files are read from the clone, from the merge base and inside the scopes. Links and files over 32 KB or past the 64 KB total are skipped whole and named in the notes. Conventions adopted on the base branch after divergence are not seen.
- It never updates itself.
- It never runs `git fetch` on the clone. `deepenForReview` is the one helper that fetches, and only when the host calls it.
- It never sends usage data. The library has no usage data code, whatever `OPENQODEX_TELEMETRY` says; only the `openqodex` command sends it.

## Running beside a host

`reviewChange` runs inside the host's own Node process. It keeps the host's event loop free, so one review does not stall the host's other requests.

- The code graph runs in a worker thread. The graph build, the change's blast radius, the graph files the reviewer reads and the code around the change are made in `dist/graph-worker.js`, a separate file in the package. Only small results cross back to the host. The full graph never enters the host's heap. The worker stays open to answer `find_callers` until the review ends, and it is stopped at the review's deadline.
- The snapshot is written and hashed without blocking. The head's files are written from the clone in batches, and the snapshot's hash is computed with regular pauses, so a large snapshot does not hold the event loop.

### Memory

The worker has its own heap, beside the host's. Its old generation is capped at `graph.max_heap_mb` plus 256 MB, 1,792 MB with the default config. The host's `--max-old-space-size` does not cover it. Size the machine or container for the host's heap, plus that ceiling for each review running at once, plus the grammars and native memory outside the heap: watch the process's resident memory (RSS), not only the host's heap. Lower `graph.max_heap_mb` in the `Config` you pass to lower the ceiling.

When the worker passes its ceiling or exits, the review goes on without the code graph: `onProgress` and the result's neighbourhood say why. The review is not ended by it.

### When the worker file is missing

The library looks for `dist/graph-worker.js` beside `dist/lib.js`. Keep `openqodex` external when you bundle the host (see "Bundling"), so Node resolves the file from the installed package. When the file is missing, or constructing the worker throws, the code graph runs on the host's main thread instead. The review still completes, and `result.notes` holds one line that says so, such as "The code graph ran on the main thread because dist/graph-worker.js was not found." Treat that note as a deployment fault: the host's event loop is blocked while the graph builds. If the worker exits or fails after it starts, the review skips the code graph instead of running it on the main thread (see "Memory").

## Host helpers

Two helpers for a server that calls `reviewChange`. Neither runs unless the host calls it, and `reviewChange` calls neither.

### deepenForReview

```ts
import { deepenForReview } from "openqodex";

const deepened = await deepenForReview({ clonePath, headSha, mergeBaseSha, headRef: "refs/pull/42/head" });
if (!deepened.ok) console.error(deepened.reasonKind, deepened.reason);
```

It checks locally first, with no network, whether the clone already proves that `mergeBaseSha` is an ancestor of `headSha`. When it does, it returns `{ ok: true, fetched: false, attempts: 0 }`. Only when the clone is shallow and the proof needs more history does it run `git fetch --deepen=<step> --no-tags` against `remote`, then check again.

- `clonePath`, `headSha`, `mergeBaseSha`: as for `reviewChange`.
- `headRef` (optional): the ref to deepen along with `remote`. Pass it for a pull request from a fork, whose head commit is not on any branch of `remote`, such as `refs/pull/42/head` on GitHub or `refs/merge-requests/42/head` on GitLab.
- `remote` (optional): `origin` when left out.
- `step` (optional): how many commits each fetch deepens by, 200 when left out.
- `tries` (optional): the most fetches, 1 when left out. 0 checks without fetching.
- `timeoutMs` (optional): the time for all the fetches together, 60 seconds when left out. A fetch still running then is stopped.
- `env` (optional): variables for git, such as the host's credential helper settings.

Every fetch runs with `GIT_TERMINAL_PROMPT=0`, so git never waits on a password prompt, with hooks off and with replacement refs ignored, as `reviewChange`'s own git calls are. It never fetches when the history has diverged, when a commit is missing from a clone that is not shallow, or when objects are missing from a partial clone: more history cannot fix those. The result is `{ ok, fetched, attempts }`, and on failure also `reasonKind` (`shallow_history`, `missing_commit`, `missing_objects`, `diverged` or `other`) and `reason`.

### finderShare

```ts
import { finderShare } from "openqodex";

const budget = finderShare(hostBudget, { cap: 2.0, share: 0.85, spent: (call) => dollarsSpent(call.usageSoFar) });
```

It wraps a `Budget` so the finders stop at a share of the cap and the verifiers keep the rest. A call whose `reviewer` starts with `finder:` is refused once `spent(call)` reaches `share * cap`. Every other call, and every finder call below that line, goes to your own `authorize`, which still holds the full cap. `share` is 0.85 when left out. `spent` is yours: the helper never prices a call, so measure the spend in the unit `cap` uses. `deadlineMs` is passed through unchanged.

## Preinstalling the scanners in an image

A server reads its scanners from an install root that an image build filled. The pinned table is `toolchain.json` in the package (`loadToolchain()`), with a lock file per registry install in `locks/`. Every download is checked against its pinned sha256.

### preinstallScanners

```ts
import { preinstallScanners } from "openqodex";

const result = await preinstallScanners({ installRoot: "/opt/openqodex/tools", require: "all" });
if (!result.ok) {
  console.error(result.missing.join("\n"));
  process.exit(1);
}
```

- `installRoot`: the folder the tools go into, one folder per tool. It must be writable during the build. Nothing is written anywhere else: the installers' download caches go in a temporary folder that is removed at the end.
- `require`: `"all"` for every built-in scanner, or the list of scanners the server will run.
- `onProgress` (optional): one line per install and per check.

It installs every required scanner that is missing, then checks each one: it must be a built-in scanner (a custom scanner is never preinstalled), its runtime must be on the machine, it must be installed at its pinned version, and it must report the finding of its check case. A check case is the smallest input that makes the scanner report a finding, such as a Dockerfile `FROM python:latest` for hadolint. The case runs through the same adapter a review uses, with installs off. cargo-deny's case only proves it runs, since its findings need a project's crates in the Cargo cache.

The result is `{ ok, missing, tools }`. `missing` has one line per scanner that is not ready, such as `golangci: needs Go`. `tools` has, per required scanner, its pinned version, whether it is ready, and one line: what its check case reported, or why it is missing.

At review time, read the root with installs off: `createToolResolver({ allowInstall: false, installRoot })`, or `installRoot` in `reviewChange`'s options. A tool missing there is reported as not installed, with the reason; nothing is downloaded.

### From the command line

```
OPENQODEX_HOME=/opt/openqodex npx openqodex doctor --install --all-scanners --require-all
```

installs every scanner into `/opt/openqodex/tools`, checks each one as `preinstallScanners` does, prints one stderr line per missing scanner (`openqodex: missing: <scanner>: <why>`) and exits 2 when any is missing. With `--json`, the report holds the same result as `required`. The installers' caches stay in `/opt/openqodex/cache`; remove that folder in the same image step to keep the image small.

### What each scanner needs

At install time, the release downloads need the network to github.com, and `tar`, `xz` (shellcheck) and `unzip` (TFLint) to unpack them. Then:

| Scanners | At install | At review |
|---|---|---|
| gitleaks, osv-scanner, actionlint, hadolint, shellcheck, ruff, oxlint, zizmor, squawk, trivy, TFLint, kube-linter, kubeconform | nothing more | nothing |
| semgrep, bandit, SQLFluff, Checkov | uv (from `PATH`, or the pinned uv installed into the root), which downloads Python 3.11 into the root, and PyPI | nothing |
| brakeman | Ruby 3.0 or newer with `gem`, and rubygems.org | the same Ruby |
| rubocop | Ruby 2.7 or newer with `gem`, and rubygems.org | the same Ruby |
| golangci | Go on `PATH` | Go 1.26 or 1.27 on `PATH`, and the reviewed modules in the Go module cache: each review reads them from there into a module cache of its own, and nothing goes to the network |
| cargo-deny | Cargo (Rust) | Cargo, and the crates of the reviewed `Cargo.lock` in the Cargo cache: each review copies what the lock needs from there into a Cargo home of its own, and Cargo runs offline |

At review time, four scanners use the network: semgrep fetches its rule packs from the Semgrep registry, osv-scanner sends dependency names and versions to osv.dev, kubeconform fetches the schemas of the kinds it meets from raw.githubusercontent.com, and cargo-deny fetches the RustSec advisory database from github.com. On a server these caches live in the run's scratch, so each review fetches them again. golangci starts each review with an empty Go build cache, so a Go change takes longer to check than on a laptop. The server profile downloads no Go module: a module whose dependencies are not already in the image's Go module cache is not linted by golangci there.

### A recipe

A server that runs every scanner needing no language runtime, with `openqodex` in its own dependencies:

```dockerfile
FROM node:22-bookworm
# git; xz and unzip unpack the scanner releases.
RUN apt-get update && apt-get install -y --no-install-recommends git xz-utils unzip && rm -rf /var/lib/apt/lists/*
WORKDIR /srv
COPY package.json package-lock.json ./
RUN npm ci
COPY preinstall.mjs ./
RUN node preinstall.mjs
```

```js
// preinstall.mjs: fails the image build when a scanner is missing or does not run.
import { preinstallScanners } from "openqodex";

const require = ["semgrep", "gitleaks", "squawk", "sqlfluff", "osv-scanner", "actionlint", "zizmor", "hadolint", "trivy", "checkov", "tflint", "kube-linter", "kubeconform", "shellcheck", "ruff", "bandit", "oxlint"];
const result = await preinstallScanners({ installRoot: "/opt/openqodex/tools", require, onProgress: (line) => console.log(line) });
if (!result.ok) {
  console.error(result.missing.join("\n"));
  process.exit(1);
}
```

The server then passes `installRoot: "/opt/openqodex/tools"`. Install the runtimes of the table above in the image before this step to add brakeman, rubocop, golangci or cargo-deny; the check names any that is still missing. The install root holds the tools of one version's table: build the image with the same `openqodex` version the server imports.

## The consumer's steps

1. Clone two commits. Fetch the head and the merge base with the history between them, so the ancestry can be proved. A shallow clone of the head alone ends as `history unknown`. `deepenForReview` deepens a shallow clone in fixed steps (200 commits per fetch by default) until the merge base is proven or the fetch budget stops.
2. Pass the merge base the host's comparison gives (GitHub's `merge_base_commit`, GitLab's `diff_refs.base_sha`), not the target branch's sha.
3. Map the config. Parse the repository's settings with `parseConfig`, or build a `Config` from your own settings key by key (`config` documents each key). A setting with no counterpart is left out, never guessed.
4. Turn the model client's retries off for review calls, and give `authorize` the product's dollar limits. To retry rate limits and dropped connections, pass `retry`; then do not also retry the whole review job on the same failures.
5. Give each review a fresh `workDir` and remove it when the review returns.
6. Feed `status` into posting and check runs: an `incomplete` review is not a passed one, and a `nothing_to_review` one read nothing. Retry an incomplete review only when `incomplete.retryable` is true.

### Bundling

The library finds its files from where it is installed: the lenses in `lenses/`, the pinned scanner table `toolchain.json` with its lock files in `locks/`, and the tree-sitter grammars in `wasm/`, all beside `dist/` in the package. A program that bundles its own code must leave `openqodex` out of the bundle (`external: ["openqodex"]` in esbuild, or the same setting in another bundler), so these files resolve from the installed package. Inlined into a bundle, the library looks for them beside the bundle and finds none of them. The same holds for the code graph worker, `dist/graph-worker.js`: inlined, the library does not find it, and the graph runs on the host's main thread (see "Running beside a host").

## scanners

`runScanners(args)` runs the built-in scanners that fit the changed files and returns `Promise<RunScannersResult>`, which is `{ scan, secrets, checked }`.

- `repoDir`: the folder the scanners read.
- `changedPaths`: the changed files, relative to `repoDir`.
- `coverage` (optional): a `Map<string, LineSet>` from each path to its changed lines. `LineSet` stores inclusive intervals with no line-count ceiling. Build one with `new LineSet().addRange(start, end)` or `.add(line)`. With it, only findings on changed lines are kept. Without it, every finding in a changed file is kept.
- `baseText` (optional): `(path) => Promise<string | null>`, the base version of a file. With it, a change to what a scanner reads from a shared settings file, such as `pyproject.toml`, is reported. It also tells a newly added lockfile from a modified one, and moves advisories that were already present in the base lockfile into `scan.outside` for information instead of counting them as new candidates.
- `config`: a `Config`, from `parseConfig` or `loadConfig`.
- `resolveTool`: from `createToolResolver`.
- `only` and `skip` (optional): scanner names to run, or to leave out.
- `onProgress` (optional): called with one line per step.
- `scratchRoot` (optional): where the run writes. Left out, the laptop's places: caches under `~/.openqodex/cache` and temporary folders in the system temp folder. Given, every folder the run makes or fills is under this one: caches in `<scratchRoot>/cache`, temporary folders in `<scratchRoot>/tmp`, and every scanner process gets `HOME` `<scratchRoot>/home` and `TMPDIR` `<scratchRoot>/tmp`. Python scanners write no bytecode and Go keeps its build cache in the scratch, so the install root is only read. A Go tool gets a module cache of the run's own, filled from the machine's module cache read as files, and a Cargo tool a Cargo home of the run's own, filled with copies of what each changed `Cargo.lock` needs; the machine's caches are never written. A symbolic link anywhere under the scratch root, an existing folder included, is refused. `<scratchRoot>/tmp` must be 80 bytes or fewer for TFLint, whose plugin socket goes there; the socket is never moved outside the scratch root, and TFLint fails with the reason otherwise. Two runs with two scratch roots share nothing. The caller removes the folder afterwards.
- `custom` (optional): custom scanners that the command's trust step prepared. Leave it out.

In the result, `scan.candidates` are the findings and `scan.scanners` has one summary per scanner: whether it ran, and why not when it did not. `secrets` holds the raw secrets the scanners matched, for redacting text; never store it. `checked` maps each scanner rule that ran to the files it checked.

`createToolResolver({ allowInstall, installRoot, installBudgetMs, onProgress, probeHome })` returns a `ResolveTool`: `(scanner) => Promise<ToolResolution>`. A scanner is never taken from PATH. Only the pinned version in `installRoot` is used: one folder per tool, by default `$OPENQODEX_HOME/tools` (`~/.openqodex/tools`). With `allowInstall: false`, a missing tool is reported as not installed and nothing is downloaded. With `allowInstall: true`, a missing tool is installed from the pinned table and checked against its sha256, by the package's own `openqodex` command in a separate process, which installs only into the OpenQodex home: `installRoot` must then be left out or be `$OPENQODEX_HOME/tools`, and any other root throws. Fill another root with `preinstallScanners`. `installBudgetMs` is how long to wait for an install and the runtime checks; left out or `null`, it waits until they are done. What the Go and Cargo checks would write for themselves goes to `probeHome`, never to the user's home folder: Go runs there with its telemetry off, and rustup keeps its settings there when no rustup is installed (a rustup command with no toolchain behind it is not run at all). Left out, it is `$OPENQODEX_HOME/cache/runtime-probe`. A scanner run with a scratch root (`runScanners` with `scratchRoot`, and so `reviewChange`) puts it in that root, whatever the resolver says.

`preinstallScanners({ installRoot, require })` installs and checks the scanners of an image; see "Preinstalling the scanners in an image".

`loadToolchain()` returns the pinned scanner table, `{ schema: 1, tools }`: per tool, its version, how it installs and, for a release download, the URL and sha256 for each platform. A tool installed from a registry (uv, gem) is pinned by a lock file of sha256 hashes in `locks/`.

`toolchainHash()` returns the sha256 of the table and every lock file as shipped. It changes when a pin changes and only then, so it works as a cache key for a tools folder.

### A scan-only recipe

A host that wants the scanners' findings on changed lines, with no model and no review, calls `runScanners` with a `LineSet` per changed file:

```ts
import { LineSet, createToolResolver, parseConfig, runScanners } from "openqodex";

const coverage = new Map([["deploy.sh", new LineSet().addRange(40, 52)]]);
const { scan } = await runScanners({
  repoDir: "/srv/clones/42",
  changedPaths: ["deploy.sh"],
  coverage,
  config: parseConfig("").config,
  resolveTool: createToolResolver({ allowInstall: false, installRoot: "/opt/openqodex/tools" }),
  scratchRoot: "/tmp/scan-42",
});
for (const c of scan.candidates) console.log(`${c.filePath}:${c.lineStart} ${c.source} ${c.ruleId} ${c.message}`);
```

Only findings on lines 40 to 52 of `deploy.sh` are kept; `scan.trail` records the stage that dropped each of the others. Work out the changed lines from your own diff. Remove `scratchRoot` when the scan returns, and never store `secrets`.

## graph

`buildGraph(args)` reads the code of a git work tree and returns `Promise<Graph>`: the definitions, calls and imports of its TypeScript, JavaScript, Python, Go, Ruby and Java files, and how they connect. `args` is a `BuildArgs`:

- `repoRoot`: the folder to read. It must be a git work tree, because the list of files comes from git.
- `files` (optional): paths to read first, such as the changed files, so a cut never leaves them out.
- `only` (optional): the only paths the graph may read.
- `budgetMs`, `maxFiles`, `maxFileBytes`, `maxHeapMb` (optional): the limits, by default 10 seconds, 4,000 parses, 512 KB per file and 1,536 MB.
- `base` (optional): `{ sha, files }`. Each changed file's version at `sha` is parsed too, so a symbol the change removed is known with the callers it leaves behind.
- `store` (optional): where facts are kept between builds. Leave it out to keep nothing.
- `onProgress` (optional): called with one line per step.

`detectImpact(graph, change)` returns the blast radius of a change as an `ImpactSummary`. `change` needs `files` (the changed files) and `coverage` (the changed lines). The summary lists the symbols the change touches or removes, their callers and callees with how certain each link is, the files that import a changed file, what the graph could not see, and a risk level.

`extractFacts(lang, text)` parses the text of one file and returns `Promise<FileFacts | null>`: its definitions, calls and imports, extracted the same way a build does it. `lang` is one of `typescript`, `tsx`, `javascript`, `python`, `go`, `ruby` and `java`. It returns `null` when the parse takes longer than two seconds.

`writeIndex(graph)` returns the graph as files: a map of file name to content, with the project model in `projects.json`. Save them anywhere. `readIndexFrom(read, repoRoot)` gives the same graph back. `read` returns a file by its name, or `null`. `repoRoot` is the folder the graph was built from. It returns `null` when a file is missing or in another format. `readIndex(generation)` reads a build the graph folder kept. `graphOf(store, generation)` reads one with or without an index.

`prepareIndexes(graph)` builds the lookups the questions read. Call it once after a build or a load, before the first question. A question is a `Request` over a `Session` (`{ graph, generation, treeSha, builtAt, laterEditsKnown }`). `query(session, request)` answers it at once. `querySliced(session, request)` answers it in slices of `SLICE_CHECKS` checks, so a long walk yields to the event loop. `OPERATIONS` lists every `kind` a request can ask: `search`, `symbol`, `callers`, `callees`, `importers`, `implementers`, `references`, `routes`, `tests`, `path`, `impact`, `outline`, `packages`, `cycles`, `changes`, `unknowns`, `explain`, `status` and `capabilities`. `parseTarget(text)` reads a target from its text form. `resolveTarget(graph, target)` finds the definitions it names. `floorReasons`, `hotSymbols` and `isTestPath` are what `detectImpact` rests on. `assemble`, `serializeModel`, `deserializeModel` and `INDEX_FORMAT` are the parts of the index.

`writePacket({ root, repoRoot, graph, impact, baseSha, secrets })` writes the graph's view of a change as files under `.openqodex-review/graph/` in `root`, for a reviewer to read, and returns `Promise<{ dir, files }>`. Every secret in `secrets` is redacted from every file. It throws `PacketCollision` when `root` already holds `.openqodex-review`, and `PacketLeak` when a secret is still found in a written file.

## lenses

A lens is a named bug pattern, one markdown file, that the review hands to the reviewer when a change matches it. The package ships 51. The `replaced-line-drops-behavior` lens checks adjacent removed and added lines for lost effects. It triggers on files with these extensions:

- `.c`, `.cc`, `.cpp`, `.cxx`, `.C`, `.h`, `.hh`, `.hpp`, `.hxx`, `.rs`, `.cs`, `.php`
- `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts`, `.cts`, `.py`, `.pyi`, `.go`, `.rb`
- `.java`, `.kt`, `.kts`, `.swift`, `.m`, `.mm`, `.scala`, `.sc`, `.sh`, `.bash`, `.zsh`, `.sql`
- `.lua`, `.pl`, `.pm`, `.r`, `.R`, `.dart`, `.ex`, `.exs`, `.erl`, `.hrl`, `.hs`, `.clj`
- `.cljs`, `.cljc`, `.vue`, `.svelte`, `.vb`, `.fs`, `.fsx`, `.ps1`, `.psm1`, `.groovy`, `.gradle`, `.asm`
- `.s`, `.S`, `.zig`, `.jl`, `.ml`, `.mli`, `.nim`, `.v`, `.vhd`, `.vhdl`, `.f`, `.f90`
- `.f95`, `.for`, `.cob`, `.cbl`, `.coffee`, `.elm`, `.el`, `.lisp`, `.lsp`, `.scm`, `.ss`, `.rkt`
- `.d`, `.pas`, `.p`, `.raku`, `.tcl`, `.awk`

The library exposes these lens helpers:

- `loadLensCatalog(dir)` returns every lens as a `Lens`. `dir` is optional; without it the lenses come from the installed package.
- `defaultLensDir()` returns the folder of the installed package's lenses.
- `selectLensesForDiff({ diff, files, catalog, covered })` returns the lenses that match a change, at most four, most specific first, as `SelectedLens[]`. `diff` is the change's unified diff, `files` the changed paths, `catalog` the lenses to choose from. `covered` (optional) is `(token, file) => boolean`: a lens stands down when a scanner rule that ran already checks what it asks for.
- `selectLenses(change, dir, covered)` does the same from a `Change`, with the lenses in `dir` or the installed package's.

## Config

`parseConfig(source, file, options)` parses the text of a `.openqodex/config.yaml` and returns `{ config, warnings }`. `file` (optional) names the file in messages. It throws when the text is not valid YAML or breaks the schema; the message names the file and, for a wrong key, the key. The keys are documented in `config`.

`loadConfig(repoRoot, path, options)` reads the config of a repository and returns a `LoadedConfig`: `{ config, path, warnings }`. `path` (optional) names the file to read; without it, `.openqodex/config.yaml` is read, or `.openqodex.yaml` when only that one exists. With no file at all, `config` holds the defaults and `path` is `null`.

## render

Each renderer takes a `Report`, the shape `report.json` holds, and returns a string.

- `renderMarkdown(report)`: the markdown report, as `report.md`.
- `renderSarif(report)`: SARIF 2.1.0, as `report.sarif`.
- `renderJson(report)`: the JSON report, as `report.json`.
- `renderReview(report, { format, color })`: the review as the command prints it. `format` is `terminal` or `markdown`; `color` (optional) adds terminal colours.

## Types

The library exports the types its functions take and return. The finding, report and completion types are `Report`, `ReportFinding`, `RuleCitation`, `Verdict`, `CompletionRecord`, `ReviewerRecord`, `StaticFinding`, `Candidate`, `Severity` and `Category`. A review by a model reviewer has its own completion record, `ModelCompletionRecord` (contract `openqodex-model-review-1`). Its parts are `ModelToolEntry`, `ModelAttempt` and `ModelCallUsage`. `Report.completion` holds either record; its type is `AnyCompletionRecord`. `Report.timings` and `ReviewResult.timings` are `RunTimings`; `ReviewResult.scan` is a `ScanResult` without `secretFingerprints`. The others are `ScannerSource`, `ScannerRunSummary`, `ScanResult`, `RunScannersResult`, `ResolveTool`, `ToolResolution`, `Toolchain`, `Recipe`, `PreinstallOptions`, `PreinstallResult`, `PreinstallTool`, `DiffCoverage`, `Change`, `ChangedFile`, `Config`, `LoadedConfig`, `ParseOptions`, `Lens`, `SelectedLens`, `ImpactSummary`, `Graph`, `BuildArgs`, `FileFacts` and `Lang`. The graph's questions use `Session`, `Request`, `Answer`, `Operation`, `Target`, `Item`, `Extra` and `ErrorCode`. An edge's evidence is a `Tier` and an `Evidence`; what the graph could not bind is an `Unknown` with its `Cause`. A kept build is a `GenerationManifest`, read through an `OpenGeneration` of a `GraphStore`. Its files hold a `ProjectModel` and are read back through a `ReadIndexFile`.
