# OpenQodex for Claude Code

OpenQodex is open source AI code review that runs before you push. One command runs the scanners that fit your change on the lines you changed, then starts a separate reviewer: a fresh Claude Code or Codex process that checks every scanner finding and is given every changed line. Scripts check the reviewer's answer, write one report, and print a short receipt with the path of `report.html`.

## What the plugin installs

- The `openqodex` skill. It tells Claude to run one command, `openqodex review`, wait for it, show you the receipt it prints (the verdict, the deciding findings, counts for any remaining items, and the path of `report.html`), ask "Fix all, or tell me which?", and fix only the findings you name. Claude does not review the change itself.
- A push hook. Before Claude runs `git push`, the hook runs `openqodex hook check` through npx, pinned to the plugin's version. For a plain `git push` (also after one leading `cd <folder> &&`, with the folder as a full path or one starting with `./` or `../`, judged in that folder, and with its output trimmed, as in `2>&1 | tail -5`) it looks for a passing review of the commits your current branch adds to the remote. Uncommitted work does not count. With no remote or base branch to compare with, it looks for a review of your current work instead. For any other push command it says it cannot tell. It does not scan or review by itself, and in a repository with no OpenQodex settings file (`.openqodex/config.yaml`, or `.openqodex.yaml` at its root) it says nothing. The git pre-push hook that `openqodex init` adds gets every branch the push sends from git. When that hook is active, this one stays silent, unless the push has `--no-verify`. Both compare content, not commit ids: the commit the change starts from and the files it ends with. So a reworded commit still counts as reviewed. By default this hook never stops a push: it adds a line saying whether the change was reviewed. When `.openqodex/config.yaml` sets `review.block_on_severity`, it denies the push unless a finished review of that change passed.
- The code graph's MCP server. Claude Code starts `openqodex mcp` through npx, pinned to the plugin's version, for the repository of the folder it starts it in. Its tools answer who calls a function, what implements it, how two parts connect and what a change reaches, from a graph built on your machine; it talks to Claude Code over stdio only and opens no port.

## How to use it

Say to Claude:

```
review my change with openqodex
```

The change is the commits not yet pushed plus everything uncommitted. To review the whole repository instead, say "review the whole repo with openqodex". It can take minutes. On the 2026-10-09 benchmark run, a review of a small change took about two minutes with Claude Code.

## What it needs

Claude Code or Codex, installed and logged in: the reviewer runs on that login, on your own plan. No other key and no account. OpenQodex needs Node 22 or newer and git, on macOS or Linux. On Windows, use WSL.

## Where the report goes

Each run writes a folder under `.openqodex/reviews/` in your repository, with `report.html`, `report.md`, `report.json` and `report.sarif`. The report says which reviewer ran.

## What it runs and sends

The hook and the skill run the `openqodex` package from npm, pinned to one version. The reviewer process sends the brief and what it reads to the model your Claude Code or Codex login uses. Which agent and model review is the project's choice, `review.reviewers` in `.openqodex/config.yaml`. By default the reviewer can also search the web; `review.reviewer_web: off` in the same file removes that. The built-in scanners download on first use into `~/.openqodex/tools/`, each pinned to one version. semgrep fetches its rule packs from the Semgrep registry on each run. At every review and scan of a change, osv-scanner reads every supported lockfile in the repository. It skips the paths you exclude. It sends the names and versions of the dependencies in them to osv.dev. It never sends code. kubeconform downloads Kubernetes schemas, and cargo-deny downloads the RustSec advisory database. OpenQodex and the built-in scanners send no code anywhere. A custom scanner named in `.openqodex/config.yaml` never runs until you approve it with `openqodex trust`, and then does whatever its own command does. The privacy page lists every network use.

## Learn more

- Docs: https://github.com/openqodex/openqodex/tree/main/docs
- Security: https://github.com/openqodex/openqodex/blob/main/docs/security.md
- Privacy: https://github.com/openqodex/openqodex/blob/main/docs/privacy.md

Licensed under Apache 2.0.
