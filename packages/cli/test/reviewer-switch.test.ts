// The machine's switch (`allow_reviewers` in ~/.openqodex/config.yaml) and
// Antigravity reviewer activation, --all, auto and init behaviour. Real
// temp folders and real git; the reviewer model is the one stand-in, a
// driver object that answers with a recorded submission.
//
// Ways it could fail, written before the code:
// T12. The switch is read from a home inside a git repository, so a
//      repository can switch a reviewer on through OPENQODEX_HOME; or it is
//      not read from the account's own home.
// T24. The switch is read through a config.yaml swapped for a link between
//      the trust check and the read, or through a home folder swapped after
//      the trust check.
// T13. Antigravity still requires allow_reviewers: [antigravity] when named
//      in a list or --reviewer; or an existing allow_reviewers: [antigravity]
//      entry produces an error or unknown-key warning; or an untrusted home
//      emits a spurious allow_reviewers warning when naming antigravity; or
//      machineDrivers stops enforcing switched reviewers passed to it.
// T17. --all hands antigravity, which cannot list or search files, the whole
//      repository: from a list instead of passing it over, or from the flag
//      instead of stopping with the line.
// T25. A command takes the drivers without machineDrivers (a DRIVERS use in
//      packages/cli/src other than through machineDrivers); auto picks
//      antigravity; init's readiness offers --all when only antigravity can
//      start; or init proposes antigravity or names it among what a review
//      needs.
import { stagedFake } from "../../review/test/staged-fake.js";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, chmodSync, symlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Report } from "@openqodex/core";
import { orList, proposedLabels } from "@openqodex/core";
import { parseFlags } from "../src/flags.js";
import { reviewerReadiness, runReview } from "../src/review-run.js";
import { allowedReviewers, machineDrivers, offLine, SWITCHED } from "../src/reviewers/allowed.js";
import { readUserConfig } from "../src/user-config.js";
import { defaultReviewerList } from "../src/reviewers/list.js";
import { DEPTH_ENV } from "@openqodex/review";
import type { ReviewerDriver, ReviewerSession, Turn } from "@openqodex/review";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = "0.0.0-test";

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

// A repo whose base commit holds `config`, with an uncommitted edit.
function repo(config?: string): string {
  const dir = tempDir("oq-switch-");
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "notes.txt"), "first line\n");
  if (config !== undefined) {
    mkdirSync(join(dir, ".openqodex"));
    writeFileSync(join(dir, ".openqodex", "config.yaml"), config);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Base");
  writeFileSync(join(dir, "notes.txt"), "first line\none line\n");
  return dir;
}

type Fake = ReviewerDriver & { starts: number };
function fake(name: string): Fake {
  const driver: Fake = {
    name,
    traced: name === "claude",
    starts: 0,
    detect: async () => ({ ok: true as const, version: "9.9.9", bin: `/fake/${name}` }),
    start(opts): ReviewerSession {
      driver.starts++;
      return stagedFake({
        pid: 4242,
        async send(text: string): Promise<Turn> {
          const id = /`change_id`: `([0-9a-f]{12})`/.exec(text)?.[1] ?? "missing";
          const finalText = JSON.stringify({ version: 2, change_id: id, summary: `Reviewed by ${name}.`, findings: [], dropped: [] });
          const read = { tool: "Read", input: { file_path: "notes.txt" }, ok: true, read: { path: "notes.txt", start: 1, lines: 1 } };
          return { finalText, calls: [read], usage: { turns: 1, input_tokens: 1, output_tokens: 1, cost_usd: null }, sessionId: "fake", failure: null };
        },
        async close() {},
      }, opts.snapshotDir);
    },
  };
  return driver;
}

let out: string;
let err: string;
let home: string;
beforeEach(() => {
  out = "";
  err = "";
  home = tempDir("oq-switch-home-");
  chmodSync(home, 0o700);
  vi.stubEnv("OPENQODEX_HOME", home);
  vi.stubEnv(DEPTH_ENV, "");
  vi.stubEnv("CLAUDECODE", "");
  vi.stubEnv("CODEX_THREAD_ID", "");
  vi.stubEnv("CODEX_SANDBOX", "");
  vi.stubEnv("CURSOR_AGENT", "");
  vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const switchOn = (folder: string = home): void => writeFileSync(join(folder, "config.yaml"), "allow_reviewers: [antigravity]\n", { mode: 0o600 });
const WHOLE = "Antigravity cannot review the whole repository: it has no tool to list or search files.";
const listing = (...tools: string[]) => `version: 1\nreview:\n  reviewers:\n${tools.map((t) => `    - tool: ${t}\n`).join("")}`;

function review(drivers: ReviewerDriver[], config: string | undefined, more: { reviewer?: string; all?: boolean } = {}): Promise<number> {
  const { global } = parseFlags(["--cwd", repo(config), "--no-color", "--format", "json"], {});
  return runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers, ...more });
}
const reviewer = () => (JSON.parse(out) as Report).completion?.reviewer;

describe("where the switch is read (T12, T24)", () => {
  it("T12. the account's own home switches it on; a home inside a git repository does not", () => {
    const account = tempDir("oq-switch-acct-");
    const own = join(account, ".openqodex");
    mkdirSync(own, { mode: 0o700 });
    switchOn(own);
    expect([...allowedReviewers({ home: own, account }).on]).toEqual(["antigravity"]);
    const inRepo = join(repo(), "tools", ".openqodex");
    mkdirSync(inRepo, { recursive: true, mode: 0o700 });
    switchOn(inRepo);
    const off = allowedReviewers({ home: inRepo, account });
    expect(off.on.size).toBe(0);
    expect(off.trust).toMatchObject({ ok: false, why: "is inside a git repository" });
  });

  it("T12. any value but a list of names leaves it off", () => {
    for (const text of ["allow_reviewers: antigravity\n", "allow_reviewers: {antigravity: true}\n", "allow_reviewers: [\n", ""]) {
      writeFileSync(join(home, "config.yaml"), text, { mode: 0o600 });
      expect(allowedReviewers().on.has("antigravity"), text).toBe(false);
    }
  });

  it("T24. a config.yaml swapped for a link after the trust check is not read", () => {
    const trust = allowedReviewers().trust;
    expect(trust.ok).toBe(true);
    const elsewhere = join(tempDir("oq-switch-link-"), "config.yaml");
    writeFileSync(elsewhere, "allow_reviewers: [antigravity]\n", { mode: 0o600 });
    symlinkSync(elsewhere, join(home, "config.yaml"));
    expect(allowedReviewers(undefined, trust).on.size).toBe(0);
  });

  it("T24b. a home folder swapped after the trust check is not read by allowedReviewers", () => {
    const parent = tempDir("oq-switch-swap-");
    const real = join(parent, "real");
    const swapped = join(parent, "swapped");
    mkdirSync(real, { mode: 0o700 });
    mkdirSync(swapped, { mode: 0o700 });
    switchOn(swapped);
    const account = tempDir("oq-switch-swap-acct-");
    const trust = allowedReviewers({ home: real, account }).trust;
    expect(trust.ok).toBe(true);
    renameSync(real, join(parent, "old"));
    renameSync(swapped, real);
    expect(allowedReviewers({ home: real, account }, trust).on.size).toBe(0);
  });
  it("T12. machineDrivers blocks a switched reviewer unless allowed, and lets it run when allowed", async () => {
    expect(SWITCHED).toEqual([]);
    const custom = fake("custom");
    const claude = fake("claude");
    const blocked = machineDrivers([custom, claude], new Set(), ["custom"]);
    expect(await blocked[0]!.detect(home)).toEqual({ ok: false, ...offLine("custom") });
    expect(await blocked[1]!.detect(home)).toMatchObject({ ok: true });
    const allowed = machineDrivers([custom, claude], new Set(["custom"]), ["custom"]);
    expect(await allowed[0]!.detect(home)).toMatchObject({ ok: true });
  });
});

describe("Antigravity activation and whole-repo rules (T13, T17)", () => {
  it("T13. a list [antigravity, claude] runs antigravity without allow_reviewers in user config", async () => {
    const agy = fake("antigravity");
    const claude = fake("claude");
    expect(await review(machineDrivers([agy, claude]), listing("antigravity", "claude"))).toBe(0);
    expect(agy.starts).toBeGreaterThan(0);
    expect(claude.starts).toBe(0);
    expect(reviewer()).toMatchObject({ driver: "antigravity" });
  });

  it("T13. --reviewer antigravity runs without allow_reviewers in user config", async () => {
    const agy = fake("antigravity");
    expect(await review(machineDrivers([agy, fake("claude")]), undefined, { reviewer: "antigravity" })).toBe(0);
    expect(agy.starts).toBeGreaterThan(0);
    expect(reviewer()).toMatchObject({ driver: "antigravity" });
  });

  it("T13. existing allow_reviewers: [antigravity] in user config is accepted with no error or unknown-key warning", async () => {
    switchOn();
    const parsed = readUserConfig(home);
    expect(parsed.error).toBeNull();
    expect(parsed.unknown).toEqual([]);
    const agy = fake("antigravity");
    expect(await review(machineDrivers([agy, fake("claude")]), listing("antigravity", "claude"))).toBe(0);
    expect(agy.starts).toBeGreaterThan(0);
    expect(err).not.toMatch(/unknown key/i);
    expect(reviewer()).toMatchObject({ driver: "antigravity" });
  });

  it("T13. a home inside a git repository emits no spurious allow_reviewers warning when naming antigravity", async () => {
    const inRepo = join(repo(), ".oq");
    mkdirSync(inRepo, { mode: 0o700 });
    vi.stubEnv("OPENQODEX_HOME", inRepo);
    const agy = fake("antigravity");
    expect(await review(machineDrivers([agy, fake("claude")]), listing("antigravity", "claude"))).toBe(0);
    expect(agy.starts).toBeGreaterThan(0);
    expect(err).not.toContain("allow_reviewers is off");
    expect(err).not.toContain("keyed providers");
  });

  it("T13. auto never picks antigravity even when it is the only ready driver", async () => {
    const agy = fake("antigravity");
    const claude: Fake = { ...fake("claude"), detect: async () => ({ ok: false as const, missing: "not installed", fix: "install" }) };
    expect(await review(machineDrivers([agy, claude]), undefined)).not.toBe(0);
    expect(agy.starts).toBe(0);
  });

  it("T17. --all with a list [antigravity, claude] passes antigravity over with the whole-repository line", async () => {
    const agy = fake("antigravity");
    const claude = fake("claude");
    expect(await review(machineDrivers([agy, claude]), listing("antigravity", "claude"), { all: true })).toBe(0);
    expect(agy.starts).toBe(0);
    expect(reviewer()).toMatchObject({ driver: "claude", passed: [{ tool: "antigravity", outcome: "skipped", reason: WHOLE }] });
  });

  it("T17. --all --reviewer antigravity stops with the same line", async () => {
    const agy = fake("antigravity");
    expect(await review(machineDrivers([agy, fake("claude")]), undefined, { reviewer: "antigravity", all: true })).not.toBe(0);
    expect(agy.starts).toBe(0);
    expect(`${err}${out}`).toContain(`antigravity: ${WHOLE}`);
  });
});

describe("every command takes machineDrivers (T25)", () => {
  it("T25. no file of packages/cli/src uses DRIVERS but through machineDrivers", () => {
    const src = join(__dirname, "../src");
    const files = readdirSync(src, { recursive: true }).map(String).filter((f) => f.endsWith(".ts"));
    const uses = files.filter((f) => /\bDRIVERS\b/.test(readFileSync(join(src, f), "utf8").replace(/\/\/.*$/gm, "")));
    expect(uses.map((f) => relative(src, join(src, f)))).toEqual(["reviewers/allowed.ts"]);
  });

  it("T25. init's readiness calls antigravity ready without allow_reviewers, and offers no --all when only it can start", async () => {
    const dir = repo(listing("antigravity"));
    const ready = await reviewerReadiness(dir, machineDrivers([fake("antigravity"), fake("claude")]));
    expect(ready.ready?.name).toBe("antigravity");
    expect(ready.noWholeRepo).toBe(true);
  });

  it("T25. init never proposes antigravity and never names it among what a review needs", async () => {
    const proposed = await defaultReviewerList(machineDrivers([fake("claude"), fake("codex"), fake("antigravity")]), repo());
    expect(proposed.entries.map((e) => e.tool)).toEqual(["claude", "codex"]);
    expect(orList(proposedLabels())).toBe("Claude Code or Codex");
  });
});
