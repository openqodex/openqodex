// Decides whether a pull request requires the real-programs (full) CI tier
// automatically on GitHub-hosted runners. Reads ONLY Git diff metadata and
// never executes candidate pull-request code.
//
// Fails closed (full=true) on missing/invalid refs, git errors, empty diffs,
// symlinks, submodules, mode changes, risky infrastructure/toolchain/trust
// paths, large pull requests (>= 20 changed code files), or external fork
// pull requests that change shipped code or assets.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const LARGE_CODE_FILE_THRESHOLD = 20;

const RISKY_EXACT_PATHS = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "vitest.config.ts",
  "vitest.e2e.config.ts",
  "tests/e2e/global-setup.ts",
  "tests/e2e/support.ts",
  "tests/temp-guard.ts",
  "tests/git-guard.ts",
  "packages/scanners/toolchain.json",
  "scripts/ci-scope.mjs",
  "scripts/require-scanners.mjs",
  "scripts/refresh-toolchain.mjs",
  "scripts/docs-facts.mjs",
]);

const RISKY_PREFIXES = [
  ".github/workflows/",
  ".github/actions/",
  "packages/scanners/locks/",
];

const RISKY_PATTERNS = [
  /^scripts\/gate[^/]*$/,
  /^scripts\/lock-[^/]+$/,
  /^scripts\/release[^/]*$/,
  /^packages\/core\/src\/trust[^/]*$/,
  /^packages\/scanners\/src\/custom\//,
  /^packages\/cli\/src\/commands\/trust[^/]*$/,
];

export const DOC_ONLY_ROOT_MD = new Set([
  "README.md",
  "AGENTS.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "CHANGELOG.md",
  "CODE_OF_CONDUCT.md",
]);

export function isRepoDocPath(filePath) {
  return DOC_ONLY_ROOT_MD.has(filePath) || /^docs\/.+\.(md|mdx|txt)$/.test(filePath);
}

function isNonShippedDoc(filePath) {
  if (isRepoDocPath(filePath)) return true;
  if (/^\.changeset\/[^/]+\.md$/.test(filePath)) return true;
  return false;
}

function isCountedCodeFile(filePath) {
  return /^(?:packages|tests)\//.test(filePath);
}

// Parse `git diff --raw -z --no-renames` output into [{ oldMode, newMode, status, path }].
export function parseRawDiffZ(raw) {
  if (!raw) return [];
  const tokens = raw.split("\0");
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const meta = tokens[i];
    if (!meta || !meta.startsWith(":")) continue;
    const parts = meta.slice(1).split(" ");
    const oldMode = parts[0];
    const newMode = parts[1];
    const status = parts[4];
    const filePath = tokens[i + 1];
    if (!filePath) continue;
    i++;
    entries.push({ oldMode, newMode, status, path: filePath });
  }
  return entries;
}

export function classifyEntries(entries, { external = false } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { full: true, reason: "no changed paths found; failing closed to full tier" };
  }

  for (const entry of entries) {
    const p = entry.path;
    if (entry.oldMode === "120000" || entry.newMode === "120000") {
      return { full: true, reason: `${p} is a symlink` };
    }
    if (entry.oldMode === "160000" || entry.newMode === "160000") {
      return { full: true, reason: `${p} is a git submodule` };
    }
    if (
      entry.oldMode &&
      entry.newMode &&
      entry.oldMode !== "000000" &&
      entry.newMode !== "000000" &&
      entry.oldMode !== entry.newMode
    ) {
      return { full: true, reason: `${p} changed file mode (${entry.oldMode} -> ${entry.newMode})` };
    }
    if (RISKY_EXACT_PATHS.has(p)) {
      return { full: true, reason: `${p} changes CI, gate, lockfile, scanner pins or test harness` };
    }
    for (const prefix of RISKY_PREFIXES) {
      if (p.startsWith(prefix)) {
        return { full: true, reason: `${p} is under risky path ${prefix}` };
      }
    }
    for (const re of RISKY_PATTERNS) {
      if (re.test(p)) {
        return { full: true, reason: `${p} changes gate, scanner lock, release or trust boundary` };
      }
    }
  }

  const codeFiles = entries.filter((e) => isCountedCodeFile(e.path));
  if (codeFiles.length >= LARGE_CODE_FILE_THRESHOLD) {
    return {
      full: true,
      reason: `large pull request (${codeFiles.length} changed code/test files >= ${LARGE_CODE_FILE_THRESHOLD})`,
    };
  }

  if (external) {
    const nonDocs = entries.filter((e) => !isNonShippedDoc(e.path));
    if (nonDocs.length > 0) {
      return {
        full: true,
        reason: `external pull request changes shipped code or assets (${nonDocs[0].path})`,
      };
    }
  }

  return {
    full: false,
    reason: `ordinary pull request (${entries.length} changed path${entries.length === 1 ? "" : "s"}, no risky or large triggers)`,
  };
}

export function classifyGitRange(root, { base, head, external = false }) {
  if (!base || !head) {
    return { full: true, reason: "base or head revision was not supplied; failing closed to full tier" };
  }
  const verify = (ref) =>
    spawnSync("git", ["--no-optional-locks", "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
      cwd: root,
      encoding: "utf8",
    });
  if (verify(base).status !== 0 || verify(head).status !== 0) {
    return { full: true, reason: `cannot resolve base (${base}) or head (${head}); failing closed to full tier` };
  }
  const mergeBaseRes = spawnSync("git", ["--no-optional-locks", "merge-base", base, head], {
    cwd: root,
    encoding: "utf8",
  });
  if (mergeBaseRes.status !== 0 || !mergeBaseRes.stdout.trim()) {
    return { full: true, reason: `cannot compute merge-base of ${base} and ${head}; failing closed to full tier` };
  }
  const mergeBase = mergeBaseRes.stdout.trim();
  const diff = spawnSync("git", ["--no-optional-locks", "diff", "--raw", "-z", "--no-renames", mergeBase, head], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (diff.status !== 0) {
    return { full: true, reason: "git diff failed; failing closed to full tier" };
  }
  return classifyEntries(parseRawDiffZ(diff.stdout), { external });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const args = process.argv.slice(2);
  let base = null;
  let head = null;
  let external = false;
  let githubOutput = null;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--base" && args[i + 1]) base = args[++i];
    else if (a === "--head" && args[i + 1]) head = args[++i];
    else if (a === "--external" && args[i + 1]) external = args[++i] === "true";
    else if (a === "--github-output" && args[i + 1]) githubOutput = args[++i];
  }

  const result = classifyGitRange(root, { base, head, external });
  const singleLineReason = result.reason.replace(/[\r\n]+/g, " ");
  console.log(`ci-scope: full=${result.full} (${singleLineReason})`);
  if (githubOutput) {
    appendFileSync(githubOutput, `full=${result.full}\nreason=${singleLineReason}\n`, "utf8");
  }
}
