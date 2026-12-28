// Ways `review --deep` could fail, written before the code:
// 1. It is taken and ignored: no source file is read a second time. Or tests,
//    docs and build files are read twice too.
// 2. The reasoning effort goes up with it, or goes up for some kind of file
//    without it, though the developer set another one or none.
// 3. review.stages: false or --stages auto leaves the review in one step,
//    which has no second look.
// 4. Beside --stages one-step, --agent, --finalize or --all, which have no
//    second look, it is dropped without a word.
// 5. The push hooks refuse the deep review of a project that asks for an
//    ordinary one, though it did all that one does.
// 6. --reuse opens the last ordinary review where a deep one was asked for.
// 7. An ordinary review, run with another settings file, is recorded for the
//    push hooks as the deep one the project asks for.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkPush, cleanupDiffs, getChange, loadConfig, resolveInstructionFiles, reviewPolicyHash } from "@openqodex/core";
import type { Report } from "@openqodex/core";
import { DEPTH_ENV } from "@openqodex/review";
import type { ReviewerDriver, Turn } from "@openqodex/review";
import { stagedFake } from "../../review/test/staged-fake.js";
import { run as reviewCommand } from "../src/commands/review.js";
import { readInstructions } from "../src/instructions.js";
import { readHomeReceipt } from "../src/receipts.js";
import { cli, sandbox, type Sandbox } from "./init-helpers.js";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = "0.30.1-test";

const MEDIUM = "      effort: medium\n";
const settings = (review = "", effort = MEDIUM) => `version: 1\nreview:\n${review}  reviewers:\n    - tool: claude\n      model: opus\n${effort}`;

let s: Sandbox;
let stdout = "";
let stderr = "";

// One changed line in a file of each kind.
beforeEach(() => {
  s = sandbox({
    "total.ts": "export const total = 1;\n",
    "total.test.ts": "expect(total).toBe(1);\n",
    "README.md": "The total is 1.\n",
    "package.json": '{ "name": "total", "version": "1.0.0" }\n',
    ".openqodex/config.yaml": settings(),
  });
  writeFileSync(join(s.repo, "total.ts"), "export const total = 2;\n");
  writeFileSync(join(s.repo, "total.test.ts"), "expect(total).toBe(2);\n");
  writeFileSync(join(s.repo, "README.md"), "The total is 2.\n");
  writeFileSync(join(s.repo, "package.json"), '{ "name": "total", "version": "2.0.0" }\n');
  vi.stubEnv("OPENQODEX_HOME", s.oqHome);
  vi.stubEnv(DEPTH_ENV, "");
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => { stdout += String(chunk); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => { stderr += String(chunk); return true; });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Runs `openqodex review` with a reviewer that raises nothing.
async function review(...flags: string[]) {
  const briefs: string[] = [];
  const efforts: unknown[] = [];
  const driver: ReviewerDriver = {
    name: "claude",
    traced: true,
    detect: async () => ({ ok: true, version: "9.9.9", bin: "/fake/claude" }),
    start({ snapshotDir, effort }) {
      efforts.push(effort);
      return stagedFake({
        pid: 100 + efforts.length,
        async send(text: string): Promise<Turn> {
          briefs.push(text);
          const change_id = /`change_id`: `([0-9a-f]{12})`/.exec(text)?.[1] ?? "missing";
          return { finalText: JSON.stringify({ version: 2, change_id, summary: "The total changed.", findings: [], dropped: [] }), calls: [], usage: { turns: 1, input_tokens: 10, output_tokens: 5, cost_usd: null }, sessionId: `s${efforts.length}`, failure: null };
        },
        async close() {},
      }, snapshotDir);
    },
  };
  stdout = "";
  stderr = "";
  const code = await reviewCommand(["--cwd", s.repo, "--no-color", "--no-install", "--no-graph", "--format", "json", ...flags], [driver]);
  expect(code, stderr).toBe(0);
  // The files each pass read, one entry for each session.
  const read = (pass: string) => briefs.filter((b) => b.includes(`\nPass: ${pass}\n`)).map((b) => [...b.matchAll(/^### h\d+ (\S+) /gm)].map((m) => m[1]).join(" ")).sort();
  return { report: JSON.parse(stdout) as Report, sessions: efforts.length, efforts: new Set(efforts), first: read("all"), second: read("deep") };
}

describe("review --deep", () => {
  it("1. reads the source a second time, and the tests, the docs and the build files once", async () => {
    const each = ["README.md", "package.json", "total.test.ts", "total.ts"];
    expect(await review()).toMatchObject({ first: each, second: [] });
    expect(await review("--deep")).toMatchObject({ first: each, second: ["total.ts"] });
  });

  it.each([["set to medium", MEDIUM], ["left out", ""]])("2. runs every session at medium effort when the project's effort is %s", async (_name, effort) => {
    writeFileSync(join(s.repo, ".openqodex/config.yaml"), settings("", effort));
    for (const flags of [[], ["--deep"]]) {
      const run = await review(...flags);
      expect(run.sessions).toBe(4 + flags.length);
      expect(run.efforts).toEqual(new Set(["medium"]));
    }
  });

  it("3. runs in stages where the project or --stages auto would take one step", async () => {
    const oneStep = { mode: "one-step" };
    const staged = { mode: "staged", source: "flag" };
    expect((await review("--stages", "auto")).report.review_mode).toMatchObject(oneStep);
    const auto = await review("--stages", "auto", "--deep");
    expect(auto).toMatchObject({ report: { review_mode: staged }, second: ["total.ts"] });
    writeFileSync(join(s.repo, ".openqodex/config.yaml"), settings("  stages: false\n"));
    expect((await review()).report.review_mode).toMatchObject(oneStep);
    const project = await review("--deep");
    expect(project).toMatchObject({ report: { review_mode: staged }, second: ["total.ts"] });
  });

  it.each([
    ["--stages one-step", ["--stages", "one-step"]],
    ["--agent", ["--agent"]],
    ["--finalize", ["--finalize"]],
    ["--all", ["--all"]],
  ])("4. is a usage error with %s", (name, flags) => {
    const r = cli(s, ["review", "--deep", ...flags]);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toContain("--deep");
    expect(r.stderr).toContain(name);
    expect(r.stdout).toBe("");
  });

  // What the push hooks say of the change, by the last review's record.
  const push = async () => {
    const { config } = loadConfig(s.repo);
    const change = await getChange({ repoRoot: s.repo, scope: {}, exclude: config.exclude, defaultBase: config.defaultBase });
    cleanupDiffs(change);
    const { hash } = await resolveInstructionFiles({ repoRoot: s.repo, paths: config.instructionsFiles ?? [], owners: readInstructions(s.repo), source: "work tree" });
    return checkPush({ currentChangeId: change.id, receipt: readHomeReceipt(s.oqHome, s.repo, change.id), config, policyHash: reviewPolicyHash(config, { instructionsHash: hash }) });
  };

  it.each([["ordinary", ""], ["deep", "  deep: true\n"]])("5. counts at the push hooks of a project whose own reviews are %s", async (_name, deep) => {
    writeFileSync(join(s.repo, ".openqodex/config.yaml"), settings(deep));
    await review("--deep");
    expect(await push()).toMatchObject({ decision: "abstain", reason: "reviewed" });
  });

  it("7. leaves an ordinary review under another settings file one that a deep project does not count", async () => {
    writeFileSync(join(s.repo, ".openqodex/config.yaml"), settings("  deep: true\n"));
    writeFileSync(join(s.root, "other.yaml"), settings());
    expect(await review("--config", join(s.root, "other.yaml"))).toMatchObject({ second: [] });
    expect(await push()).toMatchObject({ reason: "other_settings" });
    expect(await review("--config", join(s.root, "other.yaml"), "--deep")).toMatchObject({ second: ["total.ts"] });
    expect(await push()).toMatchObject({ reason: "reviewed" });
  });

  it("6. opens the last review again only when that one was deep too", async () => {
    await review();
    expect(await review("--deep", "--reuse")).toMatchObject({ second: ["total.ts"] });
    expect(await review("--deep", "--reuse")).toMatchObject({ sessions: 0 });
  });
});
