// Failure cases guarded for strict --seen-diagnostic mode on Martian:
// 1. Selection admits more or fewer than the 26 committed exposed Martian PRs,
//    or admits any unexposed PR (exposure ["none"]).
// 2. An unexposed case slips past any of the 4 admission boundaries:
//    suites.mjs selectCases, run.mjs (--dry-run and --materialise-only),
//    convert/martian.mjs, or martian-judge.mjs.
// 3. A dirty/uncommitted martian-v1.json split file moves an unexposed case
//    into the exposed set.
// 4. --seen-diagnostic writes inside the run folder, overwrites an existing
//    folder, or omits publishable: false.
// 5. Unexposed golden comments are loaded or emitted into benchmark_data.json.
// 6. Acceptance, publication, comparison, or board readback accepts a
//    seen-diagnostic or publishable: false artifact.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { benchRoot, git } from "../lib/cases.mjs";
import { entryProblems } from "../lib/index.mjs";
import { readMartianOutside } from "../lib/martian-board.mjs";
import { outsideProblems } from "../lib/outside-boards.mjs";
import { MARTIAN_SEEN_REASONS, SUITES, martianSeenDiagnosticCases, readSuite, selectCases } from "../lib/suites.mjs";
import { convertRun } from "../outside/convert/martian.mjs";
import { main as martianJudgeMain } from "../outside/boards/martian-judge.mjs";
import { publishRun } from "../publish-run.mjs";
import { acceptRefusals } from "../trend.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";
import { CLAUDE, finding, report, savedRun, suite as makeFixtureSuite, write } from "./martian-board-fixture.mjs";

afterAll(removeTempDirs);

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const COMMITTED_SPLIT = readJson(join(benchRoot, SUITES.martian.split));
const EXPOSED_NAMES = Object.entries(COMMITTED_SPLIT.exposure.cases)
  .filter(([, e]) => e.reasons.length > 0 && e.reasons.every((r) => MARTIAN_SEEN_REASONS.includes(r)))
  .map(([n]) => n)
  .sort();
const UNEXPOSED_NAMES = Object.entries(COMMITTED_SPLIT.exposure.cases)
  .filter(([, e]) => e.reasons.length === 1 && e.reasons[0] === "none")
  .map(([n]) => n)
  .sort();

/** Builds a committed temp git repo holding a synthetic Martian suite with 2 exposed + 1 unexposed PR. */
async function committedFixtureRepo() {
  const ctx = await makeFixtureSuite();
  const names = [...ctx.ids.keys()].sort();
  const [expA, expB, unexp] = names;
  const splitPath = join(ctx.root, "splits", "martian-v1.json");
  const splitDoc = readJson(splitPath);
  splitDoc.exposure = {
    rule: "Synthetic test fixture exposure.",
    cases: {
      [expA]: { reasons: ["golden-read"] },
      [expB]: { reasons: ["shares-pr-with-greptile-dossier"] },
      [unexp]: { reasons: ["none"] },
    },
    counts: {
      exposed: 2,
      unexposed: 1,
      byReason: { "golden-read": 1, none: 1, "shares-pr-with-greptile-dossier": 1 },
    },
  };
  write(splitPath, `${JSON.stringify(splitDoc, null, 2)}\n`);
  git(ctx.root, "init", "-q");
  git(ctx.root, "config", "user.name", "tester");
  git(ctx.root, "config", "user.email", "tester@example.test");
  git(ctx.root, "add", "-A");
  git(ctx.root, "commit", "-q", "-m", "fixture split");
  const suiteInfo = readSuite("martian", { root: ctx.root });
  const splitHash = suiteInfo.splitHash;
  const hashes = new Map(suiteInfo.file.cases.map((e) => [e.name, e.hash]));
  return { ...ctx, expA, expB, unexp, splitPath, splitHash, hashes };
}

async function diagnosticRunFolder(ctx, caseNames) {
  const plan = { [`${CLAUDE}/1`]: Object.fromEntries(caseNames.map((n) => [n, report({ findings: [finding()] })])) };
  const scopedCtx = { ...ctx, ids: new Map(caseNames.map((n) => [n, ctx.ids.get(n)])) };
  return savedRun(scopedCtx, {
    configs: [CLAUDE],
    plan,
    settings: {
      release: null,
      purpose: "diagnostic",
      seenDiagnostic: true,
      split: "test",
      splitHash: ctx.splitHash,
      package: { spec: "local", commit: "a".repeat(40), dirty: false },
    },
  });
}

describe("Gate 1 & Gate 2: canonical 26-case selection and refusal of unexposed cases", () => {
  it("selects exactly the 26 exposed Martian cases from the committed split and zero unexposed cases", () => {
    expect(EXPOSED_NAMES).toHaveLength(26);
    expect(UNEXPOSED_NAMES).toHaveLength(24);
    const seen = martianSeenDiagnosticCases({ root: benchRoot });
    expect(seen.cases).toHaveLength(26);
    expect(seen.cases.map((c) => c.name).sort()).toEqual(EXPOSED_NAMES);
    for (const u of UNEXPOSED_NAMES) expect(seen.names.has(u)).toBe(false);

    const selected = selectCases({ suite: "martian", split: "test", purpose: "diagnostic", seenDiagnostic: true, root: benchRoot });
    expect(selected).toHaveLength(26);
    expect(selected.map((c) => c.name).sort()).toEqual(EXPOSED_NAMES);

    // run.mjs --seen-diagnostic --dry-run selects the exact 26 exposed cases (when Martian raw cache is available, or verifies selection without unexposed cases).
    const dry = spawnSync(
      process.execPath,
      [join(benchRoot, "run.mjs"), "--suite", "martian", "--seen-diagnostic", "--reviewers", "control", "--graph", "off", "--repeat", "1", "--max-usd", "50", "--max-minutes", "300", "--allow-over", "--dry-run"],
      { encoding: "utf8" },
    );
    if (dry.status === 0) {
      expect(dry.stdout).toMatch(/Benchmark: 26 cases x 1 configurations/);
      for (const u of UNEXPOSED_NAMES) expect(dry.stdout).not.toContain(u);
    } else {
      // Only acceptable failure when running without pinned Martian raw files in cache.
      expect(dry.stderr).toMatch(/is not in the cache/);
    }
  });

  it("refuses any single unexposed case at selectCases and at run.mjs (--materialise-only and review --dry-run)", () => {
    const unexposed = UNEXPOSED_NAMES[0];
    expect(() => selectCases({ suite: "martian", split: "test", purpose: "diagnostic", seenDiagnostic: true, refs: [`martian/${unexposed}`], root: benchRoot })).toThrow(/unexposed/);

    const out = tempDir("oq-seen-mat-");
    const mat = spawnSync(
      process.execPath,
      [join(benchRoot, "run.mjs"), "--materialise-only", "--suite", "martian", "--seen-diagnostic", "--cases", `martian/${unexposed}`, "--out", out],
      { encoding: "utf8" },
    );
    expect(mat.status, mat.stdout + mat.stderr).toBe(2);
    expect(mat.stderr).toMatch(/unexposed/);
    expect(existsSync(join(out, "proof.json"))).toBe(false);

    const dry = spawnSync(
      process.execPath,
      [join(benchRoot, "run.mjs"), "--suite", "martian", "--seen-diagnostic", "--cases", `martian/${unexposed}`, "--reviewers", "model:scripted", "--max-usd", "1", "--max-minutes", "10", "--review-max-usd", "0.5", "--dry-run"],
      { encoding: "utf8" },
    );
    expect(dry.status, dry.stdout + dry.stderr).toBe(2);
    expect(dry.stderr).toMatch(/unexposed/);
  });

  it("refuses a dirty/uncommitted martian-v1.json split file", async () => {
    const ctx = await committedFixtureRepo();
    const tampered = readJson(ctx.splitPath);
    tampered.exposure.cases[ctx.unexp].reasons = ["golden-read"];
    tampered.exposure.counts = { exposed: 3, unexposed: 0, byReason: { "golden-read": 2, "shares-pr-with-greptile-dossier": 1 } };
    write(ctx.splitPath, `${JSON.stringify(tampered, null, 2)}\n`);
    expect(() => martianSeenDiagnosticCases({ root: ctx.root })).toThrow(/committed at HEAD/);
  });

  it("refuses unsupported exposure reasons or duplicates in a committed split", async () => {
    const ctx = await committedFixtureRepo();
    const bad = readJson(ctx.splitPath);
    bad.exposure.cases[ctx.expA].reasons = ["unknown"];
    bad.exposure.counts = { exposed: 2, unexposed: 1, byReason: { none: 1, "shares-pr-with-greptile-dossier": 1, unknown: 1 } };
    write(ctx.splitPath, `${JSON.stringify(bad, null, 2)}\n`);
    git(ctx.root, "add", "-A");
    git(ctx.root, "commit", "-q", "-m", "bad reason");
    expect(() => martianSeenDiagnosticCases({ root: ctx.root })).toThrow(/unsupported exposure reason/);
  });
});

describe("Gate 3 & Gate 4: convert/martian.mjs and martian-judge.mjs --seen-diagnostic enforcement", () => {
  it("converts only the exposed cases outside the run folder, stamps publishable: false, emits no unexposed golden comments, and leaves the access log untouched", async () => {
    const ctx = await committedFixtureRepo();
    const runDir = await diagnosticRunFolder(ctx, [ctx.expA, ctx.expB]);
    const extOut = join(tempDir("oq-seen-ext-"), "martian-seen");
    const accessLog = join(tempDir("oq-seen-log-"), "heldout-access.jsonl");

    const { out, record, data } = await convertRun(runDir, { root: ctx.root, cache: ctx.cache, accessLog, seenDiagnostic: true, out: extOut });
    expect(out).toBe(realpathSync(extOut));
    expect(existsSync(accessLog), "seen-diagnostic wrote to heldout-access.jsonl").toBe(false);
    expect(existsSync(join(runDir, "outside", "martian")), "seen-diagnostic wrote inside the run folder").toBe(false);
    expect(record.publishable).toBe(false);
    expect(record.seenDiagnostic).toBe(true);
    expect(record.diagnostic).toMatchObject({ kind: "martian-seen-diagnostic", publishable: false });
    expect(record.cases.map((c) => c.case).sort()).toEqual([ctx.expA, ctx.expB].sort());
    expect(Object.keys(data)).toHaveLength(2);
    const unexpPrUrl = readSuite("martian", { root: ctx.root }).byName.get(ctx.unexp).prUrl;
    expect(Object.prototype.hasOwnProperty.call(data, unexpPrUrl)).toBe(false);
  });

  it("refuses any single unexposed case at convert/martian.mjs and at martian-judge.mjs", async () => {
    const ctx = await committedFixtureRepo();
    const badRun = await diagnosticRunFolder(ctx, [ctx.expA, ctx.unexp]);
    const extOut = join(tempDir("oq-seen-bad-conv-"), "out");
    await expect(convertRun(badRun, { root: ctx.root, cache: ctx.cache, seenDiagnostic: true, out: extOut })).rejects.toThrow(/unexposed/);
    expect(existsSync(extOut)).toBe(false);

    // Even if someone hand-forges a convert.json + benchmark_data.json containing an unexposed PR, martian-judge.mjs refuses it.
    const goodRun = await diagnosticRunFolder(ctx, [ctx.expA]);
    const judgeOut = join(tempDir("oq-seen-bad-judge-"), "out");
    await convertRun(goodRun, { root: ctx.root, cache: ctx.cache, seenDiagnostic: true, out: judgeOut });
    const dataPath = join(judgeOut, "benchmark_data.json");
    const forgedData = readJson(dataPath);
    const unexpEntry = readSuite("martian", { root: ctx.root }).byName.get(ctx.unexp);
    forgedData[unexpEntry.prUrl] = { golden_comments: [{ comment: "leaked", severity: "High", category: "bug" }], openqodex: { caseId: ctx.ids.get(ctx.unexp), case: ctx.unexp }, reviews: [] };
    write(dataPath, `${JSON.stringify(forgedData, null, 2)}\n`);

    const fakeCheckout = tempDir("oq-seen-co-");
    const fakePython = join(tempDir("oq-seen-venv-"), "bin", "python");
    mkdirSync(dirname(fakePython), { recursive: true });
    writeFileSync(fakePython, "");
    await expect(
      martianJudgeMain([goodRun, "--seen-diagnostic", "--out", judgeOut, "--checkout", fakeCheckout, "--python", fakePython, "--dry-run"], { root: ctx.root }),
    ).rejects.toThrow(/unexposed or unauthorized/);
  });

  it("enforces --out strictly outside the run folder (including symlinks) and refuses --out without --seen-diagnostic", async () => {
    const ctx = await committedFixtureRepo();
    const runDir = await diagnosticRunFolder(ctx, [ctx.expA]);
    const inside = join(runDir, "outside", "martian-seen");
    await expect(convertRun(runDir, { root: ctx.root, cache: ctx.cache, seenDiagnostic: true, out: inside })).rejects.toThrow(/inside the run/);
    await expect(convertRun(runDir, { root: ctx.root, cache: ctx.cache, seenDiagnostic: true, out: null })).rejects.toThrow(/--out <folder> is required/);
    await expect(convertRun(runDir, { root: ctx.root, cache: ctx.cache, seenDiagnostic: false, out: join(tempDir("oq-seen-noflag-"), "out") })).rejects.toThrow(/--out is for --seen-diagnostic only/);

    const linkHolder = tempDir("oq-seen-link-");
    const linkIntoRun = join(linkHolder, "alias");
    symlinkSync(runDir, linkIntoRun);
    await expect(convertRun(runDir, { root: ctx.root, cache: ctx.cache, seenDiagnostic: true, out: join(linkIntoRun, "diag") })).rejects.toThrow(/inside the run/);
  });
});

describe("Acceptance, publication, index, and board readback reject seen-diagnostic artifacts", () => {
  it("refuses seen-diagnostic artifacts across publishRun, acceptRefusals, entryProblems, outsideProblems, and readMartianOutside", async () => {
    const ctx = await committedFixtureRepo();
    const runDir = await diagnosticRunFolder(ctx, [ctx.expA]);

    // publishRun refuses a seen-diagnostic run folder.
    await expect(publishRun(runDir, { dryRun: true })).rejects.toThrow(/seen-diagnostic/);

    // acceptRefusals refuses a diagnostic/seen-diagnostic entry.
    expect(acceptRefusals({ seenDiagnostic: true, purpose: "diagnostic", publishable: false }).join("\n")).toMatch(/diagnostic/);

    // entryProblems refuses seenDiagnostic / publishable: false.
    expect(entryProblems({ seenDiagnostic: true, publishable: false }).join("\n")).toMatch(/diagnostic artifact is never indexed/);

    // outsideProblems refuses a board block marked publishable: false or seenDiagnostic: true.
    expect(outsideProblems({ martian: { publishable: false, seenDiagnostic: true } }).join("\n")).toMatch(/a diagnostic is never a board result/);

    // readMartianOutside refuses even if diagnostic files are copied into <run>/outside/martian.
    const copiedOut = join(runDir, "outside", "martian");
    mkdirSync(copiedOut, { recursive: true });
    write(join(copiedOut, "convert.json"), JSON.stringify({ version: 1, board: "martian", publishable: false, seenDiagnostic: true, manifestSha256: createHash("sha256").update(readFileSync(join(runDir, "manifest.json"))).digest("hex") }));
    write(join(copiedOut, "eval.json"), JSON.stringify({ version: 1, board: "martian", publishable: false, seenDiagnostic: true }));
    expect(() => readMartianOutside(runDir, [], {}, { root: ctx.root })).toThrow(/seen-diagnostic|diagnostic/);
  });
});
