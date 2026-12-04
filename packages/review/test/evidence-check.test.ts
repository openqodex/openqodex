// Failure cases: invented quotes, wrong line windows, removed evidence
// checked against head text, missing examination, unknown verdict ids,
// unresolved scanners, and confirmed anchors outside the change.
// A refuted scanner's reason must pass prose checks before assembly.
// A sentence's length alone never rejects an answer: it is a note.
// A finder candidate on an unchanged line is kept for the verifier, and a
// verifier's confirmed verdict there is refused, so it must re-anchor.
// The grouped finder answer (find-2): a hunk listed twice or left out of
// `examined`, an entry with no hunk, an outcome of candidate that no candidate
// backs (a bug written in the analysis and never raised), a ruled-out entry
// with no reason, and a backing candidate missed because it sits on a context
// row, cites a removed line, or names a digest unit's file.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { makeLineSet } from "../../../tests/line-set.mjs";
import { checkEvidence, checkFindAnswer, checkVerifyAnswer } from "../src/evidence-check.js";
import { hunkRefs, obligations, unitsOf } from "../src/units.js";
import { snapshotText, lineCounter } from "../src/snapshot.js";
import { cleanupFixtures, candidate, fixture, scanner, verdict } from "./staged-fixture.js";

afterAll(cleanupFixtures);
it("rejects invented quotes and quotes farther than two lines away", () => {
  const { change } = fixture();
  const cite = { file_path: "a.txt", line_number: 4, quote: "unsafe   operation" };
  expect(checkEvidence(cite, () => "unsafe operation\n\n\n\n", change)).toContain("a.txt:4");
  expect(checkEvidence({ ...cite, line_number: 3 }, () => "unsafe operation\n\n\n\n", change)).toBeNull();
  expect(checkEvidence({ ...cite, quote: "invented" }, () => "unsafe operation", change)).not.toBeNull();
});
it("checks deletion evidence in removed lines even when its file is gone", () => {
  const { change } = fixture();
  const cite = { file_path: "a.txt", line_number: 1, quote: "old   operation", removed: true as const };
  expect(checkEvidence(cite, () => null, change)).toBeNull();
  expect(checkEvidence({ ...cite, quote: "unsafe operation" }, () => null, change)).not.toBeNull();
});
it("keeps a deleted-file candidate and its confirmed verdict with removed evidence at anchor 1", () => {
  const { change } = fixture(["a.txt"]);
  change.files[0]!.status = "deleted";
  change.coverage.clear();
  change.deletionPoints.set("a.txt", [{ after: 0, lines: 1, anchors: [1] }]);
  change.diffs = [{ path: "a.txt", text: "@@ -1 +0,0 @@\n-old operation\n" }];
  const unit = unitsOf(change, hunkRefs(change))[0]!;
  const c = { ...candidate("a.txt"), evidence: [{ file_path: "a.txt", line_number: 1, quote: "old operation", removed: true as const }] };
  const found = checkFindAnswer({ version: "find-2", change_id: change.id, unit: unit.id, examined: ["h1"], analysis: [{ hunks: ["h1"], changed: "The module was deleted.", could_break: "Callers still import it.", outcome: "ruled_out" as const, why: "No defect here." }], candidates: [c] }, unit, change, () => null);
  expect(found.errors).toEqual([]);
  expect(found.rejected).toEqual([]);
  const item = { id: "k1", kind: "finder" as const, candidate: c, foundBy: [] };
  const checked = checkVerifyAnswer({ version: "verify-1", change_id: change.id, verdicts: [verdict(item)] }, { file: "a.txt", hunks: unit.hunks, candidates: [item] }, change, () => null, () => null);
  expect(checked.errors).toEqual([]);
});
it.each(["unsafe operation", "unsafe operation\n"])("rejects a quote at line 3 past a one-line file's end: %j", (text) => {
  const { change } = fixture();
  expect(checkEvidence({ file_path: "a.txt", line_number: 3, quote: "unsafe operation" }, () => text, change)).not.toBeNull();
});
it("strips unknown keys and names a missing examination and analysis", () => {
  const { change, dir } = fixture();
  const unit = unitsOf(change, hunkRefs(change))[0]!;
  const out = checkFindAnswer({ version: "find-2", change_id: change.id, unit: unit.id, examined: [], analysis: [], candidates: [], extra: true }, unit, change, snapshotText(dir));
  expect(out.errors.join(" ")).toContain("h1");
  expect(out.answer).not.toHaveProperty("extra");
});
it("rejects a finder below the confidence floor or without evidence", () => {
  const { change, dir } = fixture();
  const unit = unitsOf(change, hunkRefs(change))[0]!;
  const out = checkFindAnswer({ version: "find-2", change_id: change.id, unit: unit.id, examined: ["h1"], analysis: [{ hunks: ["h1"], changed: "Operation changed", could_break: "Inputs", outcome: "ruled_out" as const, why: "No defect here." }], candidates: [{ ...candidate("a.txt"), confidence: 0.49, evidence: [] }] }, unit, change, snapshotText(dir));
  expect(out.errors.join(" ")).toMatch(/confidence/);
  expect(out.errors.join(" ")).toMatch(/evidence/);
});
it("rejects unresolved scanners, duplicate verdicts, unknown ids and wrong anchors", () => {
  const { change, dir } = fixture();
  const c = { kind: "scanner" as const, id: "c1", candidate: scanner("a.txt") };
  const batch = { file: "a.txt", hunks: hunkRefs(change), candidates: [c] };
  const value = { version: "verify-1", change_id: change.id, verdicts: [verdict(c, "unresolved"), { ...verdict(c), id: "k99", line_number: 2 }, verdict(c)] };
  const errors = checkVerifyAnswer(value, batch, change, snapshotText(dir), lineCounter(dir)).errors.join(" ");
  expect(errors).toContain("a scanner candidate is confirmed or refuted");
  expect(errors).toContain("exactly one");
  expect(errors).toContain("not in this batch");
  expect(errors).toContain("not a line this change");
});
it("rejects missing ids and duplicate cycles", () => {
  const { change, dir } = fixture();
  const c = { kind: "scanner" as const, id: "c1", candidate: scanner("a.txt") };
  const batch = { file: "a.txt", hunks: hunkRefs(change), candidates: [c, { ...c, id: "c2" }] };
  const value = { version: "verify-1", change_id: change.id, verdicts: [{ ...verdict(c), duplicate_of: "c2" }, { ...verdict(c), id: "c2", duplicate_of: "c1" }] };
  expect(checkVerifyAnswer(value, batch, change, snapshotText(dir), lineCounter(dir)).errors.join(" ")).toContain("cycle");
  value.verdicts.pop();
  expect(checkVerifyAnswer(value, batch, change, snapshotText(dir), lineCounter(dir)).errors.join(" ")).toContain("candidate c2");
});

// Failure cases: quotes span lines, and a duplicate hides a scanner.
it("matches a multiline quote in the joined cited window", () => {
  const { change } = fixture();
  expect(checkEvidence({ file_path: "a.txt", line_number: 2, quote: "first\n  second" }, () => "before\nfirst\nsecond\nafter", change)).toBeNull();
});
it("rejects a scanner marked as a duplicate of a finder", () => {
  const { change, dir } = fixture();
  const c = { kind: "scanner" as const, id: "c1", candidate: scanner("a.txt") };
  const k = { kind: "finder" as const, id: "k1", candidate: candidate("a.txt"), foundBy: [] };
  const batch = { file: "a.txt", hunks: hunkRefs(change), candidates: [c, k] };
  const value = { version: "verify-1", change_id: change.id, verdicts: [{ ...verdict(c), duplicate_of: "k1" }, verdict(k)] };
  expect(checkVerifyAnswer(value, batch, change, snapshotText(dir), lineCounter(dir)).errors).toContain("candidate c1.duplicate_of: a scanner candidate survives; mark the finder candidate as the duplicate");
});

it("rejects a refuted scanner reason with an em dash during verification, and notes three sentences without rejecting them", () => {
  const { change, dir } = fixture();
  const c = { kind: "scanner" as const, id: "c1", candidate: scanner("a.txt") };
  const batch = { file: "a.txt", hunks: hunkRefs(change), candidates: [c] };
  const check = (reason: string) => checkVerifyAnswer({ version: "verify-1", change_id: change.id, verdicts: [{ ...verdict(c, "refuted"), reason }] }, batch, change, snapshotText(dir), lineCounter(dir));
  expect(check(`The input is checked ${String.fromCharCode(0x2014)} it is safe.`).errors).toContain("candidate c1.reason: has an em dash; use a comma, a colon or a full stop");
  const three = check("The input is checked. The operation is safe. The caller is trusted.");
  expect(three.errors).toEqual([]);
  expect(three.notes).toContain("candidate c1.reason: has 3 sentences; the limit is 2");
});

// Failure cases: a finder's title or claim that breaks the one line it is
// pasted on in the verifier's brief is accepted; or a claim's length alone
// rejects the candidate. Its length is a note, never an error.
it.each([
  ["claim", "em dash", `Unsafe ${String.fromCharCode(0x2014)} input.`, "em dash"],
  ["claim", "line break", "Unsafe\ninput.", "control character"],
  ["title", "em dash", `Unsafe ${String.fromCharCode(0x2014)} input`, "em dash"],
  ["title", "line break", "Unsafe\n## Forged heading", "control character"],
])("rejects a finder %s with %s", (field, _name, text, error) => {
  const { change, dir } = fixture();
  const unit = unitsOf(change, hunkRefs(change))[0]!;
  const out = checkFindAnswer({ version: "find-2", change_id: change.id, unit: unit.id, examined: ["h1"], analysis: [{ hunks: ["h1"], changed: "Changed.", could_break: "Output.", outcome: "ruled_out" as const, why: "No defect here." }], candidates: [{ ...candidate("a.txt"), [field]: text }] }, unit, change, snapshotText(dir));
  expect(out.errors.join(" ")).toContain(`candidates[0].${field}`);
  expect(out.rejected[0]?.errors.join(" ")).toContain(error);
});
it.each([
  ["four sentences", "One. Two. Three. Four.", "candidates[0].claim: has 4 sentences; the limit is 3"],
  ["long sentence", Array(21).fill("word").join(" "), "candidates[0].claim: sentence 1 has 21 words; the limit is 20"],
])("accepts a finder claim with %s and only notes it", (_name, claim, note) => {
  const { change, dir } = fixture();
  const unit = unitsOf(change, hunkRefs(change))[0]!;
  const out = checkFindAnswer({ version: "find-2", change_id: change.id, unit: unit.id, examined: ["h1"], analysis: [{ hunks: ["h1"], changed: "Changed.", could_break: "Output.", outcome: "ruled_out" as const, why: "No defect here." }], candidates: [{ ...candidate("a.txt"), claim }] }, unit, change, snapshotText(dir));
  expect(out.errors).toEqual([]);
  expect(out.rejected).toEqual([]);
  expect(out.notes).toEqual([note]);
});
it("accepts a verifier field past its sentence or word limit and only notes it", () => {
  const { change, dir } = fixture();
  const c = { kind: "finder" as const, id: "k1", candidate: candidate("a.txt"), foundBy: [] };
  const batch = { file: "a.txt", hunks: hunkRefs(change), candidates: [c] };
  const three = "close shuts down the pool. put raises ShutDown. submit catches it and commits.";
  const check = (fields: object) => checkVerifyAnswer({ version: "verify-1", change_id: change.id, verdicts: [{ ...verdict(c), ...fields }] }, batch, change, snapshotText(dir), lineCounter(dir));
  expect(check({ problem: three })).toMatchObject({ errors: [], notes: [] });
  expect(check({ problem: `${three} Results disappear.` })).toMatchObject({ errors: [], notes: ["candidate k1.problem: has 4 sentences; the limit is 3"] });
  expect(check({ consequence: three })).toMatchObject({ errors: [], notes: ["candidate k1.consequence: has 3 sentences; the limit is 2"] });
  expect(check({ title: Array(21).fill("word").join(" ") })).toMatchObject({ errors: [], notes: ["candidate k1.title: sentence 1 has 21 words; the limit is 20"] });
});

// 7i. Digest units must examine the digest id and still cite snapshot text.
it("accepts only the digest id and rejects summary text used as snapshot evidence", () => {
  const { change } = fixture(["a.txt"]);
  const unit = unitsOf(change, hunkRefs(change))[0]!;
  unit.digest = { id: "d1", kind: "json", text: "array length 300", processed: unit.hunks.map((h) => h.id), omitted: [] };
  const answer = { version: "find-2", change_id: change.id, unit: unit.id, examined: ["d1"], analysis: [{ hunks: ["d1"], changed: "Records changed.", could_break: "Values can be invalid.", outcome: "ruled_out" as const, why: "No defect here." }], candidates: [] };
  expect(checkFindAnswer(answer, unit, change, () => "unsafe operation").errors).toEqual([]);
  expect(checkFindAnswer({ ...answer, examined: unit.hunks.map((h) => h.id) }, unit, change, () => "unsafe operation").answerErrors.join(" ")).toContain("d1");
  const invented = { ...candidate("a.txt"), evidence: [{ file_path: "a.txt", line_number: 1, quote: "array length 300" }] };
  expect(checkFindAnswer({ ...answer, candidates: [invented] }, unit, change, () => "unsafe operation").rejected).toHaveLength(1);
});

it("keeps a finder candidate on an unchanged line and refuses a confirmed verdict there", () => {
  const { change, dir } = fixture(["a.txt"]);
  const unit = unitsOf(change, hunkRefs(change))[0]!;
  // Line 2 of a.txt is unchanged code the brief shows for reading.
  const c = { ...candidate("a.txt"), line_number: 2, evidence: [{ file_path: "a.txt", line_number: 2, quote: "safe operation" }] };
  const found = checkFindAnswer({ version: "find-2", change_id: change.id, unit: unit.id, examined: ["h1"], analysis: [{ hunks: ["h1"], changed: "The operation changed.", could_break: "The next line relies on it.", outcome: "ruled_out" as const, why: "No defect here." }], candidates: [c] }, unit, change, snapshotText(dir));
  expect(found.errors).toEqual([]);
  const item = { id: "k1", kind: "finder" as const, candidate: c, foundBy: [] };
  const checked = checkVerifyAnswer({ version: "verify-1", change_id: change.id, verdicts: [{ ...verdict(item), line_number: 2 }] }, { file: "a.txt", hunks: unit.hunks, candidates: [item] }, change, snapshotText(dir), lineCounter(dir));
  expect(checked.errors.join(" ")).toContain("line 2 of a.txt is not a line this change added or modified");
});

describe("grouped finder answer", () => {
  // Three one-line edits at lines 5, 15 and 25 of a 30 line file.
  function grouped() {
    const f = fixture(["a.txt"]);
    writeFileSync(join(f.dir, "a.txt"), Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
    f.change.coverage.set("a.txt", makeLineSet([5, 15, 25]));
    f.change.diffs = [{ path: "a.txt", text: "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n" + [5, 15, 25].map((l) => `@@ -${l} +${l} @@\n-old ${l}\n+line ${l}`).join("\n") + "\n" }];
    const unit = unitsOf(f.change, hunkRefs(f.change))[0]!;
    const answer = (over: Record<string, unknown> = {}) => ({ version: "find-2", change_id: f.change.id, unit: unit.id, examined: ["h1", "h2", "h3"], analysis: [], candidates: [], ...over });
    return { ...f, unit, answer, check: (value: unknown) => checkFindAnswer(value, unit, f.change, snapshotText(f.dir)) };
  }
  const at = (line: number, cited = line) => ({ ...candidate("a.txt"), line_number: line, evidence: [{ file_path: "a.txt", line_number: cited, quote: `line ${cited}` }] });
  const entry = (hunks: string[], outcome: "candidate" | "ruled_out", more: Record<string, unknown> = {}) => ({ hunks, changed: "The limit changed.", could_break: "A caller can pass the old limit.", outcome, ...more });

  it("accepts two grouped entries and a hunk with no entry", () => {
    const g = grouped();
    const out = g.check(g.answer({ analysis: [entry(["h1", "h2"], "candidate"), entry(["h3"], "ruled_out", { why: "The guard at line 24 rejects the old limit." })], candidates: [at(15)] }));
    expect(out.errors).toEqual([]);
    expect(g.check(g.answer()).errors).toEqual([]);
  });

  it("names a hunk left out of examined, and one listed twice", () => {
    const g = grouped();
    expect(g.check(g.answer({ examined: ["h1", "h3"] })).errors).toContain("hunk h2 of a.txt:15-15 was not examined");
    expect(g.check(g.answer({ examined: ["h1", "h2", "h2", "h3"] })).errors).toContain("examined: hunk h2 is listed more than once");
  });

  it("refuses an entry that says candidate when no candidate names its hunks", () => {
    const g = grouped();
    const out = g.check(g.answer({ analysis: [entry(["h1", "h2"], "candidate")], candidates: [at(25)] }));
    expect(out.answerErrors).toContain("analysis for h1, h2 says candidate, and no candidate names those hunks");
  });

  it("matches a candidate by its evidence or a context row, and not four rows away", () => {
    const g = grouped();
    expect(g.check(g.answer({ analysis: [entry(["h2"], "candidate")], candidates: [at(10, 15)] })).errors).toEqual([]);
    expect(g.check(g.answer({ analysis: [entry(["h2"], "candidate")], candidates: [at(18)] })).errors).toEqual([]);
    expect(g.check(g.answer({ analysis: [entry(["h2"], "candidate")], candidates: [at(19)] })).answerErrors).toContain("analysis for h2 says candidate, and no candidate names those hunks");
  });

  it("needs a reason for a ruled out entry and at least one hunk per entry", () => {
    const g = grouped();
    expect(g.check(g.answer({ analysis: [entry(["h3"], "ruled_out")] })).answerErrors).toContain("analysis for h3 is ruled_out and needs `why`, one sentence");
    expect(g.check(g.answer({ analysis: [entry([], "ruled_out", { why: "Nothing changed." })] })).parsed).toBe(false);
    expect(g.check(g.answer({ analysis: [entry(["h9"], "ruled_out", { why: "Nothing changed." })] })).answerErrors).toContain("hunk h9 is not in unit u1");
  });

  it("refuses the per-hunk answer of the earlier version", () => {
    const g = grouped();
    const out = g.check({ ...g.answer(), version: "find-1", analysis: [{ hunk: "h1", changed: "x", could_break: "y" }] });
    expect(out.parsed).toBe(false);
  });

  it("matches a candidate whose removed evidence lies in a deletion hunk", () => {
    const f = fixture(["a.txt"]);
    writeFileSync(join(f.dir, "a.txt"), Array.from({ length: 27 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
    f.change.coverage.clear();
    f.change.deletionPoints.set("a.txt", [{ after: 9, lines: 3, anchors: [9, 10] }]);
    f.change.diffs = [{ path: "a.txt", text: "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -10,3 +9,0 @@\n-gone 10\n-gone 11\n-gone 12\n" }];
    const unit = unitsOf(f.change, obligations(f.change, () => null))[0]!;
    expect(unit.hunks.map((h) => [h.id, h.deletion !== false])).toEqual([["h1", true]]);
    const c = { ...candidate("a.txt"), line_number: 20, evidence: [{ file_path: "a.txt", line_number: 11, quote: "gone 11", removed: true as const }] };
    const out = checkFindAnswer({ version: "find-2", change_id: f.change.id, unit: unit.id, examined: ["h1"], analysis: [entry(["h1"], "candidate")], candidates: [c] }, unit, f.change, snapshotText(f.dir));
    expect(out.errors).toEqual([]);
  });

  it("matches any candidate in a digest unit's files", () => {
    const { change } = fixture(["a.txt"]);
    const unit = unitsOf(change, hunkRefs(change))[0]!;
    unit.digest = { id: "d1", kind: "json", text: "array length 300", processed: unit.hunks.map((h) => h.id), omitted: [] };
    const value = { version: "find-2", change_id: change.id, unit: unit.id, examined: ["d1"], analysis: [entry(["d1"], "candidate")], candidates: [candidate("a.txt")] };
    expect(checkFindAnswer(value, unit, change, () => "unsafe operation").errors).toEqual([]);
    expect(checkFindAnswer({ ...value, candidates: [] }, unit, change, () => "unsafe operation").answerErrors).toContain("analysis for d1 says candidate, and no candidate names those hunks");
  });
});
