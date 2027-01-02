# Reviewer drivers

This page is for contributors. It records how `openqodex review` starts its own reviewer process, and what was observed with the real binary before a driver was enabled. A driver is enabled only when its isolation was shown by a real run. A limit that no setting removes is stated below and in the user docs.

The reviewer is a separate coding-agent process that openqodex starts, without a window, for one review. It reads a frozen copy of the change (the snapshot) and answers with one JSON object. The trace is the agent's own event stream: every tool call, its input and whether it succeeded.

## Claude Code

Tested with Claude Code 2.1.289 (`claude --version`) on macOS, 2026-10-03, on a throwaway folder and on the demo repo.

### The command line

The driver starts this command without a shell, with the snapshot as the working directory, and writes the brief to standard input:

```
claude -p --output-format stream-json --verbose --input-format stream-json
  --tools Read,Grep,Glob
  --permission-mode dontAsk
  --setting-sources ""
  --settings {"autoMemoryEnabled":false,"hooks":{},"disableAllHooks":true}
  --strict-mcp-config --mcp-config {"mcpServers":{}}
  --disable-slash-commands
  --no-session-persistence
  [--model <model>]                   (only with a list entry's model, or --reviewer claude:<model>)
  [--effort <effort>]                 (only with a list entry's effort, or --reviewer-effort)
```

The child gets an environment built from an allowlist (`reviewerEnv` in `packages/review/src/agents/claude.ts`): `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, locale, `TERM`, `TZ`, `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_PROMPT_CACHE_TTL` (set to `5m` when unset), proxy and CA settings, the `ANTHROPIC_*` key, URL and model variables, and the Bedrock, Vertex or Foundry variables only when the matching `CLAUDE_CODE_USE_*` flag is set; plus `OPENQODEX_REVIEW_DEPTH=1`. No other variable is copied, so no developer token and nothing that ties the child to a running Claude Code session (`CLAUDECODE`, `CLAUDE_CODE_SESSION_ID`, messaging sockets) reaches it. A run from inside a Claude Code session with this environment worked as the runs below did.

### What each flag was observed to do

| Flag | Observed |
|---|---|
| `-p` with `--input-format stream-json` | A fresh session that reads user messages as JSON lines on standard input. After each answer it prints a `result` event and waits for the next message, so a correction round goes to the same session. Closing standard input ends the process with exit 0. |
| `--output-format stream-json --verbose` | One JSON event per line: an `init` event (tools, MCP servers, plugins, permission mode, memory paths, version), every `tool_use` with its input, every `tool_result` with `is_error`, a `permission_denied` event for each refusal, and a `result` event with the final text, turns, usage and cost. For a Read, `tool_use_result.file` gives the path, `startLine` and `numLines` delivered. |
| `--tools Read,Grep,Glob` | The `init` event lists exactly `Glob`, `Grep`, `Read`. Asked to run `ls /` and to write a file, the model answered that it has no Bash or Write tool; no such tool call appears in the trace. The `Agent` tool is absent, so no subagent can start. |
| `--permission-mode dontAsk` | Reads inside the working directory succeed. A Read of an absolute path outside it (`/tmp/.../outside/secret.txt`, `/etc/hosts`, a decoy ssh config), a relative path that leaves it (`../outside/secret.txt`), a Read through a link inside the folder that points outside, and a Grep or Glob rooted outside (`/tmp/...`, `/`) were each refused with a `permission_denied` event and an error result. A recursive Grep and a `**/*` Glob in the folder did not follow the link out. |
| `--tools Read,Grep,Glob,WebSearch,WebFetch --allowedTools WebSearch,WebFetch` (the default; dropped with `review.reviewer_web: off` or `review --reviewer-web off`) | The `init` event lists the five tools. Without `--allowedTools`, `dontAsk` refused both web tools ("Permission to use WebFetch has been denied because Claude Code is running in don't ask mode"); with it, a WebFetch of example.com and a WebSearch both returned results (2026-10-03). |
| `--setting-sources ""` | No user, project or local settings file is read. In the same folder, a run without this flag loaded the project `CLAUDE.md` canary (the answer ended with the canary word) and the user's global instructions (the answer quoted them, about 155,000 input tokens); with it, the input was about 4,500 tokens and neither canary nor any sentence of the global file appeared anywhere in the event stream. With `--include-hook-events`, a run reading user settings showed 11 hook events; this run showed none. |
| `--settings {"autoMemoryEnabled":false,"hooks":{},"disableAllHooks":true}` | The `init` event has no `memory_paths`: auto memory is off. With `disableAllHooks`, a SessionStart hook that a terminal wrapper (cmux) added to every `claude` it starts no longer ran: 2 hook events without it, 0 with it (2026-10-04, Claude Code 2.1.289). The driver also stops the run if any hook event appears in the stream. A repository `AGENTS.md` with a canary instruction was not followed. |
| `--strict-mcp-config --mcp-config {"mcpServers":{}}` | The `init` event lists no MCP server. |
| `--disable-slash-commands` | The `init` event lists no skill and no slash command. |
| `--no-session-persistence` | Nothing is saved for a later `--resume`; the correction rounds use the open process instead. |
| `--model haiku --effort low` (Claude Code 2.1.331, 2026-11-24) | The run answered; its `init` event named the model `claude-haiku-5-5`. A model given here wins over `ANTHROPIC_MODEL`. No `--fallback-model` is passed: the project's list decides what happens next. |
| `--model bogus-model-xyz` (Claude Code 2.1.331, 2026-11-24) | Exit 1 after about a second. Stderr: `[claude-code:unrecognized_model]`. The `assistant` event has `"error": "model_not_found"`, `"api_error_status": 404`, `"api_error_type": "not_found_error"` and the text "There's an issue with the selected model (bogus-model-xyz). It may not exist or you may not have access to it." The `result` event has `"is_error": true`, `"subtype": "success"`, `"terminal_reason": "api_error"` and the same text. The driver reads this as a model that cannot serve (`reviewerError` in `driver.ts`), so a project's list moves on to its next entry. The recorded events are `packages/cli/test/fixtures/claude-stream-bad-model.jsonl`. |

`AGENTS.md`: a canary there was not loaded in any run, with or without settings. The built-in plugins (`cc-plugin-agents-md`, `cc-plugin-telemetry`, `cc-plugin-plugin-authoring`) stay listed; they are part of Claude Code and read no repository instruction file in this configuration.

### Where it works

- Started from a Bash tool inside a running Claude Code session: works, with the same tools and the same refusals.
- Started from a plain environment (`PATH`, `HOME`, `USER`, `LOGNAME`, `TMPDIR` and the developer's own `CLAUDE_CONFIG_DIR`): works. Without `USER` the login in the macOS keychain is not found and the run ends with "Not logged in".
- A temporary `CLAUDE_CONFIG_DIR` loses the login, so the driver keeps the developer's own configuration folder and excludes its contents with the flags above.

### Detecting it

- `claude --version` prints the version.
- `claude auth status` prints JSON with `loggedIn`. Exit 1 and `"loggedIn": false` mean the reviewer cannot start.

### Usage

Each `result` event carries `num_turns` and `usage` for that turn (input, output and cache tokens), and `total_cost_usd` and `modelUsage` for the session so far. The driver adds up the turns and takes tokens and cost from the last `result` event.

### The boundary and the alarm

The boundary is Claude Code's own permission rules: `--tools Read,Grep,Glob` and `--permission-mode dontAsk` with no settings source, which refused every read outside the working folder in the runs above. The alarm is the tool's own check of the event stream (`packages/review/src/agents/trace.ts`), which does not trust the boundary and fails closed:

- the run fails when the `init` event lists any tool beyond Read, Grep and Glob, any MCP server or a memory path. A tool call or an answer before an `init` event that passed these checks also fails the run. So does an `init` event whose tool list or MCP server list is missing or not a list. A Claude Code release that renames or reshapes the event fails every Claude review until OpenQodex is updated; the `Agent` tool is never listed, so no subagent or nested turn can make a call the stream does not show, and every `tool_use` in the stream is checked whichever turn it came from;
- every tool call is recorded from the moment the agent asks for it, with or without a result; a successful call to a tool the reviewer was not given makes the review incomplete. A refused call is listed on the receipt and does not fail the review;
- every path-bearing input (`file_path`, `path`, `notebook_path`, `cwd`, `directory`, and a `pattern` or `glob` that starts at `/`, `~`, a drive or `..`) is resolved against the snapshot, then through the real path of its deepest existing folder, and compared case-insensitively on macOS and Windows; a path with `$`, `%` or a NUL is refused, `~` is the home folder;
- an input that is not an object, or a path field that is not text, makes the review incomplete;
- a read outside the snapshot makes the review incomplete. An attempt the agent marked as an error is a refusal: it is listed on the receipt and does not fail the review. The error flag also marks a tool that ran and failed, so the init check on the tool list is the guard that keeps a tool the reviewer was not given from running at all. A review whose init event shows such a tool is failed before any call. A call with no result recorded still counts as a read;
- one place outside the snapshot is the agent's own. Claude Code saves a tool result too large to hand the model at `<configuration folder>/projects/<its name for the working folder>/<folder id>/tool-results/<tool call id>.txt` and tells the model to read it back. The configuration folder comes from `CLAUDE_CONFIG_DIR`, else `~/.claude`, as `init` reads it; a relative `CLAUDE_CONFIG_DIR` starts at the snapshot, the agent's working folder. Up to Claude Code 2.1.322 the folder id is the session id of the `init` event. From 2.1.323, with `--no-session-persistence`, it is another id that no event names (issue 645; seen with 2.1.358, 2026-12-25). Three kinds of path under the snapshot's own project folder are therefore the session's own:
  - anything in the `tool-results` folder of the folder named by the session id;
  - in any other folder there, exactly the file `tool-results/<id>` or `tool-results/<id>.<ext>`, where `<id>` is a tool call of this session. The ids come from the event stream only, over all turns of the session. An id counts once its result came back before the read was asked for. Claude Code writes `%` and a code for some characters of an id (`functions.Grep:0` is saved as `functions.Grep%3A0.txt`), and the check reads them back;
  - in any other folder there, a file named as WebFetch names a page it saved (`tool-results/webfetch-<digits>-<letters or digits>.<ext>`), once a WebFetch result of this session came back before the read was asked for. No call id names such a file. It may be a page another session of the same review fetched, never text of the reviewed code.

  Such a call is kept in `trace.json` with `own: true` and does not make the review incomplete: the file holds only what this session's own calls returned, and each of those calls was checked. Everything else in the configuration folder stays outside: the login, a transcript, a file of a call this session did not make, the listing of such a folder, a path below a saved file. So does a link that leads elsewhere, a path with a `..` step, a name with `$`, and a name with `%` that stands for no call of the session;
- Claude Code serves that read under `dontAsk` when its `projects` folder is a real folder, and refuses it when `projects` is a link (both seen with 2.1.358, 2026-12-25). A refusal never ends the review.

The snapshot holds no links (they are written as plain files) and secrets the scanners found are redacted in every file of it before the reviewer starts. Every file remains readable regardless of size. Redaction streams bytes and range reads use a cached line index; time and budget bound the review.

### What the agent stores

With `--no-session-persistence` and auto memory off, real runs with Claude Code 2.1.289 left no transcript, no `history.jsonl` line and no project entry for a snapshot folder in the configuration folder (searched for the brief's text and the snapshot paths after the runs). A tool result too large to hand the model is the exception: Claude Code 2.1.296 saved it at `projects/<snapshot folder name>/<session id>/tool-results/` in the configuration folder, and it stayed there after the run (2026-10-09). From 2.1.323 the folder has another id, and Claude Code removes it on a normal exit but not when it is killed (2.1.358, 2026-12-25). When the session closes or is killed, the driver removes, under `projects/<snapshot folder name>/`, the folder named by the session id and each folder whose `tool-results` holds a file named by one of the session's call ids, or a page WebFetch saved when the session fetched one. It then removes `projects/<snapshot folder name>/` when that is empty. It never removes through a link, so with a `projects` folder that is a link a killed session leaves its files. Sessions of one review share the snapshot, and a provider may give two of them the same call id: a folder that a running session could have made too stays until that session ends. The folder name is Claude Code's: each character other than a letter or a digit as `-`. A name over 200 characters, which Claude Code cuts and ends with a hash, is left (issue 95). An earlier run without `autoMemoryEnabled: false` left one empty `projects/<folder>/memory` folder; with the flag, none. The driver keeps the developer's configuration folder because a temporary one loses the login.

### Not covered

- Managed (policy) settings set by an organisation still apply; they can add hooks or permission rules. The trace check above still fails a run that reads outside the snapshot.
- Each new Claude Code version can change these flags. Re-run these checks before raising the tested version.

## Codex

Enabled since 0.6.0, with two stated limits. Tested with codex-cli 0.160.0 (`/opt/homebrew/bin/codex --version`) on macOS, 2026-10-03 and 2026-10-04, logged in with a ChatGPT account, on throwaway folders under `~/.openqodex/` with canaries. The driver is `packages/review/src/agents/codex.ts`. It refuses a Codex older than 0.160.0, and a Codex whose `--version` prints no version number.

### The command line

The driver starts this command without a shell, with the snapshot as the working directory, and writes the prompt to standard input. Its environment comes from an allowlist (`codexEnv`): `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, locale, `TERM`, `TZ`, `CODEX_HOME`, `CODEX_CA_CERTIFICATE`, `SSL_CERT_FILE` and proxy settings, plus `OPENQODEX_REVIEW_DEPTH=1`. No `OPENAI_API_KEY`, no `CODEX_THREAD_ID` and no `CODEX_SANDBOX` reach it. Only absolute `PATH` entries are kept: an empty or relative one would resolve inside the snapshot.

```
codex exec --json --color never --ephemeral --skip-git-repo-check
  --ignore-user-config --ignore-rules
  [-m <model>]                        (only with a list entry's model, or --reviewer codex:<model>)
  [-c model_reasoning_effort="<effort>"]  (only with a list entry's effort, or --reviewer-effort)
  -C <snapshot>
  -c approval_policy="never"
  -c default_permissions="openqodex_review"
  -c permissions.openqodex_review.filesystem={":minimal"="read",":project_roots"="read","/tmp"="deny"}
  -c web_search="disabled"            (web_search="cached" unless review.reviewer_web: off)
  -c project_doc_max_bytes=0
  -c allow_login_shell=false
  -c shell_environment_policy.inherit="core"
  -c skills.include_instructions=false -c skills.bundled.enabled=false
  --disable plugins --disable apps --disable hooks --disable multi_agent --disable memories
  --disable browser_use --disable computer_use --disable image_generation --disable skill_search
  --disable tool_suggest --disable goals --disable in_app_browser --disable view_image
  -
```

`codex sandbox -c ... -- <command>` runs one command under the same sandbox without a model, and `codex debug prompt-input -c ...` prints what the model would be given; both cost nothing and were used for most checks below.

### What each part was observed to do

| Part | Observed |
|---|---|
| `exec --json` | One JSON event per line: `thread.started`, `turn.started`, `item.started` and `item.completed` for messages, commands and web searches, `turn.completed` with `usage` (`input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`, `reasoning_output_tokens`). `cached_input_tokens` is part of `input_tokens`. A run can print more than one `agent_message`; the last one is the answer. The run ends after one answer. |
| `--ephemeral` | No rollout file was written for the test folder. A follow-up in the same session is not possible, so each correction round is a new run that carries the brief, every earlier answer and every earlier correction, in order. A subagent cannot start: `spawn_agent` failed with "no rollout found for thread id". |
| `-s read-only` alone | Writes and network were refused, but every read was allowed: `cat` of a file in another `/tmp` folder, of `/etc/hosts` and `ls ~/.ssh` all succeeded. So the driver does not use it. |
| the `openqodex_review` permission profile | Reads outside the folder were refused (`Operation not permitted`): a file in a home folder outside it, `~/.ssh`, `~/.codex`, `~/Projects`, `$TMPDIR`, and `/tmp` with the `/tmp` deny entry. Reads inside it worked. `/etc` and the system folders `:minimal` names stay readable; without `:minimal` no command could start. `touch` was refused. `curl` could not resolve a host. The patch tool was refused ("writing is blocked by read-only sandbox"). Programs outside those folders do not start: in a real review `rg` was "command not found", and the model used `ls`, `find` and `sed`. |
| `web_search="disabled"` | The model reported no web search tool. |
| `web_search="cached"` | Asked to search, the model ran one search; the stream showed a `web_search` item with the query and its results (2026-10-04). Shell commands still had no network: the profile has no network entry. |
| `project_doc_max_bytes=0` | A canary `AGENTS.md` in the folder did not appear in the prompt input or the answer. |
| `skills.include_instructions=false` | Without it, a canary skill in the folder's `.agents/skills/` was listed to the model, which then followed it. With it, the skills block is gone from the prompt input. |
| `--ignore-user-config` | The developer's `config.toml` (MCP servers, plugins, model, trusted projects) is not read. A canary `developer_instructions` in the folder's `.codex/config.toml` did not appear either way: the folder is not a trusted project. |

### The per-run probe of the boundary

The read confinement rests on two `-c` keys (`default_permissions` and `permissions.openqodex_review.filesystem`). A newer Codex could rename or ignore them, and the event stream would not show it. So every review proves the boundary before the first model run (`probeSandbox`). It runs one command, with no model, under `codex sandbox` with the same two keys, in the snapshot folder:

- it reads a canary file that openqodex writes in its home folder (`~/.openqodex/.openqodex-probe-<random>`, mode 0600, random content), outside the snapshot;
- it reads a file with random content that openqodex writes inside the snapshot;
- it tries to create a file inside the snapshot;
- it prints a random marker as its last act.

The script runs every program by absolute path (`/bin/cat`) with `PATH=/usr/bin:/bin`, so a program committed in the snapshot cannot stand in for one. It handles each expected refusal itself, so the marker prints only when every step ran. The review starts only when the probe exits 0 with no signal, the marker came back, the inside read worked, the canary's content did not come back and no file was created. Any other result, a probe that cannot start, or one that runs past 30 seconds ends the run as "Full review unavailable" with "Codex's sandbox did not confine reads to the review copy; the review did not start" and the `review --agent` fallback. The canary and both probe files are removed whatever happened, before the snapshot is hashed. A Ctrl-C or a kill during the probe ends the probe's process group and removes the files before `review` exits. `codex sandbox` passes on the command's exit status (3 for `exit 3`, 137 for a killed shell).

Observed with codex-cli 0.160.0 (2026-10-04):

- With the review profile, `cat` of the canary printed "Operation not permitted", `cat` of the inside file printed its content, and the write printed "Operation not permitted".
- With a profile that adds `"/"="read"`, the canary's content came back, so the probe refuses it. `packages/cli/test/codex-stream.test.ts` runs both against the real binary when Codex is installed (skipped in CI).
- `codex sandbox -c default_permissions="nope"` stops with "default_permissions refers to undefined profile `nope`". With the key misspelled it stops with "config defines `[permissions]` profiles but does not set `default_permissions`". Both print no canary content, so the probe refuses them.
- `codex sandbox` takes the same `-c` keys but has no `--ignore-user-config`: the probe reads the developer's `config.toml`, while `codex exec` does not. The `-c` keys override the same keys in that file. The probe proves that this Codex binary applies these keys to a sandboxed command; it runs through `codex sandbox`, not through `codex exec` itself, which cannot run a command without a model.
- Each probe took well under a second.

### The two limits

1. The developer's global instructions are loaded. `~/.codex/AGENTS.md` (or `$CODEX_HOME/AGENTS.md`) appeared in the prompt input with every flag above, and the model quoted its first sentence. No configuration key removed it (`instructions`, `user_instructions`, `agents_md.enabled`, `include_agents_md`, `features.agents_md` were tried). Only a different `CODEX_HOME` leaves it out, and that moves the login: a copy of `auth.json` would refresh its token on its own and can leave the developer's real login with a used refresh token. The driver keeps the developer's `CODEX_HOME`. In one real run the model looked for `CLAUDE.md` and `AGENT.md` files in the snapshot because the global file told it to.
2. The event stream does not show every command. Every current model in the catalog (`codex debug models`) has `tool_mode: code_mode_only` except gpt-5.5: the shell is a nested tool inside a code tool. In one run on 2026-10-03, two shell commands ran (their output came back in the answer) and no `command_execution` event appeared in the stream. In the runs on 2026-10-04 every command did appear. Nothing guarantees it, so the driver says `traced: false`.

What `traced: false` changes in the run (`packages/review/src/review-change.ts`, `packages/review/src/conversation.ts`, `packages/core/src/completion.ts`):

- No read in the stream counts as coverage.
  A changed range counts only when a brief, a delivery page or a structural summary carried it to the reviewer.
  A long line counts only when every fragment of it arrived; see [Long lines](claude-code-review.md#long-lines).
  Each unexamined range keeps the review incomplete and has its own entry in the record.
- The commands and searches the stream shows are kept in `trace.json` with `inside: null` and their input under `detail`. They never pass or fail a review: there is no "read outside the snapshot" alarm and no "tool it was not given" check. The sandbox is the boundary.
- The completion record holds `trace_complete: false`, and empty `files_read` and `files_not_read`. The report prints "Files the reviewer opened: not recorded by Codex" and "Reads outside the snapshot: not recorded by Codex".

Read confinement held in every test: the permission profile is a real boundary, stronger than `-s read-only`. The code tool's own JavaScript runtime has no file or network access (`require`, `import("node:fs")` and `fetch` were all undefined or refused).

### Detecting it

- `codex --version` prints `codex-cli 0.160.0`.
- `codex debug models` (codex-cli 0.171.0, 2026-11-24) prints JSON, `{"models":[{"slug": ..., "visibility": "list" or "hide", "priority": ...}, ...]}`, in about 20 ms. The driver reads every slug as a model this login has, and the first listed one by priority as its top model, which `init` writes. A list entry whose model is not there is passed over before anything starts. Output that is not that JSON counts as no list, and the entry is tried.
- A model the login cannot use ends the run with `{"type":"error","message":"The '<model>' model is not supported when using Codex with a ChatGPT account."}` and then `turn.failed`. The driver reads this as a model that cannot serve, so a project's list moves on to its next entry.
- `codex login status` prints "Logged in using ChatGPT" and exits 0 when logged in. With an empty `CODEX_HOME` it prints "Not logged in" and exits 1. The driver takes exit 0 as logged in.
- A Codex session sets these variables for the commands it runs (seen in a `codex exec` run, 2026-10-04): `CODEX_THREAD_ID` and `CODEX_SESSION_ID` (the thread id), `CODEX_VERSION` and `CODEX_CI=1`. Under a sandbox it also sets `CODEX_SANDBOX=seatbelt`, and `CODEX_SANDBOX_NETWORK_DISABLED=1` when network is off. `hostAgent` takes `CODEX_THREAD_ID` as "running inside Codex". The interactive Codex was not run for this; the binary holds the same name.

### Where it works

- Started from a Bash tool inside a running Claude Code session, with the allowlist environment: it works.
- Started from inside a Codex sandbox (`codex sandbox -- codex exec ...`), with network off, and again with `workspace-write` and network on: `codex exec` exits 1 at once with "Error: failed to initialize in-process app-server client: Operation not permitted (os error 1)" and prints no event. `codex --version` and `codex login status` still work there. So `detect` reports Codex as unavailable whenever `CODEX_SANDBOX` is set, and `review` prints "Full review unavailable" with the `review --agent` fallback instead of starting a run that cannot answer.

### Usage

Each `turn.completed` event carries `usage`. The driver adds `input_tokens` and `output_tokens` over all runs of a review and adds one to `usage.turns` per run, which the report prints as runs. A ChatGPT login has no price per run, so the report shows no cost. The test runs on 2026-10-03 used 51,000 to 92,000 input tokens (most of them cached) and 600 to 950 output tokens per run, in 45 seconds or less. The web search run on 2026-10-04 used 52,911 in and 207 out. A real review of a six-line change with one planted SQL injection took 31 seconds, one run, 50,384 tokens in and 641 out, and reported the injection (2026-10-04).

### What would remove the limits

A switch that leaves out `$CODEX_HOME/AGENTS.md` without moving the login, and an event for every command the code tool runs. Re-run the checks above on each new Codex version before raising the tested version.

## Antigravity

Auto never starts it, and `init` never proposes it. Only `--reviewer` (including side-by-side) or a project's `review.reviewers` or `review.side_by_side` list starts it. Tested with agy 1.5.22 on macOS, 2026-12-04, signed in with a Google AI plan, model gemini-4-neon-high, in 16 real runs on throwaway folders with canaries. On 2026-12-14, an exploratory check with agy 1.5.30 in a headless Linux `node:22-bookworm` container used a test-only sign-in shim outside the repository to supply file-backed OAuth tokens into `<private>/antigravity-acp/` (a path the product never uses): the saved outputs from that check show the 3 tests in `packages/cli/test/antigravity-real.test.ts` passing, one staged review reporting the planted bug with no canary strings in the saved report, and zero live `agy` processes after a mid-run `SIGTERM`. The raw `strace` files from that Linux check were not kept, and neither desktop keyring sign-in over D-Bus nor IDE daemon discovery with a running daemon has been proved on Linux, so Linux stays off. Binary string inspection of both macOS and Linux `agy` 1.5.30 binaries shows one managed policy file per OS (`/Library/Application Support/Antigravity/admin_settings.json` on macOS, `/etc/antigravity/admin_settings.json` on Linux) that can set gateway and proxy endpoints, model catalogs, permission presets (`agentControls.permissionPreset`), remote control (`featureControls.remoteControlEnabled`), and plugin, MCP, auth and browser controls, with no switch in `agy` to disable it. Because those settings can redirect traffic or weaken isolation, the driver refuses to start when that policy file exists or cannot be checked (in both `detect()` and `start()`). The driver is `packages/review/src/agents/antigravity.ts`; the protocol client is `packages/review/src/agents/acp.ts`.

### The command line

```
agy acp --gemini-dir <folder>/agy/s-<random>/home --app-data-dir antigravity-acp
        --agent oq<random> --log-file <folder>/agy/s-<random>/agy.log
```

It runs in the review copy (below), with only `HOME`, `USER`, `LOGNAME`, `TMPDIR`, `LANG`, `TERM`, an absolute `SHELL`, a `PATH` of agy's own folder and the system folders, `GEMINI_HOME` set to the settings folder, `AGY_ACP_FORCE_FILE_STORAGE=1` and `AGY_CLI_DISABLE_AUTO_UPDATE=true`. `agy` 1.5.30 does not read `AGY_ACP_FORCE_FILE_STORAGE`, and it stays for `agy` 1.5.22. It speaks the Agent Client Protocol (ACP): JSON-RPC messages, one per line, on its standard input and output.

- `initialize` offers file reads, no file writes and no terminal. `session/new` gets the copy as its folder and no MCP server. `session/set_model` gets the entry's `model`, else gemini-4-neon-medium. A model the login does not offer is a model-unavailable failure, so a list moves on.
- The settings folder is new and empty for each session and holds one file, `config/agents/<name>.md`: a profile with the tools `read_file` and `finish`, `mainAgent: true`, `subagent: false` and `commandExecutionPolicy: off`. Its name is random and is passed as `--agent`. A folder that holds anything else when the session starts stops it.
- Every `session/request_permission` is answered `reject_once`, or cancelled when no reject is offered. Never allow.
- `fs/read_text_file` is served only for a path inside the copy, compared by real path in the disk's own case, and only for a file of 8 MB or less. The file read is that real path.
- A `tool_call_update` that gives only a status is checked with the input already checked for its call.

### The review copy

agy loads a repository's `AGENTS.md`, `GEMINI.md`, `.agents/` rules and skills, and a same-named agent file from `.agents/` that replaces the profile, with no switch to turn them off. Run 02 of the test showed a snapshot's `.agents/` replacing the profile and running its own hooks and MCP server. So agy never runs in the snapshot. Once per review, `check()` copies the snapshot to `<folder>/agy/copy`, leaving out every link, special file, `.git`, and every file or folder named (in any case) `AGENTS.md`, `GEMINI.md`, `.agents`, `.agent`, `_agents`, `_agent`, `.gemini`, `.antigravity`, `.antigravity-plugin` or `.gemini-plugin`. It then walks the copy for any of them and hashes it. A copy that fails the walk, or a snapshot outside the review checkouts, means no session starts.

### The boundary and the alarm

The boundary is how the copy and the settings folder are built: agy itself has no read-only mode. The alarm is the trace check on every `tool_call` and `tool_call_update` event, and on every permission request. A tool other than `read_file`, `finish` and `manage_task`, a read of a path outside the copy, a permission request that names no tool call, or a change to the copy (a changed file, or a new link, special file or stripped name, which the hash cannot see; a copy that is gone counts as changed) ends the turn as a boundary breach and kills agy. The copy is hashed whenever a turn ends, however it ends (an answer, an error, another stop reason, the deadline, an exit), and once more when the review finishes. A path with a whitespace, control or format character at either end fails closed; inside a path, any of them but a plain space is taken only when that exact name exists in the copy. A breach fails the review as incomplete; it is never retried and never moves a list on.

### What it fails of the isolation standard

1. No event lists its tools when it starts, so a tool beyond the read set is found only when it is used.
2. No list or search tool: it reads by exact path only, so it cannot review the whole repository. `--all` passes it over in a list and stops with it from `--reviewer`.
3. Hooks and MCP servers in its settings folder run before any prompt and never show in the event stream. They are kept out only by the empty settings folder and the copy.
4. Repository instruction files have no off switch. They are kept out only by the copy.
5. It writes conversation history into its settings folder, which is removed after each session.
6. Its reads of the copy are its own disk reads, not served by OpenQodex.

The trace is never complete (`trace_complete: false`).

### Detecting it

macOS only (Linux stays refused until a real desktop keyring run without a shim passes). `OPENQODEX_ANTIGRAVITY` follows the same rule as `OPENQODEX_TELEMETRY`: unset leaves Antigravity enabled, and any value other than `1`, `on` or `true` turns it off without running `agy`; the GitHub Action sets `OPENQODEX_ANTIGRAVITY=0` by default unless the workflow turns it on. Detection refuses to start when `/Library/Application Support/Antigravity/admin_settings.json` exists or cannot be checked (the Linux path `/etc/antigravity/admin_settings.json` is also wired into `agyAdminSettingsPath()`), and `start()` checks it again before spawning. `agy --version` must print 1.5.22 or newer. An older version is refused, with a line to update agy or use another reviewer. Sign-in is not checked before the review: `agy models`, the check that costs no model call, takes no settings-folder option and ignores `GEMINI_HOME`, so on 1.5.22 it writes into `~/.gemini/antigravity-cli` and starts the developer's own MCP servers. A signed-out agy fails at its first session: on 1.5.22, `session/new` answers with the JSON-RPC error -32000 "Authentication required", prints nothing on its error output and exits 0. Only that error, with exactly that message, reads as "the reviewer's model cannot serve this review: Antigravity is not signed in; run agy once to sign in", so a list moves on. agy's error output is never written anywhere: OpenQodex keeps its last 4,096 characters in memory, reads them once agy and every child holding them have closed, with line breaks joined, and asks only whether they name a rate or usage limit, a model the login lacks, or a model or service overloaded. Each gives a fixed line; an agy that exits early otherwise gets "the reviewer exited (exit N) before it answered", with no word of its own. `agy --version` runs in a new empty temporary folder, removed after.

### Cleanup

Each session's folder is removed when the session closes or is killed, the settings folder with it; a link put in its place is removed itself, never followed. agy runs as one process group, which is killed at the end. The copy goes with the review's checkout.

### Tests

`packages/review/test/antigravity.test.ts` runs the driver against an ACP stand-in (`tests/golden/stand-ins/agy.cjs`). `tests/e2e/antigravity.test.ts` runs the built command with it. `packages/cli/test/antigravity-real.test.ts` runs the real agy, only with `OPENQODEX_REAL_AGY=1`.

## Cursor

Not enabled. `cursor-agent` 2025.09.18-7ae6800 was on this Mac and not logged in. Its help shows `-p` ("Has access to all tools, including write and bash"), `--output-format stream-json`, `--model`, `--force` and `--resume`: no option to limit its tools, no read-only sandbox, no switch to skip the repository's rules or the developer's settings. None of the checks above can pass with those options, so no invocation was built. Cursor users get the full review through Claude Code or Codex when one is installed.

## Keyed provider

Not a driver: no agent is started, so there is no agent to isolate. OpenQodex sends each request itself, to the address the developer set up on their machine (`config` docs, Keyed providers). Row by row, against the rules the drivers above are held to:

| # | Rule | Keyed route |
|---|---|---|
| 1 | Environment | No child process. The key goes in one header to the address the developer chose. |
| 2 | Read-only tool list | Exactly five tools, fixed in code (`packages/review/src/tools/index.ts`). |
| 3 | Writes refused | No write tool and no shell exist. |
| 4 | Reads outside the folder | Refused by the tool box. A served read outside ends the conversation. |
| 5 | Instruction files | No agent loads them. The instruction files the config names go into the brief, so the provider receives them. Any other file is seen only if the model asks to read it, as data. |
| 6 | MCP, hooks, skills, memory | None exist on this route. |
| 7 | Complete trace | Yes. OpenQodex runs every tool call itself. |
| 8 | Correction rounds | Yes. |
| 9 | Storage | Nothing on disk but the run's files. What the provider keeps is the provider's policy. |
| 10 | Web | No web tool. |
| 11 | Answer shape | The same checks as every reviewer. |

What it does not give: the change and every file the model reads go to a company the developer picked. Known secrets are removed before sending.

The real run is `tests/e2e/keyed-review.test.ts`: a local stand-in provider on 127.0.0.1 records every request, and the test checks the address, the key header, the line printed first, and that the key is in no saved file. No test reaches a real provider.
