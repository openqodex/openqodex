# GitLab CI and self-hosted GitLab

OpenQodex reviews merge requests on `gitlab.com` and self-hosted GitLab instances from your laptop and inside GitLab CI runners. It has no central server of its own.

## Reviewing a merge request from your laptop

Use `'!42'` or the merge request link to review a GitLab merge request, including self-hosted instances and nested subgroups:

```
~/.openqodex/bin/openqodex review '!42'
~/.openqodex/bin/openqodex review https://gitlab.example.com/group/subgroup/project/-/merge_requests/42
```

Quote `'!42'` in shells where `!` triggers history expansion.

OpenQodex fetches `refs/merge-requests/<iid>/head` from the matching git remote with git's own credentials. When the GitLab CLI (`glab`) is installed and signed in, OpenQodex reads the merge request's target branch, title and description through `glab`, and uses them only when `glab`'s merge request URL matches the remote the head was fetched from. Without `glab`, OpenQodex falls back to `--base`, `review.default_base`, or the remote's default branch, and reads commit messages for intent.

## Posting local check comments to GitLab merge requests

`openqodex comment` and post-push catch-up support `gitlab.com` out of the box through `glab`.

For a self-hosted GitLab instance, list its host name under `gitlab_hosts` in your machine config at `~/.openqodex/config.yaml`:

```yaml
gitlab_hosts:
  - gitlab.example.com
  - gitlab.internal.corp:8443
```

Self-hosted GitLab hosts stay in `~/.openqodex/config.yaml` and are never read from a repository's `.openqodex/config.yaml`, so an untrusted repository cannot steer `glab` to another host. Sign in to the host with `glab auth login --hostname gitlab.example.com`. OpenQodex posts or updates one comment per merge request under your own account using `glab api --hostname <host>` and reads no token.

## Running OpenQodex in GitLab CI

This repository ships a hardened runner script (`scripts/gitlab-ci-review.sh`) and a reusable template (`.gitlab/openqodex.yml`).

### Example: scanners only with Code Quality report

Add a job to `.gitlab-ci.yml`:

```yaml
openqodex:
  image: node:22
  variables:
    GIT_DEPTH: 0
    OPENQODEX_REVIEW: "off"
    OPENQODEX_BLOCK_ON_SEVERITY: "major"
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
  script:
    - bash scripts/gitlab-ci-review.sh
  artifacts:
    when: always
    paths:
      - openqodex-report/
      - gl-code-quality-report.json
    reports:
      codequality: gl-code-quality-report.json
```

`GIT_DEPTH: 0` fetches the full history so OpenQodex can diff against `$CI_MERGE_REQUEST_DIFF_BASE_SHA`. The script converts `report.json` findings into GitLab Code Quality JSON (`gl-code-quality-report.json`) so findings show inline on the merge request diff on both GitLab Free (CE) and paid tiers.

### Example: full review with an MR comment

Add `ANTHROPIC_API_KEY` (masked and protected) and optionally `OPENQODEX_GITLAB_TOKEN` (a project or group access token with `api` scope, masked) in GitLab CI/CD variables:

```yaml
openqodex:
  image: node:22
  variables:
    GIT_DEPTH: 0
    OPENQODEX_REVIEW: "required"
    OPENQODEX_POST_COMMENT: "true"
    OPENQODEX_BLOCK_ON_SEVERITY: "major"
  rules:
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
  script:
    - bash scripts/gitlab-ci-review.sh
  artifacts:
    when: always
    paths:
      - openqodex-report/
      - gl-code-quality-report.json
    reports:
      codequality: gl-code-quality-report.json
```

When `OPENQODEX_POST_COMMENT` is `"true"` and `OPENQODEX_GITLAB_TOKEN` is set, the script posts or updates one merge request note through `$CI_API_V4_URL` using the hidden marker `<!-- openqodex:ci-review -->`, so reruns edit the same note in place.

## Self-hosted runners, internal models and air-gapped environments

- **Self-hosted LLM providers (LiteLLM, vLLM, DeepSeek, OpenRouter):** Configure `providers` in `~/.openqodex/config.yaml` on the runner, set `OPENQODEX_ALLOW_PROVIDERS=1`, and optionally set `OPENQODEX_REVIEWER=<provider>:<model>` (or list the provider in `.openqodex/config.yaml`).
- **Pre-logged-in Codex or Claude Code on a self-hosted runner:** Set `OPENQODEX_REVIEW=auto` or `OPENQODEX_REVIEW=required` with no API key when the runner already holds a logged-in reviewer.
- **Air-gapped or offline runners:** Preinstall the scanners in your runner image with `openqodex doctor --install`, preinstall the `openqodex` package, and set `OPENQODEX_OFFLINE=1` and `OPENQODEX_BIN=/path/to/openqodex`. The script skips scanner downloads, passes `--offline --no-install`, and turns telemetry off (`OPENQODEX_TELEMETRY=0`).
- **Private CA certificates:** Set `SSL_CERT_FILE` or `CURL_CA_BUNDLE` on the runner so `curl`, `glab` and Node trust your self-hosted GitLab certificate.

## Security in merge request pipelines

- By default (`OPENQODEX_CONFIG_FROM=base`), the script reads `.openqodex/config.yaml` (or `.openqodex.yaml`), `.openqodex/custom-instructions.md` and `review.instructions_files` from `$CI_MERGE_REQUEST_DIFF_BASE_SHA` via `git cat-file` into a private temporary folder, never from the merge request checkout. Set `OPENQODEX_CONFIG_FROM=head` only if a repository intentionally lets merge requests change their own config.
- `ANTHROPIC_API_KEY` and `OPENQODEX_GITLAB_TOKEN` are removed from the script's environment at startup. Only `openqodex review` receives `ANTHROPIC_API_KEY`, and `OPENQODEX_GITLAB_TOKEN` is written to a mode-0600 temporary `curl` config file so it never appears in process arguments or scanner environments.
- Every executable (`git`, `node`, `npx`, `npm`, `curl`, `claude`, `codex`) is resolved strictly outside the repository, so a merge request cannot replace a binary on `PATH`.
- Reports are written to a temporary `--report-dir` outside the repository before being copied to `OPENQODEX_ARTIFACT_DIR`.

## Environment variables

| Variable | Default | What it does |
| --- | --- | --- |
| `OPENQODEX_REVIEW` | `auto` | `auto` (review when a reviewer can start, else scanners), `off` (scanners only) or `required` (fail unless the review completes). |
| `OPENQODEX_CONFIG_FROM` | `base` | `base` reads config and instructions from `$CI_MERGE_REQUEST_DIFF_BASE_SHA`; `head` reads from `HEAD`. |
| `OPENQODEX_BLOCK_ON_SEVERITY` | empty | `info`, `nitpick`, `minor`, `major` or `critical`. Overrides the repository config. |
| `OPENQODEX_FAIL_ON_TOOL_ERROR` | `false` | Set `true` to fail the job when a scan or review ends with exit 2. |
| `OPENQODEX_POST_COMMENT` | `false` | Set `true` with `OPENQODEX_GITLAB_TOKEN` to post or update one merge request note via `$CI_API_V4_URL`. |
| `OPENQODEX_OFFLINE` | `0` | Set `1` on air-gapped runners to pass `--offline --no-install` and skip downloads. |
| `OPENQODEX_ALLOW_PROVIDERS` | `0` | Set `1` to allow keyed providers defined in the runner's `~/.openqodex/config.yaml`. |
| `OPENQODEX_REVIEWER` | empty | Optional `--reviewer` override such as `litellm:qwen3-coder`. |
| `OPENQODEX_VERSION` | empty | Optional exact SemVer version (such as `0.32.0`) when running through `npx`. |
| `OPENQODEX_BIN` | empty | Optional path to a preinstalled `openqodex` executable outside the repository. |
| `OPENQODEX_CLAUDE_CODE_VERSION` | empty | Optional exact SemVer version of `@anthropic-ai/claude-code` to install when `claude` is absent. |
| `OPENQODEX_ARTIFACT_DIR` | `openqodex-report` | Folder for copied `report.md`, `report.json`, `report.sarif` and `report.html`. |
| `OPENQODEX_CODEQUALITY_FILE` | `gl-code-quality-report.json` | Output path for the GitLab Code Quality JSON report. |
