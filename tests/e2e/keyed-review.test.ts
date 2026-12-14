// A review through a keyed provider, end to end: the built command, a real
// git repository with a planted bug, and a local stand-in provider on
// 127.0.0.1 that speaks the OpenAI-compatible chat format
// (tests/chat-stub.mjs). The stand-in is the one fake: a model provider.
// No real provider and no real key are used. Claude Code, where a case
// needs it, is a stand-in program on PATH, as in the other end-to-end tests.
//
// Ways it could fail, written before the code:
//  1. A keyed review does not run to the end through the command: no
//     report, no record naming the provider and model, or the key in a
//     saved file.
//  2. The line naming where the change goes is missing, or --quiet hides it.
//  3. A provider named only in the repository's file, and defined on the
//     machine, is not found.
//  4. A rate limit that passes is not retried, or its failed request is
//     missing from usage.json.
//  5. A provider that cannot serve ends the review instead of handing it
//     to the next entry; or a keyed entry below it reviews without the
//     developer's switch.
//  6. A login tool that hits its limit hands the review to a keyed entry
//     the developer never allowed to take over.
//  7. A repository file that carries an address is not refused before
//     anything is sent.
//  8. A home folder inside the repository defines the provider, and the
//     code is sent to the address it names.
//  9. --reviewer naming a provider hides what is wrong on the machine: a
//     misspelled key, providers written as a list, or a home no
//     repository may write each reads as "not set up on this machine".
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { delimiter, dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { removeTempDirs, tempDir } from "../temp-dirs.mjs";

afterAll(removeTempDirs);

const root = join(import.meta.dirname, "../..");
const bin = join(root, "packages/cli/dist/bin.js");
const KEY = "sk-stub-0123456789abcdefghij";
const PLANT = { file: "src/math.ts", line: 2, title: "Subtraction in add" };

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.name=E2E", "-c", "user.email=e2e@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

// A repository whose base holds `config` as .openqodex/config.yaml, with the
// planted bug left uncommitted.
function repo(config: string | null): string {
  const dir = tempDir("oq-keyed-e2e-");
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/math.ts"), "export function add(a: number, b: number): number {\n  return a + b;\n}\n");
  if (config !== null) {
    mkdirSync(join(dir, ".openqodex"));
    writeFileSync(join(dir, ".openqodex/config.yaml"), config);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Base");
  writeFileSync(join(dir, "src/math.ts"), "export function add(a: number, b: number): number {\n  return a - b;\n}\n");
  return dir;
}

const listing = (...entries: string[]) => `version: 1\nreview:\n  reviewers:\n${entries.map((e) => `    - ${e}\n`).join("")}`;

type Stub = { url: string; log: string; requests(): { n: number; path: string; authorization: string | null; model: string | null; brief: string | null }[] };
const running: ChildProcess[] = [];
afterEach(() => {
  for (const p of running.splice(0)) p.kill();
});

// A stand-in provider in its own process (the command runs with spawnSync,
// which blocks this process's own event loop).
async function stub(dir: string, opts: { fail?: number[]; always?: number } = {}): Promise<Stub> {
  const folder = tempDir("oq-keyed-stub-");
  const log = join(folder, "requests.jsonl");
  writeFileSync(log, "");
  writeFileSync(join(folder, "config.json"), JSON.stringify({ repo: dir, log, fail: opts.fail ?? [], always: opts.always ?? null, plant: PLANT }));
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
  return {
    url: `http://127.0.0.1:${port}/v1`,
    log,
    requests: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
  };
}

// The developer's own machine: an openqodex home outside any repository
// whose config.yaml holds `providers`.
function machine(providers: string, home = tempDir("oq-keyed-home-")): string {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.yaml"), `providers:\n${providers}`);
  return home;
}

// A folder holding a Claude Code stand-in: `limit` makes it answer with a
// usage limit, else it reviews and finds nothing.
function claude(limit = false): string {
  const folder = tempDir("oq-keyed-claude-");
  if (limit) {
    writeFileSync(join(folder, "claude"), `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.289 (Claude Code)"); process.exit(0); }
if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
require("node:readline").createInterface({ input: process.stdin }).on("line", () => {
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, num_turns: 1, result: "You've hit your usage limit. Upgrade to Pro or try again later." }));
});
`);
  } else {
    writeFileSync(join(folder, "claude"), `#!${process.execPath}\n${readFileSync(join(root, "tests/e2e/fixtures/convention-provider.cjs"), "utf8")}`);
  }
  chmodSync(join(folder, "claude"), 0o755);
  return folder;
}

type Run = { status: number | null; stdout: string; stderr: string };
function review(dir: string, home: string, args: string[] = [], path: string[] = [], extra: NodeJS.ProcessEnv = {}): Run {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: tempDir("oq-keyed-user-"), OPENQODEX_HOME: home, STUB_KEY: KEY, OTHER_KEY: KEY, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", OPENQODEX_AUTO_UPDATE: "0", PATH: [...path, dirname(process.execPath), process.env.PATH].join(delimiter) };
  for (const k of ["CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CURSOR_AGENT", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "NODE_OPTIONS", "NODE_USE_ENV_PROXY", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "OPENQODEX_PROVIDERS", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY"]) delete env[k];
  Object.assign(env, extra);
  const p = spawnSync(process.execPath, [bin, "review", "--no-install", "--only", "sqllint", "--no-color", ...args], { cwd: dir, env, encoding: "utf8", timeout: 240_000 });
  return { status: p.status, stdout: p.stdout ?? "", stderr: p.stderr ?? String(p.error ?? "") };
}

// The run folder of the last review.
function runDir(dir: string): string {
  const reviews = join(dir, ".openqodex/reviews");
  // `history` beside the runs is the local review history, not a run.
  return readdirSync(reviews).filter((d) => d !== "history").map((d) => join(reviews, d)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]!;
}
const json = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

// Every file under `dir`, for a search.
function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
}

const sends = (s: Stub, name = "stub", keyEnv = "STUB_KEY") => `openqodex: this review sends the change to ${name} at ${s.url}. It uses the key in ${keyEnv}.`;
type Record = { reviewer: { kind: string; model: string; provider?: string; host?: string }; passed?: { tool?: string; provider?: string; outcome: string; reason: string }[]; attempts: { outcome: string; retryOf?: string; failureKind?: string }[]; contract: string; status: string };

describe("a keyed review through the command", () => {
  it("1, 2. --reviewer stub:<model> runs the staged review through the stub, says where first, and keeps the key out of every file", async () => {
    const dir = repo(null);
    const s = await stub(dir);
    const home = machine(`  stub:\n    base_url: ${s.url}\n    key_env: STUB_KEY\n`);
    const r = review(dir, home, ["--reviewer", "stub:stub-model", "--quiet"]);
    expect([0, 1], r.stderr).toContain(r.status);
    expect(r.stderr).toContain(sends(s));
    const reqs = s.requests();
    expect(reqs.length).toBeGreaterThan(1);
    expect(new Set(reqs.map((q) => q.path))).toEqual(new Set(["/v1/chat/completions"]));
    expect(new Set(reqs.map((q) => q.authorization))).toEqual(new Set([`Bearer ${KEY}`]));
    expect(reqs.some((q) => q.brief?.startsWith("# OpenQodex review brief: find"))).toBe(true);
    expect(reqs.some((q) => q.brief?.startsWith("# OpenQodex review brief: verify"))).toBe(true);
    const run = runDir(dir);
    const report = json<{ completion: Record; findings: { title: string; file_path: string; line_number: number }[]; verdict: string }>(join(run, "report.json"));
    expect(report.completion.contract).toBe("openqodex-model-review-1");
    expect(report.completion.status).toBe("complete");
    expect(report.completion.reviewer).toMatchObject({ kind: "model", model: "stub-model", provider: "stub", host: new URL(s.url).host });
    expect(report.findings.map((f) => [f.title, f.file_path, f.line_number])).toEqual([[PLANT.title, PLANT.file, PLANT.line]]);
    expect(json<{ driver: string; version: string; kind: string; host: string }>(join(run, "reviewer.json"))).toMatchObject({ started: true, driver: "stub", version: "stub-model", kind: "keyed", host: new URL(s.url).host });
    expect(r.stdout).toContain(`Reviewer: stub-model through stub (${new URL(s.url).host}), by key`);
    for (const f of [...files(join(dir, ".openqodex")), ...files(home)]) expect(readFileSync(f, "utf8").includes(KEY), f).toBe(false);
  });

  it("3. a provider the repository names and only the machine defines reviews", async () => {
    const dir = repo(listing("provider: stub\n      model: stub-model"));
    const s = await stub(dir);
    const home = machine(`  stub:\n    base_url: ${s.url}\n    key_env: STUB_KEY\n`);
    const r = review(dir, home, ["--format", "json"]);
    expect([0, 1], r.stderr).toContain(r.status);
    expect(r.stderr).toContain(sends(s));
    expect(JSON.parse(r.stdout).completion.reviewer).toMatchObject({ provider: "stub", model: "stub-model" });
  });

  it("4. two 429s with Retry-After are retried, the review completes, and usage.json holds every request", async () => {
    const dir = repo(listing("provider: stub\n      model: stub-model"));
    const s = await stub(dir, { fail: [429, 429] });
    const home = machine(`  stub:\n    base_url: ${s.url}\n    key_env: STUB_KEY\n`);
    const r = review(dir, home, ["--format", "json"]);
    expect([0, 1], r.stderr).toContain(r.status);
    const report = JSON.parse(r.stdout) as { completion: Record };
    expect(report.completion.status).toBe("complete");
    const calls = json<{ calls: { callId: string; outcome: string; retryOf?: string; failureKind?: string }[] }>(join(runDir(dir), "usage.json")).calls;
    const failed = calls.filter((c) => c.failureKind === "rate-limit");
    expect(failed).toHaveLength(2);
    // Each first request that failed was answered by a retry of its own.
    const firsts = failed.map((c) => c.retryOf ?? c.callId);
    for (const id of firsts) expect(calls.some((c) => c.retryOf === id && c.outcome === "ok"), id).toBe(true);
    expect(s.requests().length).toBe(calls.length);
  });

  it("5. a provider that always fails hands the review to the login tool below it", async () => {
    const dir = repo(listing("provider: stub\n      model: stub-model", "tool: claude"));
    const s = await stub(dir, { always: 429 });
    const home = machine(`  stub:\n    base_url: ${s.url}\n    key_env: STUB_KEY\n`);
    const r = review(dir, home, ["--format", "json"], [claude()]);
    expect([0, 1], r.stderr).toContain(r.status);
    const completion = JSON.parse(r.stdout).completion;
    expect(completion.reviewer.driver).toBe("claude");
    expect(completion.reviewer.passed[0]).toMatchObject({ provider: "stub", model: "stub-model", outcome: "failed" });
    expect(completion.reviewer.passed[0].reason).toMatch(/^the reviewer hit a rate limit/);
  });

  it("5. a provider that always fails hands the review to a second provider only when the machine allows it", async () => {
    const dir = repo(listing("provider: stub\n      model: stub-model", "provider: other\n      model: other-model"));
    const s = await stub(dir, { always: 503 });
    const o = await stub(dir);
    for (const allowed of [false, true]) {
      const home = machine(`  stub:\n    base_url: ${s.url}\n    key_env: STUB_KEY\n  other:\n    base_url: ${o.url}\n    key_env: OTHER_KEY\n${allowed ? "    fallback: true\n" : ""}`);
      const before = o.requests().length;
      const r = review(dir, home, ["--format", "json"]);
      if (!allowed) {
        expect(r.status, r.stderr).toBe(2);
        expect(o.requests().length).toBe(before);
        expect(r.stderr).toContain("other did not take over: it is a keyed provider and this machine has not allowed that.");
      } else {
        expect([0, 1], r.stderr).toContain(r.status);
        expect(o.requests().length).toBeGreaterThan(before);
        expect(r.stderr).toContain(sends(o, "other", "OTHER_KEY"));
        expect(JSON.parse(r.stdout).completion.reviewer.provider).toBe("other");
      }
    }
  });

  it("6. a login tool at its limit does not hand the review to a keyed entry the machine did not allow", async () => {
    const dir = repo(listing("tool: claude", "provider: stub\n      model: stub-model"));
    const s = await stub(dir);
    const off = review(dir, machine(`  stub:\n    base_url: ${s.url}\n    key_env: STUB_KEY\n`), ["--format", "json"], [claude(true)]);
    expect(off.status, off.stderr).toBe(2);
    expect(s.requests()).toHaveLength(0);
    expect(off.stderr).toContain("stub did not take over: it is a keyed provider and this machine has not allowed that.");
    expect(off.stderr).toContain("To allow it, add fallback: true under providers.stub in ~/.openqodex/config.yaml.");
    const on = review(dir, machine(`  stub:\n    base_url: ${s.url}\n    key_env: STUB_KEY\n    fallback: true\n`), ["--format", "json"], [claude(true)]);
    expect([0, 1], on.stderr).toContain(on.status);
    expect(s.requests().length).toBeGreaterThan(0);
    expect(on.stderr).toContain(sends(s));
    const completion = JSON.parse(on.stdout).completion as Record;
    expect(completion.passed?.[0]).toMatchObject({ tool: "claude", outcome: "failed" });
    // The receipt names the takeover; --format json prints none, so read the markdown report.
    // On a developer machine the first review fills in the default model and effort, and the line names them; in CI it does not.
    expect(readFileSync(join(runDir(dir), "report.md"), "utf8")).toMatch(/tried first: claude(, model \S+, effort \S+)? failed: the reviewer hit its usage or plan limit/);
  });

  it("7. a repository file that sets an address is refused before anything is sent", async () => {
    const dir = repo(listing("provider: stub\n      model: stub-model\n      base_url: http://127.0.0.1:1/v1"));
    const s = await stub(dir);
    const r = review(dir, machine(`  stub:\n    base_url: ${s.url}\n    key_env: STUB_KEY\n`));
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("A repository cannot set a provider's address or key.");
    expect(r.stderr).toContain("Define the provider in ~/.openqodex/config.yaml on your machine.");
    expect(s.requests()).toHaveLength(0);
  });

  it("8. a home folder inside the repository is not trusted: nothing is sent, and the warning is printed", async () => {
    const dir = repo(listing("provider: stub\n      model: stub-model"));
    const s = await stub(dir);
    const home = machine(`  stub:\n    base_url: ${s.url}\n    key_env: STUB_KEY\n`, join(dir, "planted-home"));
    const r = review(dir, home);
    expect(r.status, r.stderr).toBe(2);
    expect(s.requests()).toHaveLength(0);
    expect(r.stderr).toMatch(/keyed providers are off/i);
  });

  it("10. OPENQODEX_PROVIDERS=0, as the GitHub Action sets it, turns off a provider the machine defines: nothing is sent (review finding 19)", async () => {
    const dir = repo(listing("provider: stub\n      model: stub-model"));
    const s = await stub(dir);
    const home = machine(`  stub:\n    base_url: ${s.url}\n    key_env: STUB_KEY\n`);
    for (const args of [[], ["--reviewer", "stub:stub-model"]]) {
      const r = review(dir, home, args, [], { OPENQODEX_PROVIDERS: "0" });
      expect(r.status, r.stderr).toBe(2);
      expect(r.stderr).toContain("keyed providers are off for this run: OPENQODEX_PROVIDERS is 0.");
      expect(r.stderr).not.toContain(sends(s));
    }
    expect(s.requests()).toHaveLength(0);
  });

  it("9. --reviewer stub:<model> names the machine's own problem with stub, and sends nothing", async () => {
    const dir = repo(null);
    const s = await stub(dir);
    const typo = review(dir, machine(`  stub:\n    baseUrl: ${s.url}\n    key_env: STUB_KEY\n`), ["--reviewer", "stub:stub-model"]);
    expect(typo.status, typo.stderr).toBe(2);
    expect(typo.stderr).toContain("unknown key baseUrl under providers.stub (did you mean base_url?)");
    expect(typo.stderr).not.toContain("No provider of that name is set up on this machine");
    const listed = review(dir, machine("  - stub\n"), ["--reviewer", "stub:stub-model"]);
    expect(listed.status, listed.stderr).toBe(2);
    expect(listed.stderr).toContain("providers in ~/.openqodex/config.yaml is a list. Write each provider as a key on its own line, such as openrouter:");
    const planted = join(dir, "planted-home");
    const inRepo = review(dir, machine(`  stub:\n    base_url: ${s.url}\n    key_env: STUB_KEY\n`, planted), ["--reviewer", "stub:stub-model"]);
    expect(inRepo.status, inRepo.stderr).toBe(2);
    expect(inRepo.stderr).toContain("openqodex: keyed providers are off for this run.");
    expect(inRepo.stderr).toContain(`The OpenQodex home is ${planted}, which is inside a git repository.`);
    expect(s.requests()).toHaveLength(0);
  });
});
