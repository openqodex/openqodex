import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, relative } from "node:path";
import { userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import type { Candidate, Report } from "@openqodex/core";
import { cacheFolder, tempDir } from "../temp-dirs.mjs";
import { bundleHash, provenanceProblems } from "../../benchmark/lib/runner.mjs";

export const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const bin = join(root, "packages/cli/dist/bin.js");
export const toolsHome = process.env.OPENQODEX_E2E_HOME ?? cacheFolder("openqodex-e2e-home");
export const CI_MARKERS = ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "GITLAB_CI", "JENKINS_URL", "TF_BUILD", "TEAMCITY_VERSION", "BUILDKITE", "CODEBUILD_BUILD_ID", "BUILDER_OUTPUT"] as const;

const runs = join(root, "tests/e2e/runs");
mkdirSync(runs, { recursive: true });
const runId = process.env.OPENQODEX_E2E_RUN_ID ?? `${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15).replace("T", "-")}-${process.pid}`;
export const receipt = join(runs, runId);
mkdirSync(receipt, { recursive: true });

// Strips CI markers and GITHUB_TOKEN for default developer-mode subprocesses,
// while keeping OPENQODEX_AUTO_UPDATE=0 and OPENQODEX_TELEMETRY=0 explicit.
export function developerEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base };
  for (const key of CI_MARKERS) delete out[key];
  delete out.GITHUB_TOKEN;
  out.OPENQODEX_AUTO_UPDATE = "0";
  out.OPENQODEX_TELEMETRY = "0";
  return out;
}

const WARM_CACHES = ["cargo-deny", "golangci", "kubeconform"] as const;

function hasInstalledVersion(toolDir: string): boolean {
  if (existsSync(join(toolDir, ".error"))) return false;
  try {
    return readdirSync(toolDir, { withFileTypes: true }).some(
      (v) => (v.isDirectory() || v.isSymbolicLink()) && existsSync(join(toolDir, v.name, ".installed")),
    );
  } catch {
    return false;
  }
}

// A private OpenQodex home whose `tools/` directory links only to finished,
// immutable built-in scanner directories inside `toolsHome/tools` (mirroring
// benchmark/run.mjs) and copies warm scanner caches (never symlinking them),
// keeping trust.json, custom scanners, config.yaml, receipts/, checkouts/,
// reviews/, graph/, prepared.json and cache writes completely private.
export function isolatedOqHome(prefix = "oq-e2e-oqhome-"): string {
  const dir = tempDir(prefix);
  const dstTools = join(dir, "tools");
  mkdirSync(dstTools, { recursive: true });
  const warmTools = join(toolsHome, "tools");
  if (existsSync(warmTools)) {
    for (const e of readdirSync(warmTools, { withFileTypes: true })) {
      if ((!e.isDirectory() && !e.isSymbolicLink()) || e.name === "custom" || e.name === "_trust") continue;
      const srcTool = join(warmTools, e.name);
      if (e.name !== "uv-python" && !hasInstalledVersion(srcTool)) continue;
      symlinkSync(srcTool, join(dstTools, e.name));
    }
  }
  for (const name of WARM_CACHES) {
    const srcCache = join(toolsHome, "cache", name);
    if (existsSync(srcCache)) cpSync(srcCache, join(dir, "cache", name), { recursive: true });
  }
  return dir;
}

let defaultOqHome: string | null = null;
export function fileOqHome(): string {
  if (defaultOqHome === null || !existsSync(defaultOqHome)) {
    defaultOqHome = isolatedOqHome("oq-e2e-file-home-");
  }
  return defaultOqHome;
}

let defaultUserHome: string | null = null;
export function fileUserHome(): string {
  if (defaultUserHome === null || !existsSync(defaultUserHome)) {
    defaultUserHome = tempDir("oq-e2e-file-user-");
  }
  return defaultUserHome;
}

// Verifies that the CLI bundle and benchmark/.build/provenance.json built by
// globalSetup are present and match, without rebuilding mid-suite.
export function verifyBuildProvenance(): void {
  const provPath = join(root, "benchmark/.build/provenance.json");
  const prov = existsSync(provPath) ? JSON.parse(readFileSync(provPath, "utf8")) : null;
  const problems = existsSync(bin) ? provenanceProblems(prov, bundleHash(join(root, "packages/cli"))) : [`no built CLI at ${bin}; run node benchmark/build-cli.mjs`];
  if (problems.length > 0) throw new Error(problems.join("\n"));
}

export type Result = { status: number | null; stdout: string; stderr: string; ms: number };
// Runs the built CLI (or, with shell, one command line through `sh -c`) with a
// per-file isolated HOME and OPENQODEX_HOME, saving command, exit code, time
// and output to the receipt.
export function run(label: string, cwd: string, args: string[], options: { home?: string; tools?: string; input?: string; timeout?: number; shell?: boolean; env?: NodeJS.ProcessEnv } = {}): Result {
  const home = options.home ?? fileUserHome();
  mkdirSync(home, { recursive: true });
  const oqHome = options.tools ?? fileOqHome();
  const realHome = home === process.env.HOME;
  // OPENQODEX_AUTO_UPDATE=0 and OPENQODEX_TELEMETRY=0 come from developerEnv().
  const base: NodeJS.ProcessEnv = {
    ...developerEnv(process.env),
    HOME: home,
    USERPROFILE: home,
    OPENQODEX_HOME: oqHome,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: realHome ? "/dev/null" : join(home, ".gitconfig"),
  };
  // A temporary home is a fresh machine: the agents' own folders must not
  // point back into the real ones, or init would write there.
  if (!realHome) for (const key of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"]) delete base[key];
  const env: NodeJS.ProcessEnv = { ...base, ...options.env };
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
  }
  const command = options.shell ? "sh" : process.execPath;
  const argv = options.shell ? ["-c", args[0]!] : [bin, ...args];
  const started = Date.now();
  const p = spawnSync(command, argv, { cwd, env, encoding: "utf8", input: options.input, timeout: options.timeout ?? 300_000, maxBuffer: 16 * 1024 * 1024 });
  const out = { status: p.status, stdout: p.stdout ?? "", stderr: p.stderr ?? String(p.error ?? ""), ms: Date.now() - started };
  const dir = join(receipt, label.replace(/[^a-z0-9_-]/gi, "_"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "command.txt"), `${command} ${argv.join(" ")}\n`);
  writeFileSync(join(dir, "exit-code.txt"), `${out.status ?? "signal"}\n`);
  writeFileSync(join(dir, "duration-ms.txt"), `${out.ms}\n`);
  writeFileSync(join(dir, "stdout.txt"), out.stdout);
  writeFileSync(join(dir, "stderr.txt"), out.stderr);
  return out;
}
export function git(cwd: string, ...args: string[]): string {
  const home = fileUserHome();
  const p = spawnSync("git", ["-c", "user.name=E2E", "-c", "user.email=e2e@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  if (p.status !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr}`);
  return p.stdout;
}
// The demo repo built by the product: baseline committed, planted change left uncommitted.
export function demo(label: string): string {
  const target = join(tempDir("oq-demo-"), "repo");
  const p = run(`${label}-create`, root, ["demo", target, "--no-install", "--offline"]);
  if (p.status !== 0) throw new Error(p.stderr);
  return target;
}
export function baseline(): string {
  const dir = tempDir("oq-clean-");
  cpSync(join(root, "examples/demo-repo/baseline"), dir, { recursive: true });
  git(dir, "init", "-q"); git(dir, "add", "-A"); git(dir, "commit", "-qm", "Baseline");
  return dir;
}
export function generatedSecret(dir: string): string {
  const secret = readFileSync(join(dir, "app/config.py"), "utf8").match(/sk_live_[A-Za-z0-9]{24}/)?.[0];
  if (secret === undefined) throw new Error("the demo repo has no generated secret");
  return secret;
}
export function readJson<T>(path: string): T { return JSON.parse(readFileSync(path, "utf8")) as T; }
// The newest run's folder: the review receipt or the scan receipt, whichever
// was written last (a scan never writes the review receipt).
export function reportDir(dir: string): string {
  const receipts = [".openqodex/latest.json", ".openqodex/latest-scan.json"]
    .map((r) => join(dir, r))
    .filter((r) => existsSync(r))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (receipts.length === 0) throw new Error(`no run receipt in ${dir}/.openqodex`);
  return join(dir, readJson<{ dir: string }>(receipts[0]).dir);
}

// The newest review folder under `.openqodex/reviews/` (excluding `history`,
// which holds local review history rather than a run).
export function latestReviewDir(dir: string): string {
  const reviews = join(dir, ".openqodex/reviews");
  const newest = readdirSync(reviews)
    .filter((d) => d !== "history")
    .map((d) => join(reviews, d))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  if (newest === undefined) throw new Error(`no review folder in ${reviews}`);
  return newest;
}

// The repo's config: the first scan created .openqodex/config.yaml, which is
// read before a root .openqodex.yaml.
export function writeConfig(dir: string, text: string): void {
  mkdirSync(join(dir, ".openqodex"), { recursive: true });
  writeFileSync(join(dir, ".openqodex/config.yaml"), text);
}
export function report(dir: string): Report {
  return readJson<Report>(join(reportDir(dir), "report.json"));
}

// What `review --agent` left for the agent: the run folder, its candidates and change id.
export type Brief = { path: string; candidates: Candidate[]; changeId: string };
export function readBrief(dir: string): Brief {
  const path = reportDir(dir);
  return { path, candidates: readJson<Candidate[]>(join(path, "candidates.json")), changeId: readJson<{ change_id: string }>(join(path, "manifest.json")).change_id };
}
type Finding = { severity: string; category: string; confidence: number; file_path: string; line_number: number; title: string; description: string; suggested_change: null; source: string | null; candidate: string | null };
// An agent submission that raises the given candidates and drops the rest.
export function submission(changeId: string, candidates: Candidate[], raised: Candidate[]): { version: 1; change_id: string; summary: string; reviewer: "subagent"; findings: Finding[]; dropped: { candidate: string; reason: string }[] } {
  return {
    version: 1, change_id: changeId, summary: "Reviewed the planted change", reviewer: "subagent",
    findings: raised.map((c) => ({ severity: c.reviewSeverity, category: "security", confidence: 1, file_path: c.filePath, line_number: c.lineStart, title: c.ruleId, description: c.message, suggested_change: null, source: c.token, candidate: c.id })),
    dropped: candidates.filter((c) => !raised.includes(c)).map((c) => ({ candidate: c.id, reason: "Not actionable here" })),
  };
}

// Content hash of every file outside .git/ and .openqodex/ (every file when `all`).
export function inventory(dir: string, all = false): Record<string, string> {
  const found: Record<string, string> = {};
  function walk(at: string): void {
    for (const e of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, e.name);
      const rel = relative(dir, path).replaceAll("\\", "/");
      if (!all && (rel === ".git" || rel === ".openqodex")) continue;
      if (e.isDirectory()) walk(path);
      else if (e.isFile()) found[rel] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  }
  walk(dir); return found;
}
// Path, size and modification time of every file: cheap enough for the 700 MB tools folder.
export function listing(dir: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const path = join(e.parentPath, e.name); const s = statSync(path);
    found[relative(dir, path)] = `${s.size} ${s.mtimeMs}`;
  }
  return found;
}
// Everything in the repository a run could change that the developer would see:
// working-tree files, the index bytes and git status, read without refreshing the index.
export type Snapshot = { files: Record<string, string>; index: string; status: string; ignored: string };
export function snapshot(dir: string): Snapshot {
  const index = createHash("sha256").update(readFileSync(join(dir, ".git/index"))).digest("hex");
  return {
    files: inventory(dir), index,
    status: git(dir, "--no-optional-locks", "status", "--porcelain"),
    ignored: git(dir, "--no-optional-locks", "status", "--porcelain", "--ignored"),
  };
}
export function changedFiles(before: Record<string, string>, after: Record<string, string>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((p) => before[p] !== after[p]).sort();
}
// PATH with every folder that holds a `claude` or `codex` program left out:
// `review` then finds no reviewer, whatever is installed on this machine.
export function noReviewerEnv(): NodeJS.ProcessEnv {
  const path = (process.env.PATH ?? "").split(delimiter).filter((d) => d !== "" && !existsSync(join(d, "claude")) && !existsSync(join(d, "codex"))).join(delimiter);
  return { PATH: path };
}
// The reason a case that needs the real Claude Code or Codex reviewer
// cannot run here, or null when it can (logins.mjs, which the model tier
// shares).
export { codexMissing, reviewerMissing } from "./logins.mjs";
// The model cases run only in the model tier (pnpm gate:model), which sets
// OPENQODEX_MODEL_TESTS=1: no other run, in CI or on a logged-in Mac, spends
// a model's usage. Returns true when the group named is to be skipped, and
// says why once, when the file registers its tests.
export function modelTestsOff(name: string): boolean {
  if (process.env.OPENQODEX_MODEL_TESTS === "1") return false;
  process.stdout.write(`${name}: skipped, the model cases run only with OPENQODEX_MODEL_TESTS=1 (pnpm gate:model)\n`);
  return true;
}
// In the model tier a reviewer that cannot run fails the run: it never skips.
export function requireReviewer(missing: string | null): void {
  if (missing !== null) throw new Error(`the model tier needs this reviewer: ${missing}`);
}
export function offline(): boolean { return process.env.OPENQODEX_E2E_OFFLINE === "1"; }
export function skipNetwork(name: string): boolean {
  if (!offline()) return false;
  process.stdout.write(`${name}: skipped because OPENQODEX_E2E_OFFLINE=1\n`);
  return true;
}

// Rust's folders under the real home, as a developer's shell names them,
// when the environment does not name them already. Each command runs with
// a throwaway HOME, where rustup finds no toolchain, so without these Cargo
// reads as absent and cargo-deny neither installs nor runs.
export function rustHome(): NodeJS.ProcessEnv {
  const rust: NodeJS.ProcessEnv = {};
  for (const [key, folder] of [["CARGO_HOME", ".cargo"], ["RUSTUP_HOME", ".rustup"]] as const) {
    const real = join(userInfo().homedir, folder);
    if (!process.env[key] && existsSync(real)) rust[key] = real;
  }
  return rust;
}

// The golden providers speak the real driver protocols. Only the model is
// frozen; the CLI, snapshot, scanners and completion checks still run.
export function stagedProviderEnv(driver: "claude" | "codex" = "claude", behavior: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const provider = tempDir("oq-staged-provider-");
  const source = join(root, "tests/golden/stand-ins", `${driver}.cjs`);
  const executable = join(provider, driver);
  // Driver environments intentionally omit fixture switches. The provider
  // owns them, so set them in the test provider before it reads its prompt.
  const switches = ["OPENQODEX_STANDIN_PLANT", "OPENQODEX_STANDIN_FAIL_FINDER", "OPENQODEX_STANDIN_BAD_EVIDENCE", "OPENQODEX_STANDIN_UNRESOLVED_SCANNER", "OPENQODEX_STANDIN_REFUTE", "OPENQODEX_STANDIN_FAIL_VERIFIER", "OPENQODEX_STANDIN_TOOL_SESSION", "OPENQODEX_STANDIN_TOOL_NAME", "OPENQODEX_STANDIN_TOOL_PATH", "OPENQODEX_STANDIN_TOOL_ERROR", "OPENQODEX_STANDIN_TOOL_CUT"].filter((key) => behavior[key] !== undefined).map((key) => `process.env[${JSON.stringify(key)}] = ${JSON.stringify(behavior[key])};`).join("\n");
  writeFileSync(executable, `#!${process.execPath}\n${switches}\n${readFileSync(source, "utf8")}`);
  chmodSync(executable, 0o755);
  for (const name of ["submission.json", "find-answers.json"]) {
    const path = join(root, "tests/golden/stand-ins", name);
    if (existsSync(path)) cpSync(path, join(provider, name));
  }
  return { PATH: [provider, dirname(process.execPath), process.env.PATH].join(delimiter), CLAUDECODE: "", CODEX_SANDBOX: "", OPENQODEX_REVIEW_DEPTH: "" };
}
