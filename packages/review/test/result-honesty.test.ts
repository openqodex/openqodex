// What a host reads off a staged model review through reviewChange, on a
// real git clone with a model provider stand-in: how much was examined, and
// why a review is not complete, as codes it can act on.
//
// Ways it could fail, written before the code:
//  1. A complete review does not say how many files and changed ranges a
//     reviewer was shown or read, so a host cannot tell it from one that
//     read nothing.
//  2. An incomplete review says why only in free text: a host cannot tell
//     a budget the host refused (do not retry) from a failed model call
//     (retry), a deadline (retry) or a brief too big for its inputs (the
//     same inputs fail the same way), nor which units were not examined.
//  3. A part of a large new file is cut to the unit diff budget alone, so
//     beside large context items its brief passes MAX_BRIEF_BYTES and its
//     ranges are named unread.
//  4. A result path leaves out the counts, ends complete with no changed
//     range examined and nothing disposed of (a change of binary files or
//     renames only, given to a model that reads nothing), skips a move to a
//     scanner's settings path that turns the settings on, or ends
//     incomplete without a structured cause. The paths are every return of reviewChange: a merge base not
//     proved, missing objects, a step that failed before the reviewer,
//     nothing to review, a change with no readable line, and a reviewed
//     change ending complete, complete_blocking or incomplete. The type of
//     the result builder (review-change.ts Untimed) keeps a new path from
//     leaving the cause out; this test runs each path that exists.
//  5. A modified JSON file with a disk-spilled >5 MB patch loses its old side,
//     or one whose old side exceeds 5 MB is credited by a digest instead of
//     falling back to parts with honest incomplete reporting on budget refusal.
//  6. A review the budget stopped part way does not say which changed files
//     it finished, so a host cannot keep that work and read only the rest
//     next time. A file split across two units, one finished and one not,
//     is called finished when it is not.
//  7. A file whose candidate no verifier ruled on is called finished, so a
//     host skips it next time and the candidate is never checked.
//  8. A review whose finders ran out of time part way calls the unit they
//     did not answer finished, because its brief was sent.
//  9. A review whose snapshot changed under it, which puts every answer in
//     doubt, still calls files finished, so a host that reads only the
//     lists skips them.
// 10. A finder's candidate that cites a file outside the change, and that
//     no verifier ruled on, leaves every changed file finished, so a host
//     skips the file that raised it and the candidate is never checked.
// 11. A review incomplete for a cause no file is named for (a second
//     reviewer the budget refused) still calls every file finished.
// 12. A finding that stands for a mistake repeated at several places gives
//     only its own place, so a host never tells the developer of the others.
//     Or the host is given one of them again as a second reviewer's finding.
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "@openqodex/core";
import type { ContextItem, Report } from "@openqodex/core";
import { reviewChange } from "../src/review-change.js";
import type { AuthorizeRequest, ModelReviewer, ReviewChangeInput, ReviewResult } from "../src/reviewer.js";
import { fixtureModel, recorded } from "./fixture-model.js";
import type { Finding } from "./fixture-model.js";
import { stagedAnswer } from "./staged-fake.js";
import { changeRepo, git } from "./repos.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

// A provider that answers every staged brief with a passing answer, every
// scanner candidate dropped and `findings` raised; `fail` makes every call
// throw.
function provider(fail = false, findings: Finding[] = []): ModelReviewer {
  return {
    kind: "model", model: "honesty-fixture", maxOutputTokens: 4096,
    async complete(request) {
      if (fail) throw new Error("connection reset by the provider");
      const brief = request.messages.find((m) => m.role === "user")!.text;
      const fixed = JSON.parse(recorded(brief, findings));
      for (const m of brief.matchAll(/^### (c\d+) \(scanner\)\n([\s\S]*?)(?=^### |^## )/gm)) {
        const at = /^- Location: (.+):(\d+)$/m.exec(m[2]!)!;
        fixed.dropped.push({ candidate: m[1], reason: "The function is internal and never exposed.", file_path: at[1], line_number: Number(at[2]) });
      }
      // The quote a finder cites: the changed line of the demo's subtraction, or a line of `repo`'s large file or a copy of it.
      const quote = (file: string, line: number) => file === "src/math.ts" && line === 2 ? "  return a - b;" : file.endsWith("big.ts") ? `export const value${line} = ${line};` : "";
      const digest = /^### (d\d+) /m.exec(brief)?.[1];
      if (digest && brief.startsWith("# OpenQodex review brief: find")) {
        const changeId = /^Change: (\S+)$/m.exec(brief)?.[1] ?? JSON.parse(recorded(brief, findings)).change_id;
        const unit = /^Unit: (u\d+)$/m.exec(brief)?.[1];
        return { message: { text: JSON.stringify({ version: "find-3", change_id: changeId, unit, examined: [digest], summary: "The JSON records changed.", candidates: [] }), toolCalls: [] }, usage: { model: "honesty-fixture", inputTokens: 10, outputTokens: 10 } };
      }
      return { message: { text: stagedAnswer(brief, JSON.stringify(fixed), quote), toolCalls: [] }, usage: { model: "honesty-fixture", inputTokens: 10, outputTokens: 10 } };
    },
  };
}

// The demo change, with `big` lines of a new source file committed on top.
function repo(big = 0): { dir: string; base: string; head: string } {
  const r = changeRepo();
  if (big === 0) return r;
  writeFileSync(join(r.dir, "big.ts"), Array.from({ length: big }, (_, i) => `export const value${i + 1} = ${i + 1};`).join("\n") + "\n");
  git(r.dir, "add", "big.ts");
  git(r.dir, "commit", "-qm", "Add a large source file");
  return { ...r, head: git(r.dir, "rev-parse", "HEAD") };
}

async function review(r: { dir: string; base: string; head: string }, opts: { model?: ModelReviewer; second?: ModelReviewer; authorize?: (call: AuthorizeRequest) => boolean; deadlineMs?: number; input?: Partial<ReviewChangeInput> } = {}) {
  return reviewChange({ clonePath: r.dir, mergeBaseSha: r.base, headSha: r.head, config: { ...DEFAULT_CONFIG, stages: true }, ...opts.input }, opts.model ?? provider(), {
    profile: "server", workDir: tempDir("oq-honest-work-"), installRoot: tempDir("oq-honest-tools-"), tools: { web: false, shell: false }, scanners: "preinstalled",
    budget: { deadlineMs: opts.deadlineMs ?? 120_000, authorize: async (call) => opts.authorize?.(call) ?? true },
    ...(opts.second ? { secondReviewer: opts.second } : {}),
  });
}

// Context items of 30 KB each, quoted in every brief.
const items = (n: number): ContextItem[] => Array.from({ length: n }, (_, i) => ({ kind: "lesson", text: `Lesson ${i}: ${"keep functions small and named. ".repeat(960)}`, source: `lessons ledger ${i}` }));

describe("the result says what a staged review examined and why it is not complete", () => {
  it("1. a complete review counts the files and changed ranges it examined", async () => {
    const result = await review(repo());
    expect(result.status, result.reason).toBe("complete");
    expect(result.reasonCode).toBeNull();
    expect(result.incomplete).toBeUndefined();
    // The demo change: one changed range in src/math.ts and one new db/x.sql.
    expect(result.filesExamined).toBe(2);
    expect(result.hunksExamined).toBe(result.coverage!.hunks);
    expect(result.hunksExamined).toBeGreaterThanOrEqual(2);
    expect(result.neighbourhood).toEqual({ partial: false, cause: null, droppedLinked: 0, droppedOther: 0 });
    expect(result.finishedFiles).toEqual(["db/x.sql", "src/math.ts"]);
    expect(result.unfinishedFiles).toEqual([]);
  });

  it("1. a single-pass review, which saves no range list, counts its files too", async () => {
    const result = await review(repo(), { input: { config: { ...DEFAULT_CONFIG, stages: false } } });
    expect(result.status, result.reason).toBe("complete");
    expect(result.coverage!.inventory).toBeUndefined();
    expect(result.hunksExamined).toBeGreaterThan(0);
    expect(result.filesExamined).toBe(2);
  });

  it("2. a budget the host refused is not retryable", async () => {
    const result = await review(repo(), { authorize: () => false });
    expect(result.status).toBe("incomplete");
    expect(result.reasonCode).toBe("budget_refused");
    expect(result.incomplete).toMatchObject({ cause: "budget_refused", retryable: false });
    expect(result.hunksExamined).toBe(0);
  });

  it("2. a model call that fails is retryable, and names the units it left unexamined", async () => {
    const result = await review(repo(), { model: provider(true) });
    expect(result.status).toBe("incomplete");
    expect(result.reason).toContain("connection reset by the provider");
    expect(result.incomplete).toMatchObject({ cause: "reviewer_failed", retryable: true, units: ["u1"] });
    // The verifier failed too, so the scanner candidate has no disposition,
    // and the failed finder left the unit's changed ranges unexamined.
    expect(result.incomplete!.causes).toEqual(["reviewer_failed", "candidates_not_disposed", "range_not_examined"]);
  });

  it("2. a deadline that passed before the finders started is retryable", async () => {
    const result = await review(repo(), { deadlineMs: 1 });
    expect(result.status).toBe("incomplete");
    expect(result.incomplete).toMatchObject({ cause: "deadline_timeout", retryable: true });
    expect(result.incomplete!.units).toContain("u1");
  });

  it("2. instructions and context items that leave no room for any part are brief_too_big, not retryable", async () => {
    const result = await review(repo(), { input: { context: items(4), instructions: "Keep the review strict. ".repeat(5400) } });
    expect(result.status).toBe("incomplete");
    expect(result.incomplete).toMatchObject({ cause: "brief_too_big", retryable: false });
    expect(result.reasonCode).toBe("brief_too_big");
  });

  it("3. a large new file beside 120 KB of context items is carried whole, every brief under MAX_BRIEF_BYTES", async () => {
    const result = await review(repo(13_000), { input: { context: items(4) } });
    expect(result.status, result.reason).toBe("complete");
    expect(result.coverage!.unread).toEqual([]);
    expect(result.notes.join("\n")).not.toContain("MAX_BRIEF_BYTES");
    expect(result.coverage!.given!.filter((g) => g.path === "big.ts").every((g) => g.by === "brief")).toBe(true);
    expect(result.hunksExamined).toBe(result.coverage!.hunks);
  });
});

const SUBTRACTION: Finding = { severity: "major", category: "bug", confidence: 0.9, file_path: "src/math.ts", line_number: 2, title: "Subtraction in add", problem: "The add function subtracts its second argument.", consequence: "Every caller gets a wrong sum.", fix: "Return a plus b.", source: null, candidate: null };

// The rules every result holds, whichever path made it.
function honest(result: ReviewResult): void {
  expect(Number.isInteger(result.filesExamined) && result.filesExamined >= 0).toBe(true);
  expect(Number.isInteger(result.hunksExamined) && result.hunksExamined >= 0).toBe(true);
  if (result.status === "complete" || result.status === "complete_blocking") {
    // A reviewer read a changed range, or, for a change with none (a move
    // to a scanner's settings path), disposed of what the scan raised.
    if (result.hunksExamined === 0) expect(result.dispositions.length).toBeGreaterThan(0);
    else expect(result.filesExamined).toBeGreaterThan(0);
    expect(result.reasonCode).toBeNull();
    expect(result.incomplete).toBeUndefined();
  } else if (result.status === "incomplete") {
    expect(result.incomplete?.cause).toBeTruthy();
    expect(result.incomplete!.causes[0]).toBe(result.incomplete!.cause);
    expect(result.reasonCode).toBe(result.incomplete!.cause);
    expect(typeof result.incomplete!.retryable).toBe("boolean");
  } else {
    expect(result.status).toBe("nothing_to_review");
    expect(result).toMatchObject({ reasonCode: "nothing_to_review", filesExamined: 0, hunksExamined: 0 });
    expect(result.incomplete).toBeUndefined();
  }
}

describe("4. every result path is honest", () => {
  it("a merge base that is not an ancestor of the head: merge_base_unproven", async () => {
    const r = repo();
    const result = await review({ ...r, base: r.head, head: r.base });
    honest(result);
    expect(result.incomplete).toMatchObject({ cause: "merge_base_unproven", retryable: false });
  });

  it("a partial clone without the change's files: missing_objects", async () => {
    const r = repo();
    git(r.dir, "config", "uploadpack.allowFilter", "true");
    const parent = tempDir("oq-honest-partial-");
    git(parent, "clone", "-q", "--no-checkout", "--filter=blob:none", "--branch", "feature", `file://${r.dir}`, "c");
    const result = await review({ ...r, dir: join(parent, "c") });
    honest(result);
    expect(result.incomplete).toMatchObject({ cause: "missing_objects", retryable: false });
  });

  it("a head that holds the review's own packet folder: setup_failed", async () => {
    const r = repo();
    mkdirSync(join(r.dir, ".openqodex-review", "graph"), { recursive: true });
    writeFileSync(join(r.dir, ".openqodex-review", "graph", "index.md"), "planted\n");
    git(r.dir, "add", "-A");
    git(r.dir, "commit", "-qm", "Plant a packet folder");
    const result = await review({ ...r, head: git(r.dir, "rev-parse", "HEAD") });
    honest(result);
    expect(result.incomplete).toMatchObject({ cause: "setup_failed", retryable: false });
  });

  it("a head equal to the merge base: nothing_to_review", async () => {
    const r = repo();
    honest(await review({ ...r, head: r.base }));
  });

  it("a change of a binary file and a rename only: nothing_to_review, and no model call", async () => {
    const r = repo();
    git(r.dir, "checkout", "-q", "main");
    git(r.dir, "checkout", "-q", "-b", "assets");
    writeFileSync(join(r.dir, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x00]));
    git(r.dir, "mv", "src/use.ts", "src/usage.ts");
    git(r.dir, "add", "-A");
    git(r.dir, "commit", "-qm", "Add a logo and rename a file");
    let calls = 0;
    const model = provider();
    const complete = model.complete.bind(model);
    model.complete = (request) => { calls++; return complete(request); };
    const result = await review({ ...r, head: git(r.dir, "rev-parse", "HEAD") }, { model });
    honest(result);
    expect(result.status).toBe("nothing_to_review");
    expect(result.reason).toContain("no line a reviewer can read");
    expect(calls).toBe(0);
  });

  it("a rename to a scanner's settings path is reviewed: the move alone can turn the settings on", async () => {
    const r = repo();
    git(r.dir, "checkout", "-q", "main");
    git(r.dir, "checkout", "-q", "-b", "settings");
    writeFileSync(join(r.dir, "ignored-findings.txt"), "src/math.ts:generic-api-key:2\n");
    git(r.dir, "add", "-A");
    git(r.dir, "commit", "-qm", "Keep a list of ignored findings");
    const base = git(r.dir, "rev-parse", "HEAD");
    git(r.dir, "mv", "ignored-findings.txt", ".gitleaksignore");
    git(r.dir, "commit", "-qm", "Turn the list on");
    let calls = 0;
    const model = provider();
    const complete = model.complete.bind(model);
    model.complete = (request) => { calls++; return complete(request); };
    const result = await review({ dir: r.dir, base, head: git(r.dir, "rev-parse", "HEAD") }, { model });
    honest(result);
    expect(result.status, result.reason).toBe("complete");
    expect(result.dispositions).toMatchObject([{ token: "gitleaks:settings-file", file: ".gitleaksignore" }]);
    expect(calls).toBeGreaterThan(0);
  });

  it("a rename to a nested multi-segment settings path (backend/config/brakeman.ignore) is reviewed and disposes brakeman:settings-file", async () => {
    const r = repo();
    git(r.dir, "checkout", "-q", "main");
    git(r.dir, "checkout", "-q", "-b", "brakeman-settings");
    writeFileSync(join(r.dir, "ignored.json"), '{"ignored_warnings": []}\n');
    git(r.dir, "add", "-A");
    git(r.dir, "commit", "-qm", "Keep an inactive brakeman ignore file");
    const base = git(r.dir, "rev-parse", "HEAD");
    mkdirSync(join(r.dir, "backend", "config"), { recursive: true });
    git(r.dir, "mv", "ignored.json", "backend/config/brakeman.ignore");
    git(r.dir, "commit", "-qm", "Move ignore file into nested Rails app");
    let calls = 0;
    const model = provider();
    const complete = model.complete.bind(model);
    model.complete = (request) => { calls++; return complete(request); };
    const result = await review({ dir: r.dir, base, head: git(r.dir, "rev-parse", "HEAD") }, { model });
    honest(result);
    expect(result.status, result.reason).toBe("complete");
    expect(result.dispositions).toMatchObject([{ token: "brakeman:settings-file", file: "backend/config/brakeman.ignore" }]);
    expect(calls).toBeGreaterThan(0);
  });

  it("a reviewed change: complete, complete_blocking and incomplete", async () => {
    const complete = await review(repo());
    honest(complete);
    expect(complete.status).toBe("complete");
    const blocking = await review(repo(), { model: provider(false, [SUBTRACTION]), input: { config: { ...DEFAULT_CONFIG, stages: true, blockOnSeverity: "major" } } });
    honest(blocking);
    expect(blocking.status, blocking.reason).toBe("complete_blocking");
    const incomplete = await review(repo(), { deadlineMs: 1 });
    honest(incomplete);
    expect(incomplete.status).toBe("incomplete");
  });

  it("12. a finding for a repeated mistake names every place in its text, beside its own", async () => {
    // One missing check at three places, two of them in one file.
    const r = repo(20);
    cpSync(join(r.dir, "big.ts"), join(r.dir, "src/big.ts"));
    git(r.dir, "add", "src/big.ts");
    git(r.dir, "commit", "-qm", "Add a copy of the large file");
    const at = (file: string, line: number): Finding => ({ ...SUBTRACTION, file_path: file, line_number: line, title: `Value ${line} unchecked`, problem: "The value leaves the module unchecked.", consequence: "A caller reads a value out of range.", fix: "Check the value before the export." });
    const inner = provider(false, [at("big.ts", 3), at("big.ts", 17), at("src/big.ts", 8)]);
    const model: ModelReviewer = { ...inner, async complete(request) {
      const brief = request.messages.find((m) => m.role === "user")!.text;
      if (!brief.startsWith("# OpenQodex post-verification reconciliation")) return inner.complete(request);
      const [lead, ...also] = [...brief.matchAll(/^    "id": "(k\d+)"/gm)].map((m) => m[1]);
      const groups = [{ lead, also, cause: "No value is checked.", fix: "Check each value." }];
      return { message: { text: JSON.stringify({ version: "reconcile-2", change_id: /"change_id": "([0-9a-f]{12})"/.exec(brief)![1], groups }), toolCalls: [] }, usage: { model: "honesty-fixture", inputTokens: 10, outputTokens: 10 } };
    } };
    const change = { ...r, head: git(r.dir, "rev-parse", "HEAD") };
    const shown = ["big.ts", 3, "Value 3 unchecked", "The value leaves the module unchecked. (also at line 17, also at src/big.ts:8)"];
    const result = await review(change, { model });
    honest(result);
    expect(result.status, result.reason).toBe("complete");
    expect(result.findings.map((f) => [f.file, f.lineStart, f.title, f.problem])).toEqual([shown]);

    // A second reviewer that reports two of those places found that one mistake.
    const second = fixtureModel({ model: "second-model", findings: [{ ...at("big.ts", 17), title: "No range check" }, { ...at("src/big.ts", 8), title: "Exported as it is" }] });
    const joined = await review(change, { model, second });
    expect(joined.status, joined.reason).toBe("complete");
    expect(joined.findings.map((f) => [f.file, f.lineStart, f.title, f.problem, f.foundBy])).toEqual([[...shown, ["honesty-fixture", "second-model"]]]);
  });

  it("refusing only finder:u2* calls returns verified findings, incomplete budget_refused, retryable false, and the missed units", async () => {
    const r = repo();
    const lines = Array.from({ length: 420 }, (_, i) => `export const value${i + 1} = ${i + 1};`).join("\n") + "\n";
    writeFileSync(join(r.dir, "z1.ts"), lines);
    writeFileSync(join(r.dir, "z2.ts"), lines);
    git(r.dir, "add", "z1.ts", "z2.ts");
    git(r.dir, "commit", "-qm", "Add two later review units");
    const result = await review({ ...r, head: git(r.dir, "rev-parse", "HEAD") }, {
      model: provider(false, [SUBTRACTION]),
      authorize: (call) => !call.reviewer.startsWith("finder:u2"),
    });
    honest(result);
    expect(result.status).toBe("incomplete");
    expect(result.reasonCode).toBe("budget_refused");
    expect(result.incomplete).toMatchObject({ cause: "budget_refused", retryable: false, units: ["u2", "u3"] });
    expect(result.findings.map((f) => f.title)).toEqual([SUBTRACTION.title]);
    expect(result.usage.calls.some((c) => c.outcome === "refused" && c.reviewer.startsWith("finder:u2"))).toBe(true);
    expect(result.usage.calls.some((c) => c.outcome === "ok" && c.reviewer.startsWith("verifier:"))).toBe(true);
  });

  it("6. a review whose finders were refused part way names its finished and unfinished files, a file split across two units among the unfinished", async () => {
    const r = repo();
    const lines = (n: number, name: string) => Array.from({ length: n }, (_, i) => `export const ${name}${i + 1} = ${i + 1};`).join("\n") + "\n";
    writeFileSync(join(r.dir, "late.ts"), lines(440, "late"));
    writeFileSync(join(r.dir, "split.ts"), lines(880, "split"));
    git(r.dir, "add", "late.ts", "split.ts");
    git(r.dir, "commit", "-qm", "Add a file of one unit and a file of two");
    // Each finder brief's unit and the ranges of split.ts it holds.
    const splitRanges = new Map<string, number[][]>();
    const inner = provider();
    const model: ModelReviewer = { ...inner, async complete(request) {
      const brief = request.messages.find((m) => m.role === "user")!.text;
      const unit = /^Unit: (u\d+)$/m.exec(brief)?.[1];
      if (unit) splitRanges.set(unit, [...brief.matchAll(/^### h\d+ split\.ts (\d+)-(\d+)/gm)].map((m) => [Number(m[1]), Number(m[2])]));
      return inner.complete(request);
    } };
    // The units are db/x.sql, late.ts, then split.ts in two parts, the second with src/math.ts.
    const result = await review({ ...r, head: git(r.dir, "rev-parse", "HEAD") }, { model, authorize: (call) => !call.reviewer.startsWith("finder:u4:") });
    honest(result);
    expect(result.status).toBe("incomplete");
    expect(result.incomplete).toMatchObject({ cause: "budget_refused", units: ["u4"] });
    // u3 finished and held only the first part of split.ts; u4 held the rest.
    expect(splitRanges.get("u3")!.length).toBeGreaterThan(0);
    expect(Math.max(...splitRanges.get("u3")!.map(([, end]) => end!))).toBeLessThan(880);
    // The verifier still ran after the refusal: db/x.sql's scanner candidate
    // has its disposition, so the file is finished.
    expect(result.dispositions.map((d) => d.file)).toContain("db/x.sql");
    expect(result.finishedFiles).toEqual(["db/x.sql", "late.ts"]);
    expect(result.unfinishedFiles).toEqual(["split.ts", "src/math.ts"]);
  });

  it("7. a file whose candidate no verifier ruled on is unfinished, and a sibling whose candidates were all ruled on is finished", async () => {
    // Six scanner candidates on db/x.sql fill a verifier batch, so the finder's
    // candidate on src/math.ts is in the next. Failing the first leaves db/x.sql
    // without verdicts while src/math.ts finishes.
    const r = repo();
    const sqlPath = join(r.dir, "db/x.sql");
    const pad = Array.from({ length: 10 }, (_, i) => `-- padding line ${i + 1}`).join("\n");
    writeFileSync(sqlPath, Array(6).fill(`${readFileSync(sqlPath, "utf8")}\n${pad}\n`).join(""));
    git(r.dir, "add", "db/x.sql");
    git(r.dir, "commit", "-qm", "Repeat the statement six times");
    const inner = provider(false, [SUBTRACTION]);
    const model: ModelReviewer = { ...inner, async complete(request) {
      const brief = request.messages.find((m) => m.role === "user")!.text;
      if (brief.startsWith("# OpenQodex review brief: verify") && brief.includes("db/x.sql")) throw new Error("connection reset by the provider");
      return inner.complete(request);
    } };
    const result = await review({ ...r, head: git(r.dir, "rev-parse", "HEAD") }, { model });
    honest(result);
    expect(result.status).toBe("incomplete");
    expect(result.incomplete!.causes).toContain("candidates_not_disposed");
    expect(result.findings.map((f) => [f.file, f.title])).toEqual([["src/math.ts", SUBTRACTION.title]]);
    expect(result.dispositions.map((d) => d.file)).not.toContain("db/x.sql");
    expect(result.finishedFiles).toEqual(["src/math.ts"]);
    expect(result.unfinishedFiles).toEqual(["db/x.sql"]);
  });

  it("8. finders that ran out of time part way leave the unit they did not answer unfinished", async () => {
    const r = repo();
    writeFileSync(join(r.dir, "late.ts"), Array.from({ length: 440 }, (_, i) => `export const late${i + 1} = ${i + 1};`).join("\n") + "\n");
    git(r.dir, "add", "late.ts");
    git(r.dir, "commit", "-qm", "Add a file of its own unit");
    // The finders of the unit holding late.ts never answer: the find
    // stage's half of the deadline stops them after their brief was sent.
    const inner = provider();
    const model: ModelReviewer = { ...inner, async complete(request) {
      const brief = request.messages.find((m) => m.role === "user")!.text;
      const files = /^Unit: u\d+\n\n((?:- .+\n)+)/m.exec(brief)?.[1] ?? "";
      if (files.includes("- late.ts\n")) await new Promise((resolve) => setTimeout(resolve, 60_000).unref());
      return inner.complete(request);
    } };
    const result = await review({ ...r, head: git(r.dir, "rev-parse", "HEAD") }, { model, deadlineMs: 8_000 });
    honest(result);
    expect(result.status).toBe("incomplete");
    expect(result.incomplete!.causes).toContain("deadline_timeout");
    expect(result.incomplete!.causes).not.toContain("budget_refused");
    expect(result.finishedFiles).toEqual(["db/x.sql", "src/math.ts"]);
    expect(result.unfinishedFiles).toEqual(["late.ts"]);
  }, 30_000);

  it("9. a snapshot changed during the review leaves no file finished", async () => {
    // The first call writes into the snapshot the brief names.
    const inner = provider();
    let written = false;
    const model: ModelReviewer = { ...inner, async complete(request) {
      const brief = request.messages.find((m) => m.role === "user")!.text;
      const tree = /checked out at `([^`]+)`/.exec(brief)?.[1];
      if (tree && !written) { writeFileSync(join(tree, "planted.ts"), "export const planted = 1;\n"); written = true; }
      return inner.complete(request);
    } };
    const result = await review(repo(), { model });
    honest(result);
    expect(written).toBe(true);
    expect(result.status).toBe("incomplete");
    expect(result.incomplete!.causes).toContain("boundary_breach");
    expect(result.finishedFiles).toEqual([]);
    expect(result.unfinishedFiles).toEqual(["db/x.sql", "src/math.ts"]);
  });

  it("10. a finder's candidate on an unchanged file that no verifier ruled on leaves the files of its unit unfinished", async () => {
    // A finder of the unit holding src/math.ts blames its caller,
    // src/use.ts, which the change did not touch; the verifier of that
    // file fails twice. The verifier of db/x.sql fails too, so one file is
    // named unfinished and the backstop for a review naming none stays off.
    const inner = provider();
    const model: ModelReviewer = { ...inner, async complete(request) {
      const brief = request.messages.find((m) => m.role === "user")!.text;
      if (brief.startsWith("# OpenQodex review brief: verify") && /Location: (src\/use\.ts|db\/x\.sql)/.test(brief)) throw new Error("connection reset by the provider");
      const answer = await inner.complete(request);
      if (!brief.startsWith("# OpenQodex review brief: find") || !/^### h\d+ src\/math\.ts /m.test(brief)) return answer;
      const find = JSON.parse(answer.message.text);
      find.candidates.push({ ...SUBTRACTION, file_path: "src/use.ts", line_number: 4, title: "Total now subtracts", problem: "The total uses add, which now subtracts.", consequence: "Every total is wrong.", fix: "Restore addition.", claim: "The total uses add, which now subtracts. Every total is wrong.", lens: null, evidence: [{ file_path: "src/use.ts", line_number: 4, quote: "  return xs.reduce((s, x) => add(s, x), 0);" }] });
      return { ...answer, message: { ...answer.message, text: JSON.stringify(find) } };
    } };
    const result = await review(repo(), { model });
    honest(result);
    expect(result.status).toBe("incomplete");
    expect(result.reason).toMatch(/candidates (?:c\d+, )?k\d+ were not verified/);
    expect(result.finishedFiles).toEqual([]);
    expect(result.unfinishedFiles).toEqual(["db/x.sql", "src/math.ts"]);
  });

  it("11. a review incomplete with no unfinished file named leaves every file unfinished", async () => {
    // The staged review finishes every file; the budget then refuses the
    // second reviewer, so the review is incomplete.
    const r = repo();
    const result = await reviewChange({ clonePath: r.dir, mergeBaseSha: r.base, headSha: r.head, config: { ...DEFAULT_CONFIG, stages: true } }, provider(), {
      profile: "server", workDir: tempDir("oq-honest-work-"), installRoot: tempDir("oq-honest-tools-"), tools: { web: false, shell: false }, scanners: "preinstalled",
      secondReviewer: provider(), budget: { deadlineMs: 120_000, authorize: async (call) => call.reviewer !== "second" },
    });
    honest(result);
    expect(result.status).toBe("incomplete");
    expect(result.incomplete!.causes).toEqual(["budget_refused"]);
    expect(result.finishedFiles).toEqual([]);
    expect(result.unfinishedFiles).toEqual(["db/x.sql", "src/math.ts"]);
  });

  it("16. a staged review that breached its boundary starts no second reviewer (Codex review finding 16)", async () => {
    // The first call writes into the snapshot the brief names, as test 9.
    const inner = provider();
    let written = false;
    const model: ModelReviewer = { ...inner, async complete(request) {
      const brief = request.messages.find((m) => m.role === "user")!.text;
      const tree = /checked out at `([^`]+)`/.exec(brief)?.[1];
      if (tree && !written) { writeFileSync(join(tree, "planted.ts"), "export const planted = 1;\n"); written = true; }
      return inner.complete(request);
    } };
    const second = provider();
    let secondCalls = 0;
    const counted: ModelReviewer = { ...second, async complete(request) { secondCalls++; return second.complete(request); } };
    const r = repo();
    const result = await reviewChange({ clonePath: r.dir, mergeBaseSha: r.base, headSha: r.head, config: { ...DEFAULT_CONFIG, stages: true } }, model, {
      profile: "server", workDir: tempDir("oq-honest-work-"), installRoot: tempDir("oq-honest-tools-"), tools: { web: false, shell: false }, scanners: "preinstalled",
      secondReviewer: counted, budget: { deadlineMs: 120_000, authorize: async () => true },
    });
    expect(result.status).toBe("incomplete");
    expect(written).toBe(true);
    expect(result.incomplete!.causes).toContain("boundary_breach");
    expect(secondCalls).toBe(0);
  });

  it("5. a modified JSON file rebuilds its old side across a >5 MB patch and falls back to parts when the old side exceeds 5 MB", async () => {
    const r = repo();
    const format = (records: unknown[]) => "[\n" + records.map((row) => "  " + JSON.stringify(row)).join(",\n") + "\n]\n";
    git(r.dir, "checkout", "-q", "main");
    git(r.dir, "checkout", "-q", "-b", "json-big-patch");
    const before = Array.from({ length: 252 }, (_, i) => ({ id: i, count: i, payload: `old-${i}-`.padEnd(13000, "a") }));
    writeFileSync(join(r.dir, "data.json"), format(before));
    git(r.dir, "add", "data.json");
    git(r.dir, "commit", "-qm", "Add 3.2 MB baseline JSON");
    const bigBase = git(r.dir, "rev-parse", "HEAD");
    const after = Array.from({ length: 250 }, (_, i) => ({ id: i, count: i === 0 ? "zero" : i, payload: `new-${i}-`.padEnd(13000, "b") }));
    writeFileSync(join(r.dir, "data.json"), format(after));
    git(r.dir, "add", "data.json");
    git(r.dir, "commit", "-qm", "Rewrite 3.2 MB JSON with >6 MB patch");
    const bigHead = git(r.dir, "rev-parse", "HEAD");

    const briefs: string[] = [];
    const baseModel = provider();
    const captureModel: ModelReviewer = {
      ...baseModel,
      async complete(request) {
        briefs.push(request.messages.find((m) => m.role === "user")!.text);
        return baseModel.complete(request);
      },
    };
    const bigResult = await review({ dir: r.dir, base: bigBase, head: bigHead }, { model: captureModel });
    honest(bigResult);
    expect(bigResult.status, bigResult.reason).toBe("complete");
    const joined = briefs.join("\n");
    expect(joined).toContain("(structural summary: json)");
    expect(joined).toContain("records $.[]: added 0, removed 2, changed 250; total 250");
    expect(joined).toContain("type change $[0].count@");
    expect(joined).toContain("number -> string");
    expect(joined).not.toContain("old side unavailable");
    expect(joined).not.toContain("added unknown");

    git(r.dir, "checkout", "-q", "main");
    git(r.dir, "checkout", "-q", "-b", "json-old-over-5mb");
    const overOld = Array.from({ length: 525 }, (_, i) => ({ id: i, payload: `old-${i}-`.padEnd(10000, "a") }));
    const overOldText = format(overOld);
    expect(Buffer.byteLength(overOldText)).toBeGreaterThan(5 * 1024 * 1024);
    writeFileSync(join(r.dir, "data.json"), overOldText);
    git(r.dir, "add", "data.json");
    git(r.dir, "commit", "-qm", "Add >5 MB baseline JSON");
    const overBase = git(r.dir, "rev-parse", "HEAD");
    const trimmed = Array.from({ length: 1400 }, (_, id) => ({ id, value: "v".repeat(120) }));
    const trimmedText = format(trimmed);
    expect(Buffer.byteLength(trimmedText)).toBeGreaterThan(180 * 1024);
    writeFileSync(join(r.dir, "data.json"), trimmedText);
    git(r.dir, "add", "data.json");
    git(r.dir, "commit", "-qm", "Trim JSON to ~200 KB");
    const overHead = git(r.dir, "rev-parse", "HEAD");

    const partResult = await review({ dir: r.dir, base: overBase, head: overHead }, { authorize: (call) => call.reviewer.startsWith("finder:u1:") });
    honest(partResult);
    expect(partResult.status).toBe("incomplete");
    expect(partResult.reasonCode).toBe("budget_refused");
    expect(partResult.incomplete).toMatchObject({ cause: "budget_refused", retryable: false });
    expect(partResult.incomplete!.units.length).toBeGreaterThan(0);
    expect(partResult.incomplete!.units).toContain("u2");
    expect(partResult.hunksExamined).toBeLessThan(partResult.coverage!.hunks);
  }, 120_000);
  it("an incomplete review uses the changed-lockfile outside note for a modified lockfile and the tree note for an untouched one", async () => {
    const r = changeRepo();
    const lock = (extra = false) => JSON.stringify({
      name: "tiny",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: {
        "": { name: "tiny", version: "1.0.0" },
        "node_modules/lodash": { version: "4.17.15" },
        ...(extra ? { "node_modules/other": { version: "1.0.0" } } : {}),
      },
    }, null, 2) + "\n";
    git(r.dir, "checkout", "-q", "main");
    git(r.dir, "checkout", "-q", "-b", "lockfiles");
    writeFileSync(join(r.dir, "package-lock.json"), lock(false));
    mkdirSync(join(r.dir, "nested"), { recursive: true });
    writeFileSync(join(r.dir, "nested/package-lock.json"), lock(false));
    git(r.dir, "add", "-A");
    git(r.dir, "commit", "-qm", "Add lockfiles");
    const base = git(r.dir, "rev-parse", "HEAD");
    writeFileSync(join(r.dir, "src/math.ts"), "export function add(a: number, b: number): number {\n  return a - b;\n}\n");
    writeFileSync(join(r.dir, "package-lock.json"), lock(true));
    git(r.dir, "add", "-A");
    git(r.dir, "commit", "-qm", "Edit math and add sibling dependency");
    const head = git(r.dir, "rev-parse", "HEAD");

    const pinned = (JSON.parse(readFileSync(new URL("../../scanners/toolchain.json", import.meta.url), "utf8")) as { tools: { "osv-scanner": { version: string } } }).tools["osv-scanner"].version;
    const installRoot = tempDir("oq-honest-osv-tools-");
    const toolDir = join(installRoot, "osv-scanner", pinned);
    mkdirSync(join(toolDir, "bin"), { recursive: true });
    writeFileSync(join(toolDir, ".installed"), "ok\n");
    const stub = join(toolDir, "bin", "osv-scanner");
    writeFileSync(stub, [
      `#!${process.execPath}`,
      'const args = process.argv.slice(2);',
      'const files = [];',
      'for (let i = 0; i < args.length; i++) if (args[i] === "--lockfile" && args[i + 1]) files.push(args[i + 1]);',
      'const results = files.map((file) => ({',
      '  source: { path: file },',
      '  packages: [{ package: { name: "lodash", version: "4.17.15", ecosystem: "npm" }, vulnerabilities: [{ id: "GHSA-35jh-r3h4-6jhm", summary: "Command injection", database_specific: { severity: "HIGH" } }], groups: [] }],',
      '}));',
      'process.stdout.write(JSON.stringify({ results }));',
      'process.exit(1);',
    ].join("\n"));
    chmodSync(stub, 0o755);

    const result = await reviewChange(
      { clonePath: r.dir, mergeBaseSha: base, headSha: head, config: { ...DEFAULT_CONFIG, stages: true } },
      provider(),
      {
        profile: "server",
        workDir: tempDir("oq-honest-work-"),
        installRoot,
        tools: { web: false, shell: false },
        scanners: "preinstalled",
        budget: { deadlineMs: 120_000, authorize: async () => false },
      },
    );
    honest(result);
    expect(result.status).toBe("incomplete");
    const rendered = JSON.parse(result.render.json()) as Report;
    expect(rendered.outside_change).toEqual([
      expect.objectContaining({
        file_path: "nested/package-lock.json",
        title: "GHSA-35jh-r3h4-6jhm",
        notes: ["In the tree before this change."],
      }),
      expect.objectContaining({
        file_path: "package-lock.json",
        title: "GHSA-35jh-r3h4-6jhm",
        notes: ["OpenQodex matched no changed line of this lockfile to this advisory."],
      }),
    ]);
  });
});
