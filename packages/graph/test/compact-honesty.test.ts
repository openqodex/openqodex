// The one renderer's short form: `renderImpactBlock(impact, { compact: true,
// maxBytes })`. It says first what the graph could not see, then what fits.
//
// Ways it could fail, written before the code:
//  1. The default block changes, by one byte, for a caller that asks for
//     nothing new.
//  2. A small limit cuts what the graph could not see: that it is partial,
//     that the lists are a floor, how many unread files write a changed
//     name, or the limits several symbols share.
//  3. The block is longer than its limit (counted in bytes, not characters),
//     or a line of it is cut in the middle of a name.
//  4. A limit too small for the block gives a block that sounds complete.
//  5. One reason that holds for three symbols, or that the build gave three
//     times, is printed three times.
//  6. A symbol with 60 callers looks like one with the 20 the walk kept.
//  7. Rows are left out, and nothing says how many or where they are.
//  8. Changed tests take the room of the code they test.
//  9. A block for some of the changed files counts the others' limits.
// 10. A graph that is off, failed or found no symbol prints nothing, or
//     prints past the limit.
// 11. A whole graph with nothing hidden reads as if something were.
// 12. A caller list cut at the second hop sends the reader to the folder of
//     the direct callers, or a review with no packet sends it to a file that
//     holds only the nearest ones.
// 13. A limit with room for the counts of what is missing gives a sentence
//     without them.
// 14. Code nothing calls gets no line that says so, or a title with nothing
//     under it is printed.
import { describe, expect, it } from "vitest";
import type { ImpactKind, ImpactSummary, ImpactSymbol } from "@openqodex/core";
import { emptyImpact, renderImpactBlock } from "../src/index.js";

const PACKET = ".openqodex-review/graph/";
const WHY = "the repository has 9,000 eligible files, more than the 1,500 read whole for a change, so 43 were read";
const RAN_OUT = "the budget ran out before this plugin ran";
const GENERAL = [
  "5 calls go through a value (a callback or a computed member) in the repository root project, and could reach it",
  "none of the 8,955 unread files searched contains the symbol's name, so a call there would be one that does not write it (computed, reflected, run by a library or a framework, or under a name the graph did not see)",
  "2 files were not read and not searched for the symbol's name (not plain text)",
];
const MODULE = "its module is used as a value at src/plugins.ts:7, so a call by a computed name may reach anything it exports";

const symbol = (name: string, file: string, line: number, kind: ImpactKind = "function"): ImpactSymbol => ({ id: `${file}#${name}@${line}:0`, file, name, kind, startLine: line, endLine: line + 2, snapshot: "current" });
const site = (file: string, line: number, tier: "certain" | "likely" | "possible" = "certain", note: string | null = null) => ({ file, line, column: 2, tier, evidence: tier === "possible" ? "value-table" : "import", via: null, note, rule: "r" });
const named = (name: string, files: string[], total: number) => ({ unread: { files, total }, reason: `${total} of the 8,955 unread files that can reach it contain the name \`${name}\` or a name it is exported under (${total > files.length ? "the nearest: " : ""}${files.join(", ")}), so open them for a call or a renamed export` });

// A summary with every section the block has, written by hand.
function summary(total = "total"): ImpactSummary {
  const s = {
    total: symbol(total, "src/price.ts", 1),
    tax: symbol("tax", "src/tax.ts", 1),
    share: symbol("share", "src/split.ts", 1),
    split: symbol("split", "src/split.ts", 5),
    gone: { ...symbol("gone", "src/price.ts", 9), id: "base:src/price.ts#gone@9:0", snapshot: "base" as const },
    home: { ...symbol("home", "src/old.ts", 1), id: "base:src/old.ts#home@1:0", snapshot: "base" as const, movedTo: { id: "src/new.ts#home@4:0", file: "src/new.ts", line: 4 } },
    pay: symbol("pay", "src/pay.ts", 1),
    main: symbol("main", "src/main.ts", 1),
    late: symbol("late", "src/late.ts", 1),
    timer: symbol("timer", "src/timer.ts", 1),
    round: symbol("round", "src/round.ts", 1),
  };
  const uses = Array.from({ length: 20 }, (_, i) => symbol(`use${i}`, `src/uses/use${String(i).padStart(2, "0")}.ts`, 2));
  const calls = (from: ImpactSymbol, to: ImpactSymbol, line: number) => ({ from: from.id, to: to.id, kind: "calls" as const, sites: [site(from.file, line)] });
  const tax = named("tax", ["src/a1.ts", "src/a2.ts", "src/a3.ts", "src/a4.ts", "src/a5.ts"], 14);
  const priced = named(total, ["src/z1.ts", "src/z2.ts"], 2);
  return {
    version: 2,
    status: "partial",
    reasons: [WHY, RAN_OUT, "2 files over 512 KB not read", RAN_OUT, RAN_OUT],
    risk: "high",
    build: { durationMs: 1234, cacheHits: 0, parses: 43, eligibleFiles: 9000, parsedFiles: 43, omittedFiles: 8957, unresolvedSites: 120, externalSites: 5, mode: "fresh", generation: null },
    symbols: [...Object.values(s), ...uses],
    touched: [s.total.id, s.tax.id, s.share.id, s.split.id],
    removed: [s.gone.id, s.home.id],
    callers: [
      ...uses.map((u) => ({ seed: s.total.id, edges: [calls(u, s.total, 3)] as [ReturnType<typeof calls>] })),
      { seed: s.gone.id, edges: [calls(s.late, s.gone, 2)] },
      { seed: s.tax.id, edges: [calls(s.pay, s.tax, 2), calls(s.main, s.pay, 3)] },
    ],
    possible: [{ seed: s.total.id, edges: [{ from: s.timer.id, to: s.total.id, kind: "may_invoke", sites: [site("src/timer.ts", 2, "possible", "a table it is in is called by a computed key")] }] }],
    references: [{ seed: s.total.id, edge: { from: s.timer.id, to: s.total.id, kind: "uses_value", sites: [site("src/timer.ts", 1)] } }],
    callees: [{ seed: s.total.id, edges: [calls(s.total, s.round, 2)] }],
    importers: [{ from: "src/index.ts", to: "src/price.ts", kind: "imports", sites: [site("src/index.ts", 1)] }],
    hubs: [{ symbol: s.total.id, callers: 60, sites: 61, files: 60 }],
    exports: [{ file: "src/price.ts", name: "gone", change: "removed", line: 9, before: { id: s.gone.id, file: "src/price.ts", line: 9 }, after: null, consumers: [{ file: "src/late.ts", line: 2, column: 2, from: s.late.id, now: "broken" }], consumersTotal: 1 }],
    unknown: {
      floor: true,
      general: GENERAL,
      seeds: [
        { seed: s.total.id, floor: true, reasons: [priced.reason], general: [0, 2], unread: priced.unread },
        { seed: s.tax.id, floor: true, reasons: [tax.reason, MODULE], general: [0, 2], unread: tax.unread },
        { seed: s.share.id, floor: true, reasons: [MODULE], general: [0, 1, 2] },
        { seed: s.split.id, floor: true, reasons: [MODULE], general: [0, 1, 2] },
        { seed: s.gone.id, floor: true, reasons: [], general: [1, 2] },
        { seed: s.home.id, floor: true, reasons: [], general: [1, 2] },
      ],
      causes: { miss: 1, dynamic: 7 },
      near: [
        { file: "src/late.ts", line: 2, name: "gone", cause: "miss", scope: "file", note: "src/price.ts has no `gone`", candidates: null },
        { file: "src/run.ts", line: 12, name: null, cause: "dynamic", scope: "project", note: "a call through a value", candidates: null },
      ],
      nearTotal: 8,
      notRead: [{ file: "src/a1.ts", reason: "not-selected" }, { file: "src/big.ts", reason: "size" }],
      notReadTotal: 8957,
    },
    cuts: [{ by: "hub", at: s.total.id, omitted: 40, exact: true, unit: "callers", note: "a hub with 60 callers; the 20 nearest are listed" }],
    truncated: { walk: true, inline: false, omittedSites: null },
    packet: PACKET,
    frameworks: {
      plugins: [{ id: "express", status: "ok", reason: null, apps: 1 }],
      routes: [{ plugin: "express", app: "app", registration: "r1", methods: ["GET"], pattern: "/price", name: null, site: { file: "src/routes.ts", line: 5 }, handler: "total", status: "bound", mounted: true, reach: { seed: s.total.id, seedName: total, hops: 0, tier: "certain", note: null }, declared: false }],
      routesTotal: 1,
      renders: [], renderedBy: [], models: [], migrations: [], tests: [], testsTotal: 0, roles: [], unknown: [], unknownTotal: 0,
    },
  };
}

// What the release before `compact` printed for it.
const DEFAULT_BLOCK = [
  "## What this change reaches",
  "",
  "Built on this machine from 43 files of 9,000 eligible files in 1.2 s, fresh from cached facts; 120 call sites in the repository could not be bound.",
  "The graph is partial: the repository has 9,000 eligible files, more than the 1,500 read whole for a change, so 43 were read; the budget ran out before this plugin ran; 2 files over 512 KB not read; the budget ran out before this plugin ran; the budget ran out before this plugin ran. Callers in the files left out are missing, so check the ones that matter with your own tools.",
  "",
  "How to read this block. A change in behaviour to a touched symbol (its signature, return shape, errors, side effects or ordering) can break a caller outside the diff. Open the call sites that matter for this change and read them. Raise a finding only when a caller actually breaks, and anchor it on the changed line that breaks it. \"certain\" means an import, a definition in the same scope or a known receiver type proves the call, and every step it rests on is proved. \"likely\" means a stated convention picked the one target; its note says which, and it is a lead to check, not a fact. \"possible\" means the call may run this code and nothing proves it does: a call through an interface or a base type that one of several implementations or overrides answers, or a function used as a value that a callee, an alias, a table or a returned value may call. A possible caller is a lead to check, never proof that the code runs, and never proof that nothing else does. A caller list marked as a floor may be short: the graph could not bind some calls (a value of unknown type, a callback, a computed member), a call may reach the symbol only possibly, or some files were not read. Zero callers on a floor never means unused. Everything this block leaves out is in `.openqodex-review/graph/`, inside the folder you read: `index.md` lists the files, `callers/<key>.json` holds each caller the graph found for a symbol, with its tier, `implementers/<key>.json` what implements or overrides it, `references/<key>.json` where it is used as a value or a type, `unknowns.json` what the graph could not see. Reading them does not count as reading the changed lines.",
  "",
  "Risk: high (4 symbols touched, 1 removed, 1 moved, 1 public name changed, 22 callers in 22 files and 1 possible caller, a floor)",
  "",
  "Touched symbols:",
  "- src/price.ts:1 `total` (function)",
  "- src/tax.ts:1 `tax` (function)",
  "- src/split.ts:1 `share` (function)",
  "- src/split.ts:5 `split` (function)",
  "",
  "Removed by this change (from the base version):",
  "- src/price.ts:9 `gone` (function), still called from 1 site",
  "",
  "Moved to another file by this change:",
  "- src/old.ts:1 `home` (function), moved to src/new.ts:4",
  "",
  "Public names this change removed or bound to another definition (compared in the base and the changed version):",
  "- `gone` in src/price.ts:9: no longer exported, was src/price.ts:9; 1 site used it",
  "  - src/late.ts:2 in `late`, binds nothing now",
  "",
  "Call sites of the touched and removed code, certain first:",
  "- src/uses/use00.ts:3 in `use0` calls `total` (1 hop, certain)",
  "- src/uses/use01.ts:3 in `use1` calls `total` (1 hop, certain)",
  "- src/uses/use02.ts:3 in `use2` calls `total` (1 hop, certain)",
  "- src/uses/use03.ts:3 in `use3` calls `total` (1 hop, certain)",
  "- src/uses/use04.ts:3 in `use4` calls `total` (1 hop, certain)",
  "- src/uses/use05.ts:3 in `use5` calls `total` (1 hop, certain)",
  "- src/uses/use06.ts:3 in `use6` calls `total` (1 hop, certain)",
  "- src/uses/use07.ts:3 in `use7` calls `total` (1 hop, certain)",
  "- src/uses/use08.ts:3 in `use8` calls `total` (1 hop, certain)",
  "- src/uses/use09.ts:3 in `use9` calls `total` (1 hop, certain)",
  "- src/uses/use10.ts:3 in `use10` calls `total` (1 hop, certain)",
  "- src/uses/use11.ts:3 in `use11` calls `total` (1 hop, certain)",
  "- src/uses/use12.ts:3 in `use12` calls `total` (1 hop, certain)",
  "- src/uses/use13.ts:3 in `use13` calls `total` (1 hop, certain)",
  "- src/uses/use14.ts:3 in `use14` calls `total` (1 hop, certain)",
  "- src/uses/use15.ts:3 in `use15` calls `total` (1 hop, certain)",
  "- src/uses/use16.ts:3 in `use16` calls `total` (1 hop, certain)",
  "- src/uses/use17.ts:3 in `use17` calls `total` (1 hop, certain)",
  "- src/uses/use18.ts:3 in `use18` calls `total` (1 hop, certain)",
  "- src/uses/use19.ts:3 in `use19` calls `total` (1 hop, certain)",
  "- src/late.ts:2 in `late` calls `gone` (1 hop, certain)",
  "- src/main.ts:3 in `main` calls `pay`, which calls `tax` (2 hops, certain)",
  "",
  "Possible call sites, which may run the touched code and are not proved to (through an interface or a base type, or a function used as a value):",
  "- src/timer.ts:2 in `timer` may invoke `total` (1 hop, possible: a table it is in is called by a computed key)",
  "- `total` is a hub: called by 60 symbols from 61 sites in 60 files; the 20 nearest callers are listed, the rest in `.openqodex-review/graph/callers/total-9f606dbe.json`.",
  "",
  "Other uses of the touched and removed code, not calls:",
  "- src/timer.ts:1 in `timer` uses `total` as a value (certain)",
  "",
  "Called by the touched code:",
  "- src/round.ts:1 `round` (function)",
  "",
  "Files that import a changed file:",
  "- src/index.ts:1 imports src/price.ts",
  "",
  "Framework entries this change reaches. Every value in backticks is quoted from the repository, on one line and cut to 120 characters.",
  "",
  "Routes:",
  "| Route | Name | Declared at | Handler as written | How it relates to the change |",
  "|---|---|---|---|---|",
  "| `GET /price` | none | `src/routes.ts:5` | `total` | handles `total` (certain) |",
  "",
  "What the graph could not see:",
  "- The callers of `total` are a floor: 2 of the 8,955 unread files that can reach it contain the name \\`total\\` or a name it is exported under \\(src/z1.ts, src/z2.ts\\), so open them for a call or a renamed export.",
  "- The callers of `tax` are a floor: 14 of the 8,955 unread files that can reach it contain the name \\`tax\\` or a name it is exported under \\(the nearest: src/a1.ts, src/a2.ts, src/a3.ts, src/a4.ts, src/a5.ts\\), so open them for a call or a renamed export; its module is used as a value at src/plugins.ts:7, so a call by a computed name may reach anything it exports.",
  "- The callers of `share` are a floor: its module is used as a value at src/plugins.ts:7, so a call by a computed name may reach anything it exports.",
  "- The callers of `split` are a floor: its module is used as a value at src/plugins.ts:7, so a call by a computed name may reach anything it exports.",
  "- For the other 2 symbols the graph found no place to check beyond the general limits below.",
  "- General limits, each said once for every symbol it holds for:",
  "  - 6 of 6 symbols: 2 files were not read and not searched for the symbol's name \\(not plain text\\)",
  "  - 4 of 6 symbols: 5 calls go through a value \\(a callback or a computed member\\) in the repository root project, and could reach it",
  "  - 4 of 6 symbols: none of the 8,955 unread files searched contains the symbol's name, so a call there would be one that does not write it \\(computed, reflected, run by a library or a framework, or under a name the graph did not see\\)",
  "- In the changed files and their callers' files, 8 call sites could not be bound to one definition (1 miss, 7 dynamic), listed in `.openqodex-review/graph/unknowns.json`.",
  "- 1 call names a definition that does not exist now:",
  "  - src/late.ts:2 `gone`: src/price.ts has no \\`gone\\`",
  "- 8,957 eligible files were not read: src/a1.ts (not-selected), src/big.ts (size), ...",
].join("\n");

const size = (s: string) => Buffer.byteLength(s, "utf8");
const compact = (impact: ImpactSummary, maxBytes?: number) => renderImpactBlock(impact, { compact: true, ...(maxBytes === undefined ? {} : { maxBytes }) });
// A code span opened on a line closes on it: a line cut inside a name does not.
const whole = (line: string) => (line.replace(/\\./g, "").match(/`/g) ?? []).length % 2 === 0;
const under = (block: string, title: string): string[] => (block.split("\n\n").find((part) => part.startsWith(title)) ?? "").split("\n").slice(1);

// What the graph could not see, however small the block.
function saysWhatIsMissing(block: string, total = "total"): void {
  expect(block).toMatch(/partial/);
  expect(block).toContain("43 of 9,000 eligible files");
  expect(block).toMatch(/^Risk: high \(.*, a floor\)$/m);
  // The unread files that write each name: in a list of counts, or in the symbol's own sentence.
  for (const [name, files] of [[total, 2], ["tax", 14]] as const) expect(block).toMatch(new RegExp(`\`${name}\` in ${files}\\b|callers of \`${name}\` are a floor: ${files} of the 8,955 unread files`));
  // The limits several symbols share, widest first: by their text, or counted.
  expect(block).toContain("Limit on 6 of 6 symbols: 2 files were not read and not searched");
  const shown = block.match(/^- Limit on \d of 6 symbols: /gm)?.length ?? 0;
  expect(shown + Number(/^- and (\d+) more shared limits?\.$/m.exec(block)?.[1] ?? 0)).toBe(3);
  expect(block).toContain(`\`${total}\` 40 of 60`);
}

describe("the default block", () => {
  it("is byte for byte the one of the release before (1)", () => {
    expect(renderImpactBlock(summary())).toBe(DEFAULT_BLOCK);
    expect(renderImpactBlock(summary(), { compact: false, maxBytes: 500 })).toBe(DEFAULT_BLOCK);
  });
});

describe("the compact block", () => {
  it.each([500, 1500, 3500])("says what the graph could not see within %i bytes (2, 3, 6)", (maxBytes) => {
    const block = compact(summary(), maxBytes);
    expect(size(block)).toBeLessThanOrEqual(maxBytes);
    saysWhatIsMissing(block);
    expect(block).toContain(`${PACKET}index.md`);
  });

  it("names the unread files and gives each limit in full once there is room (2)", () => {
    const block = compact(summary(), 6000);
    for (const part of ["(src/z1.ts, src/z2.ts\\)", "the nearest: src/a1.ts, src/a2.ts, src/a3.ts, src/a4.ts, src/a5.ts", "or under a name the graph did not see", "in the repository root project, and could reach it", "8 call sites"]) expect(block).toContain(part);
  });

  it("keeps to every limit on whole lines, and never sounds complete (3, 4)", () => {
    // Three bytes a character: a limit counted in characters is passed at once.
    const long = "合計金額".repeat(4);
    const impact = summary(long);
    for (let maxBytes = 0; maxBytes <= 6000; maxBytes += 7) {
      const block = compact(impact, maxBytes);
      expect(size(block), `${maxBytes}`).toBeLessThanOrEqual(maxBytes);
      expect(block.split("\n").every(whole), `${maxBytes}: ${block}`).toBe(true);
      expect(block).not.toContain("\ufffd");
      if (block !== "") expect(block, `${maxBytes}`).toMatch(/partial/);
      if (maxBytes >= 150) expect(block).not.toBe("");
      if (maxBytes >= 600) saysWhatIsMissing(block, long);
    }
  });

  it("is at most 4,096 bytes when no limit is given (3)", () => {
    expect(size(compact(summary()))).toBeLessThanOrEqual(4096);
    expect(size(compact(summary()))).toBeGreaterThan(3000);
  });

  it("says a repeated reason once, with what it holds for (5)", () => {
    const block = compact(summary(), 6000);
    expect(block.split(RAN_OUT)).toHaveLength(2);
    expect(block).toContain(`${RAN_OUT}, 3 times`);
    expect(block.split(MODULE)).toHaveLength(2);
    expect(block).toMatch(/callers of `tax`, `share` and `split` are a floor: its module is used as a value/);
  });

  it("shows the front of each list, and counts what it left out (7)", () => {
    for (const maxBytes of [1500, 2500, 3500]) {
      const block = compact(summary(), maxBytes);
      const rows = under(block, "Call sites of the touched and removed code");
      expect(rows.length).toBeGreaterThan(1);
      expect(DEFAULT_BLOCK).toContain(rows.join("\n"));
      const left = block.split("\n").filter((l) => l.startsWith("Left out: "));
      expect(left).toHaveLength(1);
      expect(rows.length + Number(/(\d+) call sites?/.exec(left[0] as string)?.[1] ?? 0)).toBe(22);
      expect(left[0]).toContain(`${PACKET}index.md`);
    }
    const all = compact(summary(), 20_000);
    expect(all).not.toMatch(/^Left out: /m);
    for (const row of ["`gone`", "`home`", "src/late.ts:2", "`timer`", "`round`", "src/index.ts:1 imports src/price.ts", "`GET /price`"]) expect(all).toContain(row);
  });

  it("points at the file beside an agent's brief when there is no packet (7)", () => {
    const impact = { ...summary(), packet: null };
    expect(renderImpactBlock(impact, { compact: true, maxBytes: 1500, overflow: "`impact.json`" })).toMatch(/^Left out: .*`impact\.json`\.$/m);
    expect(compact(impact, 1500)).toMatch(/^Left out: \d+ .*\d\w? [^`]*\.$/m);
  });

  it("gives production code its place before the changed tests (8)", () => {
    const base = summary();
    const tests: ImpactSymbol[] = Array.from({ length: 40 }, (_, i) => symbol(`check${i}`, "test/price.test.ts", 1 + i * 4));
    const impact: ImpactSummary = {
      ...base,
      symbols: [...tests, ...base.symbols],
      touched: [...tests.map((t) => t.id), ...base.touched],
      unknown: { ...base.unknown, seeds: [...tests.map((t) => ({ seed: t.id, floor: true, reasons: [`1 call named \`${t.name}\` could not be bound`] })), ...base.unknown.seeds] },
    };
    for (let maxBytes = 2500; maxBytes <= 12_000; maxBytes += 250) {
      const block = compact(impact, maxBytes);
      expect(size(block)).toBeLessThanOrEqual(maxBytes);
      expect(under(block, "Call sites of the touched and removed code").length).toBeGreaterThan(1);
      expect(block).toContain("src/price.ts:1 `total` (function)");
      const first = block.indexOf("`check0`");
      if (first !== -1) {
        expect(block, `${maxBytes}`).toContain(MODULE);
        expect(first).toBeGreaterThan(block.indexOf(MODULE));
      }
      // The changed tests are listed once no other row is left out.
      if (block.includes("Touched tests:")) expect(block).not.toMatch(/^Left out: (?!\d+ touched tests?, in)/m);
    }
    expect(compact(impact, 12_000)).toContain("test/price.test.ts:1 `check0` (function)");
  });

  it("sends the reader to the folder that holds the callers a list left out (12)", () => {
    const base = summary();
    const at = base.symbols.find((s) => s.name === "pay")?.id as string;
    const second = { by: "second-hop" as const, at, omitted: 5, exact: true, unit: "callers" as const, note: "the second hop keeps 20 callers of each caller" };
    const line = (impact: ImpactSummary, overflow?: string) => renderImpactBlock(impact, { compact: true, maxBytes: 6000, ...(overflow ? { overflow } : {}) }).split("\n").find((l) => l.startsWith("- Callers past the nearest 20"));
    expect(line({ ...base, cuts: [...base.cuts, second] })).toBe(`- Callers past the nearest 20, left out: \`total\` 40 of 60, every one in \`${PACKET}callers/\`; \`pay\` 5 of 25, every one in \`${PACKET}second-hop/\`.`);
    expect(line({ ...base, cuts: [second] })).toBe(`- Callers past the nearest 20, left out: \`pay\` 5 of 25, every one in \`${PACKET}second-hop/\`.`);
    // The file beside an agent's brief holds the nearest ones only.
    expect(line({ ...base, cuts: [...base.cuts, second], packet: null }, "`impact.json`")).toBe("- Callers past the nearest 20, left out: `total` 40 of 60; `pay` 5 of 25.");
  });

  it("keeps the counts of what is missing as long as they fit (13)", () => {
    const read = "Code graph: partial, 43 of 9,000 eligible files read.";
    const counts = `${read} 2 changed names are in unread files. 3 shared limits may hide callers.`;
    expect(compact(summary(), size(counts))).toBe(counts);
    expect(compact(summary(), size(`${counts} The rest does not fit here.`))).toBe(`${counts} The rest does not fit here.`);
    expect(compact(summary(), size(counts) - 1)).toBe(`${read} Its callers do not fit here.`);
    // With nothing to count, the files read would pass for the whole answer.
    const base = summary();
    const bare = { ...base, unknown: { ...base.unknown, general: [], seeds: base.unknown.seeds.map(({ seed }) => ({ seed, floor: true, reasons: [] })) } };
    for (let maxBytes = size(read); maxBytes < 200; maxBytes++) expect(["", `${read} Its callers do not fit here.`, `${read} The rest does not fit here.`]).toContain(compact(bare, maxBytes));
  });

  it("says that nothing calls the code, and gives no title without a row (14)", () => {
    const base = summary();
    const alone: ImpactSummary = { ...base, callers: [], possible: [], hubs: [], cuts: [], unknown: { ...base.unknown, near: [], nearTotal: 0, causes: {} } };
    for (const maxBytes of [1500, 4096, 20_000]) {
      expect(compact(alone, maxBytes).split("\n")).toContain("No certain or likely caller of the touched code was found in the graph; the list is a floor, so callers may exist.");
      expect(compact({ ...alone, unknown: { ...alone.unknown, floor: false } }, maxBytes).split("\n")).toContain("No caller of the touched code was found in the graph.");
    }
    for (let maxBytes = 0; maxBytes <= 6000; maxBytes += 53) {
      const block = compact(alone, maxBytes);
      expect(size(block), `${maxBytes}`).toBeLessThanOrEqual(maxBytes);
      const lines = block.split("\n");
      for (const [i, line] of lines.entries()) if (line.endsWith(":")) expect(lines[i + 1], `${maxBytes}: ${line}`).toMatch(/^[-|] ?\S/);
      expect(block).not.toContain("Framework entries this change reaches");
    }
  });

  it("counts the limits of the files it is asked for only (9)", () => {
    const block = renderImpactBlock(summary(), { compact: true, files: ["src/split.ts"] });
    expect(block).toMatch(/3 other changed files/);
    expect(block).toContain("Limit on 2 of 2 symbols: 2 files were not read");
    expect(block).not.toMatch(/`total`|`tax`/);
    expect(block).toMatch(/callers of `share` and `split` are a floor/);
  });

  it("says why there is nothing to list, within the limit (10)", () => {
    for (const status of ["off", "skipped", "failed"] as const) {
      const impact = emptyImpact(status, `the reason, ${"which goes on, ".repeat(20)}ends`);
      expect(compact(impact)).toBe(renderImpactBlock(impact));
      for (const maxBytes of [0, 40, 200, 300]) expect(size(compact(impact, maxBytes))).toBeLessThanOrEqual(maxBytes);
      expect(compact(impact, 300)).toContain("The code graph");
      expect(compact(impact, 300)).toContain("the reason, which goes on");
    }
    const base = summary();
    const none = compact({ ...base, touched: [], removed: [], exports: [], callers: [], possible: [], references: [], callees: [], hubs: [], cuts: [], unknown: { ...base.unknown, general: [], seeds: [] } });
    expect(none).toContain("The change touches no function, method, class or type");
    expect(none).toMatch(/partial/);
    expect(none).toContain("src/index.ts:1 imports src/price.ts");
  });

  it("claims no gap for a whole graph with none (11)", () => {
    const base = summary();
    const impact: ImpactSummary = {
      ...base,
      status: "ok",
      reasons: [],
      build: { ...base.build, parsedFiles: 9000, omittedFiles: 0 },
      hubs: [],
      cuts: [],
      unknown: { floor: false, seeds: base.unknown.seeds.map(({ seed }) => ({ seed, floor: false, reasons: [] })), causes: {}, near: [], nearTotal: 0, notRead: [], notReadTotal: 0 },
    };
    const block = compact(impact, 6000);
    expect(block).toContain("9,000 of 9,000 eligible files");
    expect(block).not.toMatch(/partial|floor|unread|Limit on|Left out|missing/i);
    // What the reviewer reads in every brief is not repeated in the short block.
    expect(block).not.toContain("How to read this block");
  });
});
