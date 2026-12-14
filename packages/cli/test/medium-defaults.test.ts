// Default medium models and efforts, Option B auto-fill on local runs,
// explicit high-effort preservation, and pre-review output in init.
//
// Ways this could fail, written before the tests:
//  1. `init --yes` writes `effort: high` instead of `medium`, or does not
//     prefer `gpt-6.3-astra` for Codex when listed, or breaks when Codex does
//     not list it (or cannot list models).
//  2. Antigravity's default model is still `gemini-4-neon-high` instead of
//     `gemini-4-neon-medium`.
//  3. A Claude or Codex run with no explicit `effort` (list entry, `auto`,
//     bare `--reviewer claude`, or `--reviewer claude:sonnet`) runs without
//     `effort: medium`; or an explicit `effort: high` / `--reviewer-effort`
//     does not win.
//  4. Option B auto-fill does not fill missing `effort` / `model` (or absent
//     `review.reviewers`) in `.openqodex/config.yaml` on a local review,
//     drops YAML comments, rewraps long lines, overwrites an explicit `model`
//     or `effort`, forgets the 1-line stderr note, breaks the push-gate
//     policy hash, or rewrites legacy root `.openqodex.yaml` into the diff.
//  5. An existing config that explicitly pins `effort: high` (with or without
//     a `model`, or `gemini-4-neon-high`) is modified by `init` or `review`,
//     or `init` and `doctor` fail to print the quiet informational note.
//  6. Option B edits the repo config under `--report-dir`, `--config`, CI
//     environment markers, `init --dry-run`, broken YAML, or a symlink, or
//     crashes a review when `.openqodex/config.yaml` cannot be written.
//  7. `init`'s first review does not print the reviewer, model, effort, and
//     config file path before starting.
import { stagedAnswer, stagedFake } from "../../review/test/staged-fake.js";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { spawnSync } from "node:child_process";
import { parse as parseYaml } from "yaml";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ANTIGRAVITY_DEFAULT_MODEL, checkPush, getChange, loadConfig, parseConfig } from "@openqodex/core";
import type { Report } from "@openqodex/core";
import { AGY_DEFAULT_MODEL, DEPTH_ENV } from "@openqodex/review";
import type { ReviewerDriver, ReviewerSession, Turn } from "@openqodex/review";
import { reviewerLines, reviewerRows } from "../src/commands/doctor.js";
import { reviewAfterInit } from "../src/commands/init-review.js";
import { parseFlags } from "../src/flags.js";
import { readHomeReceipt } from "../src/receipts.js";
import { runReview } from "../src/review-run.js";
import { defaultReviewerList, fillReviewerDefaults } from "../src/reviewers/list.js";
import { CI_MARKERS } from "../src/telemetry/config.js";
import { agentFreePath, cli, sandbox } from "./init-helpers.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = "0.29.3";

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function repo(config?: string, configRel = ".openqodex/config.yaml"): string {
  const dir = tempDir("oq-med-defaults-");
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "notes.txt"), "first line\n");
  if (config !== undefined) {
    if (configRel.includes("/")) mkdirSync(join(dir, ".openqodex"), { recursive: true });
    writeFileSync(join(dir, configRel), config);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Base");
  writeFileSync(join(dir, "notes.txt"), "first line\nsecond line\n");
  return dir;
}

type Start = { model?: string | null; effort?: string | null; web: boolean };
type Fake = ReviewerDriver & { starts: Start[] };

function fake(name: string, opts: { catalog?: { models: string[]; top: string | null } | null; available?: boolean } = {}): Fake {
  const driver: Fake = {
    name,
    traced: name === "claude",
    starts: [],
    async detect() {
      return opts.available === false
        ? { ok: false as const, missing: `${name} is not logged in`, fix: `run ${name} login` }
        : { ok: true as const, version: "9.9.9", bin: `/fake/${name}` };
    },
    ...("catalog" in opts ? { async models() { return opts.catalog ?? null; } } : {}),
    start(startOpts): ReviewerSession {
      driver.starts.push({
        ...("model" in startOpts ? { model: startOpts.model } : {}),
        ...("effort" in startOpts ? { effort: startOpts.effort } : {}),
        web: startOpts.web,
      });
      return stagedFake({
        pid: 4242,
        async send(text: string): Promise<Turn> {
          const id = /`change_id`: `([0-9a-f]{12})`/.exec(text)?.[1] ?? "missing";
          const finalText = JSON.stringify({ version: 2, change_id: id, summary: `Reviewed by ${name}.`, findings: [], dropped: [] });
          const read = { tool: "Read", input: { file_path: "notes.txt" }, ok: true, read: { path: "notes.txt", start: 1, lines: 2 } };
          return { finalText, calls: [read], usage: { turns: 1, input_tokens: 1, output_tokens: 1, cost_usd: null }, sessionId: "fake", failure: null };
        },
        async close() {},
      }, startOpts.snapshotDir);
    },
  };
  return driver;
}

function fakeBins(codexModels: { slug: string; visibility: string; priority: number }[] | null): string {
  const dir = tempDir("oq-med-bins-");
  writeFileSync(
    join(dir, "claude"),
    [
      `#!${process.execPath}`,
      "const args = process.argv.slice(2);",
      "if (args[0] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(0); }",
      "if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }",
      `const stagedAnswer = ${stagedAnswer.toString()};`,
      "let id = 'missing';",
      "const say = (e) => process.stdout.write(JSON.stringify(e) + '\\n');",
      "say({ type: 'system', subtype: 'init', session_id: 'fake', tools: ['Glob', 'Grep', 'Read'], mcp_servers: [] });",
      "let buf = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      "  buf += chunk;",
      "  for (let nl = buf.indexOf('\\n'); nl !== -1; nl = buf.indexOf('\\n')) {",
      "    const text = JSON.parse(buf.slice(0, nl)).message.content;",
      "    buf = buf.slice(nl + 1);",
      "    id = /`change_id`: `([0-9a-f]{12})`/.exec(text)?.[1] ?? id;",
      "    const result = stagedAnswer(text, JSON.stringify({ version: 2, change_id: id, summary: 'Reviewed.', findings: [], dropped: [] }), () => '');",
      "    say({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result });",
      "  }",
      "});",
      "",
    ].join("\n"),
  );
  chmodSync(join(dir, "claude"), 0o755);

  writeFileSync(
    join(dir, "codex"),
    [
      `#!${process.execPath}`,
      "const args = process.argv.slice(2);",
      "if (args[0] === '--version') { console.log('codex-cli 0.171.0'); process.exit(0); }",
      "if (args[0] === 'login' && args[1] === 'status') { console.log('Logged in using ChatGPT'); process.exit(0); }",
      "if (args[0] === 'debug' && args[1] === 'models') {",
      codexModels === null
        ? "  process.exit(1);"
        : `  console.log(JSON.stringify({ models: ${JSON.stringify(codexModels)} })); process.exit(0);`,
      "}",
      "process.exit(0);",
      "",
    ].join("\n"),
  );
  chmodSync(join(dir, "codex"), 0o755);
  return dir;
}

let out: string;
let err: string;
let home: string;
beforeEach(() => {
  out = "";
  err = "";
  home = tempDir("oq-med-home-");
  vi.stubEnv("OPENQODEX_HOME", home);
  vi.stubEnv(DEPTH_ENV, "");
  vi.stubEnv("CLAUDECODE", "");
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

describe("1 and 2. default medium models and efforts", () => {
  it("1. init --yes writes medium effort for Claude and Codex, preferring gpt-6.3-astra when listed", () => {
    const bins = fakeBins([
      { slug: "gpt-6.1-sol", visibility: "list", priority: 1 },
      { slug: "gpt-6.3-astra", visibility: "list", priority: 2 },
    ]);
    const s = sandbox({ "README.md": "hello\n" });
    const r = cli(s, ["init", "--yes", "--no-review", "--agent", "claude-code", "--hook", "none", "--no-repo"], {
      env: { PATH: `${bins}${delimiter}${agentFreePath()}` },
    });
    expect(r.status, r.stderr).toBe(0);
    const parsed = parseYaml(readFileSync(join(s.repo, ".openqodex/config.yaml"), "utf8"));
    expect(parsed.review.reviewers).toEqual([
      { tool: "claude", model: "opus", effort: "medium" },
      { tool: "codex", model: "gpt-6.3-astra", effort: "medium" },
    ]);
  });

  it("1. init --yes falls back to Codex's first listed model when gpt-6.3-astra is absent, or omits model when catalog fails", () => {
    const binsFallback = fakeBins([
      { slug: "gpt-5.5", visibility: "list", priority: 1 },
      { slug: "gpt-5.4", visibility: "list", priority: 2 },
    ]);
    const s1 = sandbox({ "README.md": "hello\n" });
    const r1 = cli(s1, ["init", "--yes", "--no-review", "--agent", "claude-code", "--hook", "none", "--no-repo"], {
      env: { PATH: `${binsFallback}${delimiter}${agentFreePath()}` },
    });
    expect(r1.status, r1.stderr).toBe(0);
    expect(parseYaml(readFileSync(join(s1.repo, ".openqodex/config.yaml"), "utf8")).review.reviewers).toEqual([
      { tool: "claude", model: "opus", effort: "medium" },
      { tool: "codex", model: "gpt-5.5", effort: "medium" },
    ]);

    const binsNoCatalog = fakeBins(null);
    const s2 = sandbox({ "README.md": "hello\n" });
    const r2 = cli(s2, ["init", "--yes", "--no-review", "--agent", "claude-code", "--hook", "none", "--no-repo"], {
      env: { PATH: `${binsNoCatalog}${delimiter}${agentFreePath()}` },
    });
    expect(r2.status, r2.stderr).toBe(0);
    expect(parseYaml(readFileSync(join(s2.repo, ".openqodex/config.yaml"), "utf8")).review.reviewers).toEqual([
      { tool: "claude", model: "opus", effort: "medium" },
      { tool: "codex", effort: "medium" },
    ]);
  });

  it("1. defaultReviewerList prefers gpt-6.3-astra even when it is not top priority, and falls back cleanly", async () => {
    const dir = tempDir("oq-med-list-");
    const claude = fake("claude");
    const codexWithAstra = fake("codex", { catalog: { models: ["gpt-top", "gpt-6.3-astra"], top: "gpt-top" } });
    expect((await defaultReviewerList([claude, codexWithAstra], dir)).entries).toEqual([
      { tool: "claude", model: "opus", effort: "medium" },
      { tool: "codex", model: "gpt-6.3-astra", effort: "medium" },
    ]);

    const codexWithoutAstra = fake("codex", { catalog: { models: ["gpt-top", "gpt-old"], top: "gpt-top" } });
    expect((await defaultReviewerList([claude, codexWithoutAstra], dir)).entries).toEqual([
      { tool: "claude", model: "opus", effort: "medium" },
      { tool: "codex", model: "gpt-top", effort: "medium" },
    ]);
  });

  it("2. Antigravity default model is gemini-4-neon-medium", () => {
    expect(ANTIGRAVITY_DEFAULT_MODEL).toBe("gemini-4-neon-medium");
    expect(AGY_DEFAULT_MODEL).toBe("gemini-4-neon-medium");
  });
});

describe("3. runtime default effort", () => {
  it("defaults Claude and Codex runs without explicit effort to medium, while explicit high and --reviewer-effort win", async () => {
    // auto (no config)
    const dirNoConfig = repo();
    const claudeAuto = fake("claude");
    const { global: gAuto } = parseFlags(["--cwd", dirNoConfig, "--no-color", "--format", "json"], {});
    expect(await runReview({ flags: gAuto, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claudeAuto] })).toBe(0);
    expect(claudeAuto.starts.length).toBeGreaterThan(0);
    for (const s of claudeAuto.starts) expect(s.effort).toBe("medium");

    // bare --reviewer claude (no --reviewer-effort)
    const claudeBare = fake("claude");
    out = "";
    expect(await runReview({ flags: gAuto, scope: {}, noGraph: true, only: "sqllint", reviewer: "claude", timeoutMs: 60_000, drivers: [claudeBare] })).toBe(0);
    for (const s of claudeBare.starts) expect(s.effort).toBe("medium");

    // --reviewer claude:sonnet without --reviewer-effort
    const claudeModelOnly = fake("claude");
    out = "";
    expect(await runReview({ flags: gAuto, scope: {}, noGraph: true, only: "sqllint", reviewer: "claude:sonnet", timeoutMs: 60_000, drivers: [claudeModelOnly] })).toBe(0);
    for (const s of claudeModelOnly.starts) expect(s).toMatchObject({ model: "sonnet", effort: "medium" });

    // --reviewer-effort high wins
    const claudeFlagHigh = fake("claude");
    out = "";
    expect(await runReview({ flags: gAuto, scope: {}, noGraph: true, only: "sqllint", reviewer: "claude:opus", reviewerEffort: "high", timeoutMs: 60_000, drivers: [claudeFlagHigh] })).toBe(0);
    for (const s of claudeFlagHigh.starts) expect(s).toMatchObject({ model: "opus", effort: "high" });

    // explicit effort: high in config wins
    const dirHigh = repo("version: 1\nreview:\n  stages: false\n  reviewers:\n    - tool: claude\n      model: opus\n      effort: high\n");
    const claudeCfgHigh = fake("claude");
    out = "";
    const { global: gHigh } = parseFlags(["--cwd", dirHigh, "--no-color", "--format", "json"], {});
    expect(await runReview({ flags: gHigh, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claudeCfgHigh] })).toBe(0);
    for (const s of claudeCfgHigh.starts) expect(s).toMatchObject({ model: "opus", effort: "high" });
    expect((JSON.parse(out) as Report).completion?.reviewer).toMatchObject({ driver: "claude", model: "opus", effort: "high" });

    // Antigravity takes no effort
    const dirAgy = repo("version: 1\nreview:\n  stages: false\n  reviewers:\n    - tool: antigravity\n      model: gemini-4-neon-medium\n");
    const agy = fake("antigravity");
    out = "";
    const { global: gAgy } = parseFlags(["--cwd", dirAgy, "--no-color", "--format", "json"], {});
    expect(await runReview({ flags: gAgy, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [agy] })).toBe(0);
    for (const s of agy.starts) expect(s.effort).toBeUndefined();
  });
});

describe("4. Option B auto-fill on local runs", () => {
  it("fills missing effort/model preserving comments, never overwrites explicit values, prints 1-line note, and keeps push policy in sync", async () => {
    const before = [
      "# Team config header",
      "version: 1",
      "review:",
      "  stages: false",
      "  block_on_severity: major",
      "  # Keep sonnet here",
      "  reviewers:",
      "    - tool: claude # primary",
      "      model: sonnet",
      "    - tool: codex",
      "    - tool: antigravity",
      "",
    ].join("\n");
    const dir = repo(before);
    const claude = fake("claude");
    const codex = fake("codex", { catalog: { models: ["gpt-6.3-astra", "gpt-5.5"], top: "gpt-5.5" } });
    const { global } = parseFlags(["--cwd", dir, "--no-color", "--format", "json"], {});
    expect(await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claude, codex] })).toBe(0);

    const after = readFileSync(join(dir, ".openqodex/config.yaml"), "utf8");
    expect(after).toContain("# Team config header");
    expect(after).toContain("# Keep sonnet here");
    expect(after).toContain("# primary");
    const parsed = parseConfig(after);
    expect(parsed.config.reviewers).toEqual([
      { tool: "claude", model: "sonnet", effort: "medium" },
      { tool: "codex", model: "gpt-6.3-astra", effort: "medium" },
      { tool: "antigravity", model: "gemini-4-neon-medium" },
    ]);
    expect(err).toContain("openqodex: added default model and medium effort to .openqodex/config.yaml (edit anytime to change)");

    // Push receipt recorded under updated config matches future push check.
    const change = await getChange({ repoRoot: dir, scope: {}, exclude: [] });
    const receipt = readHomeReceipt(home, dir, change.id);
    expect(receipt).not.toBeNull();
    expect(checkPush({ currentChangeId: change.id, receipt, config: loadConfig(dir).config })).toEqual({
      decision: "abstain",
      reason: "reviewed",
      message: "OpenQodex: push checked. Reviewed, 0 findings.",
    });

    // Second run is a no-op: file stays byte-identical and no second auto-fill note prints.
    err = "";
    out = "";
    expect(await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claude, codex] })).toBe(0);
    expect(readFileSync(join(dir, ".openqodex/config.yaml"), "utf8")).toBe(after);
    expect(err).not.toContain("added default");
  });

  it("fills absent review.reviewers in .openqodex/config.yaml without rewrapping long lines, and leaves legacy root .openqodex.yaml untouched", async () => {
    const longGlob = "packages/very-long-directory-name/sub-directory/another-level/generated-output-files/**/*.generated.ts";
    const withLongLine = `# Team config\nversion: 1\nreview:\n  stages: false\n  paths:\n    exclude:\n      - "${longGlob}"\n  reviewers:\n    - tool: claude\n`;
    const filled = fillReviewerDefaults(withLongLine);
    expect(filled).not.toBeNull();
    expect(filled!.text).toContain(`"${longGlob}"`);

    const absentBefore = "# No reviewers yet\nversion: 1\nreview:\n  stages: false\n";
    const dirAbsent = repo(absentBefore);
    const claudeAbsent = fake("claude");
    const codexAbsent = fake("codex", { catalog: { models: ["gpt-6.3-astra"], top: "gpt-6.3-astra" } });
    const { global: gAbsent } = parseFlags(["--cwd", dirAbsent, "--no-color", "--format", "json"], {});
    expect(await runReview({ flags: gAbsent, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claudeAbsent, codexAbsent] })).toBe(0);
    const afterAbsent = readFileSync(join(dirAbsent, ".openqodex/config.yaml"), "utf8");
    expect(afterAbsent).toContain("# No reviewers yet");
    expect(parseConfig(afterAbsent).config.reviewers).toEqual([
      { tool: "claude", model: "opus", effort: "medium" },
      { tool: "codex", model: "gpt-6.3-astra", effort: "medium" },
    ]);
    expect(err).toContain("openqodex: added default medium reviewers to .openqodex/config.yaml (edit anytime to change)");

    // Legacy root .openqodex.yaml is NOT rewritten on review (git change
    // detection excludes only .openqodex/), while runtime still uses medium.
    err = "";
    out = "";
    const legacyBefore = "# Legacy root config\nversion: 1\nreview:\n  stages: false\n";
    const dirLegacy = repo(legacyBefore, ".openqodex.yaml");
    const claudeLegacy = fake("claude");
    const { global: gLegacy } = parseFlags(["--cwd", dirLegacy, "--no-color", "--format", "json"], {});
    expect(await runReview({ flags: gLegacy, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claudeLegacy] })).toBe(0);
    expect(readFileSync(join(dirLegacy, ".openqodex.yaml"), "utf8")).toBe(legacyBefore);
    expect(err).not.toContain("added default");
    for (const st of claudeLegacy.starts) expect(st.effort).toBe("medium");
  });

  it("fillReviewerDefaults leaves an empty review.reviewers list and explicit-effort entries untouched", () => {
    expect(fillReviewerDefaults("version: 1\nreview:\n  reviewers: []\n", { fallbackEntries: [{ tool: "claude", model: "opus", effort: "medium" }] })).toBeNull();
    expect(
      fillReviewerDefaults("version: 1\nreview:\n  reviewers:\n    - tool: claude\n      model: opus\n      effort: high\n"),
    ).toBeNull();
    expect(
      fillReviewerDefaults("version: 1\nreview:\n  reviewers:\n    - tool: claude\n      effort: high\n    - tool: codex\n      effort: high\n", { codexModel: "gpt-6.3-astra" }),
    ).toBeNull();
    expect(
      fillReviewerDefaults("version: 1\nreview:\n  reviewers:\n    - tool: antigravity\n      model: gemini-4-neon-high\n"),
    ).toBeNull();
  });
});

describe("5. explicit high effort is preserved byte-identically and noted in init and doctor", () => {
  it("keeps explicit effort: high byte-identical after both init and review, and notes it in init and doctor", async () => {
    const pinned = [
      "# Explicitly high",
      "version: 1",
      "review:",
      "  stages: false",
      "  reviewers:",
      "    - tool: claude",
      "      model: opus",
      "      effort: high",
      "    - tool: antigravity",
      "      model: gemini-4-neon-high",
      "",
    ].join("\n");
    const s = sandbox({ "README.md": "hello\n", ".openqodex/config.yaml": pinned });
    const bins = fakeBins([{ slug: "gpt-6.3-astra", visibility: "list", priority: 1 }]);
    const initRes = cli(s, ["init", "--yes", "--no-review", "--agent", "claude-code", "--hook", "none", "--no-repo"], {
      env: { PATH: `${bins}${delimiter}${agentFreePath()}` },
    });
    expect(initRes.status, initRes.stderr).toBe(0);
    expect(readFileSync(join(s.repo, ".openqodex/config.yaml"), "utf8")).toBe(pinned);
    expect(initRes.stdout).toContain("Note: .openqodex/config.yaml explicitly pins high effort");
    expect(initRes.stdout).toContain("claude, model opus, effort high");
    expect(initRes.stdout).toContain("antigravity, model gemini-4-neon-high");

    // Local review also leaves the file byte-identical, prints the high-effort note once to stderr,
    // never repeats it on a second review, and keeps it out of JSON stdout and saved reports.
    writeFileSync(join(s.repo, "notes.txt"), "added line\n");
    const claude = fake("claude");
    const { global } = parseFlags(["--cwd", s.repo, "--no-color", "--format", "json"], {});
    out = "";
    err = "";
    expect(await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claude] })).toBe(0);
    expect(readFileSync(join(s.repo, ".openqodex/config.yaml"), "utf8")).toBe(pinned);
    for (const st of claude.starts) expect(st).toMatchObject({ model: "opus", effort: "high" });
    expect(err).toContain("Note: .openqodex/config.yaml explicitly pins high effort");
    expect(err).toContain("Reviews are faster at medium effort.");
    expect(err).toContain("effort: medium");
    expect(out).not.toContain("explicitly pins high effort");
    expect(() => JSON.parse(out)).not.toThrow();
    const latest = JSON.parse(readFileSync(join(s.repo, ".openqodex/latest.json"), "utf8")) as { dir: string };
    for (const file of ["report.json", "report.md", "report.html"]) {
      expect(readFileSync(join(s.repo, latest.dir, file), "utf8")).not.toContain("explicitly pins high effort");
    }

    // Second review in the same repository does not repeat the high-effort note.
    err = "";
    expect(await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claude] })).toBe(0);
    expect(err).not.toContain("explicitly pins high effort");

    // doctor prints the quiet informational line as well.
    const rows = await reviewerRows(loadConfig(s.repo).config, [claude], s.repo);
    const lines = reviewerLines(rows, ".openqodex/config.yaml").join("\n");
    expect(lines).toContain("Note: .openqodex/config.yaml explicitly pins high effort");
    expect(lines).toContain("claude, model opus, effort high");
    expect(lines).toContain("antigravity, model gemini-4-neon-high");
  });

  it("keeps model-less explicit effort: high entries for Claude and Codex byte-identical after both init and review", async () => {
    const pinnedNoModel = [
      "# High effort without model",
      "version: 1",
      "review:",
      "  stages: false",
      "  reviewers:",
      "    - tool: codex",
      "      effort: high",
      "    - tool: claude",
      "      effort: high",
      "",
    ].join("\n");
    const s = sandbox({ "README.md": "hello\n", ".openqodex/config.yaml": pinnedNoModel });
    const bins = fakeBins([{ slug: "gpt-6.3-astra", visibility: "list", priority: 1 }]);
    const initRes = cli(s, ["init", "--yes", "--no-review", "--agent", "claude-code", "--hook", "none", "--no-repo"], {
      env: { PATH: `${bins}${delimiter}${agentFreePath()}` },
    });
    expect(initRes.status, initRes.stderr).toBe(0);
    expect(readFileSync(join(s.repo, ".openqodex/config.yaml"), "utf8")).toBe(pinnedNoModel);
    expect(initRes.stdout).toContain("Note: .openqodex/config.yaml explicitly pins high effort");

    writeFileSync(join(s.repo, "notes.txt"), "added line\n");
    const claude = fake("claude");
    const codex = fake("codex", { catalog: { models: ["gpt-6.3-astra"], top: "gpt-6.3-astra" } });
    const { global } = parseFlags(["--cwd", s.repo, "--no-color", "--format", "json"], {});
    expect(await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claude, codex] })).toBe(0);
    expect(readFileSync(join(s.repo, ".openqodex/config.yaml"), "utf8")).toBe(pinnedNoModel);
    for (const st of codex.starts) expect(st).toMatchObject({ effort: "high" });
  });
});

describe("6. Option B guardrails (--report-dir, CI, --dry-run, symlink, read-only)", () => {
  const missingEffort = "version: 1\nreview:\n  stages: false\n  reviewers:\n    - tool: claude\n";

  it("never edits repo config under --report-dir", async () => {
    const dir = repo(missingEffort);
    const reportDir = tempDir("oq-med-report-");
    const claude = fake("claude");
    const { global } = parseFlags(["--cwd", dir, "--no-color", "--format", "json"], {});
    expect(await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claude], reportDir })).toBe(0);
    expect(readFileSync(join(dir, ".openqodex/config.yaml"), "utf8")).toBe(missingEffort);
    expect(err).not.toContain("added default");
  });

  it("never edits repo config under CI environment markers", async () => {
    vi.stubEnv("CI", "true");
    const dir = repo(missingEffort);
    const claude = fake("claude");
    const { global } = parseFlags(["--cwd", dir, "--no-color", "--format", "json"], {});
    expect(await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claude] })).toBe(0);
    expect(readFileSync(join(dir, ".openqodex/config.yaml"), "utf8")).toBe(missingEffort);
    expect(err).not.toContain("added default");
    // Runtime still defaults to medium even though CI did not edit the file.
    for (const s of claude.starts) expect(s.effort).toBe("medium");
  });

  it("never edits repo config under init --dry-run", () => {
    const s = sandbox({ "README.md": "hello\n", ".openqodex/config.yaml": missingEffort });
    const r = cli(s, ["init", "--yes", "--dry-run", "--agent", "claude-code", "--hook", "none", "--no-repo"]);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(s.repo, ".openqodex/config.yaml"), "utf8")).toBe(missingEffort);
    expect(r.stdout).toContain("fill missing default model and medium effort");
  });

  it("never follows a symlinked config and warns cleanly when .openqodex is read-only", async () => {
    // Symlink check: Guard refuses symlinks and loadConfig refuses them too.
    const outsideDir = tempDir("oq-med-outside-");
    const outsideFile = join(outsideDir, "config.yaml");
    writeFileSync(outsideFile, missingEffort);
    const symRepo = repo();
    mkdirSync(join(symRepo, ".openqodex"), { recursive: true });
    symlinkSync(outsideFile, join(symRepo, ".openqodex/config.yaml"));
    const claudeSym = fake("claude");
    const { global: gSym } = parseFlags(["--cwd", symRepo, "--no-color", "--format", "json"], {});
    await expect(runReview({ flags: gSym, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claudeSym] })).rejects.toThrow(/symbolic link/);
    expect(readFileSync(outsideFile, "utf8")).toBe(missingEffort);

    // Read-only .openqodex directory: auto-fill warns once and review still completes at medium.
    if (process.getuid?.() !== 0) {
      const roRepo = repo(missingEffort);
      const oqDir = join(roRepo, ".openqodex");
      mkdirSync(join(oqDir, "reviews"), { recursive: true });
      chmodSync(oqDir, 0o500);
      try {
        const claudeRo = fake("claude");
        const reportDir = tempDir("oq-med-ro-report-");
        // Verify direct autoFillRepoConfig on read-only dir warns and does not throw.
        const { autoFillRepoConfig } = await import("../src/reviewers/list.js");
        const res = await autoFillRepoConfig(roRepo, join(oqDir, "config.yaml"), [claudeRo]);
        expect(res.updated).toBe(false);
        expect(res.note).toMatch(/could not write default reviewer settings to \.openqodex\/config\.yaml/);
        expect(readFileSync(join(oqDir, "config.yaml"), "utf8")).toBe(missingEffort);
        // Review with --report-dir completes cleanly at medium.
        const { global: gRo } = parseFlags(["--cwd", roRepo, "--no-color", "--format", "json"], {});
        expect(await runReview({ flags: gRo, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers: [claudeRo], reportDir })).toBe(0);
        for (const s of claudeRo.starts) expect(s.effort).toBe("medium");
      } finally {
        chmodSync(oqDir, 0o700);
      }
    }
  });
});

describe("7. init first review announces reviewer, model, effort, and config path", () => {
  it("prints Reviewer: claude (opus, effort medium) from .openqodex/config.yaml before the first review starts", async () => {
    const dir = repo("version: 1\nreview:\n  reviewers:\n    - tool: claude\n      model: opus\n      effort: medium\nscanners:\n  disable: [semgrep, gitleaks]\n");
    const driver = fake("claude");
    const ended = await reviewAfterInit({ repoRoot: dir, runner: "openqodex", drivers: [driver] });
    expect(ended).toBe("finished");
    expect(out).toContain("Reviewer: claude (opus, effort medium) from .openqodex/config.yaml");
    expect(out.indexOf("Reviewer: claude (opus, effort medium) from .openqodex/config.yaml")).toBeLessThan(out.indexOf("First review: finished."));
  });
});
