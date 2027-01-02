#!/usr/bin/env bash
# Runs OpenQodex in a GitLab CI job (gitlab.com or a self-hosted GitLab
# instance). Supports merge request pipelines and branch push pipelines,
# scanner-only mode and full review mode, air-gapped runners, GitLab Code
# Quality report output, and optional upsert of one merge request comment.
#
# Environment inputs:
#   OPENQODEX_VERSION           exact SemVer release (optional when OPENQODEX_BIN is set)
#   OPENQODEX_BIN               optional path to an existing openqodex binary (outside the repo)
#   OPENQODEX_REVIEW            auto (default), off or required
#   OPENQODEX_CONFIG_FROM       base (default) or head
#   OPENQODEX_BLOCK_ON_SEVERITY empty, or info, nitpick, minor, major, critical
#   OPENQODEX_FAIL_ON_TOOL_ERROR false (default) or true
#   OPENQODEX_OFFLINE           0 (default) or 1 (skip downloads and online scanners)
#   OPENQODEX_ALLOW_PROVIDERS   0 (default) or 1 (allow keyed providers in runner home config)
#   OPENQODEX_REVIEWER          optional --reviewer override (for example provider:model)
#   OPENQODEX_POST_COMMENT      false (default) or true (upsert one MR note via GitLab API v4)
#   OPENQODEX_ARTIFACT_DIR      folder for report artifacts (default: openqodex-report)
#   OPENQODEX_CODEQUALITY_FILE  path for GitLab Code Quality JSON (default: gl-code-quality-report.json)
#   OPENQODEX_CLAUDE_CODE_VERSION exact SemVer release of @anthropic-ai/claude-code when installed
#   ANTHROPIC_API_KEY           optional reviewer key (handed only to openqodex review)
#   OPENQODEX_GITLAB_TOKEN      optional project/personal token with api scope for MR comments
#
# Standard GitLab CI variables read when present:
#   CI_PIPELINE_SOURCE, CI_MERGE_REQUEST_DIFF_BASE_SHA, CI_MERGE_REQUEST_IID,
#   CI_MERGE_REQUEST_TITLE, CI_MERGE_REQUEST_DESCRIPTION, CI_COMMIT_BEFORE_SHA,
#   CI_DEFAULT_BRANCH, CI_API_V4_URL, CI_PROJECT_ID
set -eo pipefail

api_key="${ANTHROPIC_API_KEY-}"
unset ANTHROPIC_API_KEY
gl_token="${OPENQODEX_GITLAB_TOKEN-}"
unset OPENQODEX_GITLAB_TOKEN

workflow_path="${PATH-}"
BOOTSTRAP_PATH="/usr/bin:/bin:/usr/sbin:/sbin"
PATH="$BOOTSTRAP_PATH"
export PATH
export OPENQODEX_TELEMETRY=0

OPENQODEX_REVIEW="${OPENQODEX_REVIEW:-auto}"
OPENQODEX_CONFIG_FROM="${OPENQODEX_CONFIG_FROM:-base}"
OPENQODEX_BLOCK_ON_SEVERITY="${OPENQODEX_BLOCK_ON_SEVERITY:-}"
OPENQODEX_FAIL_ON_TOOL_ERROR="${OPENQODEX_FAIL_ON_TOOL_ERROR:-false}"
OPENQODEX_OFFLINE="${OPENQODEX_OFFLINE:-0}"
OPENQODEX_ALLOW_PROVIDERS="${OPENQODEX_ALLOW_PROVIDERS:-0}"
OPENQODEX_REVIEWER="${OPENQODEX_REVIEWER:-}"
OPENQODEX_POST_COMMENT="${OPENQODEX_POST_COMMENT:-false}"
OPENQODEX_ARTIFACT_DIR="${OPENQODEX_ARTIFACT_DIR:-openqodex-report}"
OPENQODEX_CODEQUALITY_FILE="${OPENQODEX_CODEQUALITY_FILE:-gl-code-quality-report.json}"
OPENQODEX_VERSION="${OPENQODEX_VERSION:-}"
OPENQODEX_BIN="${OPENQODEX_BIN:-}"
OPENQODEX_CLAUDE_CODE_VERSION="${OPENQODEX_CLAUDE_CODE_VERSION:-}"

is_sha() { [[ "$1" =~ ^[0-9a-f]{40}$ ]]; }
SEMVER_NUMBER='(0|[1-9][0-9]{0,8})'
SEMVER_IDENT='(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)'
SEMVER="^${SEMVER_NUMBER}\\.${SEMVER_NUMBER}\\.${SEMVER_NUMBER}(-${SEMVER_IDENT}(\\.${SEMVER_IDENT})*)?\$"
is_version() { [ "${#1}" -le 64 ] && [[ "$1" =~ $SEMVER ]]; }

case "$OPENQODEX_CONFIG_FROM" in
  base | head) ;;
  *) echo "openqodex-gitlab: OPENQODEX_CONFIG_FROM must be base or head" >&2; exit 2 ;;
esac
case "$OPENQODEX_BLOCK_ON_SEVERITY" in
  "" | info | nitpick | minor | major | critical) ;;
  *) echo "openqodex-gitlab: OPENQODEX_BLOCK_ON_SEVERITY must be empty or one of info, nitpick, minor, major, critical" >&2; exit 2 ;;
esac
case "$OPENQODEX_REVIEW" in
  auto | off | required) ;;
  *) echo "openqodex-gitlab: OPENQODEX_REVIEW must be auto, off or required" >&2; exit 2 ;;
esac
case "$OPENQODEX_FAIL_ON_TOOL_ERROR" in
  true | false) ;;
  *) echo "openqodex-gitlab: OPENQODEX_FAIL_ON_TOOL_ERROR must be true or false" >&2; exit 2 ;;
esac
case "$OPENQODEX_POST_COMMENT" in
  true | false) ;;
  *) echo "openqodex-gitlab: OPENQODEX_POST_COMMENT must be true or false" >&2; exit 2 ;;
esac
case "$OPENQODEX_OFFLINE" in
  0 | 1) ;;
  *) echo "openqodex-gitlab: OPENQODEX_OFFLINE must be 0 or 1" >&2; exit 2 ;;
esac
case "$OPENQODEX_ALLOW_PROVIDERS" in
  0 | 1) ;;
  *) echo "openqodex-gitlab: OPENQODEX_ALLOW_PROVIDERS must be 0 or 1" >&2; exit 2 ;;
esac
if [ -n "$OPENQODEX_VERSION" ] && ! is_version "$OPENQODEX_VERSION"; then
  echo "openqodex-gitlab: OPENQODEX_VERSION must be an exact release version such as 0.32.0" >&2
  exit 2
fi
if [ -n "$OPENQODEX_CLAUDE_CODE_VERSION" ] && ! is_version "$OPENQODEX_CLAUDE_CODE_VERSION"; then
  echo "openqodex-gitlab: OPENQODEX_CLAUDE_CODE_VERSION must be an exact release version" >&2
  exit 2
fi

repo_root="$(pwd -P)"
while [ -n "$repo_root" ] && [ ! -e "${repo_root}/.git" ]; do repo_root="${repo_root%/*}"; done
[ -n "$repo_root" ] || repo_root="$(pwd -P)"
in_repo() {
  case "$1/" in "${repo_root}/"*) return 0 ;; esac
  return 1
}

search_path=""
rest="${workflow_path}:"
while [ -n "$rest" ]; do
  entry="${rest%%:*}"
  rest="${rest#*:}"
  case "$entry" in /*) ;; *) continue ;; esac
  real="$(cd -P "$entry" 2>/dev/null && pwd -P)" || continue
  if in_repo "$real"; then continue; fi
  search_path="${search_path:+${search_path}:}${entry}"
done

resolve_outside() {
  local rest="$1" cur="" part link n=0
  case "$rest" in /*) ;; *) return 1 ;; esac
  while [ -n "$rest" ]; do
    rest="${rest#/}"
    [ -n "$rest" ] || break
    part="${rest%%/*}"
    if [ "$part" = "$rest" ]; then rest=""; else rest="${rest#*/}"; fi
    case "$part" in
      "" | .) continue ;;
      ..) cur="${cur%/*}" ;;
      *) cur="${cur}/${part}" ;;
    esac
    if in_repo "${cur:-/}"; then return 1; fi
    if [ -L "$cur" ]; then
      n=$((n + 1))
      [ "$n" -le 40 ] || return 1
      link="$(readlink "$cur")" || return 1
      case "$link" in
        /*) rest="${link}${rest:+/${rest}}"; cur="" ;;
        *) cur="${cur%/*}"; rest="${link}${rest:+/${rest}}" ;;
      esac
    fi
  done
  [ -n "$cur" ] && ! in_repo "$cur" || return 1
  printf '%s\n' "$cur"
}

find_outside() {
  local name="$1" p="$search_path" dir cand real
  while [ -n "$p" ]; do
    dir="${p%%:*}"
    if [ "$dir" = "$p" ]; then p=""; else p="${p#*:}"; fi
    [ -n "$dir" ] || continue
    cand="${dir}/${name}"
    if [ -f "$cand" ] && [ -x "$cand" ]; then
      if real="$(resolve_outside "$cand")"; then
        printf '%s\n' "$real"
        return 0
      fi
    fi
  done
  return 1
}

GIT="$(find_outside git)" || { echo "openqodex-gitlab: git not found outside the repository" >&2; exit 2; }
NODE="$(find_outside node)" || { echo "openqodex-gitlab: node not found outside the repository" >&2; exit 2; }
NPX="$(find_outside npx || true)"
NPM="$(find_outside npm || true)"
CURL="$(find_outside curl || true)"
CLAUDE="$(find_outside claude || true)"
CODEX="$(find_outside codex || true)"

work_root="$(mktemp -d "${TMPDIR:-/tmp}/openqodex-gitlab-XXXXXX")"
chmod 700 "$work_root"
cleanup() { rm -rf "$work_root"; }
trap cleanup EXIT

tool_bin="${work_root}/bin"
mkdir -p "$tool_bin"
chmod 700 "$tool_bin"
ln -s "$GIT" "${tool_bin}/git"
ln -s "$NODE" "${tool_bin}/node"
[ -n "$NPX" ] && ln -s "$NPX" "${tool_bin}/npx"
[ -n "$NPM" ] && ln -s "$NPM" "${tool_bin}/npm"
[ -n "$CURL" ] && ln -s "$CURL" "${tool_bin}/curl"
[ -n "$CLAUDE" ] && ln -s "$CLAUDE" "${tool_bin}/claude"
[ -n "$CODEX" ] && ln -s "$CODEX" "${tool_bin}/codex"
for rt in ruby gem go uv xz python3; do
  if p="$(find_outside "$rt")"; then ln -s "$p" "${tool_bin}/${rt}"; fi
done
SAFE_PATH="${tool_bin}:${BOOTSTRAP_PATH}"

oq_cmd=()
if [ -n "$OPENQODEX_BIN" ]; then
  resolved_bin="$(resolve_outside "$OPENQODEX_BIN")" || {
    echo "openqodex-gitlab: OPENQODEX_BIN must be an executable outside the repository" >&2
    exit 2
  }
  case "$resolved_bin" in
    *.js | *.mjs) oq_cmd=("$NODE" "$resolved_bin") ;;
    *) oq_cmd=("$resolved_bin") ;;
  esac
elif [ -n "$NPX" ]; then
  pkg="openqodex"
  [ -n "$OPENQODEX_VERSION" ] && pkg="openqodex@${OPENQODEX_VERSION}"
  oq_cmd=("$NPX" -y "$pkg")
else
  echo "openqodex-gitlab: neither OPENQODEX_BIN nor npx was found outside the repository" >&2
  exit 2
fi

run_oq() {
  local extra_key="$1"
  shift
  local allow_providers="0"
  [ "$OPENQODEX_ALLOW_PROVIDERS" = "1" ] && allow_providers="1"
  (
    cd "$work_root"
    if [ -n "$extra_key" ]; then
      PATH="$SAFE_PATH" OPENQODEX_PROVIDERS="$allow_providers" ANTHROPIC_API_KEY="$extra_key" \
        "${oq_cmd[@]}" "$@" --cwd "$repo_root"
    else
      PATH="$SAFE_PATH" OPENQODEX_PROVIDERS="$allow_providers" \
        "${oq_cmd[@]}" "$@" --cwd "$repo_root"
    fi
  )
}

git_repo() {
  "$GIT" -C "$repo_root" -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"
}

# Resolve base commit for merge request or branch push pipelines.
is_mr=0
[ "${CI_PIPELINE_SOURCE:-}" = "merge_request_event" ] || [ -n "${CI_MERGE_REQUEST_IID:-}" ] && is_mr=1

base_sha=""
if [ "$is_mr" = "1" ] && is_sha "${CI_MERGE_REQUEST_DIFF_BASE_SHA:-}"; then
  base_sha="$CI_MERGE_REQUEST_DIFF_BASE_SHA"
elif is_sha "${CI_COMMIT_BEFORE_SHA:-}" && [ "$CI_COMMIT_BEFORE_SHA" != "0000000000000000000000000000000000000000" ]; then
  base_sha="$CI_COMMIT_BEFORE_SHA"
elif [ -n "${CI_DEFAULT_BRANCH:-}" ]; then
  base_sha="$(git_repo merge-base HEAD "origin/${CI_DEFAULT_BRANCH}" 2>/dev/null || git_repo merge-base HEAD "${CI_DEFAULT_BRANCH}" 2>/dev/null || true)"
fi

if [ -n "$base_sha" ] && ! git_repo cat-file -e "${base_sha}^{commit}" 2>/dev/null; then
  if [ "$OPENQODEX_OFFLINE" != "1" ]; then
    git_repo fetch --no-tags --depth=1 origin "$base_sha" 2>/dev/null || true
  fi
fi

# Extract config and custom instructions from git objects of base_sha (for MRs
# under config-from=base) or HEAD so an MR cannot weaken its own policy.
config_ref="HEAD"
if [ "$is_mr" = "1" ] && [ "$OPENQODEX_CONFIG_FROM" = "base" ]; then
  if [ -n "$base_sha" ] && git_repo cat-file -e "${base_sha}^{commit}" 2>/dev/null; then
    config_ref="$base_sha"
  else
    config_ref="none"
    echo "openqodex-gitlab: warning: base commit is not available; using built-in defaults instead of MR config" >&2
  fi
fi

read_regular_blob() {
  local ref="$1" path="$2" dest="$3"
  [ "$ref" != "none" ] || return 1
  local tree_line mode
  tree_line="$(git_repo ls-tree "$ref" -- "$path" 2>/dev/null || true)"
  [ -n "$tree_line" ] || return 1
  mode="${tree_line%% *}"
  case "$mode" in
    100644 | 100755) ;;
    *) return 1 ;;
  esac
  # Ensure parent folder is not a symlink when path is under .openqodex/.
  case "$path" in
    .openqodex/*)
      local dir_line dir_mode
      dir_line="$(git_repo ls-tree "$ref" -- .openqodex 2>/dev/null || true)"
      dir_mode="${dir_line%% *}"
      [ "$dir_mode" = "040000" ] || return 1
      ;;
  esac
  git_repo cat-file blob "${ref}:${path}" > "$dest"
}

config_file="${work_root}/config.yaml"
has_config=0
if read_regular_blob "$config_ref" ".openqodex/config.yaml" "$config_file" || read_regular_blob "$config_ref" ".openqodex.yaml" "$config_file"; then
  has_config=1
fi

instructions_file="${work_root}/custom-instructions.md"
has_instructions=0
if read_regular_blob "$config_ref" ".openqodex/custom-instructions.md" "$instructions_file"; then
  has_instructions=1
fi

instructions_ref="none"
if [ "$config_ref" != "none" ]; then
  instructions_ref="$(git_repo rev-parse --verify "${config_ref}^{commit}" 2>/dev/null || printf 'none')"
fi

intent_file="${work_root}/intent.txt"
has_intent=0
if [ "$is_mr" = "1" ] && { [ -n "${CI_MERGE_REQUEST_TITLE:-}" ] || [ -n "${CI_MERGE_REQUEST_DESCRIPTION:-}" ]; }; then
  printf '%s\n\n%s\n' "${CI_MERGE_REQUEST_TITLE:-}" "${CI_MERGE_REQUEST_DESCRIPTION:-}" > "$intent_file"
  chmod 600 "$intent_file"
  has_intent=1
fi

common_args=()
[ "$has_config" = "1" ] && common_args+=(--config "$config_file")
[ -n "$base_sha" ] && common_args+=(--base "$base_sha")
[ -n "$OPENQODEX_BLOCK_ON_SEVERITY" ] && common_args+=(--block-on-severity "$OPENQODEX_BLOCK_ON_SEVERITY")
[ "$OPENQODEX_OFFLINE" = "1" ] && common_args+=(--offline --no-install)

# Install scanners when online.
if [ "$OPENQODEX_OFFLINE" != "1" ]; then
  doc_args=(doctor --install)
  [ "$has_config" = "1" ] && doc_args+=(--config "$config_file")
  run_oq "" "${doc_args[@]}" >/dev/null || true
fi

# Decide whether to run full review or scanners only.
want_review=0
if [ "$OPENQODEX_REVIEW" = "required" ]; then
  want_review=1
elif [ "$OPENQODEX_REVIEW" = "auto" ]; then
  if [ -n "$api_key" ] || [ "$OPENQODEX_ALLOW_PROVIDERS" = "1" ]; then
    want_review=1
  elif [ -n "$CODEX" ] && PATH="$SAFE_PATH" "$CODEX" login status >/dev/null 2>&1; then
    want_review=1
  fi
fi

# Optionally install pinned Claude Code if requested and missing.
if [ "$want_review" = "1" ] && [ -n "$api_key" ] && [ -z "$CLAUDE" ] && [ -n "$OPENQODEX_CLAUDE_CODE_VERSION" ] && [ "$OPENQODEX_OFFLINE" != "1" ] && [ -n "$NPM" ]; then
  cc_prefix="${work_root}/claude-code"
  mkdir -p "$cc_prefix"
  (
    cd "$work_root"
    PATH="$SAFE_PATH" "$NPM" install --global --prefix "$cc_prefix" "@anthropic-ai/claude-code@${OPENQODEX_CLAUDE_CODE_VERSION}" >/dev/null
  ) || true
  if [ -x "${cc_prefix}/bin/claude" ]; then
    ln -sf "${cc_prefix}/bin/claude" "${tool_bin}/claude"
    CLAUDE="${cc_prefix}/bin/claude"
  fi
fi

report_dir="${work_root}/report"
mkdir -p "$report_dir"
chmod 700 "$report_dir"

final_status=0
mode="scan"
if [ "$want_review" = "1" ]; then
  mode="review"
  review_args=(review --reviewer-web off --report-dir "$report_dir" --instructions-ref "$instructions_ref" "${common_args[@]}")
  [ -n "$OPENQODEX_REVIEWER" ] && review_args+=(--reviewer "$OPENQODEX_REVIEWER")
  [ "$has_instructions" = "1" ] && review_args+=(--instructions "$instructions_file")
  [ "$has_intent" = "1" ] && review_args+=(--intent-file "$intent_file")
  set +e
  run_oq "$api_key" "${review_args[@]}"
  final_status=$?
  set -e

  if [ "$final_status" = "2" ]; then
    echo "openqodex-gitlab: review did not complete (exit 2); falling back to scanners" >&2
    scan_dir="${work_root}/scan-report"
    mkdir -p "$scan_dir"
    chmod 700 "$scan_dir"
    set +e
    run_oq "" scan --report-dir "$scan_dir" "${common_args[@]}"
    scan_status=$?
    set -e
    if [ ! -f "${report_dir}/report.json" ] && [ -f "${scan_dir}/report.json" ]; then
      cp -f "${scan_dir}"/report.* "$report_dir"/ 2>/dev/null || true
    fi
    if [ "$scan_status" = "1" ]; then
      final_status=1
    elif [ "$OPENQODEX_REVIEW" = "required" ] || [ "$OPENQODEX_FAIL_ON_TOOL_ERROR" = "true" ]; then
      final_status=1
    else
      final_status=0
    fi
  fi
else
  echo "openqodex-gitlab: running scanners only (no review)"
  set +e
  run_oq "" scan --report-dir "$report_dir" "${common_args[@]}"
  final_status=$?
  set -e
  if [ "$final_status" != "0" ] && [ "$final_status" != "1" ]; then
    if [ "$OPENQODEX_FAIL_ON_TOOL_ERROR" = "true" ]; then
      final_status=1
    else
      echo "openqodex-gitlab: warning: scan failed with exit ${final_status}" >&2
      final_status=0
    fi
  fi
fi

# Copy report files to the requested artifact directory inside the workspace.
artifact_abs="$OPENQODEX_ARTIFACT_DIR"
case "$artifact_abs" in
  /*) ;;
  *) artifact_abs="${repo_root}/${artifact_abs}" ;;
esac
mkdir -p "$artifact_abs"
for f in report.md report.json report.sarif report.html; do
  [ -f "${report_dir}/${f}" ] && cp -f "${report_dir}/${f}" "${artifact_abs}/${f}"
done

# Generate GitLab Code Quality JSON from report.json so findings appear on the MR diff.
cq_abs="$OPENQODEX_CODEQUALITY_FILE"
case "$cq_abs" in
  /*) ;;
  *) cq_abs="${repo_root}/${cq_abs}" ;;
esac
mkdir -p "$(dirname "$cq_abs")"
"$NODE" -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
const [reportPath, outPath] = process.argv.slice(1);
const severityMap = { critical: "blocker", major: "major", minor: "minor", nitpick: "info", info: "info" };
let items = [];
if (fs.existsSync(reportPath)) {
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  for (const f of report.findings ?? []) {
    const file = String(f.file_path ?? "");
    const line = Number.isInteger(f.line_number) && f.line_number > 0 ? f.line_number : 1;
    const title = String(f.title ?? "OpenQodex finding");
    const desc = [title, f.problem || f.description || ""].filter(Boolean).join(": ");
    const fp = crypto.createHash("sha256").update(`${file}:${line}:${f.source ?? ""}:${title}`).digest("hex");
    items.push({
      description: desc,
      check_name: String(f.source ?? `openqodex:${f.category ?? "review"}`),
      fingerprint: fp,
      severity: severityMap[f.severity] ?? "minor",
      location: { path: file, lines: { begin: line } },
    });
  }
}
fs.writeFileSync(outPath, `${JSON.stringify(items, null, 2)}\n`);
' "${report_dir}/report.json" "$cq_abs"

# Optionally upsert one MR note via GitLab API v4 using a hidden marker.
if [ "$OPENQODEX_POST_COMMENT" = "true" ] && [ "$is_mr" = "1" ] && [ -n "$gl_token" ] && [ -n "${CI_API_V4_URL:-}" ] && [ -n "${CI_PROJECT_ID:-}" ] && [ -n "${CI_MERGE_REQUEST_IID:-}" ] && [ -f "${report_dir}/report.md" ] && [ -n "$CURL" ]; then
  marker="<!-- openqodex:ci-review -->"
  body_json="${work_root}/note-payload.json"
  header_cfg="${work_root}/curl-auth.cfg"
  chmod 700 "$work_root"
  printf 'header = "PRIVATE-TOKEN: %s"\n' "$gl_token" > "$header_cfg"
  chmod 600 "$header_cfg"

  "$NODE" -e '
const fs = require("node:fs");
const [mdPath, outPath, marker, mode] = process.argv.slice(1);
let md = fs.readFileSync(mdPath, "utf8");
const MAX = 60000;
if (md.length > MAX) md = md.slice(0, MAX) + "\n\n_Report truncated. See the job artifacts for the full report._\n";
const header = mode === "review" ? "" : "_Scanner-only run (no AI review)._\n\n";
fs.writeFileSync(outPath, JSON.stringify({ body: `${marker}\n${header}${md}` }));
' "${report_dir}/report.md" "$body_json" "$marker" "$mode"

  notes_url="${CI_API_V4_URL%/}/projects/${CI_PROJECT_ID}/merge_requests/${CI_MERGE_REQUEST_IID}/notes"
  existing_file="${work_root}/notes.json"
  if "$CURL" -fsSL -K "$header_cfg" "${notes_url}?per_page=100" -o "$existing_file" 2>/dev/null; then
    existing_id="$("$NODE" -e '
const fs = require("node:fs");
const [notesPath, marker] = process.argv.slice(1);
try {
  const notes = JSON.parse(fs.readFileSync(notesPath, "utf8"));
  const hit = Array.isArray(notes) ? notes.find((n) => !n.system && typeof n.body === "string" && n.body.split(/\r?\n/, 1)[0].trim() === marker) : null;
  if (hit && Number.isInteger(hit.id)) process.stdout.write(String(hit.id));
} catch {}
' "$existing_file" "$marker")"
    if [ -n "$existing_id" ]; then
      "$CURL" -fsSL -K "$header_cfg" -X PUT -H "Content-Type: application/json" --data "@${body_json}" "${notes_url}/${existing_id}" >/dev/null || echo "openqodex-gitlab: warning: could not update MR comment" >&2
    else
      "$CURL" -fsSL -K "$header_cfg" -X POST -H "Content-Type: application/json" --data "@${body_json}" "${notes_url}" >/dev/null || echo "openqodex-gitlab: warning: could not post MR comment" >&2
    fi
  else
    echo "openqodex-gitlab: warning: could not read existing MR comments from ${CI_API_V4_URL}" >&2
  fi
fi

exit "$final_status"
