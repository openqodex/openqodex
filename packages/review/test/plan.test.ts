// The upfront review plan: which finder session reads which part of a change.
// It is made before any model call, from the sizes of the diff and the facts
// of the code graph. The diffs here are real diff text measured by the real
// inventory; the graph's facts are written by hand for the table of rules, and
// built by the real graph for one change, so the table cannot drift from it.
//
// Failures guarded, written before the code:
//  1. A test, a docs, a build file or a lockfile shares a unit with source and
//     takes its finder's attention.
//  2. Files that call each other land in different units, because only the
//     folder counts.
//  3. A unit is called risky by a file name, or a risky one is missed: one row
//     per fact of the graph.
//  4. A change of 86 files starts more finder sessions than its ten minutes
//     hold.
//  5. Under that pressure a risky unit grows while a normal one still could.
//  6. A changed hunk is in no unit or in two, however hard the plan is squeezed.
//  7. A file read in a grown unit is not named, or one read closely is.
//  8. A giant source file is one unit, or is cut inside a line.
//  9. A trivial deletion takes a finder session.
// 10. The second look of --deep makes the units coarser, or runs past twice
//     the time.
// 11. The order the graph lists its facts in changes the plan.
// 12. A source unit does not know the changed tests of its files.
// 13. A unit of many small hunks passes the brief's size limit: no brief is
//     rendered while planning, so nothing else would notice.
// 14. The time a review may take, the half of it its finders get, or the
//     sessions the machine can run at once do not reach the plan.
// 15. Long instructions leave each few KB of the change a session of its own.
// 16. A plan a little over its time grows its units far more than it must, and
//     reads the change less closely than its time allows.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, buildFindBrief, fileKind, getChange } from "@openqodex/core";
import type { Change, HunkRef, ImpactEdge, ImpactSummary, ImpactSymbol, ReviewUnit } from "@openqodex/core";
import { buildGraph, detectImpact, emptyImpact } from "@openqodex/graph";
import { makeLineSet } from "../../../tests/line-set.mjs";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";
import { planReview } from "../src/plan.js";
import { MAX_BRIEF_BYTES, obligations, partBudget } from "../src/units.js";
import { git } from "./repos.js";

afterAll(removeTempDirs);

const KB = 1024;
// The sessions that run at once unless a test says otherwise.
const LANES = 4;

// ---------- a change of real diff text ----------

// `hunks` places of `lines` rewritten lines each, 100 bytes a line. The first
// hunk starts at line 1, the next 40 lines after the end of the one before.
type Edit = { hunks?: number; lines?: number };
const startOf = (n: number, lines: number) => 1 + n * (lines + 40);

function changeOf(files: Record<string, Edit | "blank deletion">): Change {
  const paths = Object.keys(files);
  const coverage: Change["coverage"] = new Map();
  const deletionPoints: Change["deletionPoints"] = new Map();
  const diffs = paths.map((path) => {
    const edit = files[path]!;
    const head = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n`;
    if (edit === "blank deletion") {
      deletionPoints.set(path, [{ after: 5, lines: 1, anchors: [5, 6] }]);
      return { path, text: `${head}@@ -5,3 +5,2 @@\n kept\n-\n kept\n` };
    }
    const { hunks = 1, lines = 1 } = edit;
    const starts = Array.from({ length: hunks }, (_, n) => startOf(n, lines));
    coverage.set(path, makeLineSet(starts.flatMap((start) => Array.from({ length: lines }, (_, i) => start + i))));
    return { path, text: head + starts.map((start) => `@@ -${start},${lines} +${start},${lines} @@\n${"-old\n".repeat(lines)}${`+${"x".repeat(98)}\n`.repeat(lines)}`).join("") };
  });
  return {
    repoRoot: "/tmp/repo", baseRef: "main", baseSha: "b".repeat(40), id: "a".repeat(64), shortId: "a".repeat(12),
    files: paths.map((path) => ({ path, status: "modified", oldPath: null, binary: false })), changedPaths: paths,
    coverage, deletionPoints, diff: "", diffs, notReviewed: [], stats: { files: paths.length, additions: 0, deletions: 0 },
  };
}

type Over = Partial<Parameters<typeof planReview>[0]>;
function plan(files: Parameters<typeof changeOf>[0], over: Over = {}) {
  const change = changeOf(files);
  const hunks = obligations(change, () => null);
  return { change, hunks, ...planReview({ change, hunks, lanes: LANES, ...over }) };
}

const filesOf = (units: readonly ReviewUnit[]) => units.map((u) => [...u.files].sort());
const unitOf = (units: readonly ReviewUnit[], path: string) => units.find((u) => u.files.includes(path))!;
// The units a finder session reads: one of trivial deletions alone starts none.
const read = (units: readonly ReviewUnit[]) => units.filter((u) => !u.hunks.every((h) => h.exempt));

// Every hunk that needs a look is in exactly one unit, and none is made up.
function expectCovered(units: readonly ReviewUnit[], hunks: readonly HunkRef[]) {
  const placed = units.flatMap((u) => u.hunks.map((h) => h.id));
  expect(new Set(placed).size).toBe(placed.length);
  expect([...placed].sort()).toEqual(hunks.map((h) => h.id).sort());
  for (const unit of units) {
    expect([...new Set(unit.hunks.map((h) => h.path))].sort()).toEqual([...unit.files].sort());
    expect(unit.diffBytes).toBe(unit.hunks.reduce((n, h) => n + h.bytes!, 0));
  }
  expect(units.map((u) => u.id)).toEqual(units.map((_, i) => `u${i + 1}`));
}

// ---------- the code graph's facts, written by hand ----------

const symbol = (file: string, name: string, startLine: number, endLine: number, over: Partial<ImpactSymbol> = {}): ImpactSymbol => ({ id: `${file}#${name}@function:${startLine}`, file, name, kind: "function", startLine, endLine, snapshot: "current", ...over });
const calls = (from: ImpactSymbol, to: ImpactSymbol, line: number): ImpactEdge => ({ from: from.id, to: to.id, kind: "calls", sites: [{ file: from.file, line, column: 1, tier: "certain", evidence: "import", via: null, note: null, rule: "import" }] });
const facts = (over: Partial<ImpactSummary>): ImpactSummary => ({ ...emptyImpact("off", ""), status: "ok", reasons: [], ...over, unknown: { ...emptyImpact("off", "").unknown, floor: false, ...over.unknown } });
const floor = (seed: ImpactSymbol, short: boolean) => ({ seed: seed.id, floor: short, reasons: short ? ["A call could not be bound."] : [] });

// Files that call the next one of a list, line 1 calling line 1.
function linked(...chains: string[][]): ImpactSummary {
  const symbols = new Map(chains.flat().map((path) => [path, symbol(path, "run", 1, 1)]));
  const edges = chains.flatMap((chain) => chain.slice(1).map((to, i) => calls(symbols.get(chain[i]!)!, symbols.get(to)!, 1)));
  return facts({ symbols: [...symbols.values()], touched: [...symbols.values()].map((s) => s.id), callers: edges.map((edge) => ({ seed: edge.to, edges: [edge] })) });
}

describe("what shares a unit", () => {
  it("puts a test, prose, a workflow or a lockfile in the source's unit", () => {
    const { units, hunks } = plan({
      "src/pay.ts": {}, "src/cart.ts": {}, "src/pay.test.ts": {}, "test/helpers.ts": {}, "README.md": {}, "docs/pay.md": {}, "pnpm-lock.yaml": {}, "package.json": {}, ".github/workflows/ci.yml": {}, "docs/example.ts": {},
    });
    expect(units.map((u) => [u.kind, [...u.files].sort()])).toEqual([
      ["source", ["docs/example.ts", "src/cart.ts", "src/pay.ts"]],
      ["build", [".github/workflows/ci.yml", "package.json"]],
      ["test", ["src/pay.test.ts", "test/helpers.ts"]],
      ["docs", ["README.md", "docs/pay.md", "pnpm-lock.yaml"]],
    ]);
    expectCovered(units, hunks);
  });

  it("splits files that call each other, because their folders differ", () => {
    // 5 KB each, so a unit holds two of the four.
    const files = { "api/order.ts": { lines: 50 }, "api/user.ts": { lines: 50 }, "web/cart.ts": { lines: 50 }, "web/login.ts": { lines: 50 } };
    expect(filesOf(plan(files).units)).toEqual([["api/order.ts", "api/user.ts"], ["web/cart.ts", "web/login.ts"]]);
    expect(filesOf(plan(files, { impact: linked(["web/cart.ts", "api/order.ts"], ["web/login.ts", "api/user.ts"]) }).units)).toEqual([["api/order.ts", "web/cart.ts"], ["api/user.ts", "web/login.ts"]]);
  });

  it("joins an import's two files only when a call links them too", () => {
    const files = { "api/order.ts": { lines: 50 }, "api/user.ts": { lines: 50 }, "web/cart.ts": { lines: 50 }, "web/login.ts": { lines: 50 } };
    const imports = (from: string, to: string): ImpactEdge => ({ from, to, kind: "imports", sites: [] });
    expect(filesOf(plan(files, { impact: facts({ importers: [imports("web/cart.ts", "api/order.ts"), imports("web/login.ts", "api/user.ts")] }) }).units)).toEqual([["api/order.ts", "web/cart.ts"], ["api/user.ts", "web/login.ts"]]);
  });

  it("starts a session of its own for every small file of a small change", () => {
    const { units } = plan({ "a/one.ts": { lines: 10 }, "b/two.ts": { lines: 10 }, "c/three.ts": { lines: 10 } });
    expect(filesOf(units)).toEqual([["a/one.ts", "b/two.ts", "c/three.ts"]]);
  });

  it("gives one finder more than four source files, sixteen places or twelve KB when there is time for more finders", () => {
    const start = (files: Parameters<typeof plan>[0]) => plan(files, { lanes: 100 }).units;
    expect(filesOf(start(Object.fromEntries("abcdef".split("").map((n) => [`src/${n}.ts`, {}]))))).toEqual([["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"], ["src/e.ts", "src/f.ts"]]);
    expect(start({ "src/a.ts": { hunks: 10 }, "src/b.ts": { hunks: 10 } })).toHaveLength(2);
    expect(start({ "src/a.ts": { lines: 70 }, "src/b.ts": { lines: 70 } })).toHaveLength(2);
    // Tests, prose and build files are read in packs of 30 KB.
    expect(start({ "test/a.ts": { lines: 130 }, "test/b.ts": { lines: 130 }, "test/c.ts": { lines: 130 } }).map((u) => u.files.length)).toEqual([2, 1]);
  });
});

describe("which units are risky, one row per fact of the graph", () => {
  // src/pay.ts changes line 41 (`body`) or line 1 (`signature`) of a function
  // on lines 1 to 60. src/shop.ts is in the change too, with its line 1 changed.
  const PAY = symbol("src/pay.ts", "pay", 1, 60);
  const OLD = symbol("src/pay.ts", "refund", 1, 1, { snapshot: "base" });
  const SHOP = symbol("src/shop.ts", "shop", 1, 90);
  const ADMIN = symbol("src/admin.ts", "admin", 1, 90);
  type Fact = { impact: ImpactSummary | null; at: "signature" | "body" };
  const pay = (at: Fact["at"], callers: ImpactEdge[], short: boolean, possible: ImpactEdge[] = []): Fact => ({
    at,
    impact: facts({
      symbols: [PAY, SHOP, ADMIN], touched: [PAY.id],
      callers: callers.map((edge) => ({ seed: PAY.id, edges: [edge] })), possible: possible.map((edge) => ({ seed: PAY.id, edges: [edge] })),
      unknown: { ...emptyImpact("off", "").unknown, seeds: [floor(PAY, short)] },
    }),
  });
  const gone = (over: Partial<ImpactSymbol>, callers: ImpactEdge[]): Fact => ({ at: "signature", impact: facts({ symbols: [{ ...OLD, ...over }, SHOP, ADMIN], removed: [OLD.id], callers: callers.map((edge) => ({ seed: OLD.id, edges: [edge] })) }) });
  const exported = (now: "broken" | "retargeted" | "unchanged"): Fact => ({
    at: "signature",
    impact: facts({ exports: [{ file: "src/pay.ts", name: "pay", change: "removed", line: 1, before: null, after: null, consumers: [{ file: "src/admin.ts", line: 3, column: 1, from: ADMIN.id, now }], consumersTotal: 1 }] }),
  });

  it.each<[string, Fact, "high" | "normal"]>([
    ["a changed signature called from a file outside the change", pay("signature", [calls(ADMIN, PAY, 7)], false), "high"],
    ["a changed signature called on a line of a changed file the change left alone", pay("signature", [calls(SHOP, PAY, 50)], false), "high"],
    ["a changed signature whose one caller was changed with it", pay("signature", [calls(SHOP, PAY, 1)], false), "normal"],
    ["a changed signature an interface may call from outside the change", pay("signature", [], false, [calls(ADMIN, PAY, 7)]), "high"],
    ["a changed signature nobody calls", pay("signature", [], true), "normal"],
    ["a changed body with callers the graph cannot all see", pay("body", [calls(SHOP, PAY, 1)], true), "high"],
    ["a changed body whose callers the graph sees whole", pay("body", [calls(ADMIN, PAY, 7)], false), "normal"],
    ["a changed body nobody is seen to call", pay("body", [], true), "normal"],
    ["a removed declaration still called from outside the change", gone({}, [calls(ADMIN, OLD, 7)]), "high"],
    ["a removed declaration called only on a changed line", gone({}, [calls(SHOP, OLD, 1)]), "normal"],
    ["a declaration that only moved", gone({ movedTo: { id: "src/shop.ts#refund@function:1", file: "src/shop.ts", line: 1 } }, [calls(ADMIN, OLD, 7)]), "normal"],
    ["a public name taken away from a file that uses it", exported("broken"), "high"],
    ["a public name that now means something else to a file that uses it", exported("retargeted"), "high"],
    ["a public name whose users still reach the same definition", exported("unchanged"), "normal"],
    ["no graph at all", { at: "signature", impact: null }, "normal"],
  ])("%s", (_, { impact, at }, risk) => {
    const change = changeOf({ "src/pay.ts": { hunks: 2 }, "src/shop.ts": {} });
    // Hunk 1 is line 1, hunk 2 line 42: keep the one the row is about.
    const line = at === "signature" ? 1 : 42;
    change.coverage.set("src/pay.ts", makeLineSet([line]));
    const hunks = obligations(change, () => null);
    const { units } = planReview({ change, hunks, impact, lanes: LANES });
    expect(unitOf(units, "src/pay.ts").risk).toBe(risk);
  });

  it("marks a unit by a dangerous name, though the graph knows nothing about it", () => {
    const { units } = plan({ "src/auth/password.ts": {}, "src/payments/charge.ts": {}, "src/security/token.ts": {} });
    expect(units.map((u) => u.risk)).toEqual(["normal"]);
  });

  it("gives a test, prose or a build file a risk, though only source has callers to break", () => {
    const { units } = plan({ "test/a.ts": {}, "README.md": {}, "package.json": {} }, { impact: linked(["src/x.ts", "test/a.ts"]) });
    expect(units.map((u) => u.risk)).toEqual([undefined, undefined, undefined]);
  });

  it("reads other facts than the ones the real graph writes", async () => {
    const write = (dir: string, files: Record<string, string>) => { for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(dir, path)), { recursive: true }); writeFileSync(join(dir, path), text); } };
    const planned = async (head: Record<string, string>) => {
      const dir = tempDir("oq-plan-repo-");
      git(dir, "init", "-q", "-b", "main");
      write(dir, {
        "lib/price.ts": "export function price(cents: number): number {\n  return cents / 100;\n}\n",
        "web/cart.ts": 'import { price } from "../lib/price";\n\nexport function cart(): number {\n  return price(250);\n}\n',
        "web/note.ts": "export const note = 1;\n",
      });
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "Base");
      const base = git(dir, "rev-parse", "HEAD");
      write(dir, head);
      const change = await getChange({ repoRoot: dir, scope: { base }, exclude: [], tempRoot: tempDir("oq-plan-tmp-") });
      const graph = await buildGraph({ repoRoot: dir, files: change.changedPaths, base: { sha: change.baseSha, files: change.files } });
      return planReview({ change, hunks: obligations(change, () => null), impact: detectImpact(graph, change), lanes: LANES }).units;
    };
    const signature = "export function price(cents: number, tax: number): number {\n  return cents / 100 + tax;\n}\n";
    const updated = 'import { price } from "../lib/price";\n\nexport function cart(): number {\n  return price(250, 0);\n}\n';
    // The caller was left behind; then it was changed too, in another folder.
    expect((await planned({ "lib/price.ts": signature })).map((u) => u.risk)).toEqual(["high"]);
    const both = await planned({ "lib/price.ts": signature, "web/cart.ts": updated });
    expect(both.map((u) => [u.risk, u.files])).toEqual([["normal", ["lib/price.ts", "web/cart.ts"]]]);
    // The function is gone, and the cart still calls it.
    expect((await planned({ "lib/price.ts": "export const nothing = 0;\n" })).map((u) => u.risk)).toEqual(["high"]);
    expect((await planned({ "web/note.ts": "export const note = 2;\n" })).map((u) => u.risk)).toEqual(["normal"]);
  }, 60_000);
});

// 60 source files of 3 KB in six folders, 16 tests, 6 docs and 4 build files:
// 180 KB of source, more than 16 close looks hold beside the rest. One file of
// each folder has a caller outside the change.
const HUGE = {
  ...Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`src/part${i % 6}/file${String(i).padStart(2, "0")}.ts`, { lines: 14, hunks: 2 }])),
  ...Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`test/file${String(i).padStart(2, "0")}.test.ts`, { lines: 40 }])),
  ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`docs/page${i}.md`, { lines: 20 }])),
  "package.json": {}, "Dockerfile": {}, ".github/workflows/ci.yml": {}, "scripts/deploy.sh": { lines: 30 },
};
const RISKY = Array.from({ length: 6 }, (_, i) => `src/part${i}/file0${i}.ts`);
function callersOutside(paths: string[]): ImpactSummary {
  const outside = symbol("src/outside.ts", "main", 1, 9);
  const seeds = paths.map((path) => symbol(path, "run", 1, 10));
  return facts({ symbols: [outside, ...seeds], touched: seeds.map((s) => s.id), callers: seeds.map((s) => ({ seed: s.id, edges: [calls(outside, s, 5)] })) });
}

describe("a change of 86 files", () => {
  it("starts more finders than ten minutes hold, grows a risky unit first, loses a hunk or hides what it read coarsely", () => {
    const { units, hunks, coarse, budget } = plan(HUGE, { impact: callersOutside(RISKY) });
    expect(Object.keys(HUGE)).toHaveLength(86);
    // Four sessions at once for ten minutes, 90 seconds each, 60% of them finders.
    expect(budget).toEqual({ seconds: 600, sessions: 16 });
    expect(units.length).toBeLessThanOrEqual(16);
    expectCovered(units, hunks);
    for (const unit of units) expect(new Set(unit.files.map(fileKind)).size).toBe(1);

    const risky = units.filter((u) => u.risk === "high");
    expect(risky.flatMap((u) => u.files)).toEqual(expect.arrayContaining(RISKY));
    for (const unit of risky) {
      expect(unit.files.length).toBeLessThanOrEqual(4);
      expect(unit.diffBytes).toBeLessThanOrEqual(12 * KB);
    }
    const normal = units.filter((u) => u.risk === "normal");
    for (const unit of normal) expect(unit.diffBytes).toBeLessThanOrEqual(30 * KB);

    // Every file of a unit that outgrew the close look is named, no other is.
    const grown = units.filter((u) => u.kind === "source" ? u.files.length > 4 || u.diffBytes > 12 * KB : u.diffBytes > 30 * KB);
    expect(grown.length).toBeGreaterThan(0);
    expect(coarse).toEqual(grown.flatMap((u) => u.files).sort());
    expect(coarse.filter((path) => risky.some((u) => u.files.includes(path)))).toEqual([]);
  });

  it("drops a file or starts too many finders when every unit is risky", () => {
    const { units, hunks, coarse } = plan(HUGE, { impact: callersOutside(Object.keys(HUGE).filter((path) => path.startsWith("src/"))) });
    expect(units.length).toBeLessThanOrEqual(16);
    expectCovered(units, hunks);
    expect(units.filter((u) => u.risk === "high").every((u) => u.diffBytes <= 30 * KB)).toBe(true);
    expect(coarse.length).toBeGreaterThan(0);
  });

  it("loses a hunk of a change so large that no plan holds it in time", () => {
    const { units, hunks } = plan(Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`src/f${i}.ts`, { lines: 110, hunks: 2 }])));
    expect(hunks).toHaveLength(600);
    expectCovered(units, hunks);
    expect(units.every((u) => u.diffBytes <= 120 * KB)).toBe(true);
  });

  it.each([70, 90, 120, 160, 210, 280])("grows its units further than its time asks for: %i small files", (count) => {
    const { units, hunks, budget } = plan(Object.fromEntries(Array.from({ length: count }, (_, i) => [`src/f${String(i).padStart(3, "0")}.ts`, { lines: 9 }])));
    expectCovered(units, hunks);
    expect(units.length).toBeLessThanOrEqual(budget.sessions);
    expect(units.length).toBeGreaterThanOrEqual(0.75 * budget.sessions);
  });

  it("grows a unit though the plan fits its time, or names a file it read closely", () => {
    const { units, coarse } = plan(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`src/f${String(i).padStart(2, "0")}.ts`, { lines: 5 }])), {});
    expect(units.every((u) => u.files.length <= 4)).toBe(true);
    expect(coarse).toEqual([]);
  });
});

describe("the time a plan has", () => {
  it.each([
    ["five files and little source", Object.fromEntries("abcde".split("").map((n) => [`src/${n}.ts`, { lines: 50 }])), { seconds: 120, sessions: 4 }],
    ["five files with more source than a small change has", Object.fromEntries("abcde".split("").map((n) => [`src/${n}.ts`, { lines: 80 }])), { seconds: 270, sessions: 7 }],
    ["six files", Object.fromEntries("abcdef".split("").map((n) => [`src/${n}.ts`, {}])), { seconds: 270, sessions: 7 }],
    ["three files with more source than a medium change has", { "src/a.ts": { lines: 600 }, "src/b.ts": { lines: 600 }, "src/c.ts": { lines: 600 } }, { seconds: 600, sessions: 16 }],
    ["thirty-one files", Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`src/f${i}.ts`, {}])), { seconds: 600, sessions: 16 }],
    // A long test or a lockfile makes no change of a few files a large one.
    ["a small change with a long lockfile", { "src/a.ts": {}, "pnpm-lock.yaml": { lines: 900 } }, { seconds: 120, sessions: 4 }],
    ["a trivial deletion beside five files", { ...Object.fromEntries("abcde".split("").map((n) => [`src/${n}.ts`, {}])), "src/blank.ts": "blank deletion" as const }, { seconds: 120, sessions: 4 }],
  ])("gives %s another size's time", (_, files, budget) => {
    expect(plan(files).budget).toEqual(budget);
  });

  it("plans past the time the review has left, or for sessions the machine cannot run", () => {
    const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`src/f${String(i).padStart(2, "0")}.ts`, { lines: 40 }]));
    const sessions = (over: Over) => { const p = plan(files, over); expectCovered(p.units, p.hunks); return [p.budget.sessions, p.units.length <= p.budget.sessions]; };
    expect(sessions({})).toEqual([16, true]);
    // Five minutes in all, and the finders are stopped after half of them.
    expect(sessions({ capSeconds: 300 })).toEqual([6, true]);
    expect(sessions({ lanes: 2 })).toEqual([8, true]);
    // One session at a time still gets a plan, and a lane is never left empty.
    expect(sessions({ lanes: 1, capSeconds: 60 })[0]).toBe(1);
    expect(sessions({ capSeconds: 1 })[0]).toBe(4);
  });

  it("makes the units of a deep review coarser, or runs its second look past twice the time", () => {
    const standard = plan(HUGE, { impact: callersOutside(RISKY) });
    const deep = plan(HUGE, { impact: callersOutside(RISKY), deep: true });
    expect(deep.budget).toEqual({ seconds: 1200, sessions: 32 });
    const source = (units: ReviewUnit[]) => units.filter((u) => u.kind === "source");
    expect(deep.units.length + source(deep.units).length).toBeLessThanOrEqual(32);
    expect(source(deep.units).length).toBeGreaterThanOrEqual(source(standard.units).length);
    expectCovered(deep.units, deep.hunks);
  });
});

describe("one file that is too long for one look", () => {
  it("reads a 60 KB source file in one unit, or cuts it inside a line", () => {
    const { units, hunks } = plan({ "src/long.ts": { lines: 600 } });
    expect(units.length).toBeGreaterThanOrEqual(5);
    expectCovered(units, hunks);
    expect(units.every((u) => u.diffBytes <= 14 * KB)).toBe(true);
    expect(hunks.some((h) => h.fragment !== undefined)).toBe(false);
    // The parts follow each other from the first line to the last.
    expect(hunks[0]!.start).toBe(1);
    expect(hunks.at(-1)!.end).toBe(600);
    hunks.slice(1).forEach((h, i) => expect(h.start).toBe(hunks[i]!.end + 1));
  });

  it("cuts a long page of prose or a lockfile into as many looks as source", () => {
    expect(plan({ "docs/long.md": { lines: 600 } }).units).toHaveLength(1);
    expect(plan({ "pnpm-lock.yaml": { lines: 20, hunks: 40 } }).units).toHaveLength(1);
  });
});

it("spends a finder session on a file whose only change is a blank line taken away", () => {
  const { units, hunks } = plan({ "src/a.ts": {}, "src/blank.ts": "blank deletion", "docs/blank.md": "blank deletion" });
  expect(filesOf(read(units))).toEqual([["src/a.ts"]]);
  expectCovered(units, hunks);
});

it("plans another review when the graph lists the same facts in another order", () => {
  const impact = linked(["src/part0/file00.ts", "src/part1/file01.ts", "src/part2/file02.ts"], ["src/part3/file03.ts", "src/part0/file06.ts"], ["src/part4/file04.ts", "src/part1/file07.ts"]);
  const backwards = { ...impact, symbols: [...impact.symbols].reverse(), touched: [...impact.touched].reverse(), callers: [...impact.callers].reverse() };
  expect(plan(HUGE, { impact: backwards }).units).toEqual(plan(HUGE, { impact }).units);
});

describe("the changed tests of a source unit", () => {
  it("does not name them, names another file's, or puts their diff in the unit", () => {
    const { units } = plan({ "src/pay.ts": { lines: 90 }, "src/ship.ts": { lines: 90 }, "src/pay.test.ts": {}, "tests/test_ship.py": {}, "test/unit/Pay.spec.ts": {}, "e2e/login.ts": {} });
    expect(unitOf(units, "src/pay.ts").relatedTests).toEqual(["src/pay.test.ts", "test/unit/Pay.spec.ts"]);
    // The one in its folder follows the one that carries its name.
    expect(unitOf(units, "src/ship.ts").relatedTests).toEqual(["tests/test_ship.py", "src/pay.test.ts"]);
    expect(unitOf(units, "src/pay.ts").hunks.map((h) => h.path)).toEqual(["src/pay.ts"]);
    expect(unitOf(units, "e2e/login.ts").relatedTests).toBeUndefined();
  });

  it("misses a test the graph links to the file, or lists more than eight", () => {
    const { units } = plan({ "src/pay.ts": {}, "e2e/checkout.ts": {} }, { impact: linked(["e2e/checkout.ts", "src/pay.ts"]) });
    expect(unitOf(units, "src/pay.ts").relatedTests).toEqual(["e2e/checkout.ts"]);
    const many = plan({ "src/pay.ts": {}, ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`src/case${i}.test.ts`, {}])) });
    expect(unitOf(many.units, "src/pay.ts").relatedTests).toHaveLength(8);
  });
});

it("plans a unit of many small places whose brief is over the size limit", () => {
  // 1,500 places of one short line: 150 KB of diff, and far more of headings
  // and of the unchanged rows a brief shows around each place.
  const change = changeOf({ "docs/list.md": { hunks: 1500 }, "src/list.ts": { hunks: 600 } });
  const hunks = obligations(change, () => null);
  const instructions = "Keep every list sorted.\n".repeat(4000);
  const brief = (unit: ReviewUnit) => Buffer.byteLength(buildFindBrief({ change, scan: { candidates: [], scanners: [], secretFingerprints: [] }, config: DEFAULT_CONFIG, lenses: [], secrets: [], instructions }, unit, "all").text, "utf8");
  const { units } = planReview({ change, hunks, lanes: 1, fixedBytes: brief({ id: "u1", files: [], hunks: [], diffBytes: 0 }) });
  expectCovered(units, hunks);
  for (const unit of units) expect(brief(unit)).toBeLessThanOrEqual(MAX_BRIEF_BYTES);
});

it("starts a finder for every few KB beside long instructions", () => {
  // The instructions leave 30 KB of a brief. The most a unit's own blocks could
  // take is over that, so the parts are cut to the smallest size.
  const [shared, own] = [MAX_BRIEF_BYTES - 30 * KB, 48 * KB];
  const change = changeOf({ "src/a.ts": { lines: 250 }, "src/b.ts": { lines: 250 } });
  const hunks = obligations(change, () => null, undefined, partBudget(shared, own));
  expect(hunks.length).toBeGreaterThan(12);
  const { units, budget } = planReview({ change, hunks, lanes: LANES, fixedBytes: shared, ownBytes: own });
  expectCovered(units, hunks);
  expect(units.length).toBeLessThanOrEqual(budget.sessions);
});

it("never packs past the room left after shared blocks", () => {
  const shared = MAX_BRIEF_BYTES - 12 * KB;
  const change = changeOf({ "src/a.ts": { lines: 200 }, "src/b.ts": { lines: 200 } });
  const hunks = obligations(change, () => null, undefined, partBudget(shared, 48 * KB));
  const { units } = planReview({ change, hunks, lanes: LANES, fixedBytes: shared, ownBytes: 48 * KB });
  expectCovered(units, hunks);
  // Each unit holds at most one part because shared blocks leave only 4 KB after slack.
  for (const unit of units) expect(unit.hunks).toHaveLength(1);
});
