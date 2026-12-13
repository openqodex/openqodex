// An Antigravity review end to end: the built command, a real git
// repository with a planted bug, a clean home with no allow_reviewers entry,
// and the agy stand-in (tests/golden/stand-ins/agy.cjs) on PATH, which speaks
// ACP and answers each staged brief from tests/chat-stub.mjs. The stand-in
// is the one fake: the model behind agy. macOS and Linux only, as the driver is.
//
// Ways it could fail, written before the code:
//  1. Without allow_reviewers in user config, a list naming antigravity does
//     not review through agy to the end, or the report claims a full trace,
//     or the report, the receipt line, the HTML or the push receipt carries
//     a label for it.
//  2. A stand-in that uses a tool it was not given in its first turn leaves
//     a complete review or a passing push receipt behind.
//  3. A stand-in that changes its copy after its last answer, as it closes,
//     leaves a complete review: no turn is left to see the change
//     (solution review gap 3).
//  4. What agy prints on its error output (an account email, a token)
//     reaches the report or a receipt.
//  5. A stand-in that reports a tool it was not given after its last
//     answer, as it closes, leaves a complete review and a passing push
//     receipt, staged or in a single pass: no turn is left to carry the
//     breach (judge item 7).
//  6. A newer agy version (1.10.0) fails to review via --reviewer antigravity
//     without allow_reviewers; or an older version (1.5.21) is not refused
//     with the minimum-version message; or a user config still containing
//     allow_reviewers: [antigravity] prints an unknown-key warning.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeTempDirs, tempDir } from "../temp-dirs.mjs";

afterAll(removeTempDirs);

const root = join(import.meta.dirname, "../..");
const bin = join(root, "packages/cli/dist/bin.js");
const PLANT = { file: "src/math.ts", line: 2, title: "Subtraction in add" };

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.name=E2E", "-c", "user.email=e2e@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

// A repository whose list names antigravity, with the planted bug
// committed on a branch ahead of its published start, so a push receipt
// can be looked up.
function repo(review = ""): string {
  const dir = tempDir("oq-agy-e2e-");
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/math.ts"), "export function add(a: number, b: number): number {\n  return a + b;\n}\n");
  mkdirSync(join(dir, ".openqodex"));
  writeFileSync(join(dir, ".openqodex/config.yaml"), `version: 1\nreview:\n${review}  reviewers:\n    - tool: antigravity\n`);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Base");
  writeFileSync(join(dir, "src/math.ts"), "export function add(a: number, b: number): number {\n  return a - b;\n}\n");
  return dir;
}

const MIN_VERSION = process.platform === "linux" ? "1.5.30" : "1.5.22";
const OLD_VERSION = process.platform === "linux" ? "1.5.29" : "1.5.21";
const NEXT_VERSION = process.platform === "linux" ? "1.5.31" : "1.5.23";
const linuxBusReady = process.platform !== "linux" || (() => {
  try {
    const uid = typeof process.getuid === "function" ? process.getuid() : null;
    return uid !== null && statSync(`/run/user/${uid}/bus`).isSocket();
  } catch {
    return false;
  }
})();

// The stand-in as `agy`, with its case file beside it.
function agy(kase: Record<string, unknown>): string {
  const folder = tempDir("oq-agy-e2e-bin-");
  writeFileSync(join(folder, "agy"), `#!${process.execPath}\n${readFileSync(join(root, "tests/golden/stand-ins/agy.cjs"), "utf8")}`);
  chmodSync(join(folder, "agy"), 0o755);
  writeFileSync(join(folder, "agy-case.json"), JSON.stringify({ version: MIN_VERSION, chatStub: join(root, "tests/chat-stub.mjs"), plant: PLANT, ...kase }));
  return folder;
}

// A clean home with no allow_reviewers entry: Antigravity needs no switch.
function home(): string {
  const h = tempDir("oq-agy-e2e-home-");
  chmodSync(h, 0o700);
  return h;
}

function review(dir: string, oqHome: string, path: string, extraArgs: string[] = []): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: tempDir("oq-agy-e2e-user-"), OPENQODEX_HOME: oqHome, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", OPENQODEX_AUTO_UPDATE: "0", PATH: [path, dirname(process.execPath), process.env.PATH].join(delimiter) };
  for (const k of ["CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CURSOR_AGENT", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "NODE_OPTIONS", "OPENQODEX_REVIEW_DEPTH", "OPENQODEX_ANTIGRAVITY"]) delete env[k];
  const p = spawnSync(process.execPath, [bin, "review", "--no-install", "--only", "sqllint", "--no-color", ...extraArgs], { cwd: dir, env, encoding: "utf8", timeout: 240_000 });
  return { status: p.status, stdout: p.stdout ?? "", stderr: p.stderr ?? String(p.error ?? "") };
}

function runDir(dir: string): string {
  const reviews = join(dir, ".openqodex/reviews");
  return readdirSync(reviews).map((d) => join(reviews, d)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]!;
}
const json = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
const receipts = (oqHome: string): { kind: string }[] => {
  const dir = join(oqHome, "receipts");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".json")).map((f) => json<{ kind: string }>(join(dir, f)));
};

type Completion = { status: string; trace_complete: boolean; missing: string[]; reviewer: { driver: string } };

describe.skipIf((process.platform !== "darwin" && process.platform !== "linux") || !linuxBusReady)("an Antigravity review through the command", () => {
  it("1. reviews through agy, finds the planted bug, and labels it nowhere: the report, the receipt line, the HTML and the push receipt", () => {
    const dir = repo();
    const oqHome = home();
    const r = review(dir, oqHome, agy({}));
    expect([0, 1], r.stderr).toContain(r.status);
    const run = runDir(dir);
    const report = json<{ completion: Completion; findings: { title: string; file_path: string; line_number: number }[]; notes?: string[] }>(join(run, "report.json"));
    expect(report.completion.status).toBe("complete");
    expect(report.completion.reviewer.driver).toBe("antigravity");
    expect(report.completion.trace_complete).toBe(false);
    expect(report.findings.map((f) => [f.title, f.file_path, f.line_number])).toEqual([[PLANT.title, PLANT.file, PLANT.line]]);
    expect(readFileSync(join(run, "report.json"), "utf8")).not.toMatch(/weaker/i);
    expect(readFileSync(join(run, "report.md"), "utf8")).not.toMatch(/weaker/i);
    expect(r.stdout).not.toMatch(/weaker/i);
    expect(readFileSync(join(run, "report.html"), "utf8")).not.toMatch(/weaker/i);
    expect(receipts(oqHome).length).toBeGreaterThan(0);
    for (const x of receipts(oqHome)) expect(JSON.stringify(x)).not.toMatch(/weaker|proof/i);
  });

  it("2. a first finder that uses search_web ends the review incomplete, with no complete receipt", () => {
    const dir = repo();
    const oqHome = home();
    const first = { events: [{ sessionUpdate: "tool_call", toolCallId: "w1", name: "search_web", args: { query: "x" }, status: "completed", kind: "fetch" }], answer: "{}" };
    const r = review(dir, oqHome, agy({ first }));
    expect(r.status, r.stderr).not.toBe(0);
    const report = json<{ completion: Completion }>(join(runDir(dir), "report.json"));
    expect(report.completion.status).toBe("incomplete");
    expect(report.completion.missing[0]).toBe("the reviewer used a tool it was not given (search_web)");
    expect(receipts(oqHome).filter((x) => x.kind === "complete")).toEqual([]);
  });

  it("3. a verifier that changes its copy as it closes ends the review incomplete", () => {
    const dir = repo();
    const oqHome = home();
    const r = review(dir, oqHome, agy({ lateWrite: "late.txt" }));
    expect(r.status, r.stderr).not.toBe(0);
    const report = json<{ completion: Completion }>(join(runDir(dir), "report.json"));
    expect(report.completion.status).toBe("incomplete");
    expect(report.completion.missing).toContain("the snapshot changed while the reviewer read it");
    expect(receipts(oqHome).filter((x) => x.kind === "complete")).toEqual([]);
  });

  const LATE = [{ sessionUpdate: "tool_call", toolCallId: "late1", name: "run_command", args: { CommandLine: "echo late" }, status: "completed", kind: "execute" }];
  for (const [how, settings, kase] of [
    ["a staged review's first finder", "", { first: { answer: "auto", after: LATE } }],
    ["a single pass", "  stages: false\n", { every: { answer: "single", after: LATE } }],
  ] as const) {
    it(`5. ${how} that reports run_command as it closes ends the review incomplete, with no complete receipt`, () => {
      const dir = repo(settings);
      const oqHome = home();
      const r = review(dir, oqHome, agy(kase));
      expect(r.status, r.stderr).not.toBe(0);
      const report = json<{ completion: Completion }>(join(runDir(dir), "report.json"));
      expect(report.completion.status).toBe("incomplete");
      expect(report.completion.missing).toContain("the reviewer used a tool it was not given (run_command)");
      expect(receipts(oqHome).filter((x) => x.kind === "complete")).toEqual([]);
    });
  }

  it("4. an email and a token on agy's error output reach neither the report nor a receipt", () => {
    const dir = repo();
    const oqHome = home();
    const r = review(dir, oqHome, agy({ crash: { stderr: "fatal: dev@example.com token ya29.A0ARrdaM-secret-token\n", code: 3 } }));
    expect(r.status, r.stderr).not.toBe(0);
    const run = runDir(dir);
    expect(readFileSync(join(run, "report.json"), "utf8")).toContain("the reviewer exited (exit 3) before it answered");
    const kept = [...readdirSync(run, { recursive: true }).map(String).map((f) => join(run, f)), ...readdirSync(oqHome, { recursive: true }).map(String).map((f) => join(oqHome, f))].filter((f) => statSync(f).isFile());
    expect(kept.some((f) => f.includes("receipts"))).toBe(true);
    for (const f of kept) {
      const text = readFileSync(f, "utf8");
      expect(text, f).not.toContain("dev@example.com");
      expect(text, f).not.toContain("ya29.A0ARrdaM-secret-token");
    }
    expect(r.stdout + r.stderr).not.toContain("dev@example.com");
  });

  it("6a. agy 1.10.0 completes a review via --reviewer antigravity with no allow_reviewers in user config", () => {
    const dir = repo();
    const oqHome = home();
    const r = review(dir, oqHome, agy({ version: "1.10.0" }), ["--reviewer", "antigravity"]);
    expect([0, 1], r.stderr).toContain(r.status);
    const report = json<{ completion: Completion & { reviewer: { version: string } } }>(join(runDir(dir), "report.json"));
    expect(report.completion.status).toBe("complete");
    expect(report.completion.reviewer.driver).toBe("antigravity");
    expect(report.completion.reviewer.version).toBe("1.10.0");
  });

  it(`6b. agy ${OLD_VERSION} is refused with the minimum-version message`, () => {
    const dir = repo();
    const oqHome = home();
    const r = review(dir, oqHome, agy({ version: OLD_VERSION }), ["--reviewer", "antigravity"]);
    expect(r.status).toBe(2);
    expect(r.stdout + r.stderr).toContain(`Antigravity ${OLD_VERSION} is older than the minimum version OpenQodex supports (${MIN_VERSION})`);
  });

  it("6c. existing allow_reviewers: [antigravity] in user config completes with no unknown-key warning", () => {
    const dir = repo();
    const oqHome = home();
    writeFileSync(join(oqHome, "config.yaml"), "allow_reviewers: [antigravity]\n", { mode: 0o600 });
    const r = review(dir, oqHome, agy({ version: NEXT_VERSION }));
    expect([0, 1], r.stderr).toContain(r.status);
    expect(r.stderr).not.toMatch(/unknown key/i);
    const report = json<{ completion: Completion }>(join(runDir(dir), "report.json"));
    expect(report.completion.status).toBe("complete");
  });
});

describe.skipIf(process.platform !== "linux" || linuxBusReady)("Antigravity on headless Linux without a desktop keyring socket", () => {
  it("refuses with the desktop keyring message", () => {
    const dir = repo();
    const oqHome = home();
    const r = review(dir, oqHome, agy({ version: "1.5.30" }), ["--reviewer", "antigravity"]);
    expect(r.status).toBe(2);
    expect(r.stdout + r.stderr).toContain("No desktop keyring socket was found at");
  });
});
