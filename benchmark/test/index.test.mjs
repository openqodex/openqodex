// The committed index entry is the only record of a run in the tree, and the
// trend and the accept step read nothing else. Guarded failure: a run on the
// held-out split that names no release passes the validator, so a held-out
// number made outside a release, or one carrying per-case detail of held-out
// cases, sits in the index as a sound entry. The entry is built the way
// publish-run.mjs builds it, from a saved run scored with format 3 in a temp
// folder; every committed entry must stay sound under the same validator.
// Also guarded: two runs of one suite and configuration that differ only in
// their subset (dev-smoke, dev-laptop) share one trend group and one
// accepted pointer, so each overwrites the other's baseline; and a run with
// no subset gets another key than it had, which orphans the committed
// accepted pointer.
// Also guarded (published npm package builds):
// - A valid npm package release entry is refused, or carries local commit/dirty keys.
// - A package entry with missing or short integrity, missing or short harness,
//   non-boolean harnessDirty, a file: spec, wrong short or cliVersion, wrong
//   release, dev split, or mixed local/package keys passes entryProblems.
// - A local entry carrying stray package fields, or a mixed manifest with an
//   npm package and a non-null build commit, passes entryProblems.
// - Editing integrity, harness, harnessDirty, package, short, cliVersion or
//   release of an accepted package entry leaves scoreHash unchanged, or a
//   package pointer carrying a commit passes acceptedProblems.
// - resolvePackageHarness falls through to the access log on a malformed or
//   dirty manifest harness, ignores conflicting access-log lines, or breaks on
//   a converter line without harness or identical resumed-run lines.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { acceptedPath, acceptedProblems, acceptedRecord, assetUrl, buildEntry, entryProblems, groupKeys, isPackageBuild, listEntries, resolvePackageHarness, scoreHash } from "../lib/index.mjs";
import { planJobs, sampleRecord } from "../lib/runner.mjs";
import { RULES_VERSION } from "../lib/score.mjs";
import { loadRun, scoreRun } from "../score.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

it("the committed accepted pointer records every accepted entry's current board hash", () => {
  const pointer = JSON.parse(readFileSync(acceptedPath(), "utf8"));
  const entries = new Map(listEntries().map(({ entry }) => [entry.runId, entry]));
  expect(acceptedProblems(pointer, entries)).toEqual([]);
});

const write = (path, text) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

const RUN_ID = "2026-10-10-aaaaaaa-planted-review-laptop";
const HASH = "cd".repeat(32);
const CASE_ID = `planted/one@${HASH.slice(0, 8)}`;
const spec = {
  id: "one",
  guards: "g",
  language: "python",
  framework: "none",
  clean: false,
  bugs: [{ id: "sqli", file: "app.py", lines: [4, 4], anchor: { line: 4, text: "x" }, mentions: ["sql"], kind: ["security"], severity: "critical", found_by: ["reasoning"], truth: "t" }],
};
const finding = { origin: "agent", severity: "critical", category: "security", confidence: 0.9, file_path: "app.py", line_number: 4, line_end: 4, title: "SQL injection", problem: "p", consequence: "c", fix: "f", candidate: null, source: null };
const report = { findings: [finding], outside_change: [], dropped: [], completion: { status: "complete", missing: [], reviewer: { usage: { cost_usd: 0.2 } } } };

// One planted case, one configuration, one repeat, reviewed once. `extra`
// is added to the manifest the entry is built from (after scoring).
function scoredRun(extra = {}) {
  const out = join(tempDir("oq-index-"), RUN_ID);
  const { jobs } = planJobs({ cases: ["one"], caseIds: { one: CASE_ID }, reviewers: ["claude"], graph: ["on"], repeat: 1 });
  const manifest = {
    version: 3,
    started_at: "2026-10-10T10:00:00.000Z",
    build: { commit: "a".repeat(40), short: "aaaaaaa", dirty: false, cliVersion: "0.14.0", bundleHash: "b".repeat(64) },
    reviewers: { claude: { name: "claude", version: "2.1.300", model: "claude-opus-5-5" } },
    review: { web: "off" },
    cases: ["one"],
    caseHashes: { one: HASH },
    caseIds: [CASE_ID],
    configs: ["claude-graph-on"],
    repeat: 1,
    planned: 1,
    jobs: jobs.map(({ jobId, caseId, config, repeat }) => ({ jobId, caseId, config, repeat })),
    ended: { how: "finished", why: null },
  };
  write(join(out, "manifest.json"), JSON.stringify(manifest));
  write(join(out, "cases", "one.json"), JSON.stringify(spec));
  const dir = join(out, "samples", "one", "claude-graph-on", "1");
  write(join(dir, "sample.json"), JSON.stringify(sampleRecord({ usageRecord: { calls: [{ model: "claude-opus-5-5" }] }, job: jobs[0], attempt: 1, result: { code: 0, signal: null, wallMs: 20_000 }, report, who: null, startedAt: "t", failure: null, stopped: null })));
  write(join(dir, "report", "report.json"), JSON.stringify(report));
  write(join(dir, "report", "scan.json"), JSON.stringify({ candidates: [] }));
  const { score } = scoreRun(loadRun(out));
  return buildEntry({ runId: RUN_ID, manifest: { ...manifest, ...extra }, resumes: [], score, asset: { url: assetUrl(RUN_ID), sha256: "e".repeat(64), bytes: 1000, files: 12, listHash: "f".repeat(64) }, privateListHash: "9".repeat(64) });
}

describe("a test-split entry without a release is accepted", () => {
  it("takes a development entry built from a format 3 score, with its rules, population and per-case ratios", () => {
    const entry = scoredRun();
    expect(entryProblems(entry)).toEqual([]);
    expect(entry).toMatchObject({ rulesVersion: RULES_VERSION, legacy: false, caseIds: [CASE_ID] });
    expect(entry.rulesHash).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.scores["claude-graph-on"].population).toMatchObject({ planned: 1, complete: 1 });
    expect(entry.perCase["claude-graph-on"][CASE_ID].issueRecall).toEqual({ hit: 1, of: 1 });
    // Severity agreement and the finder of each found bug, as the score gives them.
    const head = entry.scores["claude-graph-on"];
    expect(head.severity).toMatchObject({ exact: { hit: 1, of: 1, ci: null }, withinOne: { hit: 1, of: 1, ci: null }, over: 0, under: 0 });
    expect(head.finder).toMatchObject({ match: { hit: 1, of: 1, ci: null }, byExpected: { reasoning: { hit: 1, of: 1 } }, scannerExpectedReviewerFound: 0 });
    expect(entryProblems({ ...entry, scores: { "claude-graph-on": { ...head, finder: undefined } } }).join("\n")).toMatch(/finder/);
  });

  it("refuses a held-out entry that names no release, accepted or not, and one that carries per-case detail", () => {
    const entry = scoredRun();
    const heldOut = { ...entry, split: "test", perCase: null, perBug: null, release: null };
    expect(entryProblems(heldOut).join("\n")).toMatch(/held-out .*release/);
    expect(entryProblems({ ...heldOut, accepted: true, acceptedAt: "2026-10-11T09:00:00.000Z", acceptedBy: "Sid" }).join("\n")).toMatch(/held-out .*release/);
    expect(entryProblems({ ...heldOut, release: "0.14.0", perCase: entry.perCase }).join("\n")).toMatch(/per-case/);
    expect(entryProblems({ ...heldOut, release: "0.14.0", perBug: entry.perBug }).join("\n")).toMatch(/perBug must be null/);
    expect(entryProblems({ ...heldOut, release: "0.14.0" })).toEqual([]);
  });

  it("keeps every committed entry sound, so no published run stops being fetchable", () => {
    const entries = listEntries();
    expect(entries.length).toBeGreaterThan(0);
    for (const { entry } of entries) expect(entryProblems(entry)).toEqual([]);
  });
});

describe("two runs that differ only in their stated intent setting", () => {
  it("puts them in two trend groups, and keeps the key and hash a run made without intent had", () => {
    const off = scoredRun({ review: { web: "off", intent: "off" } });
    const before = scoredRun();
    const on = scoredRun({ review: { web: "off", intent: "on" } });
    expect("intent" in off).toBe(false);
    expect(groupKeys(off)).toEqual(groupKeys(before));
    expect(scoreHash(off)).toBe(scoreHash(before));
    // A fixed entry's key and hash as benchmark/lib/index.mjs gave them before
    // the intent setting existed (13179efd^): a change to either moves every
    // run made before it to a new trend group and a new accepted pointer.
    const fixed = { runId: "2026-10-10-fixed", suite: "planted", split: "dev", splitHash: null, mode: "review", path: "laptop", configs: ["claude-graph-on"], reviewers: { claude: { name: "claude", version: "2.1.300", model: "claude-opus-5-5" } }, rulesVersion: "14", rulesHash: "c".repeat(64), decisionsHash: "d".repeat(64), caseSetHash: "e".repeat(64), caseIds: ["planted/one@12345678"], build: { commit: "a".repeat(40), short: "aaaaaaa", dirty: false, cliVersion: "0.14.0", bundleHash: "b".repeat(64) }, scores: { found: { hit: 1, of: 1 } }, perCase: null, perBug: null, intervals: null };
    for (const entry of [fixed, { ...fixed, intent: "off" }]) {
      expect(groupKeys(entry).map((g) => g.key)).toEqual(["planted|dev|none|review|laptop|claude|claude-opus-5-5|claude-graph-on|14"]);
      expect(scoreHash(entry)).toBe("017e10ddf221339b33774c3ea3e090100a11a143437cfe5a9371d5be4243c723");
    }
    expect(on.intent).toBe("on");
    expect(groupKeys(on)[0].key).not.toBe(groupKeys(off)[0].key);
    expect(scoreHash(on)).not.toBe(scoreHash(off));
    expect(entryProblems(on)).toEqual([]);
    expect(entryProblems({ ...off, intent: "off" }).join("\n")).toMatch(/intent/);
  });
});

describe("two runs that differ only in their review mode (run.mjs --stages)", () => {
  it("puts them in two trend groups, and keeps the key and hash of a run made without the flag", () => {
    const before = scoredRun();
    const oneStep = scoredRun({ review: { web: "off", stages: "one-step" } });
    const staged = scoredRun({ review: { web: "off", stages: "staged" } });
    expect("stages" in before).toBe(false);
    expect(oneStep.stages).toBe("one-step");
    expect(groupKeys(oneStep)[0].key).not.toBe(groupKeys(before)[0].key);
    expect(groupKeys(oneStep)[0].key).not.toBe(groupKeys(staged)[0].key);
    expect(scoreHash(oneStep)).not.toBe(scoreHash(before));
    expect(scoreHash(oneStep)).not.toBe(scoreHash(staged));
    expect(entryProblems(oneStep)).toEqual([]);
    expect(entryProblems({ ...before, stages: "two-step" }).join("\n")).toMatch(/stages/);
  });
});

describe("two runs that differ only in their subset share a trend group and an accepted pointer", () => {
  const real = { suite: "aacr", split: "dev", splitHash: "ab".repeat(32) };

  it("puts two runs that differ only in subset in two groups, each key naming its subset", () => {
    const smoke = groupKeys(scoredRun({ ...real, subset: "dev-smoke" })).map((g) => g.key);
    const laptop = groupKeys(scoredRun({ ...real, subset: "dev-laptop" })).map((g) => g.key);
    expect(smoke).not.toEqual(laptop);
    expect(smoke[0]).toBe(`aacr|dev|${"ab".repeat(32)}|review|laptop|claude|claude-opus-5-5|claude-graph-on|${RULES_VERSION}|dev-smoke`);
    expect(laptop[0]).toMatch(/\|dev-laptop$/);
    expect(entryProblems(scoredRun({ ...real, subset: "dev-smoke" }))).toEqual([]);
    expect(entryProblems({ ...scoredRun(real), subset: "" }).join("\n")).toMatch(/subset/);
  });

  it("keeps the key a run with no subset had, writes no subset field, and reads --subset all as no subset", () => {
    const none = scoredRun(real);
    expect("subset" in none).toBe(false);
    expect(groupKeys(none)[0].key).toBe(`aacr|dev|${"ab".repeat(32)}|review|laptop|claude|claude-opus-5-5|claude-graph-on|${RULES_VERSION}`);
    expect(groupKeys(scoredRun({ ...real, subset: "all" }))).toEqual(groupKeys(none));
    expect("subset" in scoredRun({ ...real, subset: null })).toBe(false);
  });

  it("still finds every committed accepted run under the key its pointer names", () => {
    const pointer = JSON.parse(readFileSync(acceptedPath(), "utf8"));
    const byId = new Map(listEntries().map(({ entry }) => [entry.runId, entry]));
    const groups = Object.entries(pointer.groups ?? {});
    expect(groups.length).toBeGreaterThan(0);
    for (const [key, g] of groups) expect(groupKeys(byId.get(g.runId)).map((x) => x.key)).toContain(key);
  });
});

describe("published npm package builds in the index", () => {
  const INTEGRITY = `sha512-${"A".repeat(86)}==`;
  const OTHER_INTEGRITY = `sha512-${"B".repeat(86)}==`;
  const HARNESS = "7685c86a9fee80d0466926bc63807b292e991dc3";
  const OTHER_HARNESS = "1".repeat(40);
  const VERSION = "0.26.0";
  const PKG_MANIFEST = {
    suite: "martian",
    split: "test",
    splitHash: "ab".repeat(32),
    release: VERSION,
    package: { spec: `npm:${VERSION}`, name: "openqodex", version: VERSION, sha256: "c".repeat(64), integrity: INTEGRITY, bytes: 1234, registryIntegrity: INTEGRITY },
    build: { package: `npm:${VERSION}`, commit: null, short: `v${VERSION}`, dirty: null, cliVersion: VERSION, bundleHash: "b".repeat(64), harness: HARNESS, harnessDirty: false },
  };

  const packageEntry = (extra = {}) => scoredRun({ ...PKG_MANIFEST, ...extra });

  it("accepts a valid npm package release entry with no local commit or dirty keys", () => {
    const entry = packageEntry();
    expect(isPackageBuild(entry.build)).toBe(true);
    expect(entry.build).toEqual({
      package: `npm openqodex@${VERSION}`,
      integrity: INTEGRITY,
      harness: HARNESS,
      harnessDirty: false,
      short: `v${VERSION}`,
      cliVersion: VERSION,
      bundleHash: "b".repeat(64),
    });
    expect("commit" in entry.build).toBe(false);
    expect("dirty" in entry.build).toBe(false);
    expect(entryProblems(entry)).toEqual([]);
    // A local entry keeps the exact five keys and is not classified as a package build.
    const local = scoredRun();
    expect(isPackageBuild(local.build)).toBe(false);
    expect(Object.keys(local.build)).toEqual(["commit", "short", "cliVersion", "dirty", "bundleHash"]);
    expect(entryProblems(local)).toEqual([]);
  });

  it("refuses malformed package entries and mixed local/package shapes, each with a named line", () => {
    const valid = packageEntry();
    const local = scoredRun();
    const bad = [
      ["missing integrity", { ...valid, build: { ...valid.build, integrity: null } }, /sha512 integrity/],
      ["short integrity", { ...valid, build: { ...valid.build, integrity: "sha512-short" } }, /sha512 integrity/],
      ["missing harness", { ...valid, build: { ...valid.build, harness: null } }, /harness/],
      ["short harness", { ...valid, build: { ...valid.build, harness: HARNESS.slice(0, 7) } }, /harness/],
      ["missing harnessDirty", { ...valid, build: { ...valid.build, harnessDirty: null } }, /harnessDirty/],
      ["file: spec", { ...valid, build: { ...valid.build, package: "file:openqodex-0.26.0.tgz" } }, /published npm package/],
      ["wrong short", { ...valid, build: { ...valid.build, short: "0.26.0" } }, /short/],
      ["wrong cliVersion", { ...valid, build: { ...valid.build, cliVersion: "0.25.0" } }, /cliVersion/],
      ["wrong release", { ...valid, release: "0.25.0" }, /release/],
      ["dev split", { ...valid, split: "dev", perCase: local.perCase, perBug: local.perBug }, /held-out|test split/],
      ["package build with commit", { ...valid, build: { ...valid.build, commit: HARNESS } }, /mix/],
      ["package build with dirty", { ...valid, build: { ...valid.build, dirty: false } }, /mix/],
      ["local build with integrity", { ...local, build: { ...local.build, integrity: INTEGRITY } }, /mix/],
      ["local build with harness", { ...local, build: { ...local.build, harness: HARNESS } }, /mix/],
      ["local build with harnessDirty", { ...local, build: { ...local.build, harnessDirty: false } }, /mix/],
    ];
    for (const [why, entry, pattern] of bad) {
      const problems = entryProblems(entry);
      expect(problems.length, `${why} passed entryProblems`).toBeGreaterThan(0);
      expect(problems.join("\n"), `${why} did not name its problem`).toMatch(pattern);
    }
    // A manifest with an npm package record and a non-null build commit is refused as mixed.
    const mixedManifest = scoredRun({
      package: PKG_MANIFEST.package,
      build: { commit: "a".repeat(40), short: "aaaaaaa", dirty: false, cliVersion: VERSION, bundleHash: "b".repeat(64) },
    });
    expect(entryProblems(mixedManifest).join("\n")).toMatch(/mix/);
  });

  it("validates package pointers, detects post-accept edits via scoreHash, and refuses a package pointer with a commit", () => {
    const entry = { ...packageEntry(), scannersComplete: true, accepted: true, acceptedAt: "2026-11-29T00:00:00.000Z", acceptedBy: "Sid" };
    expect(entryProblems(entry)).toEqual([]);
    const rec = acceptedRecord(entry);
    expect(rec).toEqual({
      runId: entry.runId,
      package: `npm openqodex@${VERSION}`,
      integrity: INTEGRITY,
      harness: HARNESS,
      scoreHash: scoreHash(entry),
      acceptedAt: entry.acceptedAt,
      acceptedBy: entry.acceptedBy,
    });
    expect("commit" in rec).toBe(false);
    const key = groupKeys(entry)[0].key;
    const pointer = { version: 1, ...rec, groups: { [key]: rec } };
    expect(acceptedProblems(pointer, new Map([[entry.runId, entry]]))).toEqual([]);

    // Editing integrity, harness, harnessDirty, package, short, cliVersion or release breaks scoreHash.
    const edits = [
      ["integrity", { ...entry, build: { ...entry.build, integrity: OTHER_INTEGRITY } }],
      ["harness", { ...entry, build: { ...entry.build, harness: OTHER_HARNESS } }],
      ["harnessDirty", { ...entry, build: { ...entry.build, harnessDirty: true } }],
      ["package", { ...entry, build: { ...entry.build, package: "npm openqodex@0.99.0" } }],
      ["short", { ...entry, build: { ...entry.build, short: "v0.99.0" } }],
      ["cliVersion", { ...entry, build: { ...entry.build, cliVersion: "0.99.0" } }],
      ["release", { ...entry, release: "0.99.0" }],
    ];
    for (const [field, edited] of edits) {
      expect(scoreHash(edited), `editing ${field} did not change scoreHash`).not.toBe(scoreHash(entry));
      expect(acceptedProblems(pointer, new Map([[entry.runId, edited]])).join("\n"), `acceptedProblems missed edited ${field}`).toMatch(/changed since it was accepted/);
    }

    // A package pointer carrying a commit is refused.
    const withCommit = { ...rec, commit: HARNESS };
    const badPointer = { version: 1, ...withCommit, groups: { [key]: withCommit } };
    expect(acceptedProblems(badPointer, new Map([[entry.runId, entry]])).join("\n")).toMatch(/commit/);

    // A local pointer pointing to a package entry is refused.
    const localRec = { runId: entry.runId, commit: HARNESS, scoreHash: scoreHash(entry), acceptedAt: entry.acceptedAt, acceptedBy: entry.acceptedBy };
    const localPointer = { version: 1, ...localRec, groups: { [key]: localRec } };
    expect(acceptedProblems(localPointer, new Map([[entry.runId, entry]])).join("\n")).toMatch(/package pointer/);
  });

  it("resolves package harness from manifest or heldout-access log, refusing malformed manifests and log conflicts", () => {
    const dir = tempDir("oq-index-harness-");
    const log = join(dir, "heldout-access.jsonl");
    const manifestNoHarness = {
      ...PKG_MANIFEST,
      build: { package: `npm:${VERSION}`, commit: null, short: `v${VERSION}`, dirty: null, cliVersion: VERSION, bundleHash: "b".repeat(64) },
    };
    const releaseLine = (extra = {}) => JSON.stringify({
      at: "2026-11-28T06:33:51.119Z",
      suite: "martian",
      caseCount: 49,
      purpose: "release-run",
      runPurpose: "score",
      runId: RUN_ID,
      release: VERSION,
      by: "Sid",
      build: `npm openqodex@${VERSION}`,
      integrity: INTEGRITY,
      harness: HARNESS,
      ...extra,
    });
    const convertLine = JSON.stringify({ at: "2026-11-28T15:07:09.455Z", suite: "martian", caseCount: 50, purpose: "release-run", runId: RUN_ID, release: VERSION, by: "Sid" });

    // No log file gives null.
    expect(resolvePackageHarness({ runId: RUN_ID, manifest: manifestNoHarness, accessLog: log })).toEqual({ harness: null, harnessDirty: null });

    // Matching release-run line plus converter line without harness gives the clean harness.
    write(log, `${releaseLine()}\n${convertLine}\n`);
    expect(resolvePackageHarness({ runId: RUN_ID, manifest: manifestNoHarness, accessLog: log })).toEqual({ harness: HARNESS, harnessDirty: false });

    // Resumed run with two identical release-run lines agrees.
    write(log, `${releaseLine()}\n${releaseLine({ at: "2026-11-28T09:00:00.000Z" })}\n${convertLine}\n`);
    expect(resolvePackageHarness({ runId: RUN_ID, manifest: manifestNoHarness, accessLog: log })).toEqual({ harness: HARNESS, harnessDirty: false });

    // Line with another integrity does not match, giving null.
    write(log, `${releaseLine({ integrity: OTHER_INTEGRITY })}\n`);
    expect(resolvePackageHarness({ runId: RUN_ID, manifest: manifestNoHarness, accessLog: log })).toEqual({ harness: null, harnessDirty: null });

    // Conflicting harness lines refuse.
    write(log, `${releaseLine()}\n${releaseLine({ harness: OTHER_HARNESS })}\n`);
    expect(() => resolvePackageHarness({ runId: RUN_ID, manifest: manifestNoHarness, accessLog: log })).toThrow(/refused:.*harness/);

    // A matching release-run line paired with a second line for the same run with a different integrity refuses.
    write(log, `${releaseLine()}\n${releaseLine({ integrity: OTHER_INTEGRITY })}\n`);
    expect(() => resolvePackageHarness({ runId: RUN_ID, manifest: manifestNoHarness, accessLog: log })).toThrow(/conflicting release-run harness lines/);

    // Manifest harness present: clean agrees with matching log; dirty stays dirty (never falls through to log).
    write(log, `${releaseLine()}\n`);
    expect(resolvePackageHarness({ runId: RUN_ID, manifest: PKG_MANIFEST, accessLog: log })).toEqual({ harness: HARNESS, harnessDirty: false });
    const dirtyManifest = { ...PKG_MANIFEST, build: { ...PKG_MANIFEST.build, harnessDirty: true } };
    expect(resolvePackageHarness({ runId: RUN_ID, manifest: dirtyManifest, accessLog: log })).toEqual({ harness: HARNESS, harnessDirty: true });

    // Malformed manifest harness is refused, never falling through to the log.
    const badManifest = { ...PKG_MANIFEST, build: { ...PKG_MANIFEST.build, harness: "short" } };
    expect(() => resolvePackageHarness({ runId: RUN_ID, manifest: badManifest, accessLog: log })).toThrow(/refused:.*harness/);

    // Disagreement between manifest harness and log refuses.
    const otherManifest = { ...PKG_MANIFEST, build: { ...PKG_MANIFEST.build, harness: OTHER_HARNESS } };
    expect(() => resolvePackageHarness({ runId: RUN_ID, manifest: otherManifest, accessLog: log })).toThrow(/refused:.*harness/);

    // Manifest harness set while the log holds only a non-matching release-run harness line for the same run refuses.
    write(log, `${releaseLine({ integrity: OTHER_INTEGRITY })}\n`);
    expect(() => resolvePackageHarness({ runId: RUN_ID, manifest: PKG_MANIFEST, accessLog: log })).toThrow(/manifest disagrees with its release-run harness line/);
  });
});
