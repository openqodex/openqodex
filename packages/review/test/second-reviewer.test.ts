// These tests exercise the single-pass primary and second-reviewer merge.
// A second reviewer through reviewChange, on a real git clone, with the
// fixture model as the only stand-in for both reviewers: it runs after the
// primary on the same brief and tools, under the same budget, and its
// findings join the primary's with each finding naming who found it.
//
// Ways it could fail, written before the code:
//  1. A finding both reviewers raise is listed twice, keeps the lower
//     severity, or loses a reviewer's name; a finding only the second raised
//     is missing or credited to the primary.
//  2. One reviewer's dispositions replace the other's, or a candidate one
//     raised and the other dropped is not recorded as a disagreement in the
//     result and in the completion record.
//  3. The second reviewer starts before the primary's last call, its calls
//     are not asked of the budget as the second's, or the budget is shown
//     usage without the primary's calls and so under-counts the review.
//  4. A second reviewer that fails makes the review incomplete, or its
//     failure is named neither in the notes nor in the record.
//  5. A budget refusal during the second reviewer leaves the review
//     complete, or drops the primary's findings or usage.
//  6. A second reviewer that fails after an answer that passed its checks
//     still joins with that answer: its findings, dispositions or
//     disagreements change the primary's outcome.
//  7. The rendered report (JSON, markdown, SARIF) leaves out who found each
//     finding, the candidates the second reviewer dropped, or the notes.
//  8. A primary whose answer never passes, then a second reviewer that
//     completes: the candidates the second disposed of are still listed as
//     unchecked, beside its own drops.
// Added after the code review of cross-file evidence:
//  9. The second reviewer rates a shared finding higher, and the merged
//     finding loses the evidence in other files the staged primary kept.
// Added after the code review of pull request 350:
// 10. The second reviewer rates a shared finding higher, and the merged
//     finding loses the rule citation the primary's finding carried.
// Added for issue 315:
// 11. The two reviewers title one defect differently, on overlapping lines,
//     and it is listed twice, or the primary's possible issue stays beside
//     the second reviewer's counted finding; or findings on lines that do
//     not overlap merge; or a second finding with the exact key of one
//     primary finding joins an earlier primary finding that only overlaps;
//     or two second findings on one broad primary finding collapse into it,
//     losing a distinct bug; or a primary possible issue leaves for a second
//     finding that is the same finding as a primary one, which the primary
//     review already ruled on; or one broad second finding takes two
//     possible issues on lines apart from each other; or one second
//     finding takes two primary possible issues finalize merged into one
//     when it overlaps only one of them.
// Added when repeats of one mistake became one finding:
// 12. The second reviewer rates a shared finding higher, and the merged
//     finding loses the other places the primary's finding named.
// 13. What one reviewer reports at a place where the other's finding names a
//     repeat of its mistake is listed again; or two defects at that place
//     become one. Or the finding that stands loses a place, names its own or
//     one place twice, calls a line of another file its own, lists its own
//     file among the evidence in others, or no longer cites the scanner's
//     candidate. Or a reviewer that reports two of the places counts twice.
import { DEFAULT_CONFIG } from "@openqodex/core";
import type { ReportFinding } from "@openqodex/core";
import { afterAll, describe, expect, it } from "vitest";
import { reviewChange } from "../src/review-change.js";
import { mergeFindings, possibleAfterSecond } from "../src/second.js";
import type { AuthorizeRequest, ReviewChangeOptions } from "../src/reviewer.js";
import { fixtureModel } from "./fixture-model.js";
import type { Finding, FixtureOptions } from "./fixture-model.js";
import { changeRepo } from "./repos.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const SUBTRACTION: Finding = {
  severity: "major",
  category: "bug",
  confidence: 0.75,
  file_path: "src/math.ts",
  line_number: 2,
  title: "Subtraction in add",
  problem: "The add function subtracts its second argument.",
  consequence: "Every caller gets a wrong sum.",
  fix: "Return a plus b.",
  source: null,
  candidate: null,
};

async function run(second: FixtureOptions | null, refuseAt?: number, big = false, first: FixtureOptions = { findings: [SUBTRACTION] }) {
  const repo = changeRepo({ big });
  const primary = fixtureModel(first);
  const other = fixtureModel({ model: "second-model", ...second });
  const asked: AuthorizeRequest[] = [];
  const options: ReviewChangeOptions = {
    profile: "server",
    workDir: tempDir("oq-second-work-"),
    installRoot: tempDir("oq-second-install-"),
    tools: { web: false, shell: false },
    scanners: "preinstalled",
    ...(second ? { secondReviewer: other } : {}),
    budget: {
      deadlineMs: 120_000,
      authorize: async (call) => {
        asked.push(structuredClone(call));
        return asked.length !== refuseAt;
      },
    },
  };
  const result = await reviewChange({ clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head, config: { ...DEFAULT_CONFIG, stages: false } }, primary, options);
  return { result, primary, other, asked };
}

describe("a second reviewer through reviewChange", () => {
  it("1, 2, 3. merges a shared finding under both names, keeps both disposition sets and records the disagreement", async () => {
    // The second raises the subtraction as critical and raises the
    // candidate the primary dropped.
    const { result, primary, other, asked } = await run({ findings: [{ ...SUBTRACTION, severity: "critical" }], raise: true });
    expect(result.status).not.toBe("incomplete");
    expect(result.notes).toEqual([]);
    const shared = result.findings.filter((f) => f.title === "Subtraction in add");
    expect(shared).toHaveLength(1);
    expect(shared[0]).toMatchObject({ severity: "critical", foundBy: ["fixture-model", "second-model"] });
    const candidate = result.findings.filter((f) => f.candidate !== null);
    expect(candidate.length).toBeGreaterThan(0);
    for (const f of candidate) expect(f.foundBy).toEqual(["second-model"]);
    const ids = candidate.map((f) => f.candidate);
    expect(result.dispositions.map((d) => [d.by, d.candidate, d.outcome])).toEqual([
      ...ids.map((id) => ["primary", id, "dropped"]),
      ...ids.map((id) => ["second", id, "raised"]),
    ]);
    const disagreements = ids.map((id) => ({ candidate: id, raisedBy: "second-model", droppedBy: "fixture-model", reason: "The function is internal and never exposed." }));
    expect(result.disagreements).toMatchObject(disagreements);
    expect(result.completion?.disagreements).toMatchObject(disagreements);
    expect(result.completion?.second).toMatchObject({ contract: "openqodex-model-review-1", status: "complete", reviewer: { model: "second-model" } });
    // One after the other, under one budget that sees the whole review's usage.
    const firstOfSecond = asked.findIndex((a) => a.reviewer === "second");
    expect(asked.slice(0, firstOfSecond).every((a) => a.reviewer === "primary")).toBe(true);
    expect(asked.slice(firstOfSecond).map((a) => [a.reviewer, a.purpose, a.callId, a.model])).toEqual(other.requests.map((_, i) => ["second", "second", `second-${i + 1}`, "second-model"]));
    expect(asked[firstOfSecond]!.usageSoFar.invoked).toBe(primary.requests.length);
    expect(result.usage.calls.map((c) => c.reviewer)).toEqual([...primary.requests.map(() => "primary"), ...other.requests.map(() => "second")]);
  });

  it("4. a second reviewer that fails leaves the review complete and names the failure in the notes and the record", async () => {
    const { result, other } = await run({ throwOn: 1 });
    expect(other.requests).toHaveLength(1);
    expect(result.status).toBe("complete");
    expect(result.notes).toEqual(["the second reviewer (second-model) did not complete: the model call failed: connection reset by the provider"]);
    expect(result.completion?.status).toBe("complete");
    expect(result.completion?.notes).toEqual(result.notes);
    expect(result.completion?.second?.missing).toContain("the model call failed: connection reset by the provider");
    expect(result.findings.map((f) => [f.title, f.foundBy])).toEqual([["Subtraction in add", ["fixture-model"]]]);
  });

  it("5. a budget refusal during the second reviewer ends the review incomplete, with the primary's findings and usage kept", async () => {
    // The primary answers in one call; the budget refuses the second's first.
    const { result, primary, other } = await run({ raise: true }, 2);
    expect(primary.requests).toHaveLength(1);
    expect(other.requests).toEqual([]);
    expect(result.status).toBe("incomplete");
    expect(result.reason).toContain("the second reviewer: budget refused before second call 1");
    expect(result.findings.map((f) => [f.title, f.foundBy])).toEqual([["Subtraction in add", ["fixture-model"]]]);
    expect(result.usage.calls.map((c) => [c.callId, c.outcome])).toEqual([
      ["primary-1", "ok"],
      ["second-1", "refused"],
    ]);
  });

  it("6. a second reviewer that fails after a checked answer changes nothing in the primary's outcome", async () => {
    // Its first answer passes every check with a critical finding but leaves
    // b/second.txt unread; the correction call that would carry it fails.
    const { result, other } = await run({ findings: [{ ...SUBTRACTION, severity: "critical" }], throwOn: 2 }, undefined, true);
    expect(other.requests).toHaveLength(2);
    expect(result.status).toBe("complete");
    expect(result.findings.map((f) => [f.title, f.severity, f.foundBy])).toEqual([["Subtraction in add", "major", ["fixture-model"]]]);
    expect(result.dispositions.every((d) => d.by === "primary")).toBe(true);
    expect(result.disagreements).toEqual([]);
    expect(result.notes).toEqual(["the second reviewer (second-model) did not complete: the model call failed: connection reset by the provider"]);
  });

  it("7. every rendering carries who found each finding, the second reviewer's drops and the notes", async () => {
    // Both raise the subtraction; both drop the SQL candidate.
    const joined = await run({ findings: [{ ...SUBTRACTION, severity: "critical" }] });
    const json = JSON.parse(joined.result.render.json()) as { findings: { title: string; found_by: string[] }[]; dropped: unknown[]; second_dropped: { candidate: { id: string }; reason: string }[] };
    expect(json.findings.map((f) => [f.title, f.found_by])).toEqual([["Subtraction in add", ["fixture-model", "second-model"]]]);
    expect(json.second_dropped.length).toBe(json.dropped.length);
    expect(json.second_dropped.length).toBeGreaterThan(0);
    const markdown = joined.result.render.markdown();
    expect(markdown).toContain("**Found by:** fixture-model, second-model");
    expect(markdown).toContain(`<details><summary>Dropped by the second reviewer (${json.second_dropped.length})</summary>`);
    const sarif = JSON.parse(joined.result.render.sarif()) as { runs: { results: { properties: { found_by?: string[] } }[] }[] };
    expect(sarif.runs[0]!.results.map((r) => r.properties.found_by)).toContainEqual(["fixture-model", "second-model"]);
    // A second reviewer that failed: its note in every rendering.
    const failed = await run({ throwOn: 1 });
    const note = "the second reviewer (second-model) did not complete: the model call failed: connection reset by the provider";
    expect(JSON.parse(failed.result.render.json()).notes).toEqual([note]);
    expect(failed.result.render.markdown()).toContain("- **Note:** ");
    // Markdown escapes the brackets around the model's name.
    expect(failed.result.render.markdown()).toContain("did not complete: the model call failed: connection reset by the provider");
    expect(JSON.parse(failed.result.render.sarif()).runs[0].properties.completion.notes).toEqual([note]);
  });

  it("8. a second reviewer that completes after a primary that never passed leaves no candidate it disposed of unchecked", async () => {
    // The primary's first answer and both correction answers are not JSON;
    // the second drops every candidate.
    const { result } = await run({}, undefined, false, { answers: { 1: "not json", 2: "not json", 3: "not json" } });
    expect(result.status).toBe("incomplete");
    expect(result.completion?.second?.status).toBe("complete");
    const json = JSON.parse(result.render.json()) as { not_reviewed: unknown[]; second_dropped: unknown[] };
    expect(json.second_dropped.length).toBeGreaterThan(0);
    expect(json.not_reviewed).toEqual([]);
    expect(result.render.markdown()).not.toContain("Unchecked scanner candidates");
  });
});

// Failure case: second-reviewer possible items join the primary result.
it("returns primary possible items with full text and does not merge second-reviewer possible items", async () => {
  const { result } = await run({ findings: [{ ...SUBTRACTION, confidence: 0.55, title: "Second possible" }] }, undefined, false, { findings: [{ ...SUBTRACTION, confidence: 0.55 }] });
  expect(result.findings).toEqual([]);
  expect(result.possible).toEqual([expect.objectContaining({ title: "Subtraction in add", confidence: 0.55, problem: SUBTRACTION.problem, foundBy: ["fixture-model"] })]);
  expect(JSON.parse(result.render.json()).possible.map((f: { title: string }) => f.title)).toEqual(["Subtraction in add"]);
});

// A counted second-reviewer finding must own the primary possible item's key.
it("drops a primary possible item when the second reviewer counts the same defect", async () => {
  const { result } = await run({ findings: [{ ...SUBTRACTION, confidence: 0.8 }] }, undefined, false, { findings: [{ ...SUBTRACTION, confidence: 0.6 }] });
  expect(result.findings).toEqual([expect.objectContaining({ title: SUBTRACTION.title, confidence: 0.8 })]);
  expect(result.possible).toEqual([]);
  const report = JSON.parse(result.render.json());
  expect(report.findings).toHaveLength(1);
  expect(report.possible).toEqual([]);
});

// Saved possible items and library results must name the same primary reviewer.
it.each([false, true])("keeps possible attribution equal in the report and result, second reviewer: %s", async (second) => {
  const { result } = await run(second ? { findings: [] } : null, undefined, false, { findings: [{ ...SUBTRACTION, confidence: 0.6 }] });
  expect(result.status).not.toBe("incomplete");
  const report = JSON.parse(result.render.json());
  expect(report.possible).toHaveLength(1);
  expect(report.possible[0].found_by).toEqual(["fixture-model"]);
  expect(result.possible).toHaveLength(1);
  expect(result.possible[0]!.foundBy).toEqual(report.possible[0].found_by);
});

it("9. keeps the primary's evidence in other files when the second reviewer rates the finding higher", () => {
  const finding = { origin: "agent" as const, severity: "minor" as const, category: "bug" as const, confidence: 0.9, file_path: "src/math.ts", line_number: 2, line_end: 2, title: SUBTRACTION.title, description: "d", suggested_change: null, source: null, candidate: null, notes: [] };
  const evidence = [{ file_path: "src/caller.ts", line_number: 5 }];
  const merged = mergeFindings({ name: "primary", findings: [{ ...finding, evidence }] }, { name: "second", findings: [{ ...finding, severity: "major" }] });
  expect(merged.findings).toEqual([expect.objectContaining({ severity: "major", evidence })]);
  expect(merged.foundBy).toEqual([["primary", "second"]]);
});

it("10. keeps the primary's rule citation when the second reviewer rates the finding higher", () => {
  const finding = { origin: "agent" as const, severity: "minor" as const, category: "bug" as const, confidence: 0.9, file_path: "src/math.ts", line_number: 2, line_end: 2, title: SUBTRACTION.title, description: "d", suggested_change: null, source: null, candidate: null, notes: [] };
  const rule = { file: "AGENTS.md", heading: "Math", quote: "Every subtraction checks for underflow", source: "b".repeat(40) };
  const merged = mergeFindings({ name: "primary", findings: [{ ...finding, rule }] }, { name: "second", findings: [{ ...finding, severity: "major" }] });
  expect(merged.findings).toEqual([expect.objectContaining({ severity: "major", rule })]);
  expect(merged.foundBy).toEqual([["primary", "second"]]);
});

it("12. keeps the other places the primary's finding named when the second reviewer rates the finding higher", () => {
  const finding = { origin: "agent" as const, severity: "minor" as const, category: "bug" as const, confidence: 0.9, file_path: "src/math.ts", line_number: 2, line_end: 2, title: SUBTRACTION.title, description: "d", suggested_change: null, source: null, candidate: null, notes: [] };
  const merged = mergeFindings({ name: "primary", findings: [{ ...finding, notes: ["Also at line 9", "Also at src/caller.ts:5"] }] }, { name: "second", findings: [{ ...finding, severity: "major" }] });
  expect(merged.findings).toEqual([{ ...finding, severity: "major", notes: ["Also at line 9", "Also at src/caller.ts:5"] }]);
});

it("13. does not list the line where a finding stands as a repeat of it", () => {
  const finding = { origin: "agent" as const, severity: "minor" as const, category: "bug" as const, confidence: 0.9, file_path: "src/math.ts", line_number: 2, line_end: 9, title: SUBTRACTION.title, description: "d", suggested_change: null, source: "semgrep", candidate: "C1", notes: [] };
  const merged = mergeFindings({ name: "primary", findings: [finding] }, { name: "second", findings: [{ ...finding, notes: ["Also at lines 2, 8", "Also at src/caller.ts:2"] }] });
  expect(merged.findings).toEqual([{ ...finding, notes: ["Also at line 8", "Also at src/caller.ts:2"] }]);
});

it("11. merges one defect the two reviewers title differently on overlapping lines, and keeps lines apart that do not overlap", () => {
  const finding = { origin: "agent" as const, severity: "minor" as const, category: "bug" as const, confidence: 0.9, file_path: "src/math.ts", line_number: 2, line_end: 3, title: SUBTRACTION.title, description: "d", suggested_change: null, source: null, candidate: null, notes: [] };
  const merged = mergeFindings({ name: "primary", findings: [finding] }, { name: "second", findings: [{ ...finding, line_number: 3, title: "add returns a minus b", severity: "major" }, { ...finding, line_number: 5, line_end: 5, title: "Unused import" }] });
  expect(merged.findings.map((f) => [f.title, f.severity])).toEqual([["add returns a minus b", "major"], ["Unused import", "minor"]]);
  expect(merged.foundBy).toEqual([["primary", "second"], ["second"]]);
});

it("11. drops a primary possible item when the second reviewer counts the same defect under another title", async () => {
  const { result } = await run({ findings: [{ ...SUBTRACTION, confidence: 0.8, title: "add returns a minus b" }] }, undefined, false, { findings: [{ ...SUBTRACTION, confidence: 0.6 }] });
  expect(result.findings).toEqual([expect.objectContaining({ title: "add returns a minus b", confidence: 0.8 })]);
  expect(result.possible).toEqual([]);
  expect(JSON.parse(result.render.json()).possible).toEqual([]);
});

it("11. joins a second finding to the primary finding with its exact key before one that only overlaps", () => {
  const finding = { origin: "agent" as const, severity: "minor" as const, category: "bug" as const, confidence: 0.9, file_path: "src/math.ts", line_number: 2, line_end: 3, title: SUBTRACTION.title, description: "d", suggested_change: null, source: null, candidate: null, notes: [] };
  const exact = { ...finding, line_number: 3, title: "add returns a minus b", source: "lens:math" };
  const overlapping = { ...finding, source: "lens:math" };
  const merged = mergeFindings({ name: "primary", findings: [overlapping, exact] }, { name: "second", findings: [{ ...exact, severity: "major" }] });
  expect(merged.findings.map((f) => [f.title, f.severity])).toEqual([[SUBTRACTION.title, "minor"], ["add returns a minus b", "major"]]);
  expect(merged.foundBy).toEqual([["primary"], ["primary", "second"]]);
});

it("11. keeps two second findings apart from one broad primary finding they both overlap", () => {
  const finding = { origin: "agent" as const, severity: "minor" as const, category: "bug" as const, confidence: 0.9, file_path: "src/math.ts", line_number: 1, line_end: 10, title: SUBTRACTION.title, description: "d", suggested_change: null, source: null, candidate: null, notes: [] };
  const merged = mergeFindings({ name: "primary", findings: [finding] }, { name: "second", findings: [{ ...finding, line_number: 2, line_end: 2, title: "add returns a minus b" }, { ...finding, line_number: 8, line_end: 8, title: "Off by one in the loop" }] });
  expect(merged.findings.map((f) => f.title)).toEqual([SUBTRACTION.title, "add returns a minus b", "Off by one in the loop"]);
  expect(merged.foundBy).toEqual([["primary"], ["second"], ["second"]]);
});

it("11. keeps a primary possible issue beside a second finding that is the same finding as a primary one", () => {
  const finding = { origin: "agent" as const, severity: "minor" as const, category: "bug" as const, confidence: 0.9, file_path: "src/math.ts", line_number: 2, line_end: 3, title: SUBTRACTION.title, description: "d", suggested_change: null, source: null, candidate: null, notes: [] };
  const possible = { ...finding, line_number: 3, title: "Overflow on large input", confidence: 0.6 };
  const exact = mergeFindings({ name: "primary", findings: [finding] }, { name: "second", findings: [finding] });
  expect(possibleAfterSecond([possible], exact).map((f) => f.title)).toEqual(["Overflow on large input"]);
  const alone = mergeFindings({ name: "primary", findings: [] }, { name: "second", findings: [finding] });
  expect(possibleAfterSecond([possible], alone)).toEqual([]);
});

it("11. keeps two merged primary possible issues when a second finding overlaps only one of them", async () => {
  const sql = { ...SUBTRACTION, file_path: "db/x.sql", confidence: 0.55, problem: "The function runs as its owner.", consequence: "Any caller gets admin rights.", fix: "Mark it SECURITY INVOKER." };
  const near = { ...sql, line_number: 1, line_end: 2, title: "Function runs as owner" };
  const far = { ...sql, line_number: 2, line_end: 2, title: "Body returns a constant", problem: "The body returns 1 whatever the tables hold, so the hygiene check never reports a problem." };
  const { result } = await run({ findings: [{ ...sql, line_number: 1, confidence: 0.8, title: "No search_path set" }] }, undefined, false, { findings: [SUBTRACTION, near, far] });
  expect(result.findings.map((f) => f.title).sort()).toEqual(["No search_path set", SUBTRACTION.title]);
  expect(result.possible.map((f) => [f.title, f.lineStart, f.lineEnd])).toEqual([[far.title, 1, 2]]);
});

it("11. does not drop a merged primary possible issue on a synthetic key collision in possibleAfterSecond", async () => {
  const sql = { ...SUBTRACTION, file_path: "db/x.sql", confidence: 0.55, problem: "The function runs as its owner.", consequence: "Any caller gets admin rights.", fix: "Mark it SECURITY INVOKER." };
  const first = { ...sql, line_number: 1, line_end: 2, title: "Short title", problem: "Short.", consequence: "Bad.", fix: "Fix." };
  const second = { ...sql, line_number: 2, line_end: 2, title: "Longer merged title", problem: "The body returns 1 whatever the tables hold, so the hygiene check never reports a problem." };
  // Primary merges first + second into (1..2, "Longer merged title").
  // Second raises a finding at (1..2, "Longer merged title") alongside two
  // findings on lines 1 and 2 so none merge and multiple counted findings
  // overlap the merged possible issue.
  const collide = { ...sql, line_number: 1, line_end: 2, confidence: 0.8, title: "Longer merged title" };
  const line1 = { ...sql, line_number: 1, line_end: 1, confidence: 0.8, title: "Line 1 issue" };
  const line2 = { ...sql, line_number: 2, line_end: 2, confidence: 0.8, title: "Line 2 issue" };
  const { result } = await run({ findings: [collide, line1, line2] }, undefined, false, { findings: [SUBTRACTION, first, second] });
  expect(result.possible.map((f) => [f.title, f.lineStart, f.lineEnd])).toEqual([["Longer merged title", 1, 2]]);
  // Also when collide is already in primary (and matched by second so
  // merged.alone is empty) and only possibleAfterSecond's key filter runs.
  const shared = await run({ findings: [collide] }, undefined, false, { findings: [SUBTRACTION, collide, line1, line2, first, second] });
  expect(shared.result.possible.map((f) => [f.title, f.lineStart, f.lineEnd])).toEqual([["Longer merged title", 1, 2]]);
});

it("11. keeps two primary possible issues that one broad second finding overlaps", () => {
  const finding = { origin: "agent" as const, severity: "minor" as const, category: "bug" as const, confidence: 0.9, file_path: "src/math.ts", line_number: 1, line_end: 10, title: SUBTRACTION.title, description: "d", suggested_change: null, source: null, candidate: null, notes: [] };
  const possible = [{ ...finding, line_number: 2, line_end: 2, title: "Overflow on large input", confidence: 0.6 }, { ...finding, line_number: 8, line_end: 8, title: "Off by one in the loop", confidence: 0.6 }];
  const alone = mergeFindings({ name: "primary", findings: [] }, { name: "second", findings: [finding] });
  expect(possibleAfterSecond(possible, alone).map((f) => f.title)).toEqual(["Overflow on large input", "Off by one in the loop"]);
});

describe("13. what one reviewer reports at a place where the other names a repeat", () => {
  const at = (place: string, over: Partial<ReportFinding> = {}): ReportFinding => {
    const [file_path, line] = place.split(":") as [string, string];
    return { origin: "agent", severity: "minor", category: "bug", confidence: 0.9, file_path, line_number: Number(line), line_end: Number(line), title: `Seen at ${place}`, description: "d", suggested_change: null, source: null, candidate: null, notes: [], ...over };
  };
  const major = { severity: "major" } as const;
  // One mistake of the first reviewer to find it, at four places in two files.
  const repeated = (over: Partial<ReportFinding> = {}) => at("math.ts:2", { notes: ["Also at lines 9, 14", "Also at call.ts:5"], ...over });
  const shown = ["minor at math.ts:2", "Also at lines 9, 14", "Also at call.ts:5"];
  const merge = (primary: ReportFinding[], second: ReportFinding[]) => mergeFindings({ name: "primary", findings: primary }, { name: "second", findings: second });
  const both = ["primary", "second"];

  it.each<{ name: string; primary: ReportFinding[]; second: ReportFinding[]; findings: string[][] }>([
    { name: "a line of the same file", primary: [repeated()], second: [at("math.ts:14")], findings: [shown] },
    { name: "a line of another file", primary: [repeated()], second: [at("call.ts:5")], findings: [shown] },
    { name: "a range that holds the line", primary: [repeated()], second: [at("call.ts:3", { line_end: 6 })], findings: [shown] },
    { name: "each of the places", primary: [repeated()], second: [at("math.ts:9"), at("call.ts:5"), at("math.ts:14"), at("math.ts:2")], findings: [shown] },
    // The more severe of the two stands, wherever it is.
    { name: "a line of the same file, more severe", primary: [repeated()], second: [at("math.ts:9", major)], findings: [["major at math.ts:9", "Also at lines 2, 14", "Also at call.ts:5"]] },
    { name: "a line of another file, more severe", primary: [repeated()], second: [at("call.ts:5", { ...major, notes: ["Its own note."] })], findings: [["major at call.ts:5", "Its own note.", "Also at math.ts:2", "Also at math.ts:9", "Also at math.ts:14"]] },
    { name: "two of the places, each more severe than the one before", primary: [repeated()], second: [at("math.ts:9", major), at("call.ts:5", { severity: "critical" })], findings: [["critical at call.ts:5", "Also at math.ts:9", "Also at math.ts:2", "Also at math.ts:14"]] },
    // The second reviewer is the one that names the repeats.
    { name: "a place the second reviewer names", primary: [at("call.ts:5")], second: [repeated()], findings: [["minor at call.ts:5", "Also at math.ts:2", "Also at math.ts:9", "Also at math.ts:14"]] },
    { name: "a place the second reviewer names, as the less severe", primary: [at("call.ts:5")], second: [repeated(major)], findings: [["major at math.ts:2", ...shown.slice(1)]] },
    { name: "a place that both name, with one more", primary: [repeated()], second: [at("call.ts:5", { notes: ["Also at line 8", "Also at math.ts:9"] })], findings: [[...shown, "Also at call.ts:8"]] },
  ])("is one finding with it: $name", ({ primary, second, findings }) => {
    const merged = merge(primary, second);
    expect(merged.findings.map((f) => [`${f.severity} at ${f.file_path}:${f.line_number}`, ...f.notes])).toEqual(findings);
    expect([merged.foundBy, merged.alone]).toEqual([[both], []]);
  });

  it.each<{ name: string; primary?: ReportFinding[]; second: ReportFinding[] }>([
    { name: "on the line beside it", second: [at("call.ts:6")] },
    { name: "on the same line of a third file", second: [at("other.ts:5")] },
    { name: "of another category", second: [at("call.ts:5", { category: "performance" })] },
    { name: "of another lens", second: [at("call.ts:5", { source: "lens:money" })] },
    { name: "that cites a scanner's candidate", second: [at("call.ts:5", { source: "ruff:X1", candidate: "c1" })] },
    // Which of the two it repeats is anybody's guess.
    { name: "when the second reviewer reports two there", second: [at("call.ts:5"), at("call.ts:4", { line_end: 5 })] },
    { name: "when the primary names two there", primary: [repeated(), at("math.ts:30", { notes: ["Also at call.ts:5"] })], second: [at("call.ts:5")] },
    { name: "when the primary reports another one there", primary: [at("call.ts:4", { line_end: 6 }), repeated()], second: [at("call.ts:5")] },
    { name: "when the second reviewer reports one there and names another", primary: [at("call.ts:4", { line_end: 6 })], second: [at("call.ts:5"), repeated()] },
  ])("stays a finding of its own $name", ({ primary = [repeated()], second }) => {
    const merged = merge(primary, second);
    expect(merged.findings).toEqual([...primary, ...second]);
    expect(merged.foundBy).toEqual([...primary.map(() => ["primary"]), ...second.map(() => ["second"])]);
    expect(merged.alone).toEqual(second);
  });

  it("joins the finding with its exact key at that place before one that only overlaps", () => {
    const other = at("call.ts:4", { line_end: 7, title: "Unbounded loop" });
    const merged = merge([other, repeated({ title: "Missing await" })], [at("call.ts:5", { title: "Missing await" })]);
    expect(merged.findings.map((f) => f.title)).toEqual(["Unbounded loop", "Missing await"]);
    expect(merged.foundBy).toEqual([["primary"], both]);
  });

  it("leaves the scanner's candidate standing, as severe as the worse of the two", () => {
    const scanners = repeated({ source: "ruff:X1", candidate: "c1" });
    expect(merge([scanners], [at("call.ts:5", major)]).findings).toEqual([{ ...scanners, severity: "major" }]);
    expect(merge([at("call.ts:5", major)], [scanners]).findings).toEqual([{ ...scanners, severity: "major" }]);
  });

  it("keeps the evidence in other files, and not that in the file of the one that stands", () => {
    const evidence = [{ file_path: "call.ts", line_number: 5 }, { file_path: "guard.ts", line_number: 3 }];
    const stands = (cited: typeof evidence) => merge([repeated({ evidence: cited })], [at("call.ts:5", major)]).findings[0];
    expect(stands(evidence)).toMatchObject({ file_path: "call.ts", evidence: [evidence[1]] });
    expect(stands(evidence.slice(0, 1))).not.toHaveProperty("evidence");
  });
});
