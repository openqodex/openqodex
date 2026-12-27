// Did this change cause the defect, and is a refutation or a fold really
// proven? Read from whole staged reviews of real commits: git, the diff, the
// snapshot, the code graph, the checks, the report and its renderers are real,
// and the reviewer is the only stand-in. The tables below them call the check
// of a verifier's answer directly, one row per combination.
//
// Failures guarded, written before the code:
//  1. A defect the old code already had is reported as this change's: a pure
//     rename or reformat of buggy code blocks the push.
//  2. The older defect is lost instead: it is in no list, its ledger place does
//     not say why, or the default output does not count it.
//  3. A verifier makes up the old line. The candidate is hidden on its word, at
//     once or after its correction rounds run out.
//  4. A true old line is refused: a removed line, an unchanged line at its old
//     number, a file under its old name, a deleted file or an untouched file.
//  5. A rename that breaks a caller or a public key is taken for a harmless
//     one, or a verdict from before the field existed stops blocking.
//  6. A defect whose cause nobody can tell blocks the push, or is shown without
//     the question that is still open.
//  7. "No caller can trigger it" hides a defect although the code graph says its
//     list of callers is incomplete, or although a call it lists was not read: a
//     caller, or the second call of a file, of a function or of one inside it.
//  8. Comments, strings and docs that only mention the name are counted as
//     callers, so a refutation that read every real caller is thrown out.
//  9. A refutation that has nothing to do with callers is thrown out too.
// 10. The one implementation the verifier opened hides a defect of the contract,
//     a finder's or a scanner's, or the tool makes up a severity or a confidence
//     for it.
// 11. A rule the owners wrote no longer puts a candidate out of scope.
// 12. Two bugs in two files, or far apart in one, are folded into one with no
//     edit named that repairs both, or with words that name none.
// 13. The same fold with the shared edit named is not made.
// 14. A scanner's candidate that is older than the change, or whose cause is
//     open, loses its disposition, or a replay of the saved answer blocks. Or a
//     shown note of one is called dropped.
// 15. The default output prints every note again, or loses one from report.json
//     or report.html.
// 16. A saved answer read again after a stop gives another verdict.
// 17. An issue the first reviewer called older is listed twice when a second
//     reviewer reports it, or the other older issues leave with it.
// 18. A true old line that has nothing to do with the code hides a new defect:
//     one from beside it or from another file, one the change replaced a line or
//     two away, one the change copied, or one of the place the verifier moved its
//     answer to, or one that any file can have. Or moved code is taken for new.
// 19. A change that only adds a file has no older code, and yet a new defect in
//     that file stops blocking, on a doubt about who caused it.
// 20. The word that the old code had it too hides a defect that no line
//     disproves, or one the verifier left open: it is in no list.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, checkSubmission, getChange, renderHtml, renderReceipt, renderReview, validateLedger } from "@openqodex/core";
import type { Change, FindCandidate, ImpactSummary, ReportFinding, VerifyAnswer, VerifyCandidate, VerifyVerdict } from "@openqodex/core";
import { buildGraph, detectImpact } from "@openqodex/graph";
import { makeConfig } from "../../core/src/test-fixtures.js";
import { checkVerifyAnswer } from "../src/evidence-check.js";
import { decideIncremental } from "../src/incremental.js";
import { reviewChange, runReviewCore } from "../src/review-change.js";
import type { ReviewerDriver } from "../src/agents/driver.js";
import type { ModelReviewer, ReviewChangeOptions } from "../src/reviewer.js";
import { serverScope } from "../src/scoped.js";
import { lineCounter, snapshotText } from "../src/snapshot.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";
import { fixtureModel } from "./fixture-model.js";
import { SQL, git } from "./repos.js";

afterAll(removeTempDirs);

type Files = Record<string, string>;
type Repo = { dir: string; base: string; head: string };

function write(dir: string, files: Files): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

// A base commit of `base` and a head commit that writes `head` over it, after
// `move` has renamed or removed files.
function commits(base: Files, head: Files, move: string[][] = []): Repo {
  const dir = tempDir("oq-cause-repo-");
  git(dir, "init", "-q", "-b", "main");
  write(dir, base);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Base");
  const sha = git(dir, "rev-parse", "HEAD");
  for (const args of move) git(dir, ...args);
  write(dir, head);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Change");
  return { dir, base: sha, head: git(dir, "rev-parse", "HEAD") };
}

// A finder's candidate, by its place and the line that proves it.
type Raised = Partial<FindCandidate> & { at: string; quote: string; title: string };
const raisedBy = ({ at, quote, title, ...rest }: Raised): FindCandidate => {
  const [file_path, line] = at.split(":") as [string, string];
  return { severity: "major", category: "bug", confidence: 0.8, file_path, line_number: Number(line), title, claim: `${title}, says the finder.`, evidence: [{ file_path, line_number: Number(line), quote }], ...rest };
};
// What the verifier says of a candidate, by its title or a scanner's id; it
// confirms what is not named. `duplicate_of` is a title too.
type Said = Record<string, Partial<VerifyVerdict>>;
type SaidTo = (sent: string) => Said;

const PROSE = { problem: "The loop reads one place past the end.", consequence: "The total is not a number.", fix: "Stop before the length." };

// The answer of a stand-in reviewer to one brief.
function answerTo(brief: string, raised: readonly Raised[], said: Said): unknown {
  const change_id = /`change_id`: `([0-9a-f]{12})`/.exec(brief)?.[1] ?? "missing";
  if (brief.startsWith("# OpenQodex post-verification reconciliation")) return { version: "reconcile-2", change_id: /"change_id": "([0-9a-f]{12})"/.exec(brief)?.[1], groups: [] };
  if (brief.startsWith("# OpenQodex review brief: find pass")) {
    const hunks = [...brief.matchAll(/^### (h\d+) (\S+) /gm)].map((m) => ({ id: m[1]!, path: m[2]! }));
    const ids = hunks.map((h) => h.id);
    return {
      version: "find-3", change_id, unit: /^Unit: (u\d+)$/m.exec(brief)![1], examined: ids,
      summary: "The code changed.",
      candidates: raised.map(raisedBy).filter((c) => hunks.some((h) => h.path === c.file_path)),
    };
  }
  const blocks = [...brief.matchAll(/^### ([kc]\d+) \((finder|scanner)\)\n([\s\S]*?)(?=^### |^## )/gm)].map((m) => {
    const [, file_path, line] = /^- Location: (.+?):(\d+)/m.exec(m[3]!)!;
    return { id: m[1]!, title: /^- Title: (.*)$/m.exec(m[3]!)?.[1] ?? m[1]!, file_path: file_path!, line_number: Number(line) };
  });
  const verdicts = blocks.map(({ id, title, file_path, line_number }): VerifyVerdict => {
    const { duplicate_of, ...rest } = said[title] ?? {};
    return {
      id, verdict: "confirmed", reason: `${file_path}:${line_number} shows the defect.`, severity: "major", category: "bug", confidence: 0.9, file_path, line_number, title, ...PROSE, tier: "finding", effect: "wrong_result",
      ...rest, duplicate_of: blocks.find((b) => b.title === duplicate_of)?.id ?? null,
    };
  });
  return { version: "verify-2", change_id, verdicts } satisfies VerifyAnswer;
}

const usage = { turns: 1, input_tokens: 10, output_tokens: 5, cost_usd: null };

// One staged review of the head commit, as the command runs it.
async function review(repo: Repo, raised: Raised[], said: Said | SaidTo = {}, instructions = "") {
  const briefs: string[] = [];
  const driver: ReviewerDriver = {
    name: "antigravity",
    traced: false,
    detect: async () => ({ ok: true as const, version: "1.5.22", bin: "/fake/agy" }),
    start() {
      let brief: string | null = null;
      return {
        pid: 4242,
        send: async (text: string) => {
          if (brief === null) briefs.push(text);
          brief ??= text;
          return { finalText: JSON.stringify(answerTo(brief, raised, typeof said === "function" ? said(text) : said)), calls: [], usage, sessionId: null, failure: null };
        },
        close: async () => {},
        breach: () => null,
      };
    },
  };
  const decision = await decideIncremental({ clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head });
  if (!decision.ok) throw new Error(decision.reason);
  const server = serverScope({ clonePath: repo.dir, workDir: tempDir("oq-cause-work-"), exclude: [], decision });
  const result = await runReviewCore(
    { repoRoot: repo.dir, config: makeConfig({ blockOnSeverity: "major" }), scope: {}, target: repo.head, only: ["sqllint"], noGraph: false, reviewer: "antigravity", web: false, timeoutMs: 100_000, runtimeVersion: "0.0.0-test" },
    {
      drivers: [driver],
      snapshots: server.snapshots,
      scoped: server.scoped,
      resolveTool: async () => { throw new Error("no matching scanner"); },
      resolveTarget: async () => ({ headSha: repo.head, baseRef: "main", baseSource: "the host", baseSha: repo.base, mergeBase: repo.base, notes: [], release: async () => {} }),
      instructions: () => ({ text: instructions, hash: null }),
      onEvent: () => {},
      now: Date.now,
    },
  );
  if (result.ended !== "reviewed") throw new Error(`the review ended as ${result.ended}`);
  const { report, display, rounds = [], verdicts = [], ledger } = result;
  expect(result.completion.missing).toEqual([]);
  expect(validateLedger(ledger!.events)).toEqual({ ok: true, errors: [] });
  const places = Object.fromEntries(ledger!.events.flatMap((e) => (e.at === "placed" ? [[e.id, `${e.group} ${e.rule}${e.folded_into ? ` ${e.folded_into}` : ""}`]] : [])));
  const rows = Object.fromEntries(verdicts.map((v) => [v.id, v]));
  return {
    report, briefs, places, rows, submission: result.submission,
    corrections: rounds.flatMap((r) => r.errors),
    terminal: renderReceipt(report, { html: "report.html", md: "report.md" }), markdown: renderReview(report, { format: "markdown" }), html: renderHtml({ report, display }),
  };
}
const titles = (list: readonly ReportFinding[] | undefined) => (list ?? []).map((f) => f.title);

// The same stand-in as a model, and one staged review through the library.
const model = (raised: readonly Raised[], said: Said): ModelReviewer => ({
  kind: "model", model: "fixture-model", maxOutputTokens: 4096,
  complete: async (request) => ({
    message: { text: JSON.stringify(answerTo(request.messages.find((m) => m.role === "user")?.text ?? "", raised, said)), toolCalls: [] },
    usage: { model: "fixture-model", inputTokens: 100, outputTokens: 50, costUsd: 0.001 },
  }),
});
async function throughLibrary(repo: Repo, reviewer: ModelReviewer, options: Partial<ReviewChangeOptions> = {}) {
  const result = await reviewChange({ clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head, config: { ...DEFAULT_CONFIG, stages: true, blockOnSeverity: "info" } }, reviewer, {
    profile: "server", workDir: tempDir("oq-cause-work-"), installRoot: tempDir("oq-cause-install-"), tools: { web: false, shell: false }, scanners: "preinstalled", budget: { deadlineMs: 100_000, authorize: async () => true }, ...options,
  });
  return { result, report: JSON.parse(result.render.json()) as Record<string, ReportFinding[]> };
}

// Buggy code, and the same code with one variable renamed.
const SUM = "export function total(items: number[]): number {\n  let sum = 0;\n  for (let i = 0; i <= items.length; i++) sum += items[i]!;\n  return sum;\n}\n";
const RENAMED = SUM.replaceAll("sum", "amount");
const OLD_LINE = "for (let i = 0; i <= items.length; i++) sum += items[i]!;";
const NEW_LINE = "for (let i = 0; i <= items.length; i++) amount += items[i]!;";
const PAST_END: Raised = { at: "src/pay.ts:3", quote: NEW_LINE, title: "Loop reads one past the end" };
const rename = () => commits({ "src/pay.ts": SUM }, { "src/pay.ts": RENAMED });
const old = (quote = OLD_LINE, line_number = 3, file_path = "src/pay.ts") => ({ file_path, line_number, side: "base" as const, quote });
const OLDER = "Pre-existing: 1 older issue on touched lines (details in report.json)";

describe("whether this change caused the defect", () => {
  it("1, 2. a pure rename of buggy code passes, and the older issue is kept, placed and counted", async () => {
    const r = await review(rename(), [PAST_END], { [PAST_END.title]: { cause: "already_there", cause_evidence: old() } });
    expect(r.report.verdict).toBe("passed");
    expect([titles(r.report.findings), titles(r.report.possible)]).toEqual([[], []]);
    expect(r.report.pre_existing).toEqual([expect.objectContaining({ title: PAST_END.title, file_path: "src/pay.ts", line_number: 3, severity: "major", problem: PROSE.problem })]);
    expect(r.places).toEqual({ k1: "hidden already_there" });
    expect(r.rows["k1"]).toMatchObject({ verdict: "confirmed", outcome: "already_there" });
    expect(r.corrections).toEqual([]);
    for (const text of [r.terminal, r.markdown]) {
      expect(text).toContain(OLDER);
      expect(text).not.toContain(PAST_END.title);
    }
    expect(r.html).toContain(PAST_END.title);
    expect(r.html).toContain(PROSE.problem);
  }, 120_000);

  it("3. an old line the verifier made up sends it back, and never hides the candidate", async () => {
    const r = await review(rename(), [PAST_END], { [PAST_END.title]: { cause: "already_there", cause_evidence: old("for (const item of items) sum += item;") } });
    expect(r.corrections.length).toBeGreaterThan(0);
    for (const error of r.corrections) expect(error).toMatch(/candidate k1\.cause_evidence: .*src\/pay\.ts:3/);
    expect(titles(r.report.possible)).toEqual([PAST_END.title]);
    expect(r.report).not.toHaveProperty("pre_existing");
    expect(r.places).toEqual({ k1: "possible unresolved" });
  }, 120_000);

  it.each([["this_change" as const], [undefined]])("5. a renamed public key that breaks its reader still blocks, cause %s", async (cause) => {
    const repo = commits(
      { "src/limits.ts": "export const limits = {\n  maxItems: 10,\n};\n", "src/cart.ts": 'import { limits } from "./limits";\n\nexport const full = (n: number): boolean => n >= limits.maxItems;\n' },
      { "src/limits.ts": "export const limits = {\n  max_items: 10,\n};\n" },
    );
    const broken: Raised = { at: "src/limits.ts:2", quote: "max_items: 10,", title: "Cart reads a key that is gone" };
    const r = await review(repo, [broken], { [broken.title]: cause ? { cause, cause_evidence: old("maxItems: 10,", 2, "src/limits.ts") } : {} });
    expect(r.report.verdict).toBe("blocked");
    expect(titles(r.report.findings)).toEqual([broken.title]);
    expect(r.places).toEqual({ k1: "finding confirmed" });
    expect(r.report).not.toHaveProperty("pre_existing");
  }, 120_000);

  it("6. a defect whose cause is open is a possible issue with its question, and never blocks", async () => {
    const reason = "Whether the old rounding hid it depends on a price list that is not in this snapshot.";
    const r = await review(rename(), [PAST_END], { [PAST_END.title]: { cause: "cannot_tell", severity: "critical", reason } });
    expect(r.report.verdict).toBe("passed");
    expect(titles(r.report.findings)).toEqual([]);
    expect(r.report.possible).toEqual([expect.objectContaining({ title: PAST_END.title, confidence: 0.9, notes: [`verifier could not tell whether this change caused it: ${reason}`] })]);
    expect(r.places).toEqual({ k1: "possible cannot_tell" });
    for (const text of [r.terminal, r.markdown]) {
      expect(text).toContain(PAST_END.title);
      expect(text).toContain(reason);
    }
  }, 120_000);

  it.each<[string, "this_change" | "cannot_tell", string, string]>([
    ["is a finding once the verifier corrects itself", "this_change", "blocked", "finding confirmed"],
    ["is no more than possible when the verifier insists", "cannot_tell", "passed", "possible unresolved"],
  ])("19. a defect in a new file, of a change that removes nothing, %s", async (_name, then, verdict, place) => {
    const repo = commits({ "src/list.ts": "export const items = [1];\n" }, { "src/pay.ts": RENAMED });
    const r = await review(repo, [PAST_END], (sent) => ({ [PAST_END.title]: { cause: sent.includes("candidate k1.cause: ") ? then : "cannot_tell" } }));
    expect(r.corrections[0]).toMatch(/^candidate k1\.cause: .*`this_change`/);
    expect(r.report.verdict).toBe(verdict);
    expect(r.places).toEqual({ k1: place });
  }, 120_000);
});

// parse() with one real caller. `extra` files only mention its name, or use it
// in a way the graph cannot follow.
const PARSE = (body: string) => `export function parse(text: string): number {\n  return ${body};\n}\n`;
const ONE_CALLER: Files = { "src/parse.ts": PARSE("Number(text)"), "src/a.ts": 'import { parse } from "./parse";\n\nexport function price(): number {\n  return parse("12");\n}\n' };
const SECOND: Files = { "src/b.ts": 'import { parse } from "./parse";\n\nexport function weight(): number {\n  return parse("7");\n}\n' };
const AS_VALUE: Files = { "src/table.ts": 'import { parse } from "./parse";\n\nexport const readers = { parse };\n' };
const MENTIONS: Files = {
  "src/notes.ts": '// parse(text) is described here, and parse(null) is not allowed.\nexport const help = "call parse(text) to parse( a price )";\n',
  "docs/parse.md": "# parse\n\nCall `parse(text)`. Then parse(other) and parse(more).\n",
};
const parsed = (extra: Files = {}) => commits({ ...ONE_CALLER, ...extra }, { "src/parse.ts": PARSE("Number(text.trim())") });
const ON_NULL: Raised = { at: "src/parse.ts:2", quote: "return Number(text.trim());", title: "Trims a missing text" };
const refuted = (reason: string, rest: Partial<VerifyVerdict> = {}): Partial<VerifyVerdict> => ({ verdict: "refuted", reason, problem: "", consequence: "", fix: "", ...rest });

describe("what a refutation rests on", () => {
  it("7. 'no caller' does not hide a defect when the graph's caller list is incomplete, and the question says so", async () => {
    const r = await review(parsed(AS_VALUE), [ON_NULL], { [ON_NULL.title]: refuted("No caller passes a missing text: src/a.ts:4 passes a literal.", { disproved_step: "trigger" }) });
    expect(r.report.impact!.unknown.seeds).toEqual([expect.objectContaining({ floor: true })]);
    expect(r.rows["k1"]).toMatchObject({ verdict: "unresolved", outcome: "possible" });
    expect(r.places).toEqual({ k1: "possible unresolved" });
    expect(r.report.verdict).toBe("passed");
    const question = r.report.possible[0]!.notes.join(" ");
    expect(question).toContain("`parse`");
    expect(question).toContain("caller list is incomplete");
    expect(question).toContain("used as a value");
    expect(r.terminal).toContain("caller list is incomplete");
  }, 120_000);

  it("7, 8. with a complete list, every real caller must be read, and no mention counts as one", async () => {
    const said = (reason: string): Said => ({ [ON_NULL.title]: refuted(reason) });
    // One real caller, and a comment, a string and a doc that say the name.
    const one = await review(parsed(MENTIONS), [ON_NULL], said("No caller passes a missing text: src/a.ts:4 passes a literal."));
    expect(one.report.impact!.unknown.seeds).toEqual([expect.objectContaining({ floor: false })]);
    expect(one.places).toEqual({ k1: "hidden refuted" });
    // Two real callers, and only one of them was read.
    const two = await review(parsed({ ...MENTIONS, ...SECOND }), [ON_NULL], said("No caller passes a missing text: src/a.ts:4 passes a literal."));
    expect(two.places).toEqual({ k1: "possible unresolved" });
    expect(two.report.possible[0]!.notes.join(" ")).toContain("src/b.ts:4");
    expect(two.report.possible[0]!.notes.join(" ")).not.toContain("src/notes.ts");
    const both = await review(parsed({ ...MENTIONS, ...SECOND }), [ON_NULL], said("Every caller passes a literal: src/a.ts:4 and src/b.ts:4."));
    expect(both.places).toEqual({ k1: "hidden refuted" });
  }, 240_000);

  it.each<[string, Partial<VerifyVerdict>, string, string]>([
    ["disproves nothing on its own", refuted("The old loop read one place past the end too."), "unresolved", "possible unresolved"],
    ["does not settle an open question", { verdict: "unresolved", reason: "Is the list ever longer than its caller says?" }, "unresolved", "possible unresolved"],
    ["does not weaken a line that disproves it", refuted("The old loop had it too, and src/pay.ts:1 takes no list of that kind."), "refuted", "hidden refuted"],
  ])("20. the word that the old code had it too %s", async (_name, said, verdict, place) => {
    const r = await review(rename(), [PAST_END], { [PAST_END.title]: { ...said, cause: "already_there", cause_evidence: old() } });
    expect([r.corrections, r.places, r.report.verdict]).toEqual([[], { k1: place }, "passed"]);
    expect(r.rows["k1"]).toMatchObject({ verdict, outcome: place.split(" ")[verdict === "refuted" ? 1 : 0] });
    expect(titles(r.report.possible)).toEqual(verdict === "refuted" ? [] : [PAST_END.title]);
    expect(r.report).not.toHaveProperty("pre_existing");
  }, 120_000);

  it("10, 11. one implementation does not disprove a contract, and an owner's rule still does", async () => {
    const contract = { [ON_NULL.title]: refuted("src/a.ts:4 is the one user here, and it passes a literal.", { only_implementation: true }) };
    const open = await review(parsed(), [ON_NULL], contract);
    expect(open.places).toEqual({ k1: "possible unresolved" });
    // The finder's own severity and confidence, not numbers the tool made up.
    expect(open.report.possible).toEqual([expect.objectContaining({ severity: "major", confidence: 0.8 })]);
    expect(open.report.possible[0]!.notes.join(" ")).toMatch(/another implementation or .*caller outside/);
    const rule = "Callers always check the text before they parse it.";
    const owned = await review(parsed(), [ON_NULL], { [ON_NULL.title]: refuted(`repo instructions: "${rule}"`, { only_implementation: true }) }, rule);
    expect(owned.places).toEqual({ k1: "hidden refuted" });
    expect(owned.report.possible).toEqual([]);
  }, 240_000);
});

describe("two candidates called one problem", () => {
  const GUARD = (name: string) => `export function ${name}(id?: string): string {\n  return id!.trim();\n}\n`;
  const twoFiles = () => commits({ "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n" }, { "src/a.ts": GUARD("a"), "src/b.ts": GUARD("b") });
  const A: Raised = { at: "src/a.ts:2", quote: "return id!.trim();", title: "First reader trims a missing id" };
  const B: Raised = { at: "src/b.ts:2", quote: "return id!.trim();", title: "Second reader trims a missing id" };

  it.each<{ says: string; same_fix?: string; found: string[] }>([
    { says: "12. no edit named", found: [A.title, B.title] },
    { says: "12. words that name no edit", same_fix: "The same fix repairs both.", found: [A.title, B.title] },
    { says: "13. the shared edit named", same_fix: "Reject a missing id in the shared readId helper.", found: [A.title] },
  ])("$says, across two files", async ({ same_fix, found }) => {
    const r = await review(twoFiles(), [A, B], { [B.title]: { duplicate_of: A.title, ...(same_fix === undefined ? {} : { same_fix }) } });
    expect(titles(r.report.findings).sort()).toEqual(found);
    expect(r.places).toEqual({ k1: "finding confirmed", k2: found.length === 2 ? "finding confirmed" : "hidden duplicate k1" });
  }, 120_000);
});

describe("what the developer sees by default", () => {
  it("15. findings and possible issues in full, notes and older issues as counts, and everything in report.json and report.html", async () => {
    const line = (n: number) => `export const v${n} = (x?: string): string => x!.trim();\n`;
    const repo = commits({ "src/v.ts": Array.from({ length: 40 }, (_, i) => `export const v${i + 1} = 0;\n`).join("") }, { "src/v.ts": Array.from({ length: 40 }, (_, i) => line(i + 1)).join("") });
    const at = (n: number, title: string): Raised => ({ at: `src/v.ts:${n}`, quote: line(n).trim(), title });
    const [bug, open, style, older] = [at(2, "Trims a missing value"), at(12, "May run before setup"), at(22, "Name says nothing"), at(32, "Old default was wrong")];
    const r = await review(repo, [bug, open, style, older], {
      [open.title]: { verdict: "unresolved", reason: "Does setup always run first?" },
      [style.title]: { tier: "observation", severity: "nitpick", category: "style", fix: "Name it after what it trims." },
      [older.title]: { cause: "already_there", cause_evidence: old("export const v32 = 0;", 32, "src/v.ts"), fix: "Correct the old default." },
    }, "Say which names tell the reader nothing.");
    expect([r.report.findings, r.report.possible, r.report.observations, r.report.pre_existing].map(titles)).toEqual([[bug.title], [open.title], [style.title], [older.title]]);
    for (const text of [r.terminal, r.markdown]) {
      const order = [bug.title, open.title, "Notes: 1 style note (details in report.json)", OLDER].map((part) => text.indexOf(part));
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(order[0]).toBeGreaterThan(-1);
      expect(text).toContain("Does setup always run first?");
      for (const hidden of [style.title, "Name it after what it trims.", older.title, "Correct the old default."]) expect(text).not.toContain(hidden);
    }
    for (const kept of [bug.title, open.title, style.title, "Name it after what it trims.", older.title, "Correct the old default."]) expect(r.html).toContain(kept);
  }, 120_000);
});

describe("a scanner's candidate", () => {
  // The built-in SQL check flags this function; the head only reformats it.
  const REFORMATTED = SQL.replace("LANGUAGE sql STABLE", "LANGUAGE sql  STABLE").replace("CREATE OR REPLACE FUNCTION ", "CREATE  OR REPLACE FUNCTION ");
  it.each<{ says: string; said: Partial<VerifyVerdict>; list: "pre_existing" | "possible" | "observations"; outcome: string }>([
    { says: "older than the change", said: { cause: "already_there", cause_evidence: old("CREATE OR REPLACE FUNCTION public.admin_get_hygiene()", 1, "db/x.sql") }, list: "pre_existing", outcome: "dropped" },
    { says: "of an open cause", said: { cause: "cannot_tell", reason: "The role that runs it is not in this snapshot." }, list: "possible", outcome: "raised" },
    { says: "of an open cause and only a note", said: { cause: "cannot_tell", tier: "observation" }, list: "observations", outcome: "raised" },
  ])("14. $says has one disposition, and neither the review nor a replay blocks on it", async ({ said, list, outcome }) => {
    const repo = commits({ "db/x.sql": SQL }, { "db/x.sql": REFORMATTED });
    const { result, report } = await throughLibrary(repo, model([], { c1: { title: "Function runs with open rights", ...said } }));
    expect(result.status, result.reason).toBe("complete");
    expect(report[list]!.map((f) => f.candidate)).toEqual(["c1"]);
    expect(result.findings).toEqual([]);
    expect(result.dispositions.map((d) => [d.candidate, d.outcome])).toEqual([["c1", outcome]]);
  }, 120_000);

  const ONE = refuted("The one role that runs it owns the table, see db/x.sql:1.", { only_implementation: true });
  it.each<{ says: string; next: Partial<VerifyVerdict>; place: string; verdict: string }>([
    { says: "is a finding once the verifier confirms it", next: { title: "Function runs with open rights" }, place: "finding confirmed", verdict: "blocked" },
    { says: "is hidden once the verifier has read the others", next: refuted("Every role that runs it owns the table, see db/x.sql:1."), place: "hidden refuted", verdict: "passed" },
    { says: "is listed as not reviewed when the verifier insists", next: ONE, place: "not_verified answer_rejected", verdict: "blocked" },
  ])("10. refuted by one implementation, it goes back, and $says", async ({ next, place, verdict }) => {
    const r = await review(commits({ "db/x.sql": SQL }, { "db/x.sql": REFORMATTED }), [], (sent) => ({ c1: sent.includes("candidate c1.only_implementation: ") ? next : ONE }));
    expect(r.corrections[0]).toMatch(/^candidate c1\.only_implementation: .*confirm it.*other implementations/i);
    expect([r.places, r.report.verdict]).toEqual([{ c1: place }, verdict]);
  }, 120_000);

  it("11. an owner's rule refutes it, whatever the verifier opened", async () => {
    const rule = "Every function in db runs with the rights of its owner.";
    const r = await review(commits({ "db/x.sql": SQL }, { "db/x.sql": REFORMATTED }), [], { c1: refuted(`repo instructions: "${rule}"`, { only_implementation: true }) }, rule);
    expect([r.corrections, r.places]).toEqual([[], { c1: "hidden refuted" }]);
  }, 120_000);
});

it("17. an issue the first reviewer called older is listed once when the second reviewer reports it", async () => {
  const also: Raised = { at: "src/pay.ts:2", quote: "let amount = 0;", title: "Starts from a rounded zero" };
  const first = model([PAST_END, also], { [PAST_END.title]: { cause: "already_there", cause_evidence: old() }, [also.title]: { cause: "already_there", cause_evidence: old("let sum = 0;", 2) } });
  const second = fixtureModel({ model: "second-model", findings: [{ severity: "major", category: "bug", confidence: 0.9, file_path: "src/pay.ts", line_number: 3, title: "Off by one in the total", ...PROSE, source: null, candidate: null }] });
  const alone = await throughLibrary(rename(), first);
  expect([alone.result.status, titles(alone.report["findings"]), titles(alone.report["pre_existing"])]).toEqual(["complete", [], [also.title, PAST_END.title]]);
  const both = await throughLibrary(rename(), first, { secondReviewer: second });
  expect([both.result.status, titles(both.report["findings"]), titles(both.report["pre_existing"])]).toEqual(["complete_blocking", ["Off by one in the total"], [also.title]]);
}, 240_000);

// The check of one answer, on a real change with every kind of file in it.
const LONG = Array.from({ length: 30 }, (_, i) => `const line${i + 1} = ${i + 1};\n`);
const BEFORE: Files = {
  "src/edit.ts": `${LONG.slice(0, 20).join("")}const oldName = load();\n${LONG.slice(20).join("")}`,
  "src/was.ts": `const alpha = 1;\nconst beta = open();\nconst gamma = 3;\n${LONG.join("")}`,
  "src/gone.ts": "const lost = open();\nconst also = 2;\nexport {};\n",
  "src/same.ts": "const shared = open();\n",
  "src/near.ts": "load();\nconst two = 2;\nconst three = load();\nconst four = 4;\nconst five = 5;\nconst six = read();\n",
};
const kinds = () => commits(BEFORE, {
  // Ten lines come in above, line 31 is renamed, and line 34 is new.
  "src/edit.ts": `${Array.from({ length: 10 }, (_, i) => `const fresh${i + 1} = 0;\n`).join("")}${BEFORE["src/edit.ts"]!.replace("oldName", "newName").replace("= 22;\n", "= 22;\nconst extra = open();\n")}`,
  "src/now.ts": BEFORE["src/was.ts"]!.replace("beta", "delta"),
  "src/new.ts": "const added = open();\nexport {};\n",
  // Three edits, each with one line between: line 1, lines 3 and 4, and line 6.
  "src/near.ts": "open();\nconst two = 2;\nconst tres = load();\nconst cuatro = 4;\nconst five = 5;\nconst seis = read();\n",
  // Line 5 comes from the file that goes, line 10 is a copy of one that stays.
  "src/parts.ts": `${LONG.slice(0, 4).join("")}const lost = open();\n${LONG.slice(4, 8).join("")}const shared = open();\n`,
}, [["mv", "src/was.ts", "src/now.ts"], ["rm", "-q", "src/gone.ts"]]);

type Checked = { change: Change; dir: string; impact?: ImpactSummary };
let real: Promise<Checked> | undefined;
const checked = async ({ dir, base }: Repo): Promise<Checked> => ({ dir, change: await getChange({ repoRoot: dir, scope: { base }, exclude: [], tempRoot: tempDir("oq-cause-tmp-") }) });
const realChange = (): Promise<Checked> => (real ??= checked(kinds()));

const finder = (n: number, over: Raised): Extract<VerifyCandidate, { kind: "finder" }> => ({ id: `k${n}`, kind: "finder", foundBy: ["finder:u1:all"], candidate: raisedBy(over) });
const EDITED: Raised = { at: "src/edit.ts:31", quote: "const newName = load();", title: "Load can fail" };
const saidOf = (c: Extract<VerifyCandidate, { kind: "finder" }>, over: Partial<VerifyVerdict> = {}): VerifyVerdict => ({
  id: c.id, verdict: "confirmed", reason: "src/edit.ts:31 shows the defect.", severity: "major", category: "bug", confidence: 0.9, file_path: c.candidate.file_path, line_number: c.candidate.line_number, title: c.candidate.title, ...PROSE, tier: "finding", effect: "wrong_result", ...over,
});
function check({ change, dir, impact }: Checked, items: Extract<VerifyCandidate, { kind: "finder" }>[], verdicts: unknown[]) {
  const batch = { file: items[0]!.candidate.file_path, hunks: [], candidates: items };
  const once = (value: unknown) => checkVerifyAnswer(value, batch, change, snapshotText(dir), lineCounter(dir), undefined, undefined, impact);
  const first = once({ version: "verify-2", change_id: change.id, verdicts });
  // 16. An answer that passed is saved, and read again when the review resumes.
  if (first.errors.length === 0) expect(once(JSON.parse(JSON.stringify(first.answer)))).toMatchObject({ errors: [], answer: JSON.parse(JSON.stringify(first.answer)) });
  return { errors: first.errors, verdicts: first.answer.verdicts };
}

describe("the old line a verifier quotes", () => {
  const item = finder(1, EDITED);
  it.each<[string, NonNullable<VerifyVerdict["cause_evidence"]>, string | null]>([
    ["4. a removed line", old("const oldName = load();", 21, "src/edit.ts"), null],
    ["4. a removed line, two lines off and spaced differently", old("const  oldName =  load();", 23, "src/edit.ts"), null],
    ["4. an unchanged line at its old number", old("const line5 = 5;", 5, "src/edit.ts"), null],
    ["4. a renamed file by its new name", old("const beta = open();", 2, "src/now.ts"), null],
    ["4. a renamed file by its old name", old("const beta = open();", 2, "src/was.ts"), null],
    ["4. an unchanged line of a renamed file, by its old name", old("const gamma = 3;", 3, "src/was.ts"), null],
    ["4. a deleted file", old("const lost = open();", 1, "src/gone.ts"), null],
    ["4. a file the change does not touch", old("const shared = open();", 1, "src/same.ts"), null],
    ["3. a line that was never there", old("const oldName = guard(load());", 21, "src/edit.ts"), "src/edit.ts:21"],
    ["3. a line only the change has", old("const newName = load();", 21, "src/edit.ts"), "src/edit.ts:21"],
    ["3. an unchanged line at its new number", old("const line5 = 5;", 15, "src/edit.ts"), "src/edit.ts:15"],
    ["3. a file the change adds", old("const added = open();", 1, "src/new.ts"), "src/new.ts"],
    ["3. a file that is nowhere", old("const lost = open();", 1, "src/nowhere.ts"), "src/nowhere.ts"],
    ["3. a quote with no word in it", old(";", 21, "src/edit.ts"), "src/edit.ts:21"],
  ])("%s", async (_name, cause_evidence, wrong) => {
    const kept = check(await realChange(), [item], [saidOf(item, { cause: "this_change", cause_evidence })]);
    expect([kept.errors, kept.verdicts[0]!.cause_evidence]).toEqual([[], wrong === null ? cause_evidence : undefined]);
    if (wrong === null) return;
    const { errors } = check(await realChange(), [item], [saidOf(item, { cause: "already_there", cause_evidence })]);
    expect(errors).toEqual([expect.stringContaining(`candidate k1.cause_evidence: evidence ${wrong}`)]);
  });

  const at = (place: string, quote: string) => finder(1, { at: place, quote, title: "Can fail" });
  const renamed = at("src/now.ts:2", "const delta = open();");
  const extra = at("src/edit.ts:34", "const extra = open();");
  const near = at("src/near.ts:3", "const tres = load();");
  it.each<[string, ReturnType<typeof finder>, VerifyVerdict["cause_evidence"] | null, boolean, Partial<VerifyVerdict>?]>([
    ["the line it replaces", item, old("const oldName = load();", 21, "src/edit.ts"), true],
    ["the line it replaces, in a renamed file by its old name", renamed, old("const beta = open();", 2, "src/was.ts"), true],
    ["the line it replaces, in a renamed file by its new name", renamed, old("const beta = open();", 2, "src/now.ts"), true],
    ["the line it replaces, for a range that holds it", finder(1, { at: "src/edit.ts:30", quote: "const line20 = 20;", title: "Can fail", line_end: 32 }), old("const oldName = load();", 21, "src/edit.ts"), true, { line_number: 31 }],
    ["the line that was moved there from another file", at("src/parts.ts:5", "const lost = open();"), old("const lost = open();", 1, "src/gone.ts"), true],
    ["the line it replaces, two lines off", near, old("const three = load();", 5, "src/near.ts"), true],
    ["a part of the line it replaces", near, old("three = load()", 3, "src/near.ts"), true],
    ["both lines of the edit it is in", near, old("const three = load();\nconst four = 4;", 3, "src/near.ts"), true],
    ["the line another edit replaced just below", near, old("const six = read();", 6, "src/near.ts"), false],
    ["the line another edit replaced just above, though its own holds the same words", near, old("load();", 1, "src/near.ts"), false],
    ["a line beside it that did not change", item, old("const line20 = 20;", 20, "src/edit.ts"), false],
    ["the line replaced just above a new one", extra, old("const oldName = load();", 21, "src/edit.ts"), false],
    ["the line replaced where the verifier put its answer", extra, old("const oldName = load();", 21, "src/edit.ts"), false, { line_number: 31 }],
    ["a line that was only copied there", at("src/parts.ts:10", "const shared = open();"), old("const shared = open();", 1, "src/same.ts"), false],
    ["words that a removed line shares with it", at("src/new.ts:1", "const added = open();"), old("= open();", 1, "src/gone.ts"), false],
    ["a removed line that any file can have", finder(1, { at: "src/new.ts:1", quote: "const added = open();", title: "Can fail", line_end: 2 }), old("export {};", 3, "src/gone.ts"), false],
    ["a removed line of other code", at("src/new.ts:1", "const added = open();"), old("const lost = open();", 1, "src/gone.ts"), false],
    ["a line elsewhere in the same file", item, old("const line5 = 5;", 5, "src/edit.ts"), false],
    ["a line of a file the change does not touch", item, old("const shared = open();", 1, "src/same.ts"), false],
    ["a line of the new code", item, { ...old("const newName = load();", 31, "src/edit.ts"), side: "head" }, false],
    ["no line at all", item, null, false],
  ])("18. is it the old version of this code: %s", async (_name, candidate, cause_evidence, right, elsewhere) => {
    const { errors, verdicts } = check(await realChange(), [candidate], [saidOf(candidate, { cause: "already_there", ...(cause_evidence ? { cause_evidence } : {}), ...elsewhere })]);
    expect([errors.length, verdicts[0]!.cause]).toEqual(right ? [0, "already_there"] : [1, undefined]);
    // The answer goes back with both ways out, so new code is not called open.
    if (!right) expect(errors[0]).toMatch(/^candidate k1\.cause_evidence: .*`this_change`.*`cannot_tell`/);
  });

  it("18. a disproved defect on a line the change left alone still needs a line that disproves it", async () => {
    const left = at("src/edit.ts:37", "const line25 = 25;");
    const said = refuted("It was so before.", { cause: "already_there", cause_evidence: old("const line25 = 25;", 26, "src/edit.ts") });
    const alone = check(await realChange(), [left], [saidOf(left, said)]).verdicts[0];
    expect(alone).toMatchObject({ verdict: "unresolved", cause: undefined });
    const cited = check(await realChange(), [left], [saidOf(left, { ...said, reason: "It was so before, and src/edit.ts:33 guards it." })]).verdicts[0];
    expect(cited).toMatchObject({ verdict: "refuted", cause: undefined });
  });

  let added: Promise<Checked> | undefined;
  const onlyAdds = (): Promise<Checked> => (added ??= checked(commits({ "src/same.ts": BEFORE["src/same.ts"]! }, { "src/same.ts": `${BEFORE["src/same.ts"]}const more = open();\n`, "src/new.ts": "const added = open();\n" })));
  const inNew = at("src/new.ts:1", "const added = open();");
  it.each<[string, () => Promise<Checked>, typeof inNew, Partial<VerifyVerdict>, boolean]>([
    ["a new file, when nothing is removed", onlyAdds, inNew, { cause: "cannot_tell" }, false],
    ["a new file, when nothing is removed, called older", onlyAdds, inNew, { cause: "already_there", cause_evidence: old("const added = open();", 1, "src/new.ts") }, false],
    ["a new file, when code is removed elsewhere", realChange, inNew, { cause: "cannot_tell" }, true],
    ["a new line in an older file", onlyAdds, at("src/same.ts:2", "const more = open();"), { cause: "cannot_tell" }, true],
  ])("19. can the cause be open in %s", async (_name, on, candidate, said, open) => {
    const { errors, verdicts } = check(await on(), [candidate], [saidOf(candidate, said)]);
    expect(errors).toEqual(open ? [] : [expect.stringMatching(/^candidate k1\.cause: .*src\/new\.ts.*`this_change`$/)]);
    expect(verdicts[0]!.cause).toBe(open ? "cannot_tell" : undefined);
  });

  it("19. a style note there costs no other round", async () => {
    const { errors, verdicts } = check(await onlyAdds(), [inNew], [saidOf(inNew, { cause: "cannot_tell", tier: "observation", severity: "nitpick", effect: "reader_only" })]);
    expect([errors, verdicts[0]]).toEqual([[], expect.objectContaining({ verdict: "confirmed", tier: "observation", cause: undefined })]);
  });

  // The word of a verifier that hides nothing by itself is not worth another
  // round: what is false in it is left out, and the rest stands.
  const made = old("never written", 21, "src/edit.ts");
  const true_ = old("const oldName = load();", 21, "src/edit.ts");
  it.each<[string, Partial<VerifyVerdict>, Partial<VerifyVerdict>]>([
    ["a finding of this change keeps a true quote", { cause: "this_change", cause_evidence: true_ }, { verdict: "confirmed", cause: "this_change", cause_evidence: true_ }],
    ["a finding of this change loses a false quote, and stays a finding", { cause: "this_change", cause_evidence: made }, { verdict: "confirmed", cause: "this_change", cause_evidence: undefined }],
    ["a true quote of the new code is kept", { cause: "this_change", cause_evidence: { ...old("const newName = load();", 31, "src/edit.ts"), side: "head" } }, { cause_evidence: { ...old("const newName = load();", 31, "src/edit.ts"), side: "head" } }],
    ["an open cause needs no quote", { cause: "cannot_tell" }, { verdict: "confirmed", cause: "cannot_tell" }],
    ["a disproved defect that is older too stays so on a line that disproves it", refuted("It was so before, and src/edit.ts:33 guards it.", { cause: "already_there", cause_evidence: true_ }), { verdict: "refuted", cause: "already_there" }],
    ["a disproof on a true old line alone is an open question, and no older defect", refuted("It was so before.", { cause: "already_there", cause_evidence: true_ }), { verdict: "unresolved", cause: undefined, cause_evidence: undefined }],
    ["a disproof by one implementation is one too, older or not", refuted("It was so before, and src/edit.ts:33 guards it.", { cause: "already_there", cause_evidence: true_, only_implementation: true }), { verdict: "unresolved", cause: undefined, cause_evidence: undefined }],
    ["an unsettled defect with a true old line is no older defect", { verdict: "unresolved", cause: "already_there", cause_evidence: true_ }, { verdict: "unresolved", cause: undefined, cause_evidence: undefined }],
    ["a disproved defect with a false old line is only as good as its other proof", refuted("It was so before.", { cause: "already_there", cause_evidence: made }), { verdict: "unresolved", cause: undefined, cause_evidence: undefined }],
    ["an unsettled defect with a false old line stays unsettled", { verdict: "unresolved", cause: "already_there", cause_evidence: made }, { verdict: "unresolved", cause: undefined }],
    ["nulls are read as left out", { cause: null, cause_evidence: null, disproved_step: null, only_implementation: null, same_fix: null } as never, { verdict: "confirmed", cause: undefined, cause_evidence: undefined }],
  ])("3, 5, 6. %s", async (_name, said, expected) => {
    const { errors, verdicts } = check(await realChange(), [item], [saidOf(item, said)]);
    expect(errors).toEqual([]);
    for (const [field, value] of Object.entries(expected)) expect(verdicts[0]![field as keyof VerifyVerdict], field).toEqual(value);
  });

  it("a cause the answer shape does not name is an error, never a guess", async () => {
    expect(check(await realChange(), [item], [{ ...saidOf(item), cause: "introduced" }]).errors.join()).toContain("cause");
  });
});

// A change, with the graph's own view of it.
const graphOf = async ({ dir, base }: Repo): Promise<Checked> => {
  const change = await getChange({ repoRoot: dir, scope: { base }, exclude: [], tempRoot: tempDir("oq-cause-tmp-") });
  const graph = await buildGraph({ repoRoot: dir, files: change.changedPaths, base: { sha: change.baseSha, files: change.files } });
  return { dir, change, impact: detectImpact(graph, change) };
};

describe("which refutations rest on callers", () => {
  const item = finder(1, ON_NULL);
  let whole: Promise<Checked> | undefined;
  let short: Promise<Checked> | undefined;
  const verdictOf = async (on: Promise<Checked>, said: Partial<VerifyVerdict>) => {
    const { errors, verdicts } = check(await on, [item], [saidOf(item, said)]);
    expect(errors).toEqual([]);
    return verdicts[0]!.verdict;
  };
  // src/a.ts:4 is the one real caller; src/parse.ts:1 is not a caller at all.
  it.each<[string, Partial<VerifyVerdict>, "refuted" | "unresolved", "refuted" | "unresolved"]>([
    ["7. no caller", refuted("No caller passes a missing text (src/a.ts:4)."), "refuted", "unresolved"],
    ["7. none of the callers", refuted("None of the callers can pass one, see src/a.ts:4."), "refuted", "unresolved"],
    ["7. every call site", refuted("Every known call site passes a literal: src/a.ts:4."), "refuted", "unresolved"],
    ["7. the only caller", refuted("The only caller, src/a.ts:4, passes a literal."), "refuted", "unresolved"],
    ["7. never called", refuted("It is never called with a missing text; src/a.ts:4 passes a literal."), "refuted", "unresolved"],
    ["7. only called from", refuted("It is only called from src/a.ts:4, with a literal."), "refuted", "unresolved"],
    ["7. nothing calls it", refuted("Nothing calls it with a missing text, see src/a.ts:4."), "refuted", "unresolved"],
    ["7. callers always", refuted("Its callers always pass a literal (src/a.ts:4)."), "refuted", "unresolved"],
    ["7. all_sites_safe", refuted("all_sites_safe: src/a.ts:4."), "refuted", "unresolved"],
    ["7. the brief's own words", refuted("callers checked: src/a.ts:4 passes a literal."), "refuted", "unresolved"],
    ["7. the caller at a line", refuted("The caller at src/a.ts:4 passes a literal."), "refuted", "unresolved"],
    ["7. not from any caller", refuted("It cannot be reached with a missing text from any caller, see src/a.ts:4."), "refuted", "unresolved"],
    ["7. the caller named as a line relied on", refuted("No caller passes a missing text.", { relied_on: [{ file_path: "src/a.ts", line_number: 3 }] }), "refuted", "unresolved"],
    ["7. a real caller nobody read", refuted("No caller passes a missing text, by the type at src/parse.ts:1."), "unresolved", "unresolved"],
    ["9. a guard in the code itself", refuted("The type at src/parse.ts:1 rules a missing text out."), "refuted", "refuted"],
    ["9. a guard the caller would see", refuted("src/parse.ts:1 rejects it before the caller sees a result."), "refuted", "refuted"],
    ["9. an error that stops before the caller", refuted("src/parse.ts:1 catches it, so no error reaches the caller."), "refuted", "refuted"],
    ["9. what every caller gets back", refuted("src/parse.ts:1 copies it, so each caller gets its own."), "refuted", "refuted"],
    ["10. one implementation, whatever the graph says", refuted("src/a.ts:4 is the one user.", { only_implementation: true }), "unresolved", "unresolved"],
  ])("%s", async (_name, said, complete, incomplete) => {
    whole ??= graphOf(parsed(MENTIONS));
    short ??= graphOf(parsed(AS_VALUE));
    expect(await verdictOf(whole, said)).toBe(complete);
    expect(await verdictOf(short, said)).toBe(incomplete);
  }, 60_000);

  // Two calls each: outside any function, in one function behind a guard, and in
  // one function and the one inside it.
  const CALLS = {
    "a file": 'export const first = parse("12");\nexport const second = parse("7");\n',
    "a function": 'export function price(text?: string): number {\n  if (!text) return 0;\n  const net = parse(text);\n  return net + parse("7");\n}\n',
    "nested functions": 'export function price(): number {\n  const read = (text: string): number => {\n    return parse(text);\n  };\n  return read("1") + parse("7");\n}\n',
  };
  const graphs = new Map<string, Promise<Checked>>();
  it.each<[keyof typeof CALLS, string, number[], number | null]>([
    ["a file", "one call", [3], 4],
    ["a file", "both calls", [3, 4], null],
    ["a function", "one call", [5], 6],
    ["a function", "both calls", [5, 6], null],
    ["a function", "the guard before them", [4], null],
    ["a function", "the guard and one call", [4, 5], null],
    ["nested functions", "the inner call", [5], 7],
    ["nested functions", "the outer call", [7], 5],
    ["nested functions", "both calls", [5, 7], null],
  ])("7. of two calls in %s, naming %s", async (where, _name, lines, open) => {
    const on = graphs.get(where) ?? graphOf(parsed({ "src/a.ts": `import { parse } from "./parse";\n\n${CALLS[where]}` }));
    graphs.set(where, on);
    const reason = `No caller passes a missing text, see ${lines.map((n) => `src/a.ts:${n}`).join(" and ")}.`;
    const { errors, verdicts } = check(await on, [item], [saidOf(item, refuted(reason))]);
    expect(errors).toEqual([]);
    expect(verdicts[0]).toMatchObject(open === null ? { verdict: "refuted", reason } : { verdict: "unresolved", reason: `Can the call to \`parse\` at src/a.ts:${open} trigger it? The verifier did not name it: ${reason}` });
  }, 60_000);

  it("7. a function the change removes is known by its name", async () => {
    const files: Files = { "src/tool.ts": "export function kept(): number {\n  return 1;\n}\n\nexport function dropped(): number {\n  return 2;\n}\n", "src/table.ts": 'import * as tool from "./tool";\n\nexport const run = (name: string): unknown => (tool as never)[name];\n' };
    const on = await graphOf(commits(files, { "src/tool.ts": "export function kept(): number {\n  return 1;\n}\n" }));
    const gone = finder(1, { at: "src/tool.ts:3", quote: "}", title: "Removing dropped breaks its users" });
    const { errors, verdicts } = check(on, [gone], [saidOf(gone, refuted("No caller of dropped is left, see src/table.ts:1."))]);
    expect(errors).toEqual([]);
    expect(verdicts[0]).toMatchObject({ verdict: "unresolved", reason: expect.stringContaining("`dropped`") });
  }, 60_000);

  it("keeps the rule it had when the graph did not run or does not know the line", async () => {
    const { dir, change, impact } = await graphOf(parsed(AS_VALUE));
    const said = refuted("No caller passes a missing text (src/a.ts:4).");
    expect(await verdictOf(Promise.resolve({ dir, change }), said)).toBe("refuted");
    expect(await verdictOf(Promise.resolve({ dir, change, impact: { ...impact!, status: "off", symbols: [], touched: [], callers: [], unknown: { ...impact!.unknown, floor: true, seeds: [] } } }), said)).toBe("refuted");
    expect(await verdictOf(Promise.resolve({ dir, change }), refuted("No caller passes a missing text."))).toBe("unresolved");
  }, 60_000);
});

describe("which duplicates share one repair", () => {
  const EDIT = "Check load() once in the shared reader.";
  // Candidates on lines of one file, or of another one.
  const on = (n: number, at: string, over: Partial<FindCandidate> = {}) => finder(n, { at, quote: "x", title: `Problem ${n}`, evidence: [], ...over });
  const folds = async (items: [ReturnType<typeof on>, ReturnType<typeof on>], same_fix?: string | null, more: Partial<VerifyVerdict> = {}) => {
    const { errors, verdicts } = check(await realChange(), items, [saidOf(items[0]), saidOf(items[1], { duplicate_of: "k1", ...(same_fix === undefined ? {} : { same_fix: same_fix as string }), ...more })]);
    expect(errors).toEqual([]);
    return verdicts[1]!.duplicate_of ?? null;
  };
  it.each<[string, string, string, Partial<FindCandidate>, "k1" | null]>([
    ["the same line", "src/edit.ts:1", "src/edit.ts:1", {}, "k1"],
    ["five lines apart", "src/edit.ts:1", "src/edit.ts:6", {}, "k1"],
    ["12. six lines apart", "src/edit.ts:1", "src/edit.ts:7", {}, null],
    ["far apart, but the first one's range reaches the second", "src/edit.ts:1", "src/edit.ts:10", { line_end: 6 }, "k1"],
    ["12. the same line of another file", "src/edit.ts:1", "src/new.ts:1", {}, null],
  ])("%s, with no edit named", async (_name, first, second, range, into) => {
    expect(await folds([on(1, first, range), on(2, second)])).toBe(into);
    // 13. With the edit named, they fold wherever they are.
    expect(await folds([on(1, first, range), on(2, second)], EDIT)).toBe("k1");
  });

  it.each([null, "", "  ", "same", "Same fix.", "yes", "n/a", "One edit fixes both.", "The same change repairs both of these candidates", "k1 and k2", "Fix it"])("12. %j names no edit", async (same_fix) => {
    expect(await folds([on(1, "src/edit.ts:1"), on(2, "src/new.ts:1")], same_fix)).toBeNull();
  });
  it.each(["Escape q.", "Clamp the index in read()", EDIT])("13. %j names one", async (same_fix) => {
    expect(await folds([on(1, "src/edit.ts:1"), on(2, "src/new.ts:1")], same_fix)).toBe("k1");
  });

  it("12. a candidate that stands on its own again is held to the checks of a finding of its own", async () => {
    const long = { problem: "One thing is wrong. So is another. And a third." };
    const items = [on(1, "src/edit.ts:1"), on(2, "src/new.ts:1")];
    const { change, dir } = await realChange();
    const answer = { version: "verify-2", change_id: change.id, verdicts: [saidOf(items[0]!), saidOf(items[1]!, { duplicate_of: "k1", ...long })] };
    const out = checkVerifyAnswer(answer, { file: "src/edit.ts", hunks: [], candidates: items }, change, snapshotText(dir), lineCounter(dir));
    expect(out.lengthErrors).toEqual([expect.stringContaining("candidate k2.problem")]);
  });

  it("12. two far candidates that name each other are two bugs, and a near circle is still refused", async () => {
    const both = (at: string) => [on(1, "src/edit.ts:1"), on(2, at)];
    const circle = async (items: ReturnType<typeof on>[]) => check(await realChange(), items, [saidOf(items[0]!, { duplicate_of: "k2" }), saidOf(items[1]!, { duplicate_of: "k1" })]);
    const far = await circle(both("src/new.ts:1"));
    expect([far.errors, far.verdicts.map((v) => v.duplicate_of ?? null)]).toEqual([[], [null, null]]);
    expect((await circle(both("src/edit.ts:2"))).errors.join()).toContain("cycle");
  });
});

it("14. the saved answer of a review with older and open defects blocks nothing when it is checked again", async () => {
  const repo = rename();
  const open: Raised = { at: "src/pay.ts:2", quote: "let amount = 0;", title: "Starts from a rounded zero" };
  const r = await review(repo, [PAST_END, open], { [PAST_END.title]: { cause: "already_there", cause_evidence: old() }, [open.title]: { cause: "cannot_tell", reason: "The currency is not in this snapshot." } });
  expect(r.places).toEqual({ k1: "hidden already_there", k2: "possible cannot_tell" });
  const change = await getChange({ repoRoot: repo.dir, scope: { base: repo.base }, exclude: [], tempRoot: tempDir("oq-cause-tmp-") });
  const again = checkSubmission({
    change, scan: { candidates: [], scanners: [], fixturesDropped: 0, secretFingerprints: [] }, manifest: { version: 1, change_id: change.id, config_hash: "", created_at: "", lenses: [] }, config: makeConfig({ blockOnSeverity: "major" }),
    submission: { ...(r.submission as object), change_id: change.id }, lineCount: lineCounter(repo.dir),
  });
  expect(again.ok && [again.report.verdict, titles(again.report.findings)]).toEqual(["passed", []]);
}, 120_000);
