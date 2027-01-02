// Cloud auto-switch, laptop offer, unavailable ordering, login text, and
// init/doctor readiness. Real temp git repos and the allowed ReviewerDriver
// stand-in (plus stand-in codex/claude binaries on disk for detect login text).
//
// Ways it could fail, written before the code:
//  1. Cloud session with Codex-only list and ready Claude does not switch,
//     misses the report flag in any format, leaks secrets in early stderr, or
//     is refused by checkPush.
//  2. Switch happens without CLAUDE_CODE_REMOTE=true, outside Claude Code,
//     when Codex is ready, with --reviewer (bare, :model, --reviewer-effort),
//     with --config or --report-dir, with side_by_side, or after a listed
//     reviewer already started.
//  3. Codex logged in but failing its pre-start sandbox check does not switch
//     in the cloud.
//  4. Switched Claude hitting its usage limit crashes or restarts the list,
//     or is re-offered by B1 after failing.
//  5. Switched Claude ending incomplete says "reviewed the change" instead of
//     naming the incomplete switch.
//  6. Laptop with Codex-only list and ready Claude starts Claude instead of
//     offering a one-time --reviewer command first, drops flags like
//     --reviewer-web off or --committed, or forgets the block_on_severity note.
//  7. Unavailable order in host vs terminal is wrong, or --committed stays in
//     the --agent fallback command (which --agent refuses).
//  8. reviewerReadiness (init) and doctor disagree with review on cloud switch.
//  9. Login help text for codex and claude omits device-auth or auth login.
// 10. init's closing Next: line names plain review when no reviewer is ready
//     inside a host agent.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkPush, loadConfig } from "@openqodex/core";
import type { Report } from "@openqodex/core";
import { DEPTH_ENV, claudeDriver, detectCodex, reviewerError, runReviewCore } from "@openqodex/review";
import type { ReviewerDriver, ReviewerSession, Turn } from "@openqodex/review";
import { parseFlags } from "../src/flags.js";
import { failureClass } from "../src/feedback.js";
import { readHomeReceipt } from "../src/receipts.js";
import { laptopParts, reviewerReadiness, runReview } from "../src/review-run.js";
import { reviewerLines, reviewerRows } from "../src/commands/doctor.js";
import { reviewAfterInit } from "../src/commands/init-review.js";
import { run as runReviewCommand } from "../src/commands/review.js";
import { CI_MARKERS } from "../src/telemetry/config.js";
import { agentFreePath, cli, sandbox } from "./init-helpers.js";
import { stagedFake } from "../../review/test/staged-fake.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);
(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = "0.0.0-test";

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function repo(config: string, opts: { committedChange?: boolean } = {}): string {
  const dir = tempDir("oq-cloud-repo-");
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "hello\n");
  writeFileSync(join(dir, "notes.txt"), "first line\n");
  mkdirSync(join(dir, ".openqodex"));
  writeFileSync(join(dir, ".openqodex", "config.yaml"), config);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Base");
  if (opts.committedChange) {
    git(dir, "checkout", "-qb", "feat");
    writeFileSync(join(dir, "notes.txt"), "first line\ncommitted line\n");
    git(dir, "add", "notes.txt");
    git(dir, "commit", "-qm", "Feature");
  } else {
    writeFileSync(join(dir, "notes.txt"), "first line\none line\n");
  }
  return dir;
}

const CODEX_ONLY = "version: 1\nreview:\n  stages: false\n  reviewers:\n    - tool: codex\n      effort: medium\n";
const CODEX_BLOCKING = "version: 1\nscanners:\n  disable: [semgrep, gitleaks]\nreview:\n  stages: false\n  block_on_severity: major\n  reviewers:\n    - tool: codex\n      effort: medium\n";
const SIDE_BY_SIDE = "version: 1\nreview:\n  stages: false\n  side_by_side:\n    - tool: codex\n    - tool: antigravity\n";

const LIMIT = reviewerError("You've hit your usage limit. Try again later.");

type FakeDriver = ReviewerDriver & { starts: number };

function fake(
  name: string,
  opts: { available?: boolean; missing?: string; checkFail?: string; fail?: string; incomplete?: boolean; dropCandidates?: string[] } = {},
): FakeDriver {
  const d: FakeDriver = {
    name,
    traced: name === "claude",
    starts: 0,
    async detect() {
      if (opts.available === false) {
        return { ok: false as const, missing: opts.missing ?? `${name} is not logged in`, fix: `run ${name} login` };
      }
      return { ok: true as const, version: "9.9.9", bin: `/fake/${name}` };
    },
    ...(opts.checkFail !== undefined ? { async check() { return opts.checkFail!; } } : {}),
    start(startOpts): ReviewerSession {
      d.starts++;
      return stagedFake(
        {
          pid: 5000 + d.starts,
          async send(text: string): Promise<Turn> {
            const usage = { turns: 1, input_tokens: 10, output_tokens: 5, cost_usd: null };
            if (opts.fail !== undefined) return { finalText: "", calls: [], usage, sessionId: "fake", failure: opts.fail };
            if (opts.incomplete) return { finalText: "", calls: [], usage, sessionId: "fake", failure: "the reviewer timed out and was stopped" };
            const id = /`change_id`: `([0-9a-f]{12})`/.exec(text)?.[1] ?? "missing";
            return {
              finalText: JSON.stringify({
                version: 2,
                change_id: id,
                summary: `Reviewed by ${name}.`,
                findings: [],
                dropped: (opts.dropCandidates ?? []).map((candidate) => ({ candidate, reason: "test fixture", file_path: "notes.txt", line_number: 1 })),
              }),
              calls: [{ tool: "Read", input: { file_path: "notes.txt" }, ok: true, read: { path: "notes.txt", start: 1, lines: 1 } }],
              usage,
              sessionId: "fake",
              failure: null,
            };
          },
          async close() {},
        },
        startOpts.snapshotDir,
      );
    },
  };
  return d;
}

let out: string;
let err: string;
let home: string;

beforeEach(() => {
  out = "";
  err = "";
  home = tempDir("oq-cloud-home-");
  vi.stubEnv("OPENQODEX_HOME", home);
  vi.stubEnv(DEPTH_ENV, "");
  vi.stubEnv("CLAUDECODE", "");
  vi.stubEnv("CLAUDE_CODE_REMOTE", "");
  vi.stubEnv("CODEX_THREAD_ID", "");
  vi.stubEnv("CODEX_SANDBOX", "");
  vi.stubEnv("CURSOR_AGENT", "");
  for (const m of CI_MARKERS) vi.stubEnv(m, "");
  vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function latestRunDir(repoDir: string): string {
  const reviews = join(repoDir, ".openqodex", "reviews");
  const dirs = readdirSync(reviews).filter((d) => !d.startsWith(".") && d !== "history").sort();
  return join(reviews, dirs.at(-1)!);
}

describe("T0: cloud auto-switch", () => {
  it("switches from Codex-only list to ready Claude in a Claude cloud session, flags every format, and passes checkPush (1)", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
    const repoDir = repo(CODEX_ONLY);
    const codex = fake("codex", { available: false });
    const claude = fake("claude");
    const { global } = parseFlags(["--cwd", repoDir, "--no-color"], {});
    const code = await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claude, codex] });
    expect(code).toBe(0);
    expect(codex.starts).toBe(0);
    expect(claude.starts).toBe(1);

    // Early stderr line before review started.
    expect(err).toContain("Codex was assigned to review this project, but it is unavailable here");
    expect(err).toContain("Claude Code is reviewing the change instead.");

    // Terminal receipt: first line after verdict.
    const receiptLines = out.split("\n");
    expect(receiptLines[1]).toContain("Codex was assigned to review this project");
    expect(receiptLines[1]).toContain("Claude Code reviewed the change instead.");

    // report.md, report.html, report.json, report.sarif.
    const dir = latestRunDir(repoDir);
    const md = readFileSync(join(dir, "report.md"), "utf8");
    const html = readFileSync(join(dir, "report.html"), "utf8");
    const json = JSON.parse(readFileSync(join(dir, "report.json"), "utf8")) as Report;
    const sarif = JSON.parse(readFileSync(join(dir, "report.sarif"), "utf8")) as { runs: { properties?: { notes?: string[]; switched?: unknown } }[] };
    expect(md.split("\n").filter((l) => l.trim() !== "")[1]).toContain("Claude Code reviewed the change instead.");
    const hero = html.slice(html.indexOf('<section class="hero">'), html.indexOf("</section>"));
    expect(hero).toContain("Claude Code reviewed the change instead.");
    expect(json.switched?.to).toBe("claude");
    expect(json.switched?.from).toEqual([{ tool: "codex", effort: "medium" }]);
    expect(json.completion?.contract === "openqodex-review-2" && json.completion.reviewer?.switched?.to).toBe("claude");
    expect(sarif.runs[0]?.properties?.notes?.some((n) => n.includes("Claude Code reviewed the change instead."))).toBe(true);

    // Push receipt accepted by checkPush and names the switch.
    const receipt = readHomeReceipt(home, repoDir, json.change_id);
    expect(receipt).not.toBeNull();
    expect(receipt?.switched?.to).toBe("claude");
    const cfg = loadConfig(repoDir).config;
    const push = checkPush({ currentChangeId: json.change_id, receipt, config: cfg });
    expect(push.decision).toBe("abstain");
    expect(push.reason).toBe("reviewed");
    expect(push.message).toContain("Claude Code reviewed the change instead.");
  });

  it("does not switch without CLAUDE_CODE_REMOTE=true, or with it outside Claude Code, or when Codex is ready (2)", async () => {
    const repoDir = repo(CODEX_ONLY);
    const { global } = parseFlags(["--cwd", repoDir, "--no-color"], {});

    // Laptop: CLAUDECODE=1, no CLAUDE_CODE_REMOTE.
    vi.stubEnv("CLAUDECODE", "1");
    const claude1 = fake("claude");
    expect(await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claude1, fake("codex", { available: false })] })).toBe(2);
    expect(claude1.starts).toBe(0);

    // CLAUDE_CODE_REMOTE=true, but NOT inside Claude Code.
    vi.stubEnv("CLAUDECODE", "");
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
    const claude2 = fake("claude");
    expect(await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claude2, fake("codex", { available: false })] })).toBe(2);
    expect(claude2.starts).toBe(0);

    // Cloud with Codex ready: Codex reviews, no switched flag.
    out = "";
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
    const codexReady = fake("codex");
    const claude3 = fake("claude");
    expect(await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claude3, codexReady] })).toBe(0);
    expect(codexReady.starts).toBe(1);
    expect(claude3.starts).toBe(0);
    const json = JSON.parse(readFileSync(join(latestRunDir(repoDir), "report.json"), "utf8")) as Report;
    expect(json.switched).toBeUndefined();
  });

  it("does not switch for --reviewer (bare, :model, --reviewer-effort), --config, --report-dir, or side_by_side (2)", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
    const repoDir = repo(CODEX_ONLY);

    for (const extra of [
      { reviewer: "codex" },
      { reviewer: "codex:gpt-5.5" },
      { reviewer: "codex", reviewerEffort: "high" },
    ]) {
      const claude = fake("claude");
      const { global } = parseFlags(["--cwd", repoDir, "--no-color"], {});
      expect(await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claude, fake("codex", { available: false })], ...extra })).toBe(2);
      expect(claude.starts, JSON.stringify(extra)).toBe(0);
    }

    // --config
    const altCfg = join(tempDir("oq-alt-cfg-"), "cfg.yaml");
    writeFileSync(altCfg, CODEX_ONLY);
    const claudeCfg = fake("claude");
    const { global: gCfg } = parseFlags(["--cwd", repoDir, "--config", altCfg, "--no-color"], {});
    expect(await runReview({ flags: gCfg, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claudeCfg, fake("codex", { available: false })] })).toBe(2);
    expect(claudeCfg.starts).toBe(0);

    // --report-dir (without --config reads defaults, never switches; with --config never switches)
    const rdir1 = tempDir("oq-rdir-default-");
    const claudeRdir1 = fake("claude");
    const { global: gRdir1 } = parseFlags(["--cwd", repoDir, "--no-color"], {});
    expect(await runReview({ flags: gRdir1, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, reportDir: rdir1, drivers: [claudeRdir1, fake("codex", { available: false })] })).toBe(0);
    const rdirJson = JSON.parse(readFileSync(join(rdir1, "report.json"), "utf8")) as Report;
    expect(rdirJson.switched).toBeUndefined();

    const rdir2 = tempDir("oq-rdir-cfg-");
    const claudeRdir2 = fake("claude");
    const { global: gRdir2 } = parseFlags(["--cwd", repoDir, "--config", altCfg, "--no-color"], {});
    expect(await runReview({ flags: gRdir2, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, reportDir: rdir2, drivers: [claudeRdir2, fake("codex", { available: false })] })).toBe(2);
    expect(claudeRdir2.starts).toBe(0);

    // side_by_side
    const sbsRepo = repo(SIDE_BY_SIDE);
    const claudeSbs = fake("claude");
    const { global: gSbs } = parseFlags(["--cwd", sbsRepo, "--no-color"], {});
    expect(await runReview({ flags: gSbs, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claudeSbs, fake("codex", { available: false }), fake("antigravity", { available: false })] })).toBe(2);
    expect(claudeSbs.starts).toBe(0);
  });

  it("switches when Codex is logged in but fails its pre-start sandbox check, never after an entry started (2, 3)", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");

    // Pre-start sandbox check failure -> switches to Claude.
    const repo1 = repo(CODEX_ONLY);
    const codexProbeFail = fake("codex", { checkFail: "Codex's sandbox did not confine reads" });
    const claude1 = fake("claude");
    const { global: g1 } = parseFlags(["--cwd", repo1, "--no-color"], {});
    expect(await runReview({ flags: g1, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claude1, codexProbeFail] })).toBe(0);
    expect(codexProbeFail.starts).toBe(0);
    expect(claude1.starts).toBe(1);
    const json1 = JSON.parse(readFileSync(join(latestRunDir(repo1), "report.json"), "utf8")) as Report;
    expect(json1.switched?.to).toBe("claude");
    expect(json1.switched?.reasons[0]).toContain("Codex's sandbox did not confine reads");

    // Codex started and hit usage limit -> NO switch.
    const repo2 = repo(CODEX_ONLY);
    const codexStartedFail = fake("codex", { fail: LIMIT });
    const claude2 = fake("claude");
    const { global: g2 } = parseFlags(["--cwd", repo2, "--no-color"], {});
    expect(await runReview({ flags: g2, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claude2, codexStartedFail] })).toBe(2);
    expect(codexStartedFail.starts).toBe(1);
    expect(claude2.starts).toBe(0);
  });

  it("handles switched Claude hitting its usage limit cleanly without crashing or offering Claude again (4)", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
    const repoDir = repo(CODEX_ONLY);
    const codex = fake("codex", { available: false });
    const claudeLimit = fake("claude", { fail: LIMIT });
    const { global } = parseFlags(["--cwd", repoDir, "--no-color"], {});
    const code = await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claudeLimit, codex] });
    expect(code).toBe(2);
    expect(claudeLimit.starts).toBe(1);
    expect(err).toContain("Full review unavailable");
    // Must not offer Claude again right after Claude just failed.
    expect(err).not.toContain("Claude Code is ready here");
  });

  it("uses incomplete wording when switched Claude does not finish (5)", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
    const repoDir = repo(CODEX_ONLY);
    const codex = fake("codex", { available: false });
    const claudeInc = fake("claude", { incomplete: true });
    const { global } = parseFlags(["--cwd", repoDir, "--no-color"], {});
    const code = await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claudeInc, codex] });
    expect(code).toBe(2);
    expect(out).toContain("Claude Code was started instead, and its review is incomplete.");
    expect(out).not.toContain("Claude Code reviewed the change instead.");
  });

  it("applies the same cloud switch rule in reviewerReadiness and doctor (8)", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
    const repoDir = repo(CODEX_ONLY);
    const drivers = [fake("claude"), fake("codex", { available: false })];
    const readiness = await reviewerReadiness(repoDir, drivers);
    expect(readiness.ready?.name).toBe("claude");
    expect(readiness.switched?.to).toBe("claude");

    const cfg = loadConfig(repoDir).config;
    const rows = await reviewerRows(cfg, drivers, repoDir);
    expect(rows.switched?.to).toBe("claude");
    const lines = reviewerLines(rows);
    expect(lines.some((l) => l.includes("Codex was assigned") && l.includes("Claude Code will review the change instead."))).toBe(true);
    expect(lines.some((l) => l.includes("is reviewing the change instead."))).toBe(false);
  });

  it("init-review does not credit a switched cloud reviewer to the project's config file (item 1)", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
    const repoDir = repo("version: 1\nscanners:\n  disable: [semgrep, gitleaks]\nreview:\n  stages: false\n  reviewers:\n    - tool: codex\n      effort: medium\n");
    const claude = fake("claude");
    const codex = fake("codex", { available: false });
    const ended = await reviewAfterInit({ repoRoot: repoDir, runner: "openqodex", drivers: [claude, codex], installWaitMs: 100 });
    expect(ended).toBe("finished");
    const startLine = out.split("\n").find((l) => l.startsWith("Reviewer:")) ?? "";
    expect(startLine).toContain("claude");
    expect(startLine).not.toContain("from .openqodex/config.yaml");
  });

  it("does not set switched on the record or report when no reviewer session started (item 6)", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
    const repoDir = repo("version: 1\nscanners:\n  disable: [semgrep, gitleaks]\nreview:\n  stages: false\n  reviewers:\n    - tool: codex\n      effort: medium\n");
    const cfg = loadConfig(repoDir).config;
    const claude = fake("claude");
    const codex = fake("codex", { available: false });
    const { global } = parseFlags(["--cwd", repoDir, "--no-color", "--no-install"], {});
    const parts = laptopParts({ flags: global, scope: {}, noGraph: true, timeoutMs: 1, drivers: [claude, codex] }, repoDir, cfg);
    const result = await runReviewCore(
      {
        repoRoot: repoDir,
        config: cfg,
        scope: {},
        reviewer: cfg.reviewers!,
        projectList: true,
        timeoutMs: 1,
        deadlineAt: 1,
        web: false,
      },
      { ...parts, onEvent: () => {} },
    );
    expect(claude.starts).toBe(0);
    expect(result.ended).toBe("reviewed");
    if (result.ended === "reviewed") {
      expect(result.completion.reviewer).toBeNull();
      expect(result.report.switched).toBeUndefined();
    }
  });

  it("keeps switched when a staged cloud review completes with all units exempt so checkPush allows the push (item 1)", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
    const repoDir = repo(
      "version: 1\nscanners:\n  disable: [semgrep, gitleaks, osv-scanner]\nreview:\n  block_on_severity: major\n  reviewers:\n    - tool: codex\n      effort: medium\n",
    );
    // Commit blank lines, then delete only those blank lines so every staged unit is exempt.
    writeFileSync(join(repoDir, "notes.txt"), "first line\n\n\nlast line\n");
    git(repoDir, "add", "notes.txt");
    git(repoDir, "commit", "-qm", "Blank lines");
    writeFileSync(join(repoDir, "notes.txt"), "first line\nlast line\n");
    const claude = fake("claude");
    const codex = fake("codex", { available: false });
    const { global } = parseFlags(["--cwd", repoDir, "--no-color", "--no-install"], {});
    const code = await runReview({ flags: global, scope: {}, stages: "staged", noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claude, codex] });
    expect(code, err).toBe(0);
    expect(claude.starts).toBe(0);

    const dir = latestRunDir(repoDir);
    const json = JSON.parse(readFileSync(join(dir, "report.json"), "utf8")) as Report;
    expect(json.switched?.to).toBe("claude");
    const receipt = readHomeReceipt(home, repoDir, json.change_id);
    expect(receipt?.switched?.to).toBe("claude");
    const cfg = loadConfig(repoDir).config;
    const push = checkPush({ currentChangeId: json.change_id, receipt, config: cfg });
    expect(push.decision).toBe("abstain");
    expect(push.reason).toBe("reviewed");
    expect(push.message).toContain("Claude Code reviewed the change instead.");
  });

  it("does not print the starting switch line when a changed filename holds a secret (item 2)", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
    const fakeSecret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    const toolchain = JSON.parse(readFileSync(join(process.cwd(), "packages", "scanners", "toolchain.json"), "utf8")) as { tools: { gitleaks: { version: string } } };
    const glDir = join(home, "tools", "gitleaks", toolchain.tools.gitleaks.version);
    mkdirSync(join(glDir, "bin"), { recursive: true });
    writeFileSync(join(glDir, ".installed"), `${JSON.stringify({ version: toolchain.tools.gitleaks.version })}\n`);
    const glBin = join(glDir, "bin", "gitleaks");
    const secretFile = `${fakeSecret}.txt`;
    writeFileSync(
      glBin,
      `#!${process.execPath}
const fs = require("node:fs");
const i = process.argv.indexOf("--report-path");
if (i !== -1 && process.argv[i + 1]) {
  fs.writeFileSync(process.argv[i + 1], JSON.stringify([{ File: ${JSON.stringify(secretFile)}, StartLine: 1, EndLine: 1, RuleID: "test-token", Description: "Test secret", Secret: ${JSON.stringify(fakeSecret)} }]));
  process.exit(0);
}
process.exit(0);
`,
    );
    chmodSync(glBin, 0o755);
    const repoDir = repo("version: 1\nreview:\n  stages: false\n  reviewers:\n    - tool: codex\n      effort: medium\n");
    writeFileSync(join(repoDir, secretFile), `token = "${fakeSecret}"\n`);
    const codex = fake("codex", { available: false, missing: `codex missing near ${fakeSecret}` });
    const claude = fake("claude");
    const { global } = parseFlags(["--cwd", repoDir, "--no-color", "--no-install"], {});
    const code = await runReview({ flags: global, scope: {}, noGraph: true, only: "gitleaks", timeoutMs: 60_000, drivers: [claude, codex] });
    expect(code).toBe(2);
    expect(claude.starts).toBe(0);
    expect(err).not.toContain("is reviewing the change instead.");
    expect(err).not.toContain(fakeSecret);
  });
});

describe("T3: laptop offer, unavailable ordering, --committed fallback, login text, and init Next line", () => {
  it("on a laptop with Codex-only list and ready Claude: offers --reviewer claude first, keeps flags, exits 2 without starting Claude (6, 7)", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    const repoDir = repo(CODEX_BLOCKING, { committedChange: true });
    const claude = fake("claude");
    const codex = fake("codex", { available: false });
    const { global } = parseFlags(["--cwd", repoDir, "--no-color"], {});
    const code = await runReview({
      flags: global,
      scope: { committed: true, base: "main" },
      base: "main",
      web: false,
      noGraph: true,
      only: "sqllint",
      timeoutMs: 60_000,
      drivers: [claude, codex],
    });
    expect(code).toBe(2);
    expect(claude.starts).toBe(0);

    const headerAt = err.indexOf("Full review unavailable");
    const offerAt = err.indexOf("Claude Code is ready here, but this project's reviewer list does not name it.");
    const fallbackAt = err.indexOf("review --agent");
    const reasonsAt = err.indexOf("- codex");
    expect(headerAt).toBeGreaterThan(-1);
    expect(offerAt).toBeGreaterThan(headerAt);
    expect(fallbackAt).toBeGreaterThan(offerAt);
    expect(reasonsAt).toBeGreaterThan(fallbackAt);

    // Item 3: --committed must not promise that review --agent counts for the push check.
    const offerLine = err.split("\n").find((l) => l.includes("Claude Code is ready here")) ?? "";
    const fallbackLine = err.split("\n").find((l) => l.includes("To review with the agent you are in instead")) ?? "";
    expect(offerLine).toContain("does not count for the push check");
    expect(offerLine).not.toContain("route below counts for the push check");
    expect(offerLine).toContain("--reviewer claude");
    expect(offerLine).toContain("--reviewer-web off");
    expect(offerLine).toContain("--committed");
    expect(offerLine).toContain("--base 'main'");
    expect(offerLine).toContain("--only 'sqllint'");
    expect(fallbackLine).not.toContain("--committed");
    expect(fallbackLine).toContain("--tracked-only");
    expect(fallbackLine).toContain("It also covers your uncommitted edits.");

    // Verify the printed B1 command's flags parse and run cleanly via commands/review.ts.
    const m = /`([^`]+)`/.exec(offerLine);
    expect(m).not.toBeNull();
    const cmdText = m![1]!;
    const reviewIdx = cmdText.indexOf(" review ");
    expect(reviewIdx).toBeGreaterThan(-1);
    const argsStr = cmdText.slice(reviewIdx + " review ".length);
    const parsedArgs = argsStr.match(/'[^']*'|[^\s]+/g)!.map((a) => (a.startsWith("'") && a.endsWith("'") ? a.slice(1, -1) : a));
    out = "";
    err = "";
    const runCode = await runReviewCommand(parsedArgs, [claude, codex]);
    expect(runCode).toBe(0);
    expect(claude.starts).toBe(1);

    // Verify the printed --agent fallback command runs cleanly without refusing --committed.
    const fm = /`([^`]+)`/.exec(fallbackLine);
    expect(fm).not.toBeNull();
    const fbCmd = fm![1]!;
    const fbArgsStr = fbCmd.slice(fbCmd.indexOf(" review ") + " review ".length);
    const fbArgs = fbArgsStr.match(/'[^']*'|[^\s]+/g)!.map((a) => (a.startsWith("'") && a.endsWith("'") ? a.slice(1, -1) : a));
    out = "";
    err = "";
    const fbCode = await runReviewCommand(fbArgs, [claude, codex]);
    expect(fbCode).toBe(0);
    expect(out).toContain("change_id");

    // Combining --committed and --tracked-only must not print --tracked-only twice.
    err = "";
    const bothCode = await runReview({
      flags: global,
      scope: { committed: true, trackedOnly: true, base: "main" },
      base: "main",
      noGraph: true,
      only: "sqllint",
      timeoutMs: 60_000,
      drivers: [claude, codex],
    });
    expect(bothCode).toBe(2);
    const bothFallback = err.split("\n").find((l) => l.includes("To review with the agent you are in instead")) ?? "";
    expect(bothFallback.match(/--tracked-only/g)).toHaveLength(1);
  });

  it("resolves --config and --instructions in offerCommand against repoRoot, not process.cwd (item 2)", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    const repoDir = repo(CODEX_ONLY);
    const otherCwd = tempDir("oq-other-cwd-");
    writeFileSync(join(repoDir, "custom.yaml"), CODEX_ONLY);
    writeFileSync(join(repoDir, "extra.md"), "Check inputs.\n");
    const prevCwd = process.cwd();
    const claude = fake("claude");
    const codex = fake("codex", { available: false });
    try {
      process.chdir(otherCwd);
      const { global } = parseFlags(["--cwd", repoDir, "--config", "custom.yaml", "--no-color"], {});
      const code = await runReview({
        flags: global,
        scope: {},
        instructions: "extra.md",
        noGraph: true,
        only: "sqllint",
        timeoutMs: 60_000,
        drivers: [claude, codex],
      });
      expect(code).toBe(2);
      const offerLine = err.split("\n").find((l) => l.includes("Claude Code is ready here")) ?? "";
      const fallbackLine = err.split("\n").find((l) => l.includes("To review with the agent you are in instead")) ?? "";
      const realRepo = realpathSync(repoDir);
      expect(offerLine).toContain(`--config '${join(realRepo, "custom.yaml")}'`);
      expect(offerLine).toContain(`--instructions '${join(realRepo, "extra.md")}'`);
      expect(offerLine).not.toContain(otherCwd);
      expect(fallbackLine).toContain(`--config '${join(realRepo, "custom.yaml")}'`);
      expect(fallbackLine).not.toContain(otherCwd);
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("promises review --agent counts for the push check only for a plain blocking change (item 3)", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    const claude = fake("claude");
    const codex = fake("codex", { available: false });
    const drivers = [claude, codex];

    // Plain blocking change: promises review --agent counts for the push check.
    const plainRepo = repo(CODEX_BLOCKING);
    const { global: gPlain } = parseFlags(["--cwd", plainRepo, "--no-color"], {});
    err = "";
    expect(await runReview({ flags: gPlain, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers })).toBe(2);
    expect(err.split("\n").find((l) => l.includes("Claude Code is ready here"))).toContain("The `review --agent` route below counts for the push check.");

    // --all: does not promise review --agent counts for the push check.
    err = "";
    expect(await runReview({ flags: gPlain, scope: {}, all: true, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers })).toBe(2);
    expect(err.split("\n").find((l) => l.includes("Claude Code is ready here"))).not.toContain("route below counts for the push check");

    // Target branch: does not promise review --agent counts for the push check.
    const targetRepo = repo(CODEX_BLOCKING, { committedChange: true });
    const { global: gTarget } = parseFlags(["--cwd", targetRepo, "--no-color"], {});
    err = "";
    expect(await runReview({ flags: gTarget, scope: {}, target: "feat", base: "main", noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers })).toBe(2);
    expect(err.split("\n").find((l) => l.includes("Claude Code is ready here"))).not.toContain("route below counts for the push check");

    // side_by_side with block_on_severity: does not promise review --agent counts for the push check.
    const sbsRepo = repo("version: 1\nscanners:\n  disable: [semgrep, gitleaks]\nreview:\n  stages: false\n  block_on_severity: major\n  side_by_side:\n    - tool: codex\n    - tool: antigravity\n");
    const { global: gSbs } = parseFlags(["--cwd", sbsRepo, "--no-color"], {});
    err = "";
    expect(await runReview({ flags: gSbs, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claude, codex, fake("antigravity", { available: false })] })).toBe(2);
    expect(err.split("\n").find((l) => l.includes("Claude Code is ready here"))).not.toContain("route below counts for the push check");

    // --uncommitted: does not promise review --agent counts for the push check.
    err = "";
    expect(await runReview({ flags: gPlain, scope: { uncommitted: true }, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers })).toBe(2);
    expect(err.split("\n").find((l) => l.includes("Claude Code is ready here"))).not.toContain("route below counts for the push check");

    // --config: does not promise review --agent counts for the push check.
    const altBlocking = join(tempDir("oq-alt-block-"), "cfg.yaml");
    writeFileSync(altBlocking, CODEX_BLOCKING);
    const { global: gCfg } = parseFlags(["--cwd", plainRepo, "--config", altBlocking, "--no-color"], {});
    err = "";
    expect(await runReview({ flags: gCfg, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers })).toBe(2);
    expect(err.split("\n").find((l) => l.includes("Claude Code is ready here"))).not.toContain("route below counts for the push check");
  });

  it("classifies semgrep exit 2 rule-download failure with feedback failureClass (item 8)", () => {
    const msg = "semgrep exit 2: semgrep did not get its rules from semgrep.dev. Allow that host in this environment's network settings, or check its certificate settings.";
    expect(failureClass(msg, "semgrep")).toBe("exited with code 2");
  });

  it("in a host with Claude logged out: no offer, fallback before reasons; in terminal (no host): reasons before fallback (7)", async () => {
    const repoDir = repo(CODEX_ONLY);
    const { global } = parseFlags(["--cwd", repoDir, "--no-color"], {});
    const drivers = [fake("claude", { available: false }), fake("codex", { available: false })];

    // Inside Claude host, logged out.
    vi.stubEnv("CLAUDECODE", "1");
    expect(await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers })).toBe(2);
    expect(err).not.toContain("Claude Code is ready here");
    expect(err.indexOf("review --agent")).toBeLessThan(err.indexOf("- codex"));

    // Terminal (no host): today's order, reasons before fallback.
    err = "";
    vi.stubEnv("CLAUDECODE", "");
    expect(await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers })).toBe(2);
    expect(err.indexOf("- codex")).toBeLessThan(err.indexOf("review --agent"));
  });

  it("prints updated login text for codex and claude (9)", async () => {
    const emptyBin = tempDir("oq-empty-bin-");
    const repoDir = tempDir("oq-login-repo-");
    const missingCodex = await detectCodex(repoDir, { PATH: emptyBin });
    expect(missingCodex.ok).toBe(false);
    if (!missingCodex.ok) {
      expect(missingCodex.fix).toBe("install Codex and log in (codex login --device-auth needs no browser on this machine), then review again");
    }

    // Logged-out codex stand-in.
    const binDir = tempDir("oq-logged-out-bin-");
    const codexBin = join(binDir, "codex");
    writeFileSync(
      codexBin,
      `#!${process.execPath}\nif (process.argv[2] === '--version') { console.log('codex-cli 0.160.0'); process.exit(0); }\nprocess.exit(1);\n`,
    );
    chmodSync(codexBin, 0o755);
    const loggedOutCodex = await detectCodex(repoDir, { PATH: binDir });
    expect(loggedOutCodex.ok).toBe(false);
    if (!loggedOutCodex.ok) {
      expect(loggedOutCodex.fix).toBe("run codex login, or codex login --device-auth where no browser can open, then review again");
    }

    // Logged-out claude stand-in.
    const claudeBin = join(binDir, "claude");
    writeFileSync(
      claudeBin,
      `#!${process.execPath}\nif (process.argv[2] === '--version') { console.log('2.1.358 (Claude Code)'); process.exit(0); }\nconsole.log(JSON.stringify({ loggedIn: false }));\nprocess.exit(1);\n`,
    );
    chmodSync(claudeBin, 0o755);
    vi.stubEnv("PATH", binDir);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const loggedOutClaude = await claudeDriver.detect(repoDir);
    expect(loggedOutClaude.ok).toBe(false);
    if (!loggedOutClaude.ok) {
      expect(loggedOutClaude.fix).toBe("run claude auth login (it prints a link you can open on another device), then review again");
    }
  });

  it("redacts detected secrets from the early stderr switch line and stored switched reasons (1)", async () => {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
    const fakeSecret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    const toolchain = JSON.parse(readFileSync(join(process.cwd(), "packages", "scanners", "toolchain.json"), "utf8")) as { tools: { gitleaks: { version: string } } };
    const glDir = join(home, "tools", "gitleaks", toolchain.tools.gitleaks.version);
    mkdirSync(join(glDir, "bin"), { recursive: true });
    writeFileSync(join(glDir, ".installed"), `${JSON.stringify({ version: toolchain.tools.gitleaks.version })}\n`);
    const glBin = join(glDir, "bin", "gitleaks");
    writeFileSync(
      glBin,
      `#!${process.execPath}
const fs = require("node:fs");
const i = process.argv.indexOf("--report-path");
if (i !== -1 && process.argv[i + 1]) {
  fs.writeFileSync(process.argv[i + 1], JSON.stringify([{ File: "notes.txt", StartLine: 1, EndLine: 1, RuleID: "test-token", Description: "Test secret", Secret: ${JSON.stringify(fakeSecret)} }]));
  process.exit(0);
}
process.exit(0);
`,
    );
    chmodSync(glBin, 0o755);
    const repoDir = repo("version: 1\nreview:\n  stages: false\n  reviewers:\n    - tool: codex\n      effort: medium\n");
    writeFileSync(join(repoDir, "notes.txt"), `token = "${fakeSecret}"\n`);
    const codex = fake("codex", { available: false, missing: `codex failed near ${fakeSecret}` });
    const claude = fake("claude", { dropCandidates: ["c1"] });
    const { global } = parseFlags(["--cwd", repoDir, "--no-color", "--no-install"], {});
    const code = await runReview({ flags: global, scope: {}, noGraph: true, only: "gitleaks", timeoutMs: 60_000, drivers: [claude, codex] });
    expect(code, err).toBe(0);
    expect(err).toContain("Claude Code is reviewing the change instead.");
    expect(err).not.toContain(fakeSecret);
    const dir = latestRunDir(repoDir);
    const reportJson = readFileSync(join(dir, "report.json"), "utf8");
    const reviewerJson = readFileSync(join(dir, "reviewer.json"), "utf8");
    const reportMd = readFileSync(join(dir, "report.md"), "utf8");
    expect(reportJson).not.toContain(fakeSecret);
    expect(reviewerJson).not.toContain(fakeSecret);
    expect(reportMd).not.toContain(fakeSecret);
  });

  it("init closing Next line names review --agent and its brief when no reviewer is ready inside a host (10)", () => {
    const s = sandbox({
      "README.md": "hello\n",
      ".openqodex/config.yaml": "version: 1\nscanners:\n  disable: [semgrep, gitleaks]\nreview:\n  reviewers:\n    - tool: codex\n      effort: medium\n",
    });
    const res = cli(s, ["init", "--yes", "--agent", "claude-code", "--hook", "none", "--no-mcp", "--no-repo"], {
      env: { PATH: agentFreePath(), CLAUDECODE: "1" },
      review: true,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/Next: .*review --agent.*brief/);
  });
});
