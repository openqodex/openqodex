Every bug in demo-repo/ is planted on purpose. The cases are test data for the review benchmark, not code anyone runs. Do not report them as vulnerabilities.

# Examples

## demo-repo

A tiny shop API (Flask, a deploy script, a Dockerfile, a lockfile, a GitHub workflow, a Postgres migration, Terraform and a Kubernetes manifest) with bugs planted on purpose, so you can watch OpenQodex find them. `openqodex demo [dir]` builds it for you:

1. copies `demo-repo/baseline/` into a new folder and commits it, so the baseline is the base of the change;
2. copies `demo-repo/planted/` over it and leaves those changes uncommitted;
3. runs the scan and prints what it found.

Then open the folder in your coding agent and ask it to review the change with OpenQodex.

The baseline is clean: every scanner that reads its files reports nothing. The planted change adds these bugs:

| File | Line | Bug | Found by |
|---|---|---|---|
| `app/config.py` | 2 | a live-looking Stripe secret key | gitleaks `stripe-access-token`, semgrep |
| `app/search.py` | 14 | SQL built with an f-string from the request (SQL injection) | bandit `B608`, semgrep |
| `Dockerfile` | 1 | `FROM python:latest`, an unpinned base image | hadolint `DL3007` |
| `Dockerfile` | 3 | `apt-get install` without `-y`, version pins, `--no-install-recommends` or cleanup | hadolint `DL3008`, `DL3015`, `DL3009`, `DL3014` |
| `Dockerfile` | 6 | `ADD` for a local file | hadolint `DL3020` |
| `Dockerfile` | 7 | `pip install` keeps its cache in the image | hadolint `DL3042` |
| `Dockerfile` | 11 | no `USER`, so the container runs as root | no scanner: the change removes the `USER` line and leaves line 11 untouched, so only a reviewer reading the diff finds it |
| `package-lock.json` | 11 | lodash 4.17.15, with known advisories (CVE-2020-8203 among them) | osv-scanner |
| `scripts/deploy.sh` | 7 | `rm -rf $DEPLOY_DIR/` unquoted: an empty variable deletes from `/` | shellcheck `SC2115`, `SC2086` |
| `scripts/deploy.sh` | 11 | a loop over unquoted `ls` output | shellcheck `SC2045`, `SC2086` |
| `.github/workflows/ci.yml` | 17 | the pull request title is pasted into a shell command (script injection) | actionlint `expression`, semgrep, zizmor `template-injection`; the report shows it once |
| `db/migrations/002_index_item_names.sql` | 2 | an index built without `CONCURRENTLY`, which blocks writes to the table while it builds | squawk `require-concurrent-index-creation` |
| `infra/main.tf` | 28 | SSH opened to every address (`0.0.0.0/0`) | trivy `AWS-0107`, Checkov `CKV_AWS_24` |
| `deploy/deployment.yaml` | 42, 43 | a privileged container that may escalate its privileges | trivy `KSV-0017`, `KSV-0001`, Checkov `CKV_K8S_16`, `CKV_K8S_20`, kube-linter, semgrep |
| `app/server.py` | 23 | pagination skips the first page (`page * PAGE_SIZE` with pages counted from 1) | no scanner: only a reviewer reading the code finds it |

`demo-repo/expected.json` holds the same list with exact rule ids, for the end-to-end test.

### The secret is generated

`planted/app/config.py` holds the placeholder `{{GENERATED_SECRET}}`, not a key. `openqodex demo` replaces it with `sk_live_` and 24 random letters and digits each time it builds the demo, so the key exists only in the demo folder on your machine. It is not a real key and works nowhere. No secret, real or fake, is committed to this repository.
