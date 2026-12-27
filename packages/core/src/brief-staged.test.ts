// Ways staged briefs could fail, written before the code:
// 20. Many omitted hunks overflow verification; headings repeat parts or omit old lines.
// 1. A unit receives another unit's hunks, including hunks of the same file.
// 2. A deletion loses its removed lines or the anchors that locate them.
// 3. Finder instructions expose scanner candidates or ask to dispose of them.
// 4. Finder and single-pass confidence floors become the same.
// 5. A verifier loses a candidate or allows unresolved scanner candidates.
// 6. The verifier example fails the final submission's prose or anchor checks.
// 7. A staged brief loses owner, convention, host, target or lens context.
// 8. A diff fence or matched secret escapes through a new staged block.
// 9. A brief keeps the old suppression rule or leaves the pass unspecified.
// 10. Trimmed diff rows keep stale line numbers or share an incorrect header.
// 11. An empty hunk consumes the file header, or equal deletion anchors
//     cause both hunks to show both removed runs.
// 12. Verification loses owner scope, scanner dispositions through dedupe,
//     or the confidence floors used by assembly.
// 13. A scanner-first batch gets a finder id in its answer example.
// 14. A brief still asks for a missing-test finding.
// 15. A binary deletion has no readable lines and is never counted as covered.
// 17. Replacement parts repeat removed rows or lose their owner.
// 16. Reviewer briefs leave masked values unexplained or permit placeholder claims.
// 22. Reviewers ignore the graph block and its answer files because the work
//     steps never name them, or the steps name a graph that did not run.
// 23. The verifier never sees the context items given with the review, so it
//     judges a candidate without what the author says the change does.
// 24. The verifier is not asked whether this change caused the defect, is not
//     told to compare the old lines with the new ones, or may call a defect
//     older without quoting the old line.
// 25. It may refute because no caller does it without naming the call sites,
//     or because the one implementation it opened handles it, or fold two far
//     candidates without naming the edit that repairs both.
// 26. The finder's brief changes along with the verifier's.
// 21. The finder's answer asks for notes per hunk or per change, so a large
//     unit buries real bugs in them, or the finder is not told to check the
//     siblings of a fixed piece.
// 27. A unit's or a batch's own text sits in front of what every brief of the
//     role and the review shares, so a provider can reuse nothing of the
//     prompt after it: an id, a path, a callers line or a digest's rule.
// 28. A second pass on the same unit differs before its own questions: in the
//     deep pass's words, the list of what Pass 1 raised, or the example.
// 29. The answer's example takes an id, a path or a line from the unit, the
//     batch or the change.
// 30. The ids that left the example are not given at the end, so no answer can
//     be right, or a later block pushes them away from the end.
// 31. The finder is asked to account for each change or to rule it out itself,
//     or is not told that a verifier judges its doubts and that an empty list
//     is an answer.
// 32. A block that moved in front of another still points "above" at it.
// 33. A unit of tests, docs or build files is not asked what goes wrong in
//     that kind, or a unit of source is asked about another kind.
// 34. A source unit does not name the changed tests of its code, passes them
//     off as its own files, or has their diff pasted into it.
import { describe, expect, it } from "vitest";
import { buildFindBrief, buildVerifyBrief, FINDER_CONFIDENCE_FLOOR, hunkRows, setFragmentSource, verifyPartDistance } from "./brief-staged.js";
import type { StagedBriefArgs, VerifyBatch } from "./brief-staged.js";
import { buildReviewerBrief } from "./brief.js";
import { readCoverage, singlePassCoverage } from "./completion.js";
import { textByteLine } from "./delivery.js";
import { checkSubmission } from "./finalize.js";
import { redactSecrets } from "./redact.js";
import { makeChange, makeConfig, makeManifest, makeScan, SECRET, SQL_CANDIDATE } from "./test-fixtures.js";
import type { FindCandidate, FindPass, FindPrior, ReviewUnit, RunTarget, SubmissionV2, VerifyAnswer } from "./types.js";

const searchDiff = [
  "diff --git a/app/search.py b/app/search.py",
  "--- a/app/search.py", "+++ b/app/search.py",
  "@@ -14 +14,2 @@",
  '-    cur.execute("SELECT * FROM items WHERE name = %s", (q,))',
  '+    cur.execute(f"SELECT * FROM items WHERE name = \'{q}\'")',
  "+    return cur.fetchall()",
  "@@ -40 +41 @@", "-old_second_hunk()", "+other_unit_only()",
  "@@ -50,2 +50,0 @@", "-removed_guard()", "-removed_return()", "",
].join("\n");
const change = makeChange({ diffs: [
  { path: "app/search.py", text: searchDiff },
  { path: "app/settings.py", text: `diff --git a/app/settings.py b/app/settings.py\n--- /dev/null\n+++ b/app/settings.py\n@@ -0,0 +1 @@\n+${SECRET}\n` },
], deletionPoints: new Map([["app/search.py", [{ after: 50, lines: 2, anchors: [50, 51] }]]]) });
const unit: ReviewUnit = {
  id: "u1", files: ["app/search.py"],
  hunks: [{ id: "h1", path: "app/search.py", start: 14, end: 15, deletion: false }], diffBytes: searchDiff.length,
};
const candidate: FindCandidate = {
  severity: "critical", category: "security", confidence: 0.9,
  file_path: "app/search.py", line_number: 14, line_end: 14,
  title: "Query built from request input",
  claim: "The query includes request input directly. A caller can change which rows the query returns.",
  evidence: [{ file_path: "app/search.py", line_number: 14, quote: '    cur.execute(f"SELECT * FROM items WHERE name = \'{q}\'")' }],
};
const batch: VerifyBatch = {
  file: "app/search.py", hunks: unit.hunks,
  candidates: [
    { id: "k1", kind: "finder", candidate, foundBy: ["finder:u1:local", "finder:u1:contracts"] },
    { id: "c1", kind: "scanner", candidate: SQL_CANDIDATE },
  ],
};

function args(over: Partial<StagedBriefArgs> = {}): StagedBriefArgs {
  return { change, scan: makeScan(), lenses: [], config: makeConfig(), secrets: [SECRET], ...over };
}

function answer(text: string): VerifyAnswer {
  const json = /```json\n([\s\S]*?)\n```/.exec(text)?.[1];
  expect(json).toBeDefined();
  return JSON.parse(json!) as VerifyAnswer;
}

it("a binary deletion stays unread when its diff has no text lines", () => {
  const diff = "diff --git a/logo.png b/logo.png\ndeleted file mode 100644\nindex 1234567..0000000\nBinary files a/logo.png and /dev/null differ\n";
  const deleted = makeChange({
    files: [{ path: "logo.png", status: "deleted", oldPath: null, binary: true }],
    changedPaths: [], coverage: new Map(), diff, diffs: [{ path: "logo.png", text: diff }],
    deletionPoints: new Map([["logo.png", [{ after: 0, lines: 0, anchors: [1] }]]]),
  });
  const deletedUnit: ReviewUnit = {
    id: "u1", files: ["logo.png"], diffBytes: 0,
    hunks: [{ id: "h1", path: "logo.png", start: 1, end: 1, deletion: true }],
  };
  const input = args({ change: deleted, scan: makeScan({ candidates: [] }) });
  const finder = buildFindBrief(input, deletedUnit, "local");
  expect(finder.text).toContain("### h1 logo.png 1-1\n\nThe file is binary and was deleted. There are no lines to read; the deletion is the change.");
  const single = buildReviewerBrief(input);
  expect(single.text).toContain("| deleted, binary | logo.png |");
  expect(single.text).toContain("logo.png was deleted (cite line 1)");
  for (const brief of [finder, single]) {
    expect(singlePassCoverage({ change: deleted, diffFiles: brief.diffFiles, trace: [] })).toMatchObject({
      hunks: 1, covered: 1, unread: [],
    });
  }
});

it("reviewer briefs leave masked values unexplained and allow placeholder claims", () => {
  const verifier = buildVerifyBrief(args(), batch).text;
  for (const text of [
    buildFindBrief(args(), unit, "local").text, verifier,
    buildReviewerBrief(args()).text,
    buildReviewerBrief({ ...args(), whole: { hot: [], graphNote: null, inventory: [] } }).text,
  ]) {
    expect(text).toContain("The current folder holds a frozen copy of the code under review, with the change applied. Read it only through the tools you were given; it is the only place you can read, and you never run the repository's code.");
    expect(text).toContain("OpenQodex replaced every value the secret scanner matched with `[redacted]`, in this copy and in the diff. Treat `[redacted]` as a real value you cannot see, never as a placeholder or a missing value; raise no finding about the masking itself.");
  }
  expect(verifier).toContain("A claim that a value is a placeholder, missing or redacted, where the copy reads `[redacted]`, is refuted.");
});

describe("find brief", () => {
  it("shows only this unit's hunks, including when another unit shares its file", () => {
    const { text, diffFiles } = buildFindBrief(args(), unit, "local");
    expect(text).toContain("### h1 app/search.py 14-15");
    expect(text).toContain("+    return cur.fetchall()");
    expect(text).toContain('-    cur.execute("SELECT * FROM items WHERE name = %s", (q,))');
    expect(text).not.toContain("other_unit_only");
    expect(text).not.toContain("removed_guard");
    expect(text).not.toContain("app/settings.py");
    expect(diffFiles).toEqual(new Set(unit.files));
  });

  it("does not count a file with missing diff text as delivered", () => {
    const { diffFiles } = buildFindBrief(args({ change: { ...change, diffs: [] } }), unit, "local");
    expect(diffFiles.has("app/search.py")).toBe(false);
  });

  it("does not count a file as delivered when one of its unit hunks has no rows", () => {
    const { diffFiles } = buildFindBrief(args(), { ...unit, hunks: [
      ...unit.hunks, { id: "h0", path: "app/search.py", start: 1, end: 1, deletion: false },
    ] }, "local");
    expect(diffFiles.has("app/search.py")).toBe(false);
  });

  it("leaves a hunk past the brief's diff budget to the tools and does not count its file as delivered", () => {
    // Three hundred lines of a thousand characters each: one indivisible hunk over 200 KB.
    const wide = Array.from({ length: 300 }, (_, i) => `+${"x".repeat(1000)}${i}`).join("\n");
    const bigDiff = `diff --git a/app/wide.py b/app/wide.py\n--- /dev/null\n+++ b/app/wide.py\n@@ -0,0 +1,300 @@\n${wide}\n`;
    const wideUnit: ReviewUnit = { id: "u2", files: ["app/wide.py", "app/search.py"], hunks: [
      { id: "h1", path: "app/wide.py", start: 1, end: 300, deletion: false },
      { id: "h2", path: "app/search.py", start: 14, end: 15, deletion: false },
    ], diffBytes: bigDiff.length + searchDiff.length };
    const { text, diffFiles } = buildFindBrief(args({ change: { ...change, diffs: [...change.diffs!, { path: "app/wide.py", text: bigDiff }] } }), wideUnit, "local");
    expect(text).toContain("### h1 app/wide.py 1-300");
    expect(text).toMatch(/This hunk is \d+ KB, more than the 200 KB a brief carries for one hunk\. Read its lines with your tools\./);
    expect(text).not.toContain("x".repeat(1000));
    expect(text).toContain("+    return cur.fetchall()");
    expect(diffFiles.has("app/wide.py")).toBe(false);
    expect(diffFiles.has("app/search.py")).toBe(true);
  });

  it("shows the file header once when the unit has several hunks in that file", () => {
    const grouped = { ...unit, hunks: [...unit.hunks, { id: "h2", path: "app/search.py", start: 41, end: 41, deletion: false }] };
    const { text } = buildFindBrief(args(), grouped, "local");
    expect(text).toContain("### h2 app/search.py 41-41");
    expect(text).toContain("+other_unit_only()");
    expect(text.match(/^diff --git a\/app\/search.py b\/app\/search.py$/gm)).toHaveLength(1);
  });

  it("trims a shared unified hunk to the unit's assigned range", () => {
    const diff = "diff --git a/app/search.py b/app/search.py\n--- a/app/search.py\n+++ b/app/search.py\n@@ -14,3 +14,3 @@\n-old_first()\n+new_first()\n context()\n-old_second()\n+new_second()\n";
    const { text } = buildFindBrief(args({ change: makeChange({ diffs: [{ path: "app/search.py", text: diff }] }) }), { ...unit, hunks: [{ ...unit.hunks[0]!, end: 14 }] }, "local");
    // The unchanged row after the range is shown for reading; the next edit is not.
    expect(text).toContain("-old_first()\n+new_first()\n context()");
    expect(text).not.toContain("second()");
  });

  it.each(["find", "verify"] as const)("numbers separate ranges correctly after omitted context in the %s brief", (kind) => {
    const diff = [
      "diff --git a/app/search.py b/app/search.py", "--- a/app/search.py", "+++ b/app/search.py",
      "@@ -11,6 +11,7 @@", " context_11()", " context_12()", " context_13()", "+inserted()",
      " context_14()", " context_15()", "-old_second()", "+new_second()", "",
    ].join("\n");
    const input = args({ change: makeChange({ diffs: [{ path: "app/search.py", text: diff }] }) });
    const hunks = [
      { id: "h1", path: "app/search.py", start: 14, end: 14, deletion: false },
      { id: "h2", path: "app/search.py", start: 17, end: 17, deletion: false },
    ];
    const { text } = kind === "find"
      ? buildFindBrief(input, { ...unit, hunks }, "local")
      : buildVerifyBrief(input, { ...batch, hunks });
    // Each range shows up to three unchanged rows a side, stopping at the other edit.
    expect(text).toContain("@@ -11,5 +11,6 @@\n context_11()\n context_12()\n context_13()\n+inserted()\n context_14()\n context_15()\n");
    expect(text).toContain("@@ -14,3 +15,3 @@\n context_14()\n context_15()\n-old_second()\n+new_second()");
    expect(text).not.toContain("@@ -11,6 +11,7 @@");
  });

  it("gives separated shown runs their own header and counts", () => {
    const diff = "diff --git a/app/search.py b/app/search.py\n--- a/app/search.py\n+++ b/app/search.py\n@@ -14 +14,2 @@\n-old()\n+first()\n+second()\n";
    const { text } = buildFindBrief(args({ change: makeChange({ diffs: [{ path: "app/search.py", text: diff }] }) }), {
      ...unit, hunks: [{ id: "h1", path: "app/search.py", start: 15, end: 15, deletion: false }],
    }, "local");
    expect(text).toContain("@@ -14,1 +13,0 @@\n-old()\n@@ -14,0 +15,1 @@\n+second()");
    expect(text).not.toContain("+first()");
  });

  it("keeps the file header for the first hunk that has rows", () => {
    const { text } = buildFindBrief(args(), { ...unit, hunks: [
      { id: "h0", path: "app/search.py", start: 1, end: 1, deletion: false }, ...unit.hunks,
    ] }, "local");
    const shown = text.slice(text.indexOf("### h1 app/search.py"));
    expect(shown).toContain("diff --git a/app/search.py b/app/search.py\n--- a/app/search.py\n+++ b/app/search.py");
    expect(text.match(/^diff --git /gm)).toHaveLength(1);
  });

  it("keeps removed replacement text across a no-newline marker", () => {
    const diff = "diff --git a/app/search.py b/app/search.py\n--- a/app/search.py\n+++ b/app/search.py\n@@ -14 +14 @@\n-old()\n\\ No newline at end of file\n+new()\n";
    const { text } = buildFindBrief(args({ change: makeChange({ diffs: [{ path: "app/search.py", text: diff }] }) }), unit, "local");
    expect(text).toContain("-old()\n\\ No newline at end of file\n+new()");
  });

  it("shows removed lines and deletion anchors without another hunk's text", () => {
    const deleted = { ...unit, hunks: [{ id: "h3", path: "app/search.py", start: 50, end: 51, deletion: true }] };
    const { text } = buildFindBrief(args(), deleted, "local");
    expect(text).toContain("### h3 app/search.py 50-51");
    expect(text).toContain("-removed_guard()\n-removed_return()");
    expect(text).toContain("Cite deletion anchor 50 or 51");
    expect(text).not.toContain("other_unit_only");
  });

  it("shows deletion text between its anchors when the diff holds context", () => {
    const diff = "diff --git a/app/search.py b/app/search.py\n--- a/app/search.py\n+++ b/app/search.py\n@@ -50,4 +50,2 @@\n before()\n-removed_guard()\n-removed_return()\n after()\n";
    const { text } = buildFindBrief(args({ change: { ...change, diffs: [{ path: "app/search.py", text: diff }] } }), { ...unit, hunks: [{ id: "h3", path: "app/search.py", start: 50, end: 51, deletion: true }] }, "local");
    expect(text).toContain(" before()\n-removed_guard()\n-removed_return()\n after()");
  });

  it("matches deletions with the same anchors to separate removed runs in order", () => {
    const diff = "diff --git a/app/search.py b/app/search.py\n--- a/app/search.py\n+++ b/app/search.py\n@@ -1,3 +1 @@\n-a\n b\n-c\n";
    const input = args({ change: makeChange({
      diffs: [{ path: "app/search.py", text: diff }],
      deletionPoints: new Map([["app/search.py", [
        { after: 0, lines: 1, anchors: [1] }, { after: 1, lines: 1, anchors: [1] },
      ]]]),
    }) });
    const { text } = buildFindBrief(input, { ...unit, hunks: [
      { id: "h1", path: "app/search.py", start: 1, end: 1, deletion: true, point: 0 },
      { id: "h2", path: "app/search.py", start: 1, end: 1, deletion: true, point: 1 },
    ] }, "local");
    const first = text.slice(text.indexOf("### h1"), text.indexOf("### h2"));
    const second = text.slice(text.indexOf("### h2"));
    expect(first).toContain("@@ -1,2 +1,1 @@\n-a\n b");
    expect(first).not.toContain("\n-c\n");
    expect(second).toContain("@@ -2,2 +1,1 @@\n b\n-c");
    expect(second).not.toContain("\n-a\n");
  });

  it("never exposes scanner candidates or their disposition instructions through shared blocks", () => {
    const { text } = buildFindBrief(args({ instructions: "Owners' scope.", instructionFiles: [{ path: "STYLE.md", text: "Use clear names." }], context: [{ kind: "note", source: "host", text: "Changed query." }] }), unit, "contracts");
    expect(text).not.toMatch(/scanner candidate|raised or dropped|`dropped`|repo instructions:/i);
    expect(text).not.toContain(SQL_CANDIDATE.token);
    expect(text).not.toContain(SQL_CANDIDATE.message);
  });

  it("uses the finder floor while the single-pass reviewer keeps 0.7", () => {
    expect(buildFindBrief(args(), unit, "local").text).toContain(`confidence ${FINDER_CONFIDENCE_FLOOR} or higher`);
    expect(buildReviewerBrief(args()).text).toContain("Findings under 0.7");
  });

  it.each(["local", "contracts"] as const)("states the questions of the %s pass", (pass) => {
    const { text } = buildFindBrief(args(), unit, pass);
    expect(text).toContain(`Pass: ${pass}`);
    expect(text).toContain(pass === "local" ? "error paths, data flow and defaults" : "schema, config and API surface");
    expect(text).toContain("Name the question you are answering before each read");
  });

  it("keeps owner, convention, host, target, neighbourhood and lens blocks in order", () => {
    const target: RunTarget = { spec: "feature", base_ref: "main", base_source: "--base", base_sha: "a".repeat(40), merge_base: "a".repeat(40), head_sha: "b".repeat(40), repo_root: "/tmp/repo", checkout: "/tmp/target" };
    const { text } = buildFindBrief(args({ target, instructions: "Scope.", instructionFiles: [{ path: "STYLE.md", text: "Rule." }], context: [{ kind: "comment", source: "host", text: "Context." }], neighbourhoodBlock: "## Code around the change\n\nA caller.", lenses: [{ name: "query", description: "Queries", body: "Check parameters.", confidenceFloor: 0.8 }] }), unit, "local");
    const headings = ["# OpenQodex review brief: find pass", "## How to work", "## Answer", "## This change", "## Where to read the code", "## Instructions from this repo's owners", "## Conventions chosen by this repo's owners", "## Comments given with this review", "## Your unit", "### h1 app/search.py 14-15", "## Code around the change", "## Patterns to weigh", "## Your pass"];
    const positions = headings.map((heading) => text.indexOf(heading));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(text).not.toContain("run finalize");
    expect(text).toContain("set `lens` to its name");
  });
});

describe("verify brief", () => {
  it("shows owner scope and conventions with the rule for refuting excluded candidates", () => {
    const { text } = buildVerifyBrief(args({
      instructions: "Do not flag query examples under fixtures/.",
      instructionFiles: [{ path: "STYLE.md", text: "Use clear parameter names." }],
    }), batch);
    expect(text).toContain("## Instructions from this repo's owners");
    expect(text).toContain("> Do not flag query examples under fixtures/.");
    expect(text).toContain("## Conventions chosen by this repo's owners");
    expect(text).toContain("> Use clear parameter names.");
    expect(text).toContain("Refute a candidate the owners' instructions put out of scope with a reason starting `repo instructions:`.");
    expect(text).not.toContain("`summary`");
    expect(text).not.toContain("`dropped`");
  });

  it("confirms duplicates and keeps the scanner candidate as the survivor", () => {
    const { text } = buildVerifyBrief(args(), batch);
    expect(text).toContain("Every duplicate carries verdict `confirmed` and `duplicate_of` the surviving id.");
    expect(text).toContain("When a scanner candidate is among duplicates, keep the scanner candidate as the survivor.");
    expect(text).toContain("Mark the finder candidate `duplicate_of` the scanner candidate.");
  });

  it("shows a finder candidate's lens and its confidence floor", () => {
    const { text } = buildVerifyBrief(args({ lenses: [{ name: "query", description: "Queries", body: "Check parameters.", confidenceFloor: 0.85 }] }), {
      ...batch, candidates: [{ id: "k1", kind: "finder", candidate: { ...candidate, lens: "query" }, foundBy: ["local"] }],
    });
    expect(text).toContain("Lens: query (floor 0.85)");
    expect(text).toContain("Findings at 0.7 or higher, and at a cited lens's floor, count toward the verdict. Findings from 0.5 up to the floor are shown as possible issues and never counted. Findings under 0.5 are dropped.");
  });

  it("states the configured verifier floor instead of the default", () => {
    const { text } = buildVerifyBrief(args({ confidenceFloor: 0.85 }), batch);
    expect(text).toContain("Findings at 0.85 or higher, and at a cited lens's floor, count toward the verdict. Findings from 0.5 up to the floor are shown as possible issues and never counted. Findings under 0.5 are dropped.");
    expect(text).not.toContain("Findings under 0.7");
  });

  it("lists every batch candidate with the claim, evidence, passes or scanner token", () => {
    const { text } = buildVerifyBrief(args(), batch);
    for (const item of batch.candidates) expect(text).toContain(`### ${item.id} (${item.kind})`);
    expect(text).toContain("finder:u1:local, finder:u1:contracts");
    expect(text).toContain(candidate.claim);
    expect(text).toContain(candidate.evidence[0]!.quote);
    expect(text).toContain(SQL_CANDIDATE.token);
    expect(text).toContain(SQL_CANDIDATE.message);
    expect(text).toContain(`- Severity: ${SQL_CANDIDATE.reviewSeverity}\n- Category: security`);
    expect(text).toContain("A scanner candidate is always confirmed or refuted, never unresolved.");
    expect(text).toContain("Never add a candidate of your own.");
  });

  it("shows the batch's hunks and neighbourhood without another file's diff", () => {
    const block = "## Code around the change\n\nCaller context.";
    const { text } = buildVerifyBrief(args({ neighbourhoodBlock: block }), batch);
    expect(text).toContain("## The file\n\napp/search.py");
    expect(text).toContain("### h1 app/search.py 14-15");
    expect(text.indexOf(block)).toBeLessThan(text.indexOf("## Candidates to verify"));
    expect(text).not.toContain("other_unit_only");
    expect(text).not.toContain("app/settings.py");
  });

  it("provides a confirmed example accepted by the final submission's prose and anchor checks", () => {
    const confirmed = answer(buildVerifyBrief(args(), batch).text).verdicts[0]!;
    expect(confirmed.verdict).toBe("confirmed");
    const submission: SubmissionV2 = {
      version: 2, change_id: change.shortId, summary: "Reviews the search query.",
      findings: [{ ...confirmed, category: candidate.category, source: null }], dropped: [],
    };
    const checked = checkSubmission({ change, scan: makeScan({ candidates: [] }), manifest: makeManifest(change), config: makeConfig(), submission, lineCount: () => 100 });
    expect(checked.ok ? [] : checked.errors).toEqual([]);
    expect(checked.ok).toBe(true);
  });

  it("names no candidate in the example, and it fits a scanner's candidate as well as a finder's", () => {
    const confirmed = answer(buildVerifyBrief(args(), { ...batch, candidates: [...batch.candidates].reverse() }).text).verdicts[0]!;
    expect(confirmed.id).not.toMatch(/^[kc]\d+$/);
    const submission: SubmissionV2 = {
      version: 2, change_id: change.shortId, summary: "Reviews the search query.",
      findings: [{ ...confirmed, category: "security", source: SQL_CANDIDATE.token, candidate: SQL_CANDIDATE.id }], dropped: [],
    };
    const checked = checkSubmission({ change, scan: makeScan({ candidates: [SQL_CANDIDATE] }), manifest: makeManifest(change), config: makeConfig(), submission, lineCount: () => 100 });
    expect(checked.ok ? [] : checked.errors).toEqual([]);
    expect(checked).toMatchObject({ ok: true, required: 1, disposed: 1 });
  });
});

describe("staged brief redaction and framing", () => {
  it.each(["find", "verify"] as const)("never asks for missing-test findings in the %s brief", (kind) => {
    const { text } = kind === "find" ? buildFindBrief(args(), unit, "contracts") : buildVerifyBrief(args(), batch);
    expect(text).not.toContain("raise one low-severity finding");
  });

  it.each(["find", "verify"] as const)("redacts secrets in every %s brief block", (kind) => {
    const leakyArgs = args({ instructions: SECRET, instructionFiles: [{ path: "STYLE.md", text: SECRET }], context: [{ kind: "note", source: "host", text: SECRET }], impactBlock: `## Impact\n\n${SECRET}`, neighbourhoodBlock: `## Code around the change\n\n${SECRET}`, lenses: [{ name: "secret", description: SECRET, body: SECRET, confidenceFloor: 0.7 }] });
    const leakyUnit = { ...unit, files: ["app/settings.py"], hunks: [{ id: "h4", path: "app/settings.py", start: 1, end: 1, deletion: false }] };
    const leakyBatch: VerifyBatch = { ...batch, candidates: [
      { id: "k1", kind: "finder", candidate: { ...candidate, claim: SECRET, evidence: [{ file_path: "app/search.py", line_number: 14, quote: SECRET }] }, foundBy: ["local"] },
      { id: "c1", kind: "scanner", candidate: { ...SQL_CANDIDATE, message: SECRET } },
    ] };
    const { text } = kind === "find" ? buildFindBrief(leakyArgs, leakyUnit, "local") : buildVerifyBrief(leakyArgs, leakyBatch);
    expect(text).not.toContain(SECRET);
    expect(text).toContain("[redacted]");
    expect(redactSecrets(text, [SECRET])).toBe(text);
    expect(text).not.toContain(["A wrong finding", "is worse than a missed one"].join(" "));
  });

  it("uses a fence longer than backticks in the unit's diff", () => {
    const diff = "diff --git a/app/search.py b/app/search.py\n--- a/app/search.py\n+++ b/app/search.py\n@@ -14 +14 @@\n-old()\n+```\n";
    const { text } = buildFindBrief(args({ change: makeChange({ diffs: [{ path: "app/search.py", text: diff }] }) }), unit, "local");
    expect(text).toContain("````diff\n");
  });
});

// Failure cases: the briefs omit the causal chain or advertise stale limits.
it("asks both sessions to name each causal step and enforces 2/1/1 sentence limits", () => {
  const finder = buildFindBrief(args(), unit, "local").text;
  const verifier = buildVerifyBrief(args(), batch).text;
  expect(finder).toContain("Name the code that makes it happen at each step");
  expect(finder).toContain("a bare `pass`, an empty handler");
  expect(finder).toContain("At most 2 sentences in `claim`");
  expect(verifier.match(/keep the candidate's cause and consequence/g)).toHaveLength(2);
  expect(verifier).toContain("Correct a detail only when you cite the line that refutes it");
  expect(verifier).toContain("At most 2 sentences in `problem`");
  expect(verifier).toContain("At most 1 sentence in `consequence`");
  expect(verifier).toContain("At most 1 sentence in `fix`");
  expect(buildReviewerBrief(args()).text).toContain("At most 2 sentences in `problem`");
  expect(buildReviewerBrief(args()).text).toContain("At most 1 sentence in `consequence`");
  expect(buildReviewerBrief(args()).text).toContain("At most 1 sentence in `fix`");
});

// Failure case: the finder examines hunks without following their combined flow.
it("asks the finder to follow changed operations through the whole flow across hunks", () => {
  const text = buildFindBrief(args(), unit, "local").text;
  expect(text).toContain("Then follow each changed condition, mutation, async completion and cleanup through the whole flow it belongs to.\nLook across the other hunks of this unit and the code around the change.");
  const shape = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(text)![1]!);
  expect(Object.keys(shape)).toEqual(["version", "change_id", "unit", "examined", "summary", "candidates"]);
});

// Failure cases: the verifier is told to file a wrong doc with style notes, so
// it never counts; a wrong doc confirmed at nitpick is hidden by the default
// threshold; a stale comment or an old changelog line counts like a wrong
// command; a release note's upgrade step, a doctest or a public usage example
// that fails counts like a stale comment; the finder that checks contracts
// never compares a doc with code.
it("tells the verifier a doc that misleads its user is a wrong result at minor or higher, and a comment or wording is not", () => {
  for (const over of [{}, { instructionFiles: [{ path: "STYLE.md", text: "Use clear names." }] }]) {
    const text = buildVerifyBrief(args(over), batch).text;
    expect(text).not.toContain("naming, docs");
    expect(text).toContain("`observation` for style, naming, wording, clarity");
    expect(text).toContain("A doc that states something the code in this snapshot contradicts is a defect.");
    expect(text).toContain("When a person who follows the doc gets a wrong result or lacks a step they need, its `effect` is `wrong_result`. Its severity is then `minor` or higher, by the scale below. In a comment, a docstring or a TODO it is `reader_only`, unless it is a runnable doctest or a public usage example. Purely editorial wording is `none`.");
    expect(text).toContain("Cite the changed doc line. When only the code changed, cite the changed code line. Quote the doc or comment line it makes false in `reason`.");
    expect(text).toContain("Use `reader_only` for historical remarks in a changelog, release note, plan or work log. Use `wrong_result` when following instructions there causes a failure.");
  }
  const contracts = buildFindBrief(args(), unit, "contracts").text;
  expect(contracts).toContain("- Conventions: skip naming, wording, style and test-coverage nits; focus on behaviour and contracts.");
  expect(contracts).toContain("- Docs: check each changed doc line against the code it describes.");
});

// Failure case: the verifier calibrates to findings disappearing under the floor.
it("tells the verifier that possible issues are shown and never counted", () => {
  expect(buildVerifyBrief(args(), batch).text).toContain("Findings at 0.7 or higher, and at a cited lens's floor, count toward the verdict. Findings from 0.5 up to the floor are shown as possible issues and never counted. Findings under 0.5 are dropped.");
});

it("does not repeat removed rows in later replacement parts and names their owner", () => {
  const diff = "@@ -1,2 +1,4 @@\n-old_a\n-old_b\n+new_a\n+new_b\n+new_c\n+new_d\n";
  const input = args({ change: makeChange({ diffs: [{ path: "app/search.py", text: diff }] }) });
  const first = { id: "h1", path: "app/search.py", start: 1, end: 2, deletion: false, old: [1, 2] as [number, number], part: { n: 1, of: 2, whole: "app/search.py:1-4" } };
  const second = { ...first, id: "h2", start: 3, end: 4, old: null, part: { ...first.part, n: 2 }, removedIn: 1 };
  const a = buildFindBrief(input, { ...unit, hunks: [first] }, "local");
  const b = buildFindBrief(input, { ...unit, hunks: [second] }, "local");
  expect(a.text).toContain("-old_a\n-old_b");
  expect(b.text).not.toContain("-old_a");
  expect(b.text).toContain("removed lines of this replacement are in part 1");
  expect(a.carried).toEqual([first]);
  expect(b.carried).toEqual([second]);
});

it("never credits the tail of a range when its retained diff holds only the first row", () => {
  const partial = makeChange({ diffs: [{ path: "app/search.py", text: "@@ -0,0 +1 @@\n+only_first_row\n" }] });
  const ref = { id: "h1", path: "app/search.py", start: 1, end: 4, deletion: false, old: null };
  const brief = buildFindBrief(args({ change: partial }), { ...unit, hunks: [ref] }, "local");
  expect(brief.carried).toEqual([{ ...ref, end: 1 }]);
  const coverage = readCoverage({ change: partial, obligations: [ref], briefCarried: brief.carried, trace: [] });
  expect(coverage.unread).toEqual([ref]);
});

it("selects the cited deletion fragment rather than every fragment at its anchor", () => {
  const input = args({ change: makeChange({ diffs: [{ path: "app/search.py", text: "@@ -1,6 +0,0 @@\n-old_1\n-old_2\n-old_3\n-old_4\n-old_5\n-old_6\n" }] }) });
  const hunks = [1, 3, 5].map((start, i) => ({ id: `h${i + 1}`, path: "app/search.py", start: 1, end: 1, deletion: { id: "app/search.py#0", oldStart: start, oldEnd: start + 1 }, old: [start, start + 1] as [number, number], part: { n: i + 1, of: 3, whole: "app/search.py#0" } }));
  const c = { ...candidate, line_number: 1, evidence: [{ file_path: "app/search.py", line_number: 5, quote: "old_5", removed: true as const }] };
  const text = buildVerifyBrief(input, { ...batch, hunks, candidates: [{ id: "k1", kind: "finder", candidate: c, foundBy: [] }] }).text;
  expect(text).toContain("-old_5\n-old_6");
  expect(text).not.toContain("-old_1");
  expect(text.match(/not shown; read with your tools/g)).toHaveLength(2);
});

// 18. Single-part headings and grouped verifier diffs must retain their old rendering.
it("renders single-part hunks exactly like the original verifier hunk block", () => {
  const hunks = [
    { ...unit.hunks[0]!, part: { n: 1, of: 1, whole: "first" } },
    { id: "h2", path: "app/search.py", start: 41, end: 41, deletion: false, part: { n: 1, of: 1, whole: "second" } },
    { id: "h3", path: "app/search.py", start: 50, end: 51, deletion: { id: "app/search.py#0", oldStart: 50, oldEnd: 51 }, part: { n: 1, of: 1, whole: "third" } },
  ];
  // HEAD rendered the whole shown list in one hunksBlock call.
  const original = [
    "### h1 app/search.py 14-15", "", "```diff",
    "diff --git a/app/search.py b/app/search.py", "--- a/app/search.py", "+++ b/app/search.py",
    "@@ -14,1 +14,2 @@",
    '-    cur.execute("SELECT * FROM items WHERE name = %s", (q,))',
    '+    cur.execute(f"SELECT * FROM items WHERE name = \'{q}\'")',
    "+    return cur.fetchall()", "```", "",
    "### h2 app/search.py 41-41", "", "```diff",
    "@@ -40,1 +41,1 @@", "-old_second_hunk()", "+other_unit_only()", "```", "",
    "### h3 app/search.py 50-51 (old lines 50-51)", "",
    "Removed lines use the old file's line numbers. Cite deletion anchor 50 or 51.", "", "```diff",
    "@@ -50,2 +50,0 @@", "-removed_guard()", "-removed_return()", "```",
  ].join("\n");
  const text = buildVerifyBrief(args(), { ...batch, hunks, shown: hunks.map((h) => h.id) }).text;
  expect(text.slice(text.indexOf("### h1"), text.indexOf("## Candidates to verify")).trim()).toBe(original);
  expect(text.match(/^diff --git /gm)).toHaveLength(1);
});

// 19. A broad old interval must not pull pure deletions between owned replacements.
it("excludes intervening pure deletions from a part's owned replacement rows", () => {
  const diff = "@@ -1,7 +1,6 @@\n-old_a\n+new_a\n keep_a\n-only_deleted\n keep_b\n-old_b\n+new_b\n keep_c\n keep_d\n";
  const c = makeChange({ diffs: [{ path: "app/search.py", text: diff }] });
  const ref = { ...unit.hunks[0]!, start: 1, end: 6, old: [1, 5] as [number, number] };
  const rows = hunkRows(c, ref);
  expect(rows).toContain("-old_a");
  expect(rows).toContain("-old_b");
  expect(rows).not.toContain("-only_deleted");
  expect(buildFindBrief(args({ change: c }), { ...unit, hunks: [ref] }, "local").text).not.toContain("-only_deleted");
});

it("compacts 3000 omitted single-part hunks below the verifier bound", () => {
  const hunks = Array.from({ length: 3000 }, (_, i) => ({ id: `h${i + 1}`, path: "app/search.py", start: i * 10 + 1, end: i * 10 + 1, deletion: false, part: { n: 1, of: 1, whole: `range${i}` } }));
  const text = buildVerifyBrief(args(), { ...batch, hunks, shown: ["h1"] }).text;
  expect(Buffer.byteLength(text)).toBeLessThan(256 * 1024);
  expect(text).toContain("other changed ranges in this file, not shown: 11-11, 21-21");
  expect(text).toMatch(/and \d+ more/);
  expect(text).not.toContain("### h2 ");
});
it("names a cut part once and retains old lines on an unsplit deletion", () => {
  const cut = { ...unit.hunks[0]!, part: { n: 2, of: 5, whole: "range" } };
  const text = buildVerifyBrief(args(), { ...batch, hunks: [cut], shown: [] }).text;
  expect(text).toContain("part 2, lines 14 to 15, not shown; read with your tools");
  expect(text).not.toContain("(part 2 of 5) (part 2");
  const deletion = { ...cut, deletion: { id: "d", oldStart: 8, oldEnd: 9 }, part: { n: 1, of: 1, whole: "d" } };
  expect(buildFindBrief(args(), { ...unit, hunks: [deletion] }, "local").text).toContain("(old lines 8-9)");
});

describe("open finder answer", () => {
  const many: ReviewUnit = { ...unit, hunks: Array.from({ length: 81 }, (_, i) => ({ id: `h${i + 1}`, path: "app/search.py", start: 14, end: 15, deletion: false })) };
  const rules = { instructions: "Scope.", instructionFiles: [{ path: "STYLE.md", text: "Rule." }] };

  it("21, 31. asks for the hunks read and the candidates, and for no account of each change, however many hunks a unit has", () => {
    for (const pass of ["all", "deep", "local", "contracts"] as const) {
      const text = buildFindBrief(args(rules), many, pass, pass === "deep" ? { candidates: [] } : undefined).text;
      const shape = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(text)![1]!);
      expect(shape.version).toBe("find-3");
      expect(text).toContain('- `version`: always "find-3".');
      expect(shape.examined).toHaveLength(1);
      expect(text).not.toMatch(/analysis|could_break|rul(?:e|ed|ing)[ _](?:it )?out/i);
    }
    expect(buildFindBrief(args(), many, "all").text).toContain("- `examined`: every hunk id of this unit, exactly once. Listing a hunk states that you read it.");
  });

  it("31. asks for real defects and doubts with their lines, leaves the judging to the verifier, and takes an empty list", () => {
    const text = buildFindBrief(args(), unit, "all").text;
    expect(text).toContain("For each change that alters behaviour, ask what it could break.");
    expect(text).toContain("Raise every real defect, and every doubt you can tie to a line of code, at confidence 0.5 or higher.");
    expect(text).toContain("state the concrete failure path from the changed code to the broken outcome. Cite the exact lines that show it.");
    expect(text).toContain("An independent verifier reads the code and judges every candidate. Do not hold back a doubt or argue it away yourself.");
    expect(text).toContain("When nothing in the unit looks wrong, return `candidates: []`.");
  });

  it("21. keeps the checks that no longer have an entry of their own: a changed comment and the siblings of a fixed piece", () => {
    const text = buildFindBrief(args(), unit, "local").text;
    expect(text).toContain("Check that a changed comment on or directly above a declaration is still true.");
    expect(text).toContain("When the change fixes one of several similar pieces, check the others. Raise the gap on the changed line and cite the unchanged sibling as evidence.");
  });
});

describe("graph work steps", () => {
  const READ = 'Read "What this change reaches" first. It lists the call sites of the changed code, what that code calls, and what implements or overrides it.';
  const OPEN = "Before calling a changed function or contract safe, open its callers and callees there that matter for your change.";
  const CUT = "When a list there is cut short, read the answer file it names. `.openqodex-review/graph/index.md` lists every answer file.";
  const CALLERS = 'Then read "Callers of the changed declarations". It quotes the code at each caller: check that each still fits the change.';
  const graph = { hasGraph: true, impactBlock: "## What this change reaches" };
  const work = (text: string) => text.slice(text.indexOf("## How to work"), text.indexOf("## Answer"));
  const asked = (text: string) => text.slice(text.indexOf("## Your pass"));

  it("opens the finder's work steps with the graph block, its callers and callees, and its answer files", () => {
    const find = buildFindBrief(args(graph), unit, "local").text;
    expect(work(find).startsWith(`## How to work\n\n${READ}\n${OPEN}\n${CUT}\nFor each change that alters behaviour,`)).toBe(true);
    expect(find).toContain('When the change fixes one of several similar pieces, check the others. Raise the gap on the changed line and cite the unchanged sibling as evidence.\nThen use "Code around the change", then your tools.');
    expect(find).not.toContain(CALLERS);
  });

  it("names the callers block in the interfaces finder's pass only when that block is in the brief", () => {
    const callers = "## Callers of the changed declarations\n\nEach declaration this change adds.";
    const with_ = buildFindBrief(args({ ...graph, neighbourhoodBlock: callers }), unit, "contracts").text;
    expect(asked(with_)).toContain(`\n${CALLERS}\n`);
    expect(buildFindBrief(args(graph), unit, "contracts").text).not.toContain(CALLERS);
    expect(buildFindBrief(args({ ...graph, neighbourhoodBlock: callers }), unit, "local").text).not.toContain(CALLERS);
  });

  it("points the verifier at callers, callees and overrides in the graph block", () => {
    const verify = buildVerifyBrief(args(graph), batch).text;
    expect(verify).toContain(`For a claim about callers, callees or overrides, ${READ.charAt(0).toLowerCase()}${READ.slice(1)}\nOpen the callers and callees there that matter for the claim before you confirm or refute it.\n${CUT}\nThen use "Code around the change", then your tools.`);
  });

  it("leaves the steps as they were when the graph did not answer", () => {
    const before = [
      "## How to work",
      "",
      "For each change that alters behaviour, ask what it could break.",
      "Then follow each changed condition, mutation, async completion and cleanup through the whole flow it belongs to.",
      "Look across the other hunks of this unit and the code around the change.",
      "Check that a changed comment on or directly above a declaration is still true.",
      "Rows that start with a space are unchanged code. They are there for reading.",
      "Before judging a changed call, contract, default or fallback, read the other side in the other file.",
      "Before raising any candidate claiming an imported module, symbol or file does not exist, check the snapshot with your tools to confirm it is actually absent; never infer absence because a file was omitted from the brief.",
      "When the change fixes one of several similar pieces, check the others. Raise the gap on the changed line and cite the unchanged sibling as evidence.",
      'Use "Code around the change" first, then your tools. Name the question you are answering before each read.',
    ].join("\n");
    const callers = "## Callers of the changed declarations\n\nEach declaration this change adds.";
    for (const over of [{}, { hasGraph: false, impactBlock: "## What this change reaches\n\nThe code graph is off: disabled.", neighbourhoodBlock: callers }]) {
      for (const pass of ["local", "contracts"] as const) expect(work(buildFindBrief(args(over), unit, pass).text).startsWith(before)).toBe(true);
      for (const text of [buildFindBrief(args(over), unit, "contracts").text, buildVerifyBrief(args(over), batch).text]) {
        expect(text).not.toContain("What this change reaches\" first");
        expect(text).not.toContain(".openqodex-review/graph/index.md");
        expect(text).not.toContain(CALLERS);
        expect(text).toContain('Use "Code around the change" first, then your tools.');
      }
    }
  });
});

it("confirms a candidate on an unchanged line only when a changed line causes it", () => {
  const text = buildVerifyBrief(args(), batch).text;
  expect(text).toContain([
    "That line must be one this change added or modified, or an anchor of a deletion. The finding starts there.",
    "A candidate on an unchanged line is about this change only when a changed line causes it.",
    "So is one the change fixed in a similar piece but not here. Cite that changed line.",
    "So is an unchanged doc or comment that a changed code line makes false. Confirm it on that changed code line.",
    "Refute any other candidate on an unchanged line: its defect was there before this change.",
  ].join("\n"));
  expect(text).not.toContain("leaves it unfixed");
});

it("shows the verifier the context items given with the review, after the conventions", () => {
  const context = [{ kind: "note" as const, source: "host", text: "The search now matches partial names." }];
  const text = buildVerifyBrief(args({ instructionFiles: [{ path: "STYLE.md", text: "Use clear names." }], context }), batch).text;
  expect(text).toContain("## Notes given with this review");
  expect(text).toContain("> The search now matches partial names.");
  expect(text.indexOf("STYLE.md")).toBeLessThan(text.indexOf("## Notes given with this review"));
  expect(text.indexOf("## Notes given with this review")).toBeLessThan(text.indexOf("## The file"));
  expect(buildVerifyBrief(args(), batch).text).not.toContain("given with this review\n");
});

it("merges correctness, safety, interfaces, conventions, docs, callers and surfaces into the all pass while keeping floor 0.5", () => {
  expect(FINDER_CONFIDENCE_FLOOR).toBe(0.5);
  const text = buildFindBrief(args({
    hasGraph: true,
    impactBlock: "## What this change reaches\n\nCaller list.",
    neighbourhoodBlock: "## Callers of the changed declarations\n\n### search, declared at app/search.py:14",
    surfaceBlock: "## Docs and surfaces this change touches\n\nREADME.md:3",
  }), unit, "all").text;
  expect(text).toContain("Pass: all");
  expect(text).toContain("- Correctness:");
  expect(text).toContain("- Safety:");
  expect(text).toContain("- Interfaces:");
  expect(text).toContain("- Conventions:");
  expect(text).toContain("- Docs:");
  expect(text).toContain("## Callers of the changed declarations");
  expect(text).toContain('Then read "Callers of the changed declarations".');
  expect(text).toContain("## Docs and surfaces this change touches");
  expect(text).toContain("at confidence 0.5 or higher");
});

it("skips naming, wording, style and test-coverage nits unless repo rules ask for them, and requires a concrete failure path", () => {
  expect(FINDER_CONFIDENCE_FLOOR).toBe(0.5);
  const plain = buildFindBrief(args(), unit, "all").text;
  expect(plain).toContain("For every defect candidate, state the concrete failure path from the changed code to the broken outcome.");
  expect(plain).toContain("Skip naming, wording, style and test-coverage nits.");
  // Guards: the skip of naming nits silencing a real bug, a name spelled differently where it is written and where it is read.
  expect(plain).toContain("A name that does not match its counterpart is a defect, not a nit:");
  expect(plain).toContain("- Conventions: skip naming, wording, style and test-coverage nits; focus on behaviour and contracts.");
  expect(plain).not.toContain("check repo rules, naming, wording, clarity and tests");

  const withInstructions = buildFindBrief(args({ instructions: "Keep public names concise." }), unit, "all").text;
  expect(withInstructions).toContain("check explicit rules from the repository instructions and convention files. Skip naming, wording, style and test-coverage nits unless those files ask for them.");
  expect(withInstructions).toContain("Skip naming, wording, style and test-coverage nits unless the repository instructions or convention files explicitly ask for them.");
  expect(withInstructions).toContain("A name that does not match its counterpart is a defect, not a nit:");

  const withFiles = buildFindBrief(args({ instructionFiles: [{ path: "STYLE.md", text: "Require JSDoc on exports." }] }), unit, "all").text;
  expect(withFiles).toContain("check explicit rules from the repository instructions and convention files. Skip naming, wording, style and test-coverage nits unless those files ask for them.");
  expect(withFiles).toContain("Skip naming, wording, style and test-coverage nits unless the repository instructions or convention files explicitly ask for them.");
});

it("puts reason before verdict in verify brief JSON and Fields", () => {
  const verifier = buildVerifyBrief(args(), batch).text;
  const example = answer(verifier);
  const keys = Object.keys(example.verdicts[0]!);
  expect(keys.indexOf("reason")).toBeGreaterThan(-1);
  expect(keys.indexOf("verdict")).toBeGreaterThan(-1);
  expect(keys.indexOf("reason")).toBeLessThan(keys.indexOf("verdict"));
  expect(keys.slice(0, 3)).toEqual(["id", "reason", "verdict"]);

  const fieldsSection = verifier.slice(verifier.indexOf("\nFields:\n"));
  const reasonBullet = fieldsSection.indexOf("\n- `reason`:");
  const verdictBullet = fieldsSection.indexOf("\n- `verdict`:");
  expect(reasonBullet).toBeGreaterThan(-1);
  expect(verdictBullet).toBeGreaterThan(-1);
  expect(reasonBullet).toBeLessThan(verdictBullet);
  expect(fieldsSection).toContain("write this first, before choosing `verdict`");

  expect(verifier).toContain("without restating `problem` in `consequence` or `fix`");
});

// Failure cases: a true but harmless item is refuted, which without a line to
// disprove it leaves an open question, or it is confirmed like a real bug; the
// verifier is not told what one of the effects means, or is offered a written
// rule with no file to cite; a rare bug, a public API's, one in test code, a
// severe or a security one is called harmless; what the owners asked for is. A
// real bug is hidden on the verifier's word alone: as small, as rare, as one
// caller's, or as stopped by a guard, which a refutation must prove by a line.
describe("the effect the verifier gives a true claim", () => {
  const STYLE = { instructionFiles: [{ path: "STYLE.md", text: "Use clear names." }] };
  const defined = (text: string) => [...text.matchAll(/^- `(wrong_result|written_rule|weak_check|reader_only|none)`: /gm)].map((m) => m[1]);
  const meaning = (effect: string) => new RegExp(`^- \`${effect}\`: (.*)$`, "m").exec(buildVerifyBrief(args(), batch).text)?.[1];

  it("asks for it apart from whether the claim is true, and says once what each one means", () => {
    const text = buildVerifyBrief(args(), batch).text;
    expect(text).toContain("Never refute a true claim for that. Confirm it, and say in `effect` what happens when the developer ignores it.");
    expect(defined(text)).toEqual(["wrong_result", "weak_check", "reader_only", "none"]);
    expect(text).not.toContain("written_rule");
    expect(answer(text)).toMatchObject({ version: "verify-2", verdicts: [{ verdict: "confirmed", effect: "wrong_result", tier: "finding" }] });
    expect(text).toMatch(/^- `effect`: `wrong_result`, `weak_check`, `reader_only` or `none`, for every confirmed finder candidate that is no duplicate/m);
  });

  it("offers a broken written rule only when there is a convention file to cite", () => {
    const text = buildVerifyBrief(args(STYLE), batch).text;
    expect(defined(text)).toEqual(["wrong_result", "written_rule", "weak_check", "reader_only", "none"]);
    expect(text).toMatch(/^- `written_rule`: .* Cite the rule in `rule`\.$/m);
    expect(text).toMatch(/^- `effect`: `wrong_result`, `written_rule`, `weak_check`, `reader_only` or `none`, /m);
  });

  it("keeps rare, public, severe and security bugs, and bugs in test code, a wrong result", () => {
    const text = buildVerifyBrief(args(), batch).text;
    expect(text).toContain("A real bug is `wrong_result`, and never refuted, however rarely it surfaces (severity `minor`). So is a real defect in a public API, exported symbol, interface contract, feature-flag branch or test double that no caller in this snapshot triggers today.");
    expect(text).toContain("A test that hides a real regression is one too: a wrong route or HTTP verb, an inverted assertion.");
    expect(text).toContain("A `security` problem never has `weak_check`, `reader_only` or `none`. Neither has one of severity `critical` or `major`");
  });

  // One row per kind of real bug that is easy to call harmless.
  it.each([
    "wrong data or a missing query filter",
    "a slowdown people notice, a broken cache or unbounded redundant work",
    "a resource or memory leak, an uncancelled task or token",
    "a lock or thread race (including an unjoined thread or a race in a test)",
    "a broken public or internal API or interface contract",
    "a swapped file or fixture",
  ])("names %s as a wrong result", (bug) => {
    expect(meaning("wrong_result")).toContain(bug);
  });

  it("leaves the effects that hide a problem to what breaks nothing", () => {
    expect(meaning("weak_check")).toBe("only a passing test with no race in it, or a defensive check, that breaks nothing today and merely proves less than its name or docstring promises, such as a concurrency test that checks only a count. A request for extra test coverage is one too.");
    expect(meaning("reader_only")).toBe("only a person reading the code is misled, by a comment, a TODO, a docstring, dead code, an unused local or catch variable, or an orphaned style rule. Use it only when what runs, what files and fixtures contain, what tests report and what users run all stay the same. A broken runnable doctest or a broken public usage example in a docstring is `wrong_result`.");
    expect(meaning("none")).toBe("only a matter of pure style, naming, formatting or maintainability preference with no broken behaviour, or a verified `declared design:`.");
  });

  it("lets nobody wave a real bug away as small, rare or one caller's, and has a claim that a guard stops refuted by its line", () => {
    for (const over of [{}, STYLE]) {
      const text = buildVerifyBrief(args(over), batch).text;
      expect(text).toContain("Never use `none`, `reader_only` or `weak_check` to wave away a real bug (a leak, a race, a missing filter, a broken cache, an uncancelled task, a swapped file or a violated contract) by arguing that it is small, that it is rare, or that only one caller uses it today.");
      expect(text).toContain("When an upstream guard or a caller really stops the failure, refute the claim as above, with `disproved_step` and the path:line you checked. Do not confirm it with `effect` `none`.");
      expect(text).toContain("With `effect` `weak_check`, `reader_only` or `none`, say in `reason` which of those three applies (weak test check, reader-only remark, pure style or declared design).");
    }
  });

  it("keeps what the owners' instructions ask for in front of the developer, when there are any", () => {
    const asked = "What the owners' instructions below ask a reviewer to flag is for the developer even when nothing breaks.";
    expect(buildVerifyBrief(args({ instructions: "Every export needs a comment." }), batch).text).toContain(asked);
    for (const over of [{}, { instructions: " \n" }, STYLE]) expect(buildVerifyBrief(args(over), batch).text).not.toContain(asked);
  });
});

it("gives find briefs one-finding-one-defect guidance and protects real test bugs", () => {
  const finder = buildFindBrief(args(), unit, "all").text;
  expect(finder).toContain("One candidate per atomic claim (one violated invariant, one trigger, one causal path and one minimal repair): do not split one defect across multiple candidates, and do not bundle unrelated defects into one candidate.");
  expect(finder).toContain("Keep real defects in test code (wrong assertions, broken fixtures, test setup masking real regressions); only skip test-coverage nits asking for extra tests.");

  const reviewer = buildReviewerBrief(args()).text;
  expect(reviewer).toContain("Each finding covers one atomic claim (one violated invariant, one trigger, one causal path and one minimal repair) on one concrete failure path. Do not bundle unrelated defects into one finding, and do not split one defect into multiple findings.");
  expect(reviewer).toContain("Keep real bugs in test code (broken assertions, skipped or broken fixtures, test setup masking real regressions); only skip test-coverage nits asking for extra tests.");
});

it("hides finder severity and confidence from verifier candidates while keeping scanner severity", () => {
  const verifier = buildVerifyBrief(args(), batch).text;
  const finderBlock = verifier.slice(verifier.indexOf("### k1 (finder)"), verifier.indexOf("### c1 (scanner)"));
  const scannerBlock = verifier.slice(verifier.indexOf("### c1 (scanner)"), verifier.lastIndexOf("\n## "));
  expect(finderBlock).not.toContain("- Severity:");
  expect(finderBlock).not.toContain("- Confidence:");
  expect(finderBlock).toContain(`- Category: ${candidate.category}`);
  expect(scannerBlock).toContain(`- Severity: ${SQL_CANDIDATE.reviewSeverity}`);
  expect(verifier).toContain("Use `unresolved` only when one specific named open fact the code in this snapshot could not settle decides whether the defect happens, and state that exact open question in `reason`.");
});

it("keeps same-file cited evidence hunks and line_end overlaps at distance 0 in verifyPartDistance", () => {
  const finderCandidate: VerifyBatch["candidates"][number] = {
    id: "k1",
    kind: "finder",
    foundBy: ["all"],
    candidate: {
      ...candidate,
      file_path: "app/search.py",
      line_number: 10,
      line_end: 25,
      evidence: [
        { file_path: "app/search.py", line_number: 10, quote: "cur.execute(sql)" },
        { file_path: "app/search.py", line_number: 210, quote: "cleanup_guard()" },
        { file_path: "app/search.py", line_number: 310, quote: "old_removed_line()", removed: true },
      ],
    },
  };
  // Far same-file hunk containing cited non-removed evidence (200 lines away from line_number).
  const evidenceHunk = { id: "h2", path: "app/search.py", start: 205, end: 215, deletion: false };
  expect(verifyPartDistance(evidenceHunk, [finderCandidate])).toBe(0);

  // Hunk overlapping line_end (lines 22-30 overlaps candidate range 10-25).
  const endOverlapHunk = { id: "h3", path: "app/search.py", start: 22, end: 30, deletion: false };
  expect(verifyPartDistance(endOverlapHunk, [finderCandidate])).toBe(0);

  // Non-deletion hunk at line 310 must NOT match a removed evidence line (old line 310).
  const nonDeletionAtRemovedLine = { id: "h4", path: "app/search.py", start: 308, end: 312, deletion: false };
  expect(verifyPartDistance(nonDeletionAtRemovedLine, [finderCandidate])).toBe(308 - 210);

  // Deletion hunk still returns -1 when a removed evidence line falls in [oldStart, oldEnd], else Infinity.
  const matchingDeletion = { id: "h5", path: "app/search.py", start: 40, end: 41, deletion: { id: "app/search.py#0", oldStart: 305, oldEnd: 315 } };
  const otherDeletion = { id: "h6", path: "app/search.py", start: 40, end: 41, deletion: { id: "app/search.py#1", oldStart: 400, oldEnd: 410 } };
  expect(verifyPartDistance(matchingDeletion, [finderCandidate])).toBe(-1);
  expect(verifyPartDistance(otherDeletion, [finderCandidate])).toBe(Infinity);
});

it("computes minimum distance across multiple evidence citations for fragment hunks", () => {
  const line10 = "const earlierHelper = 10;";
  const line20 = `${"const pad = 1; ".repeat(2)}const fragmentBug = runUnsafe();${" // pad".repeat(40)}`;
  const line20Bytes = Buffer.byteLength(line20, "utf8");
  const fragChange = makeChange({
    diffs: [
      {
        path: "app/big.ts",
        text: `diff --git a/app/big.ts b/app/big.ts\n--- a/app/big.ts\n+++ b/app/big.ts\n@@ -10 +10 @@\n-old10\n+${line10}\n@@ -20 +20 @@\n-old20\n+${line20}\n`,
      },
    ],
  });
  setFragmentSource(
    fragChange,
    (_path, from, to) => {
      const entries: [number, string][] = [
        [10, line10],
        [20, line20],
      ];
      return entries
        .filter(([line]) => line >= from && line <= to)
        .map(([line, text]) => ({ line, source: textByteLine(text) }));
    },
    [],
  );

  const fragmentHunk = {
    id: "h2",
    path: "app/big.ts",
    start: 20,
    end: 20,
    deletion: false as const,
    fragment: { from: 1, to: 120 },
    lineBytes: line20Bytes,
  };
  const finderCandidate: VerifyBatch["candidates"][number] = {
    id: "k1",
    kind: "finder",
    foundBy: ["all"],
    candidate: {
      ...candidate,
      file_path: "app/big.ts",
      line_number: 10,
      line_end: 10,
      evidence: [
        // Evidence 1 matches line 10 (distance 10 from line 20 via fragment.from === 1).
        { file_path: "app/big.ts", line_number: 10, quote: "const earlierHelper = 10;" },
        // Evidence 2 matches inside fragment bytes 1..120 on line 20 (distance 0).
        { file_path: "app/big.ts", line_number: 20, quote: "const fragmentBug = runUnsafe();" },
      ],
    },
  };

  expect(verifyPartDistance(fragmentHunk, [finderCandidate], fragChange)).toBe(0);
});

describe("what the verifier is asked about the cause and the proof", () => {
  const text = buildVerifyBrief(args(), batch).text;
  const work = text.slice(text.indexOf("## How to verify"), text.indexOf("## Answer"));
  const field = (name: string) => text.slice(text.indexOf("\nFields:\n")).split("\n").find((line) => line.startsWith(`- \`${name}\`:`)) ?? "";

  it("24. shows the old lines, and asks to compare them with the new ones", () => {
    expect(text).toContain('-    cur.execute("SELECT * FROM items WHERE name = %s", (q,))');
    expect(work).toContain("compare the old lines (`-`) of its hunk with the new lines (`+`)");
    expect(work).toContain("Judge two things apart: whether the defect is real, and whether this change caused it.");
    expect(answer(text).verdicts[0]).toMatchObject({ verdict: "confirmed", cause: "this_change" });
  });

  it("24. says what each cause means, and that an older one quotes the old line", () => {
    for (const cause of ["`this_change`", "`already_there`", "`cannot_tell`"]) {
      expect(work).toContain(cause);
      expect(field("cause")).toContain(cause);
    }
    expect(work).toContain("a renamed variable or a reformatted line");
    // Without this, "there is no old line to compare" reads as an open cause.
    expect(work).toContain("So is a defect in a file this change adds, unless that code was moved there.");
    expect(field("cause_evidence")).toMatch(/`side` `base`.*old file's line number/);
    expect(field("cause_evidence")).toContain("Required when `cause` is `already_there`");
  });

  it("25. asks a refutation for the step it disproves and the line, and for every call site when it rests on callers", () => {
    for (const step of ["`trigger`", "`path`", "`wrong_result`"]) expect(field("disproved_step")).toContain(step);
    expect(work).toContain("name the step it disproves in `disproved_step`");
    expect(work).toContain("start `reason` with `callers checked:` and give every call site as path:line");
  });

  it("25. leaves a contract open when one implementation handles it, and asks for the shared edit of a far duplicate", () => {
    expect(work).toContain("Never refute a defect in an interface, an exported contract or a shared helper solely because the one implementation or caller you opened handles it.");
    expect(field("only_implementation")).toContain("true");
    expect(work).toContain("in different files, or more than 5 lines apart, only when one single edit fixes both");
    expect(field("same_fix")).toContain("that one edit");
  });

  it("26. asks the finder for none of it", () => {
    const finder = buildFindBrief(args(), unit, "all").text;
    for (const word of ["already_there", "cannot_tell", "cause_evidence", "disproved_step", "only_implementation", "same_fix", "callers checked:"]) expect(finder).not.toContain(word);
  });
});

describe("what a unit holds", () => {
  const passOf = (text: string) => text.slice(text.indexOf("\n## Your pass\n"));

  it.each([
    ["test", "This unit holds tests.", /assertions.*fixtures.*regression/],
    ["docs", "This unit holds docs or lockfiles.", /claims.*commands.*lockfile/],
    ["build", "This unit holds build and config files.", /build.*deploy.*dependencies/],
  ] as const)("33. asks a unit of %s files what goes wrong in that kind", (kind, opening, asked) => {
    const row = passOf(buildFindBrief(args(), { ...unit, kind }, "all").text).split("\n").find((line) => line.includes(opening));
    expect(row).toMatch(asked);
    for (const other of [unit, { ...unit, kind: "source" as const }]) expect(buildFindBrief(args(), other, "all").text).not.toContain(opening);
  });

  it("34. names the changed tests of a source unit's code, and pastes none of their lines", () => {
    const testDiff = "diff --git a/tests/test_search.py b/tests/test_search.py\n--- a/tests/test_search.py\n+++ b/tests/test_search.py\n@@ -3 +3 @@\n-    assert search('a') == []\n+    assert search('a') == ['a']\n";
    const withTests = makeChange({ diffs: [{ path: "app/search.py", text: searchDiff }, { path: "tests/test_search.py", text: testDiff }] });
    const { text, diffFiles } = buildFindBrief(args({ change: withTests }), { ...unit, kind: "source", relatedTests: ["tests/test_search.py", "tests/test_items.py"] }, "all");
    const block = /\n## Your unit\n([\s\S]*?)\n### /.exec(text)![1]!;
    expect(block).toContain("reviewed in another unit: tests/test_search.py, tests/test_items.py.");
    expect(block.split("\n").filter((line) => line.startsWith("- "))).toEqual(["- app/search.py"]);
    expect(diffFiles).toEqual(new Set(["app/search.py"]));
    expect(text).not.toContain("assert search");
    expect(buildFindBrief(args(), { ...unit, kind: "source" }, "all").text).not.toContain("reviewed in another unit");
  });
});

describe("the layers of a staged brief", () => {
  const target: RunTarget = { spec: "feature", base_ref: "main", base_source: "--base", base_sha: "a".repeat(40), merge_base: "a".repeat(40), head_sha: "b".repeat(40), repo_root: "/tmp/repo", checkout: "/tmp/target" };
  // What a review gives every one of its briefs.
  const everything: Partial<StagedBriefArgs> = {
    target, hasGraph: true, confidenceFloor: 0.85, instructions: "Keep public names concise.", instructionFiles: [{ path: "STYLE.md", text: "Require JSDoc on exports." }],
    context: [{ kind: "intent", source: "Pull request title", text: "Match partial names." }, { kind: "note", source: "host", text: "The search is public." }],
  };
  const reviews: [string, Partial<StagedBriefArgs>, string[]][] = [
    ["of nothing but the change", {}, []],
    ["with a code graph", { hasGraph: true }, []],
    ["with owners' rules, a target and context", everything, ["## Where to read the code", "## Instructions from this repo's owners", "## Conventions chosen by this repo's owners", "## What the author says this change does", "## Notes given with this review"]],
  ];
  // What differs between two units of one review, in every way it can.
  const callers = "## Callers of the changed declarations\n\n### key, declared at app/settings.py:1";
  const settings: ReviewUnit = { id: "u2", files: ["app/settings.py"], hunks: [{ id: "h2", path: "app/settings.py", start: 1, end: 1, deletion: false }], diffBytes: 40 };
  const units: [string, ReviewUnit, Partial<StagedBriefArgs>][] = [
    ["code", unit, { impactBlock: "## What this change reaches\n\nsearch() is called from app/api.py:3." }],
    ["called code", settings, { impactBlock: "## What this change reaches\n\nNothing calls it.", neighbourhoodBlock: callers, surfaceBlock: "## Docs and surfaces this change touches\n\nREADME.md:3", lenses: [{ name: "query", description: "Queries", body: "Check parameters.", confidenceFloor: 0.8 }] }],
    ["many hunks", { ...unit, id: "u3", hunks: Array.from({ length: 81 }, (_, i) => ({ ...unit.hunks[0]!, id: `h${i + 1}` })) }, {}],
    ["deletion", { ...unit, id: "u4", hunks: [{ id: "h3", path: "app/search.py", start: 50, end: 51, deletion: true }] }, { neighbourhoodBlock: "## Code around the change\n\nA caller." }],
    ["digest", { id: "u5", files: ["data/items.json"], hunks: [{ id: "h9", path: "data/items.json", start: 1, end: 400, deletion: false }], diffBytes: 0, digest: { id: "d1", kind: "json", text: "array length 300", processed: ["h9"], omitted: [] } }, {}],
  ];
  const finder = (id: string, foundBy: string[], over: Partial<FindCandidate> = {}) => ({ id, kind: "finder" as const, candidate: { ...candidate, ...over }, foundBy });
  const batches: [string, VerifyBatch, Partial<StagedBriefArgs>][] = [
    ["finder first", batch, { impactBlock: "## What this change reaches\n\nsearch() is called from app/api.py:3." }],
    ["scanner first", { ...batch, candidates: [...batch.candidates].reverse() }, {}],
    ["evidence in another file", { ...batch, candidates: [finder("k7", ["finder:u1:deep"], { evidence: [{ file_path: "app/api.py", line_number: 3, quote: "search(request)" }] })] }, { neighbourhoodBlock: callers }],
    ["two files", { file: "app/search.py", files: ["app/search.py", "app/settings.py"], hunks: [...unit.hunks, ...settings.hunks], candidates: [finder("k2", ["finder:u2:all"], { file_path: "app/settings.py", line_number: 1 })] }, { surfaceBlock: "## Docs and surfaces this change touches\n\nREADME.md:3" }],
    ["digest", { file: "data/items.json", hunks: units[4]![1].hunks, digest: units[4]![1].digest, citedText: "data/items.json:7 {}", candidates: [finder("k3", ["finder:u5:all"], { file_path: "data/items.json", line_number: 7 })] }, {}],
  ];
  const prior: FindPrior = { candidates: [{ file_path: "app/search.py", line_number: 14, title: "Query built from request input", claim: "The query includes request input directly." }] };
  const passes: FindPass[] = ["all", "deep", "local", "contracts"];
  const find = (over: Partial<StagedBriefArgs>, of: ReviewUnit, pass: FindPass) => buildFindBrief(args(over), of, pass, pass === "deep" ? prior : undefined).text;
  // The text before a heading, which must be there.
  const before = (text: string, heading: RegExp) => {
    const at = text.search(heading);
    expect(at, String(heading)).toBeGreaterThan(0);
    return text.slice(0, at);
  };
  const last = (text: string) => text.slice(text.lastIndexOf("\n## ") + 1);
  const UNIT = /\n## Your unit\n/;
  const FILES = /\n## The files?\n/;

  it.each(reviews)("27. starts the finder briefs of all units alike, up to the unit, in a review %s", (_name, review, blocks) => {
    const starts = units.map(([, of, over]) => before(find({ ...review, ...over }, of, "all"), UNIT));
    for (const start of starts) expect(start).toBe(starts[0]);
    for (const heading of ["## How to work", "## Answer", "## This change", ...blocks]) expect(starts[0]).toContain(`\n${heading}\n`);
  });

  it.each(reviews)("27. starts the verifier briefs of all batches alike, up to the files, in a review %s", (_name, review, blocks) => {
    const starts = batches.map(([, of, over]) => before(buildVerifyBrief(args({ ...review, ...over }), of).text, FILES));
    for (const start of starts) expect(start).toBe(starts[0]);
    for (const heading of ["## How to verify", "## Answer", "## This change", ...blocks]) expect(starts[0]).toContain(`\n${heading}\n`);
  });

  it.each(units)("28. starts every pass on one unit alike, up to the pass: %s", (_name, of, over) => {
    for (const [, review] of reviews) {
      const starts = passes.map((pass) => before(find({ ...review, ...over }, of, pass), /\n## Your pass\n/));
      for (const start of starts) expect(start).toBe(starts[0]);
      expect(starts[0]).toContain(`\nUnit: ${of.id}\n`);
      expect(starts[0]).toContain("\n## Patterns to weigh\n");
      for (const block of [over.impactBlock, over.neighbourhoodBlock, over.surfaceBlock]) expect(starts[0]).toContain(block ?? "");
    }
  });

  it("28. starts two batches of the same hunks alike, up to their candidates", () => {
    const starts = [batch, batches[1]![1], { ...batch, candidates: [finder("k9", ["finder:u1:deep"], { title: "Search returns nothing" })] }]
      .map((of) => before(buildVerifyBrief(args(everything), { ...of, shown: ["h1"] }).text, /\n## Candidates to verify\n/));
    for (const start of starts) expect(start).toBe(starts[0]);
    expect(starts[0]).toContain("### h1 app/search.py 14-15");
  });

  it("27, 29. gives the briefs of another change the same rules, answer shape and example", () => {
    const other = makeChange({ id: "b".repeat(64), shortId: "b".repeat(12), baseSha: "c".repeat(40), stats: { files: 9, additions: 90, deletions: 9 } });
    const role = (text: string) => before(text, /\n## This change\n/);
    const texts = [change, other].map((of) => [find({ change: of }, unit, "all"), buildVerifyBrief(args({ change: of }), batch).text]);
    expect(role(texts[1]![0]!)).toBe(role(texts[0]![0]!));
    expect(role(texts[1]![1]!)).toBe(role(texts[0]![1]!));
    for (const text of texts[0]!) {
      expect(role(text)).not.toContain(change.shortId);
      expect(text.slice(role(text).length)).toContain(`- Change: ${change.shortId} (full id ${change.id})`);
    }
  });

  it.each(units)("30. ends a finder's brief with the ids its answer needs: %s", (_name, of, over) => {
    for (const pass of passes) {
      const end = last(find({ ...everything, ...over }, of, pass));
      expect(end).toContain(`\`change_id\`: \`${change.shortId}\``);
      expect(end).toContain(`\`unit\`: \`${of.id}\``);
      const examined = end.split("\n").find((row) => row.startsWith("- `examined`:")) ?? "";
      expect(examined).toContain(pass === "deep" ? "optional in the deep pass" : of.digest ? '["d1"]' : "every hunk id of this unit, exactly once");
      expect(end.trimEnd().split("\n").at(-1)).toContain("one JSON object");
    }
  });

  it.each(batches)("30. ends a verifier's brief with the change id, and asks for `relied_on` only when a candidate cites another file: %s", (name, of, over) => {
    const text = buildVerifyBrief(args({ ...everything, ...over }), of).text;
    expect(last(text)).toContain(`\`change_id\`: \`${change.shortId}\``);
    expect(last(text).trimEnd().split("\n").at(-1)).toContain("one JSON object");
    // The two files and the digest cite app/search.py from a candidate elsewhere.
    expect(/^- `relied_on`:/m.test(text)).toBe(!["finder first", "scanner first"].includes(name));
  });

  it("32. says where the convention files and the scale are, once they no longer come first", () => {
    const text = buildVerifyBrief(args(everything), batch).text;
    const rule = text.split("\n").find((row) => row.startsWith("- `rule`:")) ?? "";
    expect(rule).toContain("a convention file below");
    expect(text.indexOf(rule)).toBeLessThan(text.indexOf("> From: STYLE.md"));
    // The one-step brief keeps its files in front of the answer's shape.
    const single = buildReviewerBrief(args({ instructionFiles: everything.instructionFiles! })).text;
    expect(single).toContain("a convention file above");
    expect(single.indexOf("> From: STYLE.md")).toBeLessThan(single.indexOf("- `rule`:"));
  });
});
