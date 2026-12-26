// Two reviewers side by side, end to end: the built command, a real git
// repository with two planted bugs, and two local stand-in providers on
// 127.0.0.1 that speak the OpenAI-compatible chat format
// (tests/chat-stub.mjs). The stand-ins are the one fake: a model provider.
// No real provider and no real key are used.
//
// Ways it could fail, written before the code:
//  1. The two reviewers named in review.side_by_side do not both review the
//     one snapshot.
//  2. A bug both report shows twice, or without both names; a bug one
//     reports loses its name.
//  3. The receipt, the report or the saved JSON leaves out a reviewer's
//     status, cost or time.
//  4. One reviewer that fails takes the other's findings with it, or the
//     report does not say which one failed and why.
//  5. One reviewer blocking and the other passing does not block.
//  6. A config without review.side_by_side reviews differently than before.
//  7. A run with one --reviewer under the set counts at the push hooks,
//     though the set never reviewed, or replaces the set's record (review
//     findings 1, 6; third review findings 6, 7, 9).
//  8. Two reviewers each hide a different finding below the threshold and
//     the report counts one, or prints what it hides (issue 536).
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { delimiter, dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { removeTempDirs, tempDir } from "../temp-dirs.mjs";
import { developerEnv, latestReviewDir } from "./support.js";

afterAll(removeTempDirs);

const root = join(import.meta.dirname, "../..");
const bin = join(root, "packages/cli/dist/bin.js");
const KEY = "sk-stub-0123456789abcdefghij";
const SHARED = { file: "src/math.ts", line: 2, title: "Subtraction in add" };
// Six lines from SHARED: one finder's candidates within 3 lines, in one
// file and one category, merge into one before verification.
const ALONE = { file: "src/math.ts", line: 8, title: "Addition in sub" };

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.name=E2E", "-c", "user.email=e2e@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

const MUL = "export function mul(a: number, b: number): number {\n  return a * b;\n}\n";
const BEFORE = `export function add(a: number, b: number): number {\n  return a + b;\n}\n${MUL}export function sub(a: number, b: number): number {\n  return a - b;\n}\n`;
const AFTER = `export function add(a: number, b: number): number {\n  return a - b;\n}\n${MUL}export function sub(a: number, b: number): number {\n  return a + b;\n}\n`;

// A repository whose base holds `config`, with both planted bugs left
// uncommitted.
function repo(config: string): string {
  const dir = tempDir("oq-sbs-e2e-");
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/math.ts"), BEFORE);
  mkdirSync(join(dir, ".openqodex"));
  writeFileSync(join(dir, ".openqodex/config.yaml"), config);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Base");
  writeFileSync(join(dir, "src/math.ts"), AFTER);
  return dir;
}

const SET = "version: 1\nreview:\n  block_on_severity: major\n  side_by_side:\n    - provider: alpha\n      model: alpha-model\n    - provider: beta\n      model: beta-model\n";
const ONE = "version: 1\nreview:\n  block_on_severity: major\n  reviewers:\n    - provider: alpha\n      model: alpha-model\n";

type Stub = { url: string; requests(): { n: number; model: string | null }[] };
const running: ChildProcess[] = [];
afterEach(() => {
  for (const p of running.splice(0)) p.kill();
});

// A stand-in provider in its own process: the command runs with spawnSync,
// which blocks this process's own event loop.
async function stub(dir: string, opts: { plants?: (typeof SHARED & { severity?: string })[]; always?: number } = {}): Promise<Stub> {
  const folder = tempDir("oq-sbs-stub-");
  const log = join(folder, "requests.jsonl");
  writeFileSync(log, "");
  writeFileSync(join(folder, "config.json"), JSON.stringify({ repo: dir, log, fail: [], always: opts.always ?? null, plant: opts.plants ?? [] }));
  const p = spawn(process.execPath, [join(root, "tests/chat-stub.mjs"), join(folder, "config.json")], { stdio: ["ignore", "pipe", "inherit"] });
  running.push(p);
  const port = await new Promise<number>((resolve, reject) => {
    p.once("exit", (code) => reject(new Error(`the stub exited ${code}`)));
    p.once("error", reject);
    createInterface({ input: p.stdout! }).on("line", (line) => {
      const m = /^PORT (\d+)$/.exec(line);
      if (m) resolve(Number(m[1]));
    });
  });
  return { url: `http://127.0.0.1:${port}/v1`, requests: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
}

// The developer's own machine, with both providers defined. Each has its
// own key variable: one variable may hold the key of one address only.
function machine(a: Stub, b: Stub): string {
  const home = tempDir("oq-sbs-home-");
  writeFileSync(join(home, "config.yaml"), `providers:\n  alpha:\n    base_url: ${a.url}\n    key_env: STUB_KEY\n  beta:\n    base_url: ${b.url}\n    key_env: OTHER_KEY\n`);
  return home;
}

type Run = { status: number | null; stdout: string; stderr: string };
function review(dir: string, home: string, args: string[] = []): Run {
  const userHome = tempDir("oq-sbs-user-");
  const env: NodeJS.ProcessEnv = { ...developerEnv(process.env), HOME: userHome, USERPROFILE: userHome, OPENQODEX_HOME: home, STUB_KEY: KEY, OTHER_KEY: KEY, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(userHome, ".gitconfig"), PATH: [dirname(process.execPath), process.env.PATH].join(delimiter) };
  for (const k of ["CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CURSOR_AGENT", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "NODE_OPTIONS", "NODE_USE_ENV_PROXY", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "OPENQODEX_PROVIDERS"]) delete env[k];
  const p = spawnSync(process.execPath, [bin, "review", "--no-install", "--only", "sqllint", "--no-color", ...args], { cwd: dir, env, encoding: "utf8", timeout: 240_000 });
  return { status: p.status, stdout: p.stdout ?? "", stderr: p.stderr ?? String(p.error ?? "") };
}

const json = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

// The push hooks' record of the last review of the repository, in the home.
function homeReceipt(home: string): { reviewer_policy?: string; seats_finished?: number; seats_asked?: number; change_id: string } {
  const folder = join(home, "receipts");
  const repoFolder = readdirSync(folder).map((d) => join(folder, d)).find((d) => existsSync(join(d, "latest.json")))!;
  return json(join(repoFolder, "latest.json"));
}

type Seat = { name: string; status: string; reason?: string; findings: number; alone: number; duration_ms: number; usage: { calls: number; cost_usd: number | null } };
type Report = { verdict: string; findings: { title: string; line_number: number; found_by?: string[] }[]; seats?: Seat[] };

describe("two reviewers side by side, through the command", () => {
  it("1, 2, 3, 5. both review one snapshot; a shared bug shows once with both names; each reviewer's status, cost and time are saved; one blocking blocks", async () => {
    const dir = repo(SET);
    const a = await stub(dir, { plants: [SHARED, ALONE] });
    const b = await stub(dir, { plants: [SHARED] });
    const home = machine(a, b);
    const r = review(dir, home);
    expect(r.status, r.stderr).toBe(1);
    // Each provider's line before its first request.
    expect(r.stderr).toContain(`openqodex: this review sends the change to alpha at ${a.url}. It uses the key in STUB_KEY.`);
    expect(r.stderr).toContain(`openqodex: this review sends the change to beta at ${b.url}. It uses the key in OTHER_KEY.`);
    expect(a.requests().length).toBeGreaterThan(1);
    expect(b.requests().length).toBeGreaterThan(1);
    const run = latestReviewDir(dir);
    const report = json<Report>(join(run, "report.json"));
    expect(report.verdict).toBe("blocked");
    expect(Object.fromEntries(report.findings.map((f) => [f.title, f.found_by]))).toEqual({ [SHARED.title]: ["alpha:alpha-model", "beta:beta-model"], [ALONE.title]: ["alpha:alpha-model"] });
    expect(report.seats?.map((s) => [s.name, s.status, s.findings, s.alone])).toEqual([
      ["alpha:alpha-model", "complete", 2, 1],
      ["beta:beta-model", "complete", 1, 0],
    ]);
    for (const s of report.seats!) {
      expect(s.duration_ms, s.name).toBeGreaterThanOrEqual(0);
      expect(s.usage.calls, s.name).toBeGreaterThan(0);
    }
    expect(json<{ seats: unknown }>(join(run, "reviewer.json")).seats).toEqual([
      { name: "alpha:alpha-model", status: "complete", folder: "seats/1-alpha-alpha-model" },
      { name: "beta:beta-model", status: "complete", folder: "seats/2-beta-beta-model" },
    ]);
    expect(readdirSync(join(run, "seats")).sort()).toEqual(["1-alpha-alpha-model", "2-beta-beta-model"]);
    const calls = json<{ calls: { seat?: string }[] }>(join(run, "usage.json")).calls;
    expect(calls.length).toBe(a.requests().length + b.requests().length);
    expect(new Set(calls.map((c) => c.seat))).toEqual(new Set(["alpha:alpha-model", "beta:beta-model"]));
    expect(r.stdout).toContain("Reviewers: 2 of 2 finished.");
    expect(r.stdout).toMatch(/- alpha:alpha-model finished\. 2 findings, 1 only it found\./);
    // Each finding's names follow its title; its place is on the next line.
    expect(r.stdout).toMatch(new RegExp(`${SHARED.title} \\[alpha:alpha-model, beta:beta-model\\]\\n\\s+src/math\\.ts:2\\n`));
    expect(r.stdout).toMatch(new RegExp(`${ALONE.title} \\[alpha:alpha-model\\]\\n\\s+src/math\\.ts:8\\n`));
    // Time and token usage per reviewer in the text report (no dollar cost).
    expect(readFileSync(join(run, "report.md"), "utf8")).toMatch(/alpha:alpha-model finished\. 2 findings, 1 only it found\. \d+(\.\d+)?s, (tokens not reported|[\d.,]+M? tokens)/);
    expect(homeReceipt(home)).not.toHaveProperty("seats_finished");
  });

  it("4. one reviewer that fails leaves the other's findings and a plain line", async () => {
    const dir = repo(SET);
    const a = await stub(dir, { plants: [SHARED] });
    const b = await stub(dir, { always: 401 });
    const home = machine(a, b);
    const r = review(dir, home);
    // The surviving reviewer's major finding blocks.
    expect(r.status, r.stderr).toBe(1);
    const report = json<Report>(join(latestReviewDir(dir), "report.json"));
    expect(report.findings.map((f) => [f.title, f.found_by])).toEqual([[SHARED.title, ["alpha:alpha-model"]]]);
    expect(report.seats?.map((s) => [s.name, s.status])).toEqual([
      ["alpha:alpha-model", "complete"],
      ["beta:beta-model", "failed"],
    ]);
    expect(r.stdout).toContain("Reviewers: 1 of 2 finished.");
    expect(r.stdout).toMatch(/- beta:beta-model did not finish\. .+\. It gave no answer\. Sent by key to 127\.0\.0\.1/);
    expect(report.seats?.map((s) => (s as Seat & { kind: string }).kind)).toEqual(["keyed", "keyed"]);
    expect(homeReceipt(home)).toMatchObject({ seats_finished: 1, seats_asked: 2 });
  });

  it("5. one reviewer blocks and the other finds nothing: the review blocks, and each address shows once", async () => {
    const dir = repo(SET);
    const a = await stub(dir, { plants: [SHARED] });
    const b = await stub(dir);
    const home = machine(a, b);
    const r = review(dir, home);
    expect(r.status, r.stderr).toBe(1);
    const report = json<Report>(join(latestReviewDir(dir), "report.json"));
    expect(report.verdict).toBe("blocked");
    expect(report.findings.map((f) => [f.title, f.found_by])).toEqual([[SHARED.title, ["alpha:alpha-model"]]]);
    expect(report.seats?.map((s) => [s.name, s.status, s.findings])).toEqual([["alpha:alpha-model", "complete", 1], ["beta:beta-model", "complete", 0]]);
    expect(r.stdout).not.toMatch(/^Reviewer: /m);
    expect(r.stdout).toMatch(/- alpha:alpha-model finished\. .+ Sent by key to 127\.0\.0\.1:\d+\./);
    expect(r.stdout).toMatch(/- beta:beta-model finished\. No findings\. Sent by key to 127\.0\.0\.1:\d+\./);
  });

  it("6. a config without review.side_by_side reviews as before: no seats, no names, no Reviewers block", async () => {
    const dir = repo(ONE);
    const a = await stub(dir, { plants: [SHARED] });
    const b = await stub(dir);
    const home = machine(a, b);
    const r = review(dir, home);
    expect(r.status, r.stderr).toBe(1);
    expect(b.requests()).toHaveLength(0);
    const run = latestReviewDir(dir);
    expect(existsSync(join(run, "seats"))).toBe(false);
    const report = json<Report & Record<string, unknown>>(join(run, "report.json"));
    expect(report.seats).toBeUndefined();
    expect(report.disagreements).toBeUndefined();
    expect(json<Record<string, unknown>>(join(run, "reviewer.json")).seats).toBeUndefined();
    expect(json<{ calls: Record<string, unknown>[] }>(join(run, "usage.json")).calls.some((c) => "seat" in c)).toBe(false);
    expect(r.stdout).not.toContain("Reviewers:");
    expect(r.stdout).not.toMatch(/\[alpha/);
  });

  it("7. one --reviewer under the set reviews alone, writes no push record and leaves the set's", async () => {
    const dir = repo(SET);
    const a = await stub(dir, { plants: [SHARED] });
    const b = await stub(dir, { plants: [SHARED] });
    const home = machine(a, b);
    const both = review(dir, home);
    expect(both.status, both.stderr).toBe(1);
    const policy = homeReceipt(home).reviewer_policy;
    expect(policy).toBeDefined();
    const before = b.requests().length;
    const one = review(dir, home, ["--reviewer", "alpha:alpha-model"]);
    expect(one.status, one.stderr).toBe(1);
    expect(b.requests().length).toBe(before);
    expect(one.stdout).not.toContain("Reviewers:");
    expect(one.stderr).toContain("this review is not recorded for the push hooks: it ran with other reviewer settings than the project's");
    expect(homeReceipt(home).reviewer_policy).toBe(policy);
  });

  it("8. each reviewer hides a different finding below the threshold: the report counts two and names neither", async () => {
    const dir = repo(SET);
    const a = await stub(dir, { plants: [{ ...SHARED, severity: "nitpick" }] });
    const b = await stub(dir, { plants: [{ ...ALONE, severity: "nitpick" }] });
    const r = review(dir, machine(a, b));
    expect(r.status, r.stderr).toBe(0);
    const run = latestReviewDir(dir);
    const report = json<Report & { below_threshold: number }>(join(run, "report.json"));
    expect(report.seats?.map((s) => s.status)).toEqual(["complete", "complete"]);
    expect(report.findings).toEqual([]);
    expect(report.below_threshold).toBe(2);
    for (const text of [r.stdout, r.stderr, ...["report.json", "report.md", "report.html"].map((f) => readFileSync(join(run, f), "utf8"))]) {
      expect(text).not.toContain(SHARED.title);
      expect(text).not.toContain(ALONE.title);
    }
  });
});
