// `openqodex review --stages one-step|staged|auto`, on real repositories,
// with the reviewer driver as the only stand-in.
//
// Ways it could fail, written before the code:
//  1. A value other than one-step, staged or auto is taken; `--stages
//     staged --all` runs, though --all always runs one pass; or --agent
//     refuses the flag.
//  2. With no flag, the review no longer runs in the mode review.stages
//     sets, or report.json does not say which mode ran and what set it.
//  3. `--stages auto` picks one-step past 30 changed lines or staged within
//     them, or builds the staged units for a one-step pick.
//  4. `--stages one-step` in a staged repo writes a receipt the push gate
//     counts, so the flag gets past the repo's gate; or writes one the gate
//     refuses over the passing staged receipt of the same change, so a push
//     the repo allowed is denied; or, under --config, a repository config
//     that cannot load stops the review or lets a receipt through.
//  5. A one-step review's nitpick observation blocks a push under
//     block_on_severity: nitpick, or is not in the report.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getChange } from "@openqodex/core";
import type { Report } from "@openqodex/core";
import { DEPTH_ENV } from "@openqodex/review";
import type { ReviewerDriver, ReviewerSession, Turn } from "@openqodex/review";
import { stagedFake } from "../../review/test/staged-fake.js";
import { run } from "../src/commands/review.js";
import { parseFlags } from "../src/flags.js";
import { readHomeReceipt } from "../src/receipts.js";
import { runReview } from "../src/review-run.js";
import type { ReviewOptions } from "../src/review-run.js";
import { cli, git, sandbox, type Sandbox } from "./init-helpers.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = "0.0.0-test";

// An answer after reading README.md: no findings, or one style nitpick on
// its first line, tiered an observation when the brief offers the tier.
function driver(nitpick = false): ReviewerDriver {
  return {
    name: "claude",
    traced: true,
    detect: async () => ({ ok: true, version: "9.9.9", bin: "/fake/claude" }),
    start({ snapshotDir }): ReviewerSession {
      let brief = "";
      return stagedFake({
        pid: 1,
        async send(text: string): Promise<Turn> {
          brief ||= text;
          const id = /`change_id`: `([0-9a-f]{12})`/.exec(brief)?.[1] ?? "missing";
          const style = { severity: "nitpick", category: "style", confidence: 0.8, file_path: "README.md", line_number: 1, title: "Heading in lower case", problem: "The first line starts in lower case.", consequence: "The readme looks unfinished.", fix: "Start it with a capital letter.", source: null, candidate: null, ...(brief.includes("`tier`") ? { tier: "observation" } : {}) };
          const finalText = JSON.stringify({ version: 2, change_id: id, summary: "Edits the readme.", findings: nitpick ? [style] : [], dropped: [] });
          return { finalText, calls: [{ tool: "Read", input: { file_path: "README.md" }, ok: true, read: { path: "README.md", start: 1, lines: 100 } }], usage: { turns: 1, input_tokens: 1, output_tokens: 1, cost_usd: null }, sessionId: "f", failure: null };
        },
        async close() {},
      }, snapshotDir);
    },
  };
}

let s: Sandbox;
beforeEach(() => {
  s = sandbox({ "README.md": "hello\n" });
  vi.stubEnv("OPENQODEX_HOME", s.oqHome);
  vi.stubEnv(DEPTH_ENV, "");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// The project's config, committed with the start, as a team would.
function config(yaml: string): void {
  writeFileSync(join(s.repo, ".openqodex-config.yaml"), yaml);
}

// The start commit on a bare remote as the branch's upstream, then README.md
// with `lines` lines in place of its one line (`lines` added, 1 deleted),
// committed: the change the review and the push hook both measure.
function change(lines: number): void {
  const remote = tempDir("oq-remote-");
  spawnSync("git", ["init", "-q", "--bare", remote]);
  git(s.repo, "remote", "add", "origin", remote);
  git(s.repo, "push", "-q", "-u", "origin", "main");
  writeFileSync(join(s.repo, "README.md"), Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
  git(s.repo, "add", "README.md");
  git(s.repo, "commit", "-q", "-m", "change");
}

function review(stages?: ReviewOptions["stages"], nitpick = false, configPath?: string): Promise<number> {
  const { global } = parseFlags(["--cwd", s.repo, "--no-color", "--format", "json", "--no-install", ...(configPath ? ["--config", configPath] : [])], {});
  return runReview({ flags: global, scope: {}, noGraph: true, timeoutMs: 60_000, drivers: [driver(nitpick)], ...(stages ? { stages } : {}) });
}

// The newest run folder.
function lastRun(): string {
  const root = join(s.repo, ".openqodex", "reviews");
  return join(root, readdirSync(root).filter((n) => n !== "history").sort().at(-1)!);
}
const reportOf = (dir: string) => JSON.parse(readFileSync(join(dir, "report.json"), "utf8")) as Report;

describe("the --stages flag", () => {
  it("1. refuses a value other than one-step, staged or auto", async () => {
    await expect(run(["--cwd", s.repo, "--stages", "two-step"])).rejects.toThrow("--stages must be one of one-step, staged, auto, not two-step");
  });

  it("1. refuses --stages staged with --all, which always runs one pass", async () => {
    await expect(run(["--cwd", s.repo, "--all", "--stages", "staged"])).rejects.toThrow("cannot be used with --stages staged");
  });

  it("1. --agent takes the flag and writes its brief", () => {
    change(2);
    const r = cli(s, ["review", "--agent", "--no-install", "--stages", "one-step"]);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(s.repo, ".openqodex", "latest.json"))).toBe(true);
  });
});

describe("the mode a review runs in", () => {
  it("2. with no flag, a repo with review.stages true runs staged, as before, and the report says so", async () => {
    change(2);
    expect(await review()).toBe(0);
    const dir = lastRun();
    expect(reportOf(dir).review_mode).toEqual({ mode: "staged", source: "config", reason: null });
    expect(existsSync(join(dir, "units.json"))).toBe(true);
  });

  it("2. with no flag, a repo with review.stages false runs one-step, as before", async () => {
    config("review:\n  stages: false\n");
    change(2);
    expect(await review(undefined, false, join(s.repo, ".openqodex-config.yaml"))).toBe(0);
    const dir = lastRun();
    expect(reportOf(dir).review_mode).toEqual({ mode: "one-step", source: "config", reason: null });
    expect(existsSync(join(dir, "units.json"))).toBe(false);
  });

  it("3. auto picks one-step at 30 changed lines and builds no units", async () => {
    change(29);
    expect(await review("auto")).toBe(0);
    const dir = lastRun();
    expect(reportOf(dir).review_mode).toMatchObject({ mode: "one-step", source: "auto", reason: { lines: 30, lines_limit: 30, diff_fits: true, candidates_limit: 15 } });
    expect(existsSync(join(dir, "units.json"))).toBe(false);
    expect(readFileSync(join(dir, "brief.md"), "utf8")).toContain("`tier`");
  });

  it("3. auto picks staged at 31 changed lines", async () => {
    change(30);
    expect(await review("auto")).toBe(0);
    const dir = lastRun();
    expect(reportOf(dir).review_mode).toMatchObject({ mode: "staged", source: "auto", reason: { lines: 31 } });
    expect(existsSync(join(dir, "units.json"))).toBe(true);
  });

  it("4. --stages one-step in a staged repo writes its report but no push receipt, and says so", async () => {
    change(2);
    const id = (await getChange({ repoRoot: s.repo, scope: {}, exclude: [] })).id;
    expect(await review("one-step")).toBe(0);
    expect(reportOf(lastRun()).review_mode).toEqual({ mode: "one-step", source: "flag", reason: null });
    expect(readHomeReceipt(s.oqHome, s.repo, id)).toBeNull();
    const said = vi.mocked(process.stderr.write).mock.calls.map((c) => String(c[0])).join("");
    expect(said).toContain("review.stages: true needs a staged review before a push");
    const hook = cli(s, ["hook", "check"], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "git push" }, cwd: s.repo }) });
    expect(hook.status).toBe(0);
    expect(hook.stdout).toContain("OpenQodex has not reviewed this change");
  });

  it("4. --stages one-step after a passing staged review leaves the staged receipt the push gate counts", async () => {
    change(2);
    const id = (await getChange({ repoRoot: s.repo, scope: {}, exclude: [] })).id;
    expect(await review()).toBe(0);
    expect(readHomeReceipt(s.oqHome, s.repo, id)?.mode).toBe("staged");
    expect(await review("one-step")).toBe(0);
    expect(reportOf(lastRun()).review_mode?.mode).toBe("one-step");
    expect(readHomeReceipt(s.oqHome, s.repo, id)?.mode).toBe("staged");
    expect(readHomeReceipt(s.oqHome, s.repo, "latest")?.mode).toBe("staged");
  }, 30_000);

  it("4. a review under --config with review.stages false leaves the staged receipt the repository's own config requires", async () => {
    config("review:\n  stages: false\n");
    change(2);
    const id = (await getChange({ repoRoot: s.repo, scope: {}, exclude: [] })).id;
    expect(await review()).toBe(0);
    expect(readHomeReceipt(s.oqHome, s.repo, id)?.mode).toBe("staged");
    expect(await review(undefined, false, join(s.repo, ".openqodex-config.yaml"))).toBe(0);
    expect(reportOf(lastRun()).review_mode).toEqual({ mode: "one-step", source: "config", reason: null });
    expect(readHomeReceipt(s.oqHome, s.repo, id)?.mode).toBe("staged");
  }, 30_000);

  it("4. under --config, a repository config that cannot load writes no receipt and says why", async () => {
    config("review:\n  stages: true\n");
    change(2);
    const id = (await getChange({ repoRoot: s.repo, scope: {}, exclude: [] })).id;
    mkdirSync(join(s.repo, ".openqodex"), { recursive: true });
    writeFileSync(join(s.repo, ".openqodex", "config.yaml"), "review:\n  stages: [\n");
    expect(await review(undefined, false, join(s.repo, ".openqodex-config.yaml"))).toBe(0);
    expect(existsSync(join(lastRun(), "report.json"))).toBe(true);
    expect(readHomeReceipt(s.oqHome, s.repo, id)).toBeNull();
    const said = vi.mocked(process.stderr.write).mock.calls.map((c) => String(c[0])).join("");
    expect(said).toContain("could not read the repository's config");
  });

  it("5. a one-step nitpick observation is reported apart and does not block under block_on_severity: nitpick", async () => {
    config("review:\n  stages: false\n  block_on_severity: nitpick\n  severity_threshold: minor\n");
    change(2);
    expect(await review(undefined, true, join(s.repo, ".openqodex-config.yaml"))).toBe(0);
    const report = reportOf(lastRun());
    expect(report.findings).toEqual([]);
    expect(report.observations).toEqual([expect.objectContaining({ title: "Heading in lower case", severity: "nitpick" })]);
    expect(report.verdict).toBe("passed");
  });
});
