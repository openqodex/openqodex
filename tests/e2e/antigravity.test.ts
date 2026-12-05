// An Antigravity review end to end: the built command, a real git
// repository with a planted bug, the machine's switch in a real home, and
// the agy stand-in (tests/golden/stand-ins/agy.cjs) on PATH, which speaks
// ACP and answers each staged brief from tests/chat-stub.mjs. The stand-in
// is the one fake: the model behind agy. macOS only, as the driver is.
//
// Ways it could fail, written before the code:
//  1. With the switch on, a list naming antigravity does not review through
//     agy to the end, or the report claims a full trace, or leaves out the
//     weaker-proof note, the receipt line or the HTML sentence.
//  2. A stand-in that uses a tool it was not given in its first turn leaves
//     a complete review or a passing push receipt behind.
//  3. A stand-in that changes its copy after its last answer, as it closes,
//     leaves a complete review: no turn is left to see the change
//     (solution review gap 3).
//  4. What agy prints on its error output (an account email, a token)
//     reaches the report or a receipt.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeTempDirs, tempDir } from "../temp-dirs.mjs";

afterAll(removeTempDirs);

const root = join(import.meta.dirname, "../..");
const bin = join(root, "packages/cli/dist/bin.js");
const PLANT = { file: "src/math.ts", line: 2, title: "Subtraction in add" };
const WEAKER = "Antigravity reviewed this change. Its isolation is weaker proof than Claude Code's or Codex's.";

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.name=E2E", "-c", "user.email=e2e@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

// A repository whose list names antigravity, with the planted bug
// committed on a branch ahead of its published start, so a push receipt
// can be looked up.
function repo(): string {
  const dir = tempDir("oq-agy-e2e-");
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/math.ts"), "export function add(a: number, b: number): number {\n  return a + b;\n}\n");
  mkdirSync(join(dir, ".openqodex"));
  writeFileSync(join(dir, ".openqodex/config.yaml"), "version: 1\nreview:\n  reviewers:\n    - tool: antigravity\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Base");
  writeFileSync(join(dir, "src/math.ts"), "export function add(a: number, b: number): number {\n  return a - b;\n}\n");
  return dir;
}

// The stand-in as `agy`, with its case file beside it.
function agy(kase: Record<string, unknown>): string {
  const folder = tempDir("oq-agy-e2e-bin-");
  writeFileSync(join(folder, "agy"), `#!${process.execPath}\n${readFileSync(join(root, "tests/golden/stand-ins/agy.cjs"), "utf8")}`);
  chmodSync(join(folder, "agy"), 0o755);
  writeFileSync(join(folder, "agy-case.json"), JSON.stringify({ chatStub: join(root, "tests/chat-stub.mjs"), plant: PLANT, ...kase }));
  return folder;
}

// The developer's own home, with the switch on.
function home(): string {
  const h = tempDir("oq-agy-e2e-home-");
  chmodSync(h, 0o700);
  writeFileSync(join(h, "config.yaml"), "allow_reviewers: [antigravity]\n", { mode: 0o600 });
  return h;
}

function review(dir: string, oqHome: string, path: string): { status: number | null; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: tempDir("oq-agy-e2e-user-"), OPENQODEX_HOME: oqHome, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", OPENQODEX_AUTO_UPDATE: "0", PATH: [path, dirname(process.execPath), process.env.PATH].join(delimiter) };
  for (const k of ["CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CURSOR_AGENT", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "NODE_OPTIONS", "OPENQODEX_REVIEW_DEPTH"]) delete env[k];
  const p = spawnSync(process.execPath, [bin, "review", "--no-install", "--only", "sqllint", "--no-color"], { cwd: dir, env, encoding: "utf8", timeout: 240_000 });
  return { status: p.status, stdout: p.stdout ?? "", stderr: p.stderr ?? String(p.error ?? "") };
}

function runDir(dir: string): string {
  const reviews = join(dir, ".openqodex/reviews");
  return readdirSync(reviews).map((d) => join(reviews, d)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]!;
}
const json = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
const receipts = (oqHome: string): { kind: string; proof?: string }[] => {
  const dir = join(oqHome, "receipts");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".json")).map((f) => json<{ kind: string; proof?: string }>(join(dir, f)));
};

type Completion = { status: string; trace_complete: boolean; missing: string[]; reviewer: { driver: string } };

describe.skipIf(process.platform !== "darwin")("an Antigravity review through the command", () => {
  it("1. reviews through agy, finds the planted bug, and says weaker proof in the report, the receipt and the HTML", () => {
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
    expect(report.notes?.some((n) => n.startsWith(WEAKER))).toBe(true);
    expect(r.stdout).toContain("Reviewer: Antigravity, weaker proof (see the report's notes).");
    expect(readFileSync(join(run, "report.html"), "utf8")).toContain("weaker proof");
    expect(receipts(oqHome).length).toBeGreaterThan(0);
    for (const x of receipts(oqHome)) expect(x.proof).toBe("weaker");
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
});
