# FAQ

## Do I need an API key or an account?

No key needed, and no account. By default the reviewer is Claude Code or Codex, on your own login and plan. You can add a provider reached by key. OpenQodex then calls that provider's model with your key. On macOS, Antigravity (`agy` 1.5.22 or newer) can review too when you name it. Without Claude Code, Codex, Antigravity or a keyed provider, there is no full review. The GitHub Action is the exception. Its review needs an Anthropic API key, a self-hosted runner with Codex logged in, or one with Claude Code logged in under `review: required`. The Action tries the config's reviewer list in order, and the first reviewer that can start reviews. Keyed providers are off in the Action. Codex needs the list to name it. `github-action` says when each reviewer can start.

## Can OpenQodex review pull requests and merge requests?

Yes. `~/.openqodex/bin/openqodex review '#42'` reviews a GitHub pull request and `~/.openqodex/bin/openqodex review '!42'` reviews a GitLab merge request from your machine. Pull request and merge request links (including self-hosted GitLab instances) work too. The GitHub Action reviews pull requests in GitHub Actions, and `gitlab-ci` covers merge request reviews and Code Quality reports in GitLab CI (including self-hosted GitLab). GitHub gives pull requests from forks, and Dependabot's, no repository secrets. Without a reviewer on the runner's own login, they get the scanners only. Under `review: required`, their job fails, unless the config's exclusions leave nothing to review. When the review completes, the job summary shows its report. Code scanning shows the uploaded findings on the pull request's changed lines. Code scanning on a private repository needs a GitHub Code Security licence. `github-action` and `gitlab-ci` have the workflows.

## Can I self-host OpenQodex?

Yes. OpenQodex has no server of its own. It runs on your machine, on GitHub-hosted or self-hosted runners, and on self-hosted GitLab instances (`gitlab-ci`). On your own server, the Node library's `reviewChange` reviews a change with your own model. `library` explains the server profile. Usage data goes to PostHog unless you turn it off. `telemetry` says how.

## Is OpenQodex the same as OpenAI Codex or Qodo?

No. Qodex makes OpenQodex. Codex is OpenAI's coding agent, and OpenQodex can use it as its reviewer. Qodo is a separate company.

## Does OpenQodex send my code anywhere?

Not through the built-in scanners. Their network use is listed in `security`: scanner downloads, Semgrep rule packs, dependency names and versions sent to osv.dev, Kubernetes schemas and the RustSec advisory database. The reviewer sends the brief and the files it reads to the model of its login: Claude Code, Codex or Antigravity. A keyed provider sends them to the address you set up on your machine. The brief includes any [convention files](config.md#convention-files) you chose. A custom scanner you approved does whatever its own command does. OpenQodex's own usage data is anonymous and never holds code; `telemetry` lists every field.

## Will it block my push?

Not by default. Without `review.block_on_severity` in `.openqodex/config.yaml`, OpenQodex only warns. Set that key to block pushes at a severity. `OPENQODEX_SKIP=1` lets one push through.

## Why did a scanner not run?

The report lists every selected scanner with a status and a reason. The usual reasons:

- The change holds no file it reads. brakeman reads only a file in a Rails app: a folder whose `Gemfile` or `Gemfile.lock` names rails and that holds `config/application.rb` or `bin/rails`.
- It is still downloading on first use. It joins the next run.
- It needs Ruby or Go, which OpenQodex does not install.
- The agent's sandbox cannot download it. Run `npx openqodex doctor --install` in your own terminal, inside the repository.

## Why is a finding missing that the scanner reports on my whole repo?

OpenQodex keeps only findings on the lines your change adds or edits. Findings elsewhere belong to code you did not touch. A finding the agent places outside the changed lines is listed separately and never counts toward the verdict.

## Why were findings in my test fixtures dropped?

Scanner findings in fixtures, mocks, stubs, fakes and snapshots are dropped by default, because those files hold throwaway data. Set `review.include_fixtures: true` to keep them.

## How do I leave files out of the review?

List globs under `review.paths.exclude`. A `**/` prefix does not match a file at the repository root. To match both, list `**/x` and `x`. `config` has the rules.

## Can I use a scanner that is not built in?

Yes, when it is compatible: it writes SARIF or one JSON document. You or your agent add it to `.openqodex/config.yaml` by its GitHub link. Then you approve it with `openqodex trust`. `custom-scanners` explains how.

## Does it change my repository?

The review writes only inside `.openqodex/`. Its `.gitignore` keeps the reports out of git, so the first run adds only `config.yaml`, `custom-instructions.md` and that `.gitignore` to `git status`; they are meant to be committed. The built-in scanners run with fixes switched off, and their caches live outside the repository. A custom scanner you approved does whatever its own command does. `init` in user scope keeps the Cursor and Cline rules it writes in the repository out of git with a local `.gitignore` beside each one.

## Where are the reports?

In `.openqodex/reviews/<time>-<id>/` in the repository: `report.html` to open in a browser, `report.md` to read as text, `report.json` and `report.sarif` for tools. A review prints the absolute paths of `report.html` and `report.md` when it ends. `.openqodex/latest.json` points at the newest one.

## Does it work on Windows?

OpenQodex runs on macOS and Linux. CI runs the gate on macOS and on Ubuntu Linux. No test runs on Windows or WSL.

On native Windows, `openqodex review` can find and start Claude Code as the separate reviewer, as `claude.exe` or as the `claude.cmd` file npm installs. Nobody has run that on a Windows machine yet. Codex is not offered as the reviewer on native Windows, because OpenQodex cannot yet check there that Codex reads only the review copy. When a timed-out reviewer is stopped, programs it started and left running after it exited are not stopped. Use WSL for a review you rely on.

## What is the code graph?

A map of your repository that OpenQodex builds on your machine, with no model. It records every function, class and type, and every call and import between them. A review gives the reviewer what your change reaches in the graph. You or your agent can also ask it questions, such as `openqodex graph callers <name>`. `graph` describes it.

## Does my agent get the code graph through MCP?

Yes, in Claude Code, Cursor and Codex CLI, and in the Cline CLI in user scope. `init` registers an MCP server named `openqodex` with each one. For Goose and the Cline VS Code extension, `init` prints the entry for you to add. Restart the agent after `init`. `agents` lists every file `init` writes.

## Does it work in Goose?

Goose can start a review. Another reviewer must be set up too, such as Claude Code or Codex. `init` writes a skill for Goose and a review section in the repository, and no hook. The section asks Goose to review before a push. The git pre-push hook still checks each push from a repository where `init` added it. This setup was built from Goose's documentation and has not been run against Goose.

## How do I remove it?

`npx openqodex init --uninstall` removes what `init` wrote. Delete `~/.openqodex/` to remove the scanners as well.
