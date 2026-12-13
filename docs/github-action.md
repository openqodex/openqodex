# GitHub Action

The OpenQodex Action is open source AI code review for pull requests, in your own GitHub Actions workflow. It runs on GitHub-hosted and self-hosted runners.

It checks a pull request's change in one of two modes:

- The review, when a selected reviewer can run. The Action runs `openqodex review` with scanners, the code graph and an agent or keyed provider. The job summary shows the report, and the findings go to GitHub code scanning as SARIF.
- The scanners only, when no reviewer is available or the review is off. The Action runs `openqodex scan`. No model is involved, and the first output line says it is not a review. The findings go to code scanning as SARIF.

When the review completes, the job summary shows its report. In the scanners-only mode, the job summary shows at most one line on why there is no review. When the review cannot start, the job summary says why. It adds that the job ran the scanners only, when it did. Code scanning shows the uploaded findings on the pull request's changed lines. Code scanning on a private repository needs a GitHub Code Security licence.

## Example workflow: the scanners only

Save this as `.github/workflows/openqodex.yml`:

```yaml
name: OpenQodex

on:
  pull_request:

permissions:
  contents: read
  security-events: write
  actions: read

jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: openqodex/openqodex@v0
```

- `fetch-depth: 0` fetches the full history. The scan needs the pull request's base commit, which a shallow checkout does not have.
- `security-events: write` lets the Action upload SARIF to code scanning.
- `actions: read` is read by the SARIF upload in a private repository.
- `contents: read` lets the job check out the code.

## Example workflow: the review

Add your Anthropic API key as a repository secret named `ANTHROPIC_API_KEY` (Settings, Secrets and variables, Actions). Then set it on the OpenQodex step:

```yaml
name: OpenQodex

on:
  pull_request:

permissions:
  contents: read
  security-events: write
  actions: read

jobs:
  review:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: openqodex/openqodex@v0
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        with:
          review: required
```

Set keys only on the OpenQodex step. Use repository secrets for the values. The Action clears the supported key variables on every other step, including setup, cache and SARIF upload.

To review with OpenAI, replace the OpenQodex step above with this one. Choose a model your account can use.

```yaml
      - uses: openqodex/openqodex@v0
        with:
          review: required
          reviewer: openai:gpt-4.1
        env:
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

For your own OpenAI-compatible service, choose a provider name and give the workflow its base URL. The secret can have any name. Map it to `OPENQODEX_API_KEY` on the step.

```yaml
      - uses: openqodex/openqodex@v0
        with:
          reviewer: team:review-model
          provider-base-url: https://llm.example.com/v1
        env:
          OPENQODEX_API_KEY: ${{ secrets.TEAM_MODEL_KEY }}
```

Reviews use your provider's API credit or your agent's plan. A review can take minutes, and a very large change uses millions of input tokens ([issue 30](https://github.com/openqodex/openqodex/issues/30)). OpenQodex sets no budget.

## The three review values

- `auto` (the default) reviews when the selected agent is available or a selected provider has its key. Otherwise it runs the scanners only. Without a selection the Action looks for `ANTHROPIC_API_KEY` to run Claude Code.
- `off`: the scanners only, even with a key.
- `required` attempts the review on eligible events even without a key. The job fails unless the review completes, or the change has nothing to review after the config's exclusions.

Use `required` for a check that a branch protection rule depends on. With `auto`, a green job is not proof of a review: the job also passes when the key is missing, when no reviewer could start, or when the review did not complete. Read the `reviewed` output to tell.

## What a pull request from a fork gets

The Action checks the pull request's head repository. A fork gets the scanners only, even if the step has keys or the runner has a login. With `review: required` the job fails. A maintainer can review it on their own machine with `~/.openqodex/bin/openqodex review '#<number>'`. With a global install, the bare `openqodex` works too.

The Action also runs only the scanners on `pull_request_target`. Keep review workflows on `pull_request` or `push`.

## Inputs

- `version`: the `openqodex` version to run, an exact SemVer release version such as `0.6.1` (a prerelease such as `0.7.0-rc.1` works too; no leading zeros, no build metadata). The default is the version the Action was released with. A path, a `file:` or git package, an alias, a tag such as `latest`, a range or a malformed prerelease such as `1.2.3-..` fails the step before npm runs, since npm would install whatever it names.
- `review`: `auto`, `off` or `required`, as above. Any other value fails the step.
- `reviewer` selects one agent, optionally with a model, or one `provider:model`. It overrides the config's list and side by side set for this run. Empty uses the config.
- `provider-base-url` sets the address for an explicit custom reviewer or LiteLLM. Use HTTPS, or HTTP on loopback. Keep credentials, query strings and fragments out of the URL. Use a trusted workflow value, never pull request data.
- `claude-code-version`: the Claude Code version the review runs. The default is the version the reviewer was tested with. When the runner's own `claude` is not that version, the Action installs it with `npm install --global --prefix <runner temp>/openqodex-claude-code @anthropic-ai/claude-code@<version>`, and never over a Claude Code the runner has. Anything but an exact release version fails the step, as for `version`.
- `upload-sarif`: `true` or `false`. The default is `true`. Set it to `false` to skip the code scanning upload.
- `block-on-severity`: `info`, `nitpick`, `minor`, `major` or `critical`; any other value fails the step. The job fails on a finding on a changed line at or above it, in both modes. When set, it wins over `review.block_on_severity` in the repository's config. Empty (the default) uses the config.
- `fail-on-tool-error`: `true` or `false`. The default is `false`. With `true`, the job fails when OpenQodex itself could not run the scan, install the scanners or complete the review.
- `config-from`: `base` or `head`. The default is `base`. Any other value fails the step. In a pull request, `base` reads the OpenQodex config and the review's custom instructions from the pull request's base commit, and `head` reads the ones the pull request carries. Other events always read the checked-out files.

## Outputs

- `status`: `passed`, `blocked` (a finding met the block severity) or `tool-failed` (OpenQodex could not run the scan, or the review did not complete).
- `reviewed`: `true` only when this run produced a complete review.
- `review-status`: `complete`, `incomplete` (the reviewer started and did not finish), `unavailable` (no reviewer could start), `skipped` (nothing to review) or `off` (the job ran the scanners only).
- `reviewer`: the reviewer and its version, such as `claude 2.1.289`. Empty when no reviewer started.

## The config a pull request can change

In a `pull_request` workflow the checkout is the pull request's own code, so its `.openqodex/config.yaml` or `.openqodex.yaml` is the pull request author's. That file can hide findings: `review.disabled_rules`, `review.severity_threshold`, `review.paths.exclude`, `scanners.disable` and `review.block_on_severity` all live there. So in a pull request the Action reads the config from the pull request's base commit instead (`github.event.pull_request.base.sha`), never the base branch's tip, so both of its steps read the same commit even when the branch moves between them. It fetches that commit when the checkout lacks it, writes its `.openqodex/config.yaml`, or else its `.openqodex.yaml`, to a file under the runner's temporary folder with `git cat-file`, and passes that file to OpenQodex with `--config`. It never falls back to the pull request's own file: a base commit with neither file, a fetch that fails, or an event with no base commit id gives the built-in defaults, and the last two also show a warning annotation.

The review's custom instructions follow the same rule. `.openqodex/custom-instructions.md` tells the reviewer what to flag and what to leave alone, so a pull request could use its own copy to ask for a clean report. In a pull request the Action writes the base commit's copy to the runner's temporary folder and passes it with `--instructions`; when the base has none, the review has no custom instructions.

A custom scanner never runs on the runner, since no approval is stored there, whichever config is used. The Action passes no `--only` or `--skip`.

The Action passes `--instructions-ref <commit>` with the exact commit used for config. Only paths in that config's `review.instructions_files` are read, from git objects. Base mode uses the pull request's base commit, and head mode uses the checked-out commit. A committed link is skipped whole and named in the notes and receipt. If the base cannot be fetched, `--instructions-ref none` supplies no convention files.

A team that wants each pull request's own config and instructions sets `config-from: head`. Unless the workflow sets `reviewer`, the config then also decides the reviewer, so with `head` a pull request can choose its own reviewer and model.

## Choosing the reviewer

Without a `reviewer` override, the Action reads the reviewer list, `review.reviewers`, from the same config as every other key: the base commit's, unless `config-from` is `head`. The step that reviews reads it itself, with `doctor --json`, from the same file the review gets. With no list, the reviewer is Claude Code, as before lists existed. With one, the review tries its entries top to bottom, and an entry that hits a usage or rate limit, or whose model cannot serve, hands the review to the next one (`config` says how). The Action starts no reviewer the list does not name. When `doctor` gives no answer, the review reads the list itself and the Action names no reviewer for it.

| Reviewer example | Step environment | Destination |
| --- | --- | --- |
| `openai:gpt-4.1` | `OPENAI_API_KEY` | `https://api.openai.com/v1` |
| `openrouter:deepseek/deepseek-chat` | `OPENROUTER_API_KEY` | OpenRouter |
| `deepseek:deepseek-chat` | `DEEPSEEK_API_KEY` | DeepSeek |
| `litellm:review-model` | `LITELLM_API_KEY` (optional) | `http://localhost:4000` or the workflow's base URL |
| `team:review-model` | `OPENQODEX_API_KEY` | The workflow's base URL |

The first four names also work as `provider` entries with a `model` in the config. A key alone never chooses a model. Put a keyed reviewer first in `review.reviewers` or give it a place in `review.side_by_side`. The Action grants no permission for a keyed provider to take over from another reviewer. For a custom address, set both workflow inputs as in the example above.

The Action keeps providers off for all other commands. For a keyed review it writes only the selected definitions and key variable names to a temporary OpenQodex home, sharing the scanner tools directory. It never uses or changes the runner's own provider definitions.

Lists need `version` 0.24.0 or newer. An older `openqodex` ignores `review.reviewers` with a warning and picks its reviewer as it did before lists; `init` writes `min_version: 0.24.0` beside the list, so such a version stops instead.

- A Claude Code entry runs on the `ANTHROPIC_API_KEY` of the step, or on a Claude Code already logged in on a self-hosted runner. A step without the key reviews with Claude Code only under `review: required`, on the runner's login, as before lists existed. The Action installs Claude Code at `claude-code-version` only when the list names it, or when there is no list.
- A Codex entry runs only on a runner whose `PATH` has a `codex` outside the checkout that `codex login status` says is logged in: the Action does not install Codex. The OpenAI key is for the keyed provider only. On a GitHub-hosted runner, a list of Codex alone gives the scanners only, and the log and the summary say why.
- An Antigravity entry needs a signed-in `agy` on the runner's `PATH` outside the checkout. The CLI checks its platform and version (see `config`) and detects a missing login when the session starts.

On every event, and for both `config-from` values, the Action hands OpenQodex the config and the custom instructions as files in the run's own folder under the runner's temporary folder, never as paths in the checkout. It reads them from git objects of one commit: the pull request's base commit for `config-from: base` in a pull request, else the checked-out commit. Only a regular file in that commit counts; a link or a folder at `.openqodex`, `.openqodex/config.yaml`, `.openqodex.yaml` or `.openqodex/custom-instructions.md` counts as no file, so the built-in defaults and no instructions apply, and the link is never followed.

What the Action cannot control: on `pull_request` events GitHub runs the workflow file from the pull request itself, so an author who may change workflows can change or remove this step, or send the secret elsewhere. Branch protection with required status checks, required workflows, or `pull_request_target` used with care are GitHub's own answers to that; the Action cannot defend against an edited workflow.

`block-on-severity` in the workflow also wins over any config, since the workflow file lives on your base branch:

```yaml
      - uses: openqodex/openqodex@v0
        with:
          block-on-severity: major
```

## What it does

1. Sets up Node 22.
2. Restores `~/.openqodex/tools` from the Actions cache. The key is the runner, the sha256 of the pinned scanner table and its lock files, and the scanners this repository's files call for, so a release that pins nothing new reuses the cache. A step before it works that out: the same script in its plan mode does steps 3 and 4, runs `doctor --json`, prints the reason line of each scanner the repository needs, and installs nothing.
3. Removes the model keys from the environment. Only the review command gets the selected keys back (step 7). Steps 3 to 9 run as `scripts/action-scan.sh`. The script's own helpers (`od`, `tee`, `mktemp`, `sed` and the rest) come from the system folders `/usr/bin`, `/bin`, `/usr/sbin` and `/sbin` only. It takes `git`, `node`, `npx`, `npm`, `claude`, `codex` and `agy` as needed from the workflow's `PATH`, relative folders and folders inside the repository left out, only when every step of the path to the file, links followed, lies outside the repository, and runs them by their resolved paths; a `git`, `node` or `npx` it cannot find there fails the step. The programs it starts get a `PATH` of a folder of links to those files, plus the scanners' runtimes (`ruby`, `gem`, `go`, `uv`, `xz`) when the workflow's `PATH` has ones that pass the same check, then the system folders, never the workflow's `PATH`. A `claude` that is a wrapper needing the workflow's `PATH` does not run there, and the Action installs the pinned Claude Code instead. Everything the programs print goes to the job log with workflow commands off (between `::stop-commands::` and a token new each run), so a file name in the pull request cannot write an annotation or a command.
4. Writes the config and the custom instructions to files in the run's folder, from git objects of the pull request's base commit (a pull request with `config-from: base`, fetched when the checkout lacks it) or of the checked-out commit (every other case), and passes them with `--config` and `--instructions`.
5. On same-repository pull requests and pushes, unless review is off, reads the workflow selection or the config's reviewer list (`doctor --json`). The first log line names the mode. A second line explains a scanners-only run.
6. Runs `npx -y openqodex@<version> doctor --install`, which installs the scanners this repository's files call for and waits. A failure here is handled like a scan that could not run (below), and nothing else runs.
7. The review: installs Claude Code at `claude-code-version` when needed (npm runs from the runner's temporary folder, never from the checkout, so the pull request's `.npmrc` does not apply), and runs `npx -y openqodex@<version> review --reviewer-web off --base <base> --report-dir <folder>`, with `--config`, `--instructions`, `--instructions-ref` and `--block-on-severity` when they apply. It passes a workflow override with `--reviewer`. Otherwise it leaves the choice to the config and passes `--reviewer claude` only when the list is known to be empty. `--reviewer-web off` turns the reviewer's web tools off for this run whatever the config says, and the Action never edits a file. The report comes from the new folder under the runner's temporary folder that this run named, never from `.openqodex/` in the checkout, where a pull request could commit a report of its own.
8. The scan: `npx -y openqodex@<version> scan --base <base> --format sarif --report-dir <folder>`, with `--config` from step 4 when there is one. It runs in the scanners-only mode, and in the review mode when the review did not complete or no reviewer could start, always without the key. The SARIF and the scan's files go to a new folder under the runner's temporary folder, never into the checkout. With `--report-dir` and the config and instructions of step 4, `doctor`, the scan and the review create, read and write nothing under `.openqodex/` in the checkout, on every event, so a commit that makes `.openqodex/reviews`, `.openqodex` or a file under it a link cannot stop them or turn a blocking finding into a tool failure. The base is the pull request's base commit; on a `push` event it is the commit the push replaced, or, for a push that creates a branch, the merge base with the repository's default branch. Any other event has no base: the first output line says so and the scan uses its default scope.
9. Writes the outputs and the job summary.
10. Uploads the SARIF to code scanning, when `upload-sarif` is `true` and a report was written.
11. Fails the job on a blocking finding, on `review: required` without a complete review, or on a tool failure with `fail-on-tool-error: true`.

How each review ends:

- Complete: the job summary is the report. The job fails when a finding meets the block severity.
- Incomplete: the reviewer started and did not finish, for example at its time limit, on a refused key, or when every entry of the list failed after one had started. The reviewer may have stopped before it checked any scanner finding, so the job also runs the scan. The summary starts with "The review did not complete" and the reason, then this run's partial report, whose findings passed every check, then the scan's report. The SARIF uploaded to code scanning is the scan's, since it holds every scanner finding; the partial review's findings are in the summary. A finding at the block severity in either report fails the job, under `auto` and `required` alike. Otherwise `status` is `tool-failed`.
- Unavailable: no reviewer could start (no key and no login, or Claude Code could not be installed). The job runs the scanners instead, says why in the summary and a warning annotation, and uploads the scanner findings. A blocking scanner finding fails the job; otherwise `status` is `tool-failed`.
- Skipped: nothing to review after the config's exclusions. The job passes, also under `required`.

A report counts only with the exit code that goes with it: 0 or 1 for a complete review, 2 for an incomplete one. A review that ends any other way (a crash, a kill, or a failure after it wrote its report) is a tool failure whatever its report says: `reviewed` is `false`, the job also runs the scan, and a blocking finding in that report still fails the job. Whether the reviewer started, which tells incomplete from unavailable, comes from the `reviewer.json` that `review` writes in the run's own folder, never from what it printed.

A blocking finding fails the job whatever `fail-on-tool-error` says. An incomplete or unavailable review fails the job only under `fail-on-tool-error: true` or `review: required`.

The scan exits 1 only when `block-on-severity` or the config's `review.block_on_severity` is set and a finding on a changed line meets it. Without either, the job never fails on findings. A suppression comment the change adds, such as `# nosec`, and a changed scanner settings file each count as a minor finding, since nobody reviews them here; `scanners` lists the comments. A scan that fails for its own reasons, for example on a config file it cannot read, exits 2; a scan killed by a signal or ending with any other code counts as exit 2 too. The same holds when the scanner install fails. The job then shows a warning annotation titled "OpenQodex did not run" with the last line OpenQodex printed (control characters and colon runs removed), writes the same line to the job summary with every markdown and HTML character escaped, and sets `status` to `tool-failed`. It does not fail unless `fail-on-tool-error` is `true`.

## What the review mode sends, and the limits of the key's protection

With no override or list, the reviewer is Claude Code. With a list, the Action tries the entries that can run here in order, and a usage limit or a model that cannot serve moves the review to the next one, so one run can send the review data to more than one model service. Claude Code sends the review brief and the files it reads to Anthropic's API under your key, as any Claude Code session does; Codex sends them to OpenAI under the runner's Codex login. Antigravity uses the runner's Google login. Keyed providers receive the review data at the addresses above. The reviewer's web tools are off in the Action. Secrets the scanners found are redacted in the copy of the change the reviewer reads; a secret no scanner matched is not.

Only the `review` command gets the selected keys. The script never prints them or writes them to a file. Inside the review, scanner processes get a restricted environment without those keys.

One limit remains: the `review` process itself holds the key while it runs the scanners on the pull request's files, and a list of environment variables is not a wall between processes that run as the same user. What keeps the key away from the pull request's code: the built-in scanners read the code and never run it; no custom scanner runs on a runner, since its approval lives on the machine that gave it; and the reviewer has no shell. A pull request can still quiet a scanner on its own lines, with an inline suppression comment or a scanner settings file ([issue 28](https://github.com/openqodex/openqodex/issues/28)).

## Config

Outside a pull request, and with `config-from: head`, the Action uses the config the checked-out commit holds, read from its git objects as above. Custom scanners need an approval stored on the machine that runs them. The runner has none, so the Action lists custom scanners as `untrusted` and skips them.

## Pre-commit

The repository also ships a pre-commit hook for the pre-push stage. Add this to `.pre-commit-config.yaml`:

```yaml
repos:
  - repo: https://github.com/openqodex/openqodex
    rev: v0.29.3
    hooks:
      - id: openqodex-scan
```

Then install the pre-push hook:

```
pre-commit install --hook-type pre-push
```

The hook runs `npx -y openqodex@<version> scan` on the commits not yet pushed plus the working tree. It stops the push only when the scan exits 1. As in the Action, an added suppression comment and a changed scanner settings file count as minor findings. A scan that fails for its own reasons never stops the push. The hook needs Node 22, npx and `sh` on your machine.
