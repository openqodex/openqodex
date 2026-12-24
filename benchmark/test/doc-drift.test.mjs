// Failures guarded:
// 1. A doc-drift case fails to build, fails specProblems, misses its anchor or
//    changed-line requirement, or overlaps its unchanged evidence.
// 2. The doc-drift suite loses its 6 planted bug cases + 2 clean controls,
//    enters the frozen planted corpus, or loses .env.example to .gitignore.
// 3. Running --suite doc-drift with model:scripted fails or scoring the saved
//    run via score.mjs / scoreRun / analyseRun throws an unknown-suite error.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { benchRoot, buildCase, caseHash, changedLines, diffOf, git, labelProblems, listCases, readCase, repoRoot, specProblems } from "../lib/cases.mjs";
import { analyseRun } from "../lib/scanners.mjs";
import { originOf, scoreJob } from "../lib/score.mjs";
import { loadRun, scoreRun } from "../score.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const docDriftRoot = join(benchRoot, "suites/doc-drift");
const ids = listCases(docDriftRoot);
const EXPECTED_BUG_CASES = [
  "go-doc-claims-absent-flag",
  "py-changed-default-docstring",
  "py-false-comment-hunk",
  "ts-openapi-key-rename",
  "ts-renamed-cli-flag",
  "ts-renamed-env-var",
];
const EXPECTED_CLEAN_CASES = [
  "clean-doc-refresh",
  "clean-doc-typos",
];

describe("the doc-drift benchmark suite", () => {
  it("contains 6 planted doc-drift bug cases and 2 clean doc controls, separate from the frozen planted corpus", () => {
    expect(ids).toEqual([...EXPECTED_BUG_CASES, ...EXPECTED_CLEAN_CASES].sort());
    const plantedIds = listCases();
    const bugCases = [];
    const cleanCases = [];
    for (const id of ids) {
      expect(plantedIds).not.toContain(id);
      const spec = readCase(id, docDriftRoot);
      expect(specProblems(spec, id), id).toEqual([]);
      if (spec.clean) {
        cleanCases.push(id);
        expect(spec.bugs).toEqual([]);
      } else {
        bugCases.push(id);
        expect(spec.bugs).toHaveLength(1);
        for (const bug of spec.bugs) {
          expect(bug.class, `${id}/${bug.id}`).toBe("contract-break");
          expect(bug.kind, `${id}/${bug.id}`).toContain("bug");
          expect(bug.kind, `${id}/${bug.id}`).toContain("maintainability");
          expect(bug.kind.every((k) => k === "bug" || k === "maintainability" || k === "style"), `${id}/${bug.id}`).toBe(true);
          expect(bug.found_by, `${id}/${bug.id}`).toEqual(["reasoning"]);
          expect(bug.evidence.length, `${id}/${bug.id}`).toBeGreaterThan(0);
        }
      }
    }
    expect(bugCases).toEqual(EXPECTED_BUG_CASES);
    expect(cleanCases).toEqual(EXPECTED_CLEAN_CASES);
  });

  it("does not leave fixture .env.example ignored in a fresh checkout", () => {
    const envPath = "benchmark/suites/doc-drift/ts-renamed-env-var/base/.env.example";
    const ignored = spawnSync("git", ["check-ignore", "--no-index", "--", envPath], { cwd: repoRoot, encoding: "utf8" });
    expect(ignored.status, ignored.stderr + ignored.stdout).toBe(1);
    expect(readFileSync(join(repoRoot, envPath), "utf8")).toContain("API_TIMEOUT_MS=");
  });

  for (const id of ids) {
    it(`${id}: builds, holds valid anchors and changed lines, and keeps evidence outside the diff`, () => {
      const { dir, spec } = buildCase(id, join(tempDir(`oq-doc-drift-${id}-`), "repo"), docDriftRoot);
      expect(specProblems(spec, id)).toEqual([]);
      const diff = diffOf(dir);
      const changed = diff.changed;
      expect(changedLines(dir)).toEqual(changed);
      expect(changed.size, "the change touches no file").toBeGreaterThan(0);
      for (const bug of spec.bugs) {
        const lines = readFileSync(join(dir, bug.file), "utf8").split("\n");
        expect(lines[bug.anchor.line - 1] ?? "", `${bug.id}: ${bug.file}:${bug.anchor.line}`).toContain(bug.anchor.text);
        for (const loc of [{ file: bug.file, lines: bug.lines }, ...(bug.also ?? [])]) {
          const set = changed.get(loc.file) ?? new Set();
          const citable = [...set].some((n) => n >= loc.lines[0] && n <= loc.lines[1]);
          expect(citable, `${bug.id}: ${loc.file} lines ${loc.lines.join("-")} hold no changed line`).toBe(true);
        }
        for (const ev of bug.evidence) {
          expect(existsSync(join(dir, ev.file)), `${bug.id}: evidence ${ev.file} is missing`).toBe(true);
          expect(readFileSync(join(dir, ev.file), "utf8").split("\n").length, `${bug.id}: ${ev.file} is shorter than its evidence`).toBeGreaterThanOrEqual(ev.lines[1]);
        }
        expect(labelProblems(bug, diff), bug.id).toEqual([]);
      }
      expect(git(dir, "log", "--oneline").trim().split("\n")).toHaveLength(1);
      expect(git(dir, "status", "--porcelain").trim()).not.toBe("");
    });
  }

  it("registers doc-drift with planted scoring rules and scores hits and clean controls", () => {
    expect(originOf("doc-drift")).toBe("planted");
    const spec = readCase("ts-renamed-cli-flag", docDriftRoot);
    const caseId = `doc-drift/ts-renamed-cli-flag@${caseHash("ts-renamed-cli-flag", docDriftRoot).slice(0, 8)}`;
    const hit = scoreJob({
      job: { jobId: `${caseId}/fixture/1`, caseId, case: "ts-renamed-cli-flag", config: "fixture", repeat: 1 },
      spec,
      origin: originOf("doc-drift"),
      brief: "",
      report: {
        findings: [{
          file_path: "src/cli.ts",
          line_number: 43,
          category: "bug",
          severity: "major",
          title: "README still documents --max-retries",
          problem: "parseArgs renamed --max-retries to --retry-limit while README.md still lists --max-retries.",
          consequence: "Users following the README get an unknown flag error.",
          fix: "Update README.md to document --retry-limit.",
        }],
        completion: { status: "complete" },
      },
    });
    expect(hit.origin).toBe("planted");
    expect(hit.findings[0].outcome).toBe("hit");
    expect(hit.issueRecall.all).toEqual({ hit: 1, of: 1 });

    const cleanSpec = readCase("clean-doc-refresh", docDriftRoot);
    const cleanId = `doc-drift/clean-doc-refresh@${caseHash("clean-doc-refresh", docDriftRoot).slice(0, 8)}`;
    const cleanPass = scoreJob({
      job: { jobId: `${cleanId}/fixture/1`, caseId: cleanId, case: "clean-doc-refresh", config: "fixture", repeat: 1 },
      spec: cleanSpec,
      origin: originOf("doc-drift"),
      brief: "",
      report: { findings: [], completion: { status: "complete" } },
    });
    expect(cleanPass.controls).toEqual({ hit: 1, of: 1 });
  });
});

describe("end-to-end scripted run and scoring for doc-drift", () => {
  let tarball = null;
  beforeAll(() => {
    const dir = tempDir("oq-doc-drift-pack-");
    const out = execFileSync("npm", ["pack", "--json", "--pack-destination", dir], {
      cwd: join(repoRoot, "packages/cli"),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    tarball = join(dir, JSON.parse(out)[0].filename);
  }, 120_000);

  it("runs --suite doc-drift with model:scripted and scores the run with scoreRun, score.mjs, and analyseRun", { timeout: 180_000 }, () => {
    const root = tempDir("oq-doc-drift-run-");
    const out = join(root, "results");
    const home = join(root, "oqhome");
    const cache = join(root, "cache");
    mkdirSync(join(home, "tools"), { recursive: true });
    mkdirSync(cache, { recursive: true });

    const run = spawnSync(
      process.execPath,
      [
        join(benchRoot, "run.mjs"),
        "--package", `file:${tarball}`,
        "--suite", "doc-drift",
        "--reviewers", "model:scripted",
        "--install-root", join(home, "tools"),
        "--allow-missing-scanners",
        "--repeat", "1",
        "--max-usd", "1",
        "--max-minutes", "30",
        "--review-max-usd", "0.5",
        "--out", out,
      ],
      { cwd: repoRoot, encoding: "utf8", env: { ...process.env, OPENQODEX_BENCH_CACHE: cache }, timeout: 180_000 },
    );
    expect(run.status, run.stderr + run.stdout).toBe(0);

    const loaded = loadRun(out);
    expect(loaded.manifest.suite).toBe("doc-drift");
    expect(loaded.manifest.cases).toHaveLength(8);

    const scored = scoreRun(loaded);
    expect(scored.score.suite).toBe("doc-drift");
    const cfg = scored.score.byConfig["model-scripted-graph-on"];
    expect(cfg).toBeDefined();
    expect(cfg.population.complete).toBe(8);
    expect(cfg.issueRecall.all).toMatchObject({ hit: 0, of: 6 });
    expect(cfg.controls).toMatchObject({ hit: 2, of: 2 });

    const scanned = analyseRun({
      name: loaded.name,
      manifest: loaded.manifest,
      attempts: loaded.attempts,
      specs: loaded.specs,
    });
    expect(scanned.suite).toBe("doc-drift");
    expect(scanned.planned).toBe(8);

    const cliScore = spawnSync(process.execPath, [join(benchRoot, "score.mjs"), out], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(cliScore.status, cliScore.stderr + cliScore.stdout).toBe(0);
    expect(cliScore.stdout).toContain("suite doc-drift");
    expect(existsSync(join(out, "score.json"))).toBe(true);
  });
});
