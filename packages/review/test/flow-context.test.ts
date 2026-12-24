// Flow context for split hunks in one declaration and cross-unit caller edges.
//
// Ways it could fail, written before the code:
//  1. Two hunks in one function separated by 30 unchanged lines lose the
//     connecting lines between them when the code graph is on.
//  2. Two hunks in one function separated by 30 unchanged lines lose the
//     connecting lines between them when the code graph is off or the language
//     is not parsed by the graph (brace-scoped and indentation-scoped files).
//  3. Two hunks in separate functions of the same file are falsely bridged
//     across unrelated declarations.
//  4. Two hunks close enough to already overlap in diff context emit redundant
//     bridge blocks.
//  5. A changed declaration in file A and its caller in file B forced into
//     two separate review units lose the connecting call site in one or both
//     units' briefs.
//  6. When the code graph is off or failed, cross-unit caller bridges throw or
//     emit unverified links instead of omitting cleanly and keeping the
//     graph-absent note.
//  7. Huge gaps between split hunks or many flow entries exceed the per-bridge
//     cap or push the combined context past NEIGHBOURHOOD_BLOCK_BYTES (24 KB).
//  8. Secrets on unchanged bridge lines or cross-unit call sites leak
//     unredacted into the flow block.
//  9. Flow context emits level-3 (`### `) headings that collide with brief
//     hunk or verifier candidate parsers.
// 10. Single-unit changes emit spurious cross-unit bridges, or `unitsOf`
//     changes its signature or unit grouping.
// 11. Graph-off brace scanner drops functions with generic return types or
//     multi-line arrow parameter lists.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "@openqodex/core";
import type { Change, ImpactSummary } from "@openqodex/core";
import { makeChange } from "../../core/src/test-fixtures.js";
import { makeLineSet } from "../../../tests/line-set.mjs";
import {
  FLOW_BLOCK_BYTES,
  FLOW_BRIDGE_MAX_BYTES,
  NEIGHBOURHOOD_BLOCK_BYTES,
  buildNeighbourhood,
  renderContractsBlock,
  renderFlowBlock,
  renderNeighbourhoodBlock,
} from "../src/neighbourhood.js";
import { scanDeclarations } from "../src/flow-context.js";
import { reviewChange } from "../src/review-change.js";
import { MAX_BRIEF_BYTES } from "../src/units.js";
import type { ModelRequest, ModelReviewer, ReviewResult } from "../src/reviewer.js";
import { git } from "./repos.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

function write(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function snapshot(files: Record<string, string>): string {
  const dir = tempDir("oq-flow-snap-");
  for (const [path, text] of Object.entries(files)) write(dir, path, text);
  return dir;
}

function change(dir: string, lines: Record<string, number[]>): Change {
  return makeChange({
    repoRoot: dir,
    files: Object.keys(lines).map((path) => ({ path, status: "modified", oldPath: null, binary: false })),
    changedPaths: Object.keys(lines),
    coverage: new Map(Object.entries(lines).map(([path, numbers]) => [path, makeLineSet(numbers)])),
    deletionPoints: new Map(),
    diffs: [],
    diff: "",
  });
}

function makeImpact(over: Partial<ImpactSummary> = {}): ImpactSummary {
  return {
    version: 2,
    status: "ok",
    reasons: [],
    risk: "low",
    build: { durationMs: 0, cacheHits: 0, parses: 2, eligibleFiles: 2, parsedFiles: 2, omittedFiles: 0, unresolvedSites: 0, externalSites: 0, mode: "fresh", generation: null },
    symbols: [],
    touched: [],
    removed: [],
    callers: [],
    callees: [],
    importers: [],
    hubs: [],
    exports: [],
    unknown: { floor: false, seeds: [], causes: {}, near: [], nearTotal: 0, notRead: [], notReadTotal: 0 },
    cuts: [],
    truncated: { walk: false, inline: false, omittedSites: 0 },
    packet: null,
    ...over,
  };
}

// Builds a TypeScript function with a guard near the top, `gap` unchanged lines
// in the middle, and a use near the bottom.
function splitFunctionTs(gap: number, middleLine = (i: number) => `  const step${i} = total + ${i};`): { text: string; guardLine: number; useLine: number; endLine: number } {
  const rows = [
    "export function chargeOrder(order: { total: number; active: boolean }): number {",
    "  if (!order.active) {",
    "    return 0;",
    "  }",
    "  let total = order.total;",
  ];
  for (let i = 1; i <= gap; i++) rows.push(middleLine(i));
  rows.push("  return total * 2;");
  rows.push("}");
  return { text: rows.join("\n") + "\n", guardLine: 2, useLine: rows.length - 1, endLine: rows.length };
}

function splitFunctionPy(gap: number): { text: string; guardLine: number; useLine: number } {
  const rows = [
    "def charge_order(order):",
    '    """Charge an order.',
    "",
    "Unindented docstring line.",
    '    """',
    "    if not order.active:",
    "        return 0",
    "    total = order.total",
  ];
  for (let i = 1; i <= gap; i++) rows.push(`    step_${i} = total + ${i}`);
  rows.push("    return total * 2");
  return { text: rows.join("\n") + "\n", guardLine: 6, useLine: rows.length };
}

type Repo = { dir: string; base: string; head: string };

function commits(base: Record<string, string>, head: Record<string, string>): Repo {
  const dir = tempDir("oq-flow-repo-");
  git(dir, "init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(base)) write(dir, path, text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Base");
  const sha = git(dir, "rev-parse", "HEAD");
  for (const [path, text] of Object.entries(head)) write(dir, path, text);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Change");
  return { dir, base: sha, head: git(dir, "rev-parse", "HEAD") };
}

type CapturedFind = { unit: string; pass: "all" | "local" | "contracts"; files: string[]; brief: string };

function capturingProvider(): ModelReviewer & { finds: CapturedFind[] } {
  const finds: CapturedFind[] = [];
  return {
    kind: "model",
    model: "fixture-model",
    maxOutputTokens: 4096,
    finds,
    async complete(request: ModelRequest) {
      const brief = request.messages.find((m) => m.role === "user")?.text ?? "";
      const changeId = /`change_id`: `([0-9a-f]{12})`/.exec(brief)?.[1] ?? "missing";
      const unit = /^Unit: (u\d+)$/m.exec(brief)?.[1] ?? "u1";
      const pass = (/^Pass: (all|local|contracts)$/m.exec(brief)?.[1] ?? "all") as "all" | "local" | "contracts";
      const unitSection = block(brief, "## Your unit");
      const files = [...unitSection.matchAll(/^- (.+)$/gm)].map((m) => m[1]!);
      finds.push({ unit, pass, files, brief });
      const hunks = [...brief.matchAll(/^### (h\d+) /gm)].map((m) => m[1]!);
      const answer = {
        version: "find-2",
        change_id: changeId,
        unit,
        examined: hunks,
        analysis: hunks.length ? [{ hunks, changed: "Code changed.", could_break: "Flow could break.", outcome: "ruled_out" as const, why: "Checked." }] : [],
        candidates: [],
      };
      return {
        message: { text: JSON.stringify(answer), toolCalls: [] },
        usage: { model: "fixture-model", inputTokens: 100, outputTokens: 50, costUsd: 0.001 },
      };
    },
  };
}

function block(brief: string, heading: string): string {
  const start = brief.indexOf(`\n${heading}\n`);
  if (start === -1) return "";
  const next = brief.slice(start + 1).search(/\n## (?!#)/);
  return next === -1 ? brief.slice(start + 1) : brief.slice(start + 1, start + 1 + next);
}

async function runStaged(r: Repo, graphEnabled: boolean): Promise<{ result: ReviewResult; model: ReturnType<typeof capturingProvider> }> {
  const model = capturingProvider();
  const result = await reviewChange(
    { clonePath: r.dir, mergeBaseSha: r.base, headSha: r.head, config: { ...DEFAULT_CONFIG, stages: true, graph: { ...DEFAULT_CONFIG.graph, enabled: graphEnabled } } },
    model,
    {
      profile: "server",
      workDir: tempDir("oq-flow-work-"),
      installRoot: tempDir("oq-flow-install-"),
      tools: { web: false, shell: false },
      scanners: "preinstalled",
      budget: { deadlineMs: 120_000, authorize: async () => true },
    },
  );
  return { result, model };
}

describe("flow context: split-hunk bridges and cross-unit callers", () => {
  it("1, 9. quotes unchanged lines between two hunks in one function when graph is on, without level-3 headings", () => {
    const fn = splitFunctionTs(30);
    const dir = snapshot({ "src/billing.ts": fn.text });
    const impact = makeImpact({
      symbols: [{ id: "sym:chargeOrder", file: "src/billing.ts", name: "chargeOrder", kind: "function", startLine: 1, endLine: fn.endLine, snapshot: "current" }],
      touched: ["sym:chargeOrder"],
    });
    const packet = buildNeighbourhood({ snapshotDir: dir, change: change(dir, { "src/billing.ts": [fn.guardLine, fn.useLine] }), impact, secrets: [] });
    const flow = renderFlowBlock(packet, ["src/billing.ts"]);

    expect(flow).toContain("## Flow context");
    expect(flow).toContain("chargeOrder");
    expect(flow).toContain("declaration from the code graph");
    expect(flow).toContain("Read-only bridge lines");
    expect(flow).toContain("const step1 = total + 1;");
    expect(flow).toContain("const step15 = total + 15;");
    expect(flow).toContain("const step30 = total + 30;");
    expect(flow).not.toMatch(/^### /m);
    expect(Buffer.byteLength(flow, "utf8")).toBeLessThanOrEqual(FLOW_BLOCK_BYTES);
  });

  it("2. quotes unchanged lines between split hunks when graph is off (brace and indentation fallback)", () => {
    const tsFn = splitFunctionTs(30);
    const pyFn = splitFunctionPy(30);
    const dir = snapshot({ "src/billing.ts": tsFn.text, "src/billing.py": pyFn.text });
    const packet = buildNeighbourhood({
      snapshotDir: dir,
      change: change(dir, { "src/billing.ts": [tsFn.guardLine, tsFn.useLine], "src/billing.py": [pyFn.guardLine, pyFn.useLine] }),
      impact: null,
      secrets: [],
    });

    const tsFlow = renderFlowBlock(packet, ["src/billing.ts"]);
    expect(tsFlow).toContain("chargeOrder");
    expect(tsFlow).toContain("declaration from block scan");
    expect(tsFlow).toContain("const step15 = total + 15;");
    expect(tsFlow).toContain("const step30 = total + 30;");

    const pyFlow = renderFlowBlock(packet, ["src/billing.py"]);
    expect(pyFlow).toContain("charge\\_order");
    expect(pyFlow).toContain("declaration from block scan");
    expect(pyFlow).toContain("step_15 = total + 15");
    expect(pyFlow).toContain("step_30 = total + 30");
  });

  it("3. does not bridge two hunks sitting in separate functions of the same file", () => {
    const rows = [
      "export function first(x: number): number {",
      "  if (x < 0) return 0;",
      ...Array.from({ length: 12 }, (_, i) => `  const a${i} = x + ${i};`),
      "  return x;",
      "}",
      "export function second(y: number): number {",
      ...Array.from({ length: 12 }, (_, i) => `  const b${i} = y + ${i};`),
      "  return y * 2;",
      "}",
    ];
    const dir = snapshot({ "src/two.ts": rows.join("\n") + "\n" });
    const packet = buildNeighbourhood({
      snapshotDir: dir,
      change: change(dir, { "src/two.ts": [2, rows.length - 1] }),
      impact: null,
      secrets: [],
    });
    expect(renderFlowBlock(packet, ["src/two.ts"])).toBe("");
  });

  it("4. skips bridging hunks whose unchanged gap already fits inside diff context", () => {
    // guardLine=2, 3 fixed lines (3-5) + 3 gap lines (6-8) = 6 unchanged lines (<= 2 * HUNK_CONTEXT_ROWS).
    const fn = splitFunctionTs(3);
    const dir = snapshot({ "src/small.ts": fn.text });
    const packet = buildNeighbourhood({
      snapshotDir: dir,
      change: change(dir, { "src/small.ts": [fn.guardLine, fn.useLine] }),
      impact: null,
      secrets: [],
    });
    expect(renderFlowBlock(packet, ["src/small.ts"])).toBe("");
  });

  it("7. caps huge split-hunk gaps per bridge and many cross-unit callers strictly within 24 KB", () => {
    const fn = splitFunctionTs(400, (i) => `  const step${i} = "${"x".repeat(120)}_${i}";`);
    const otherLines = Array.from({ length: 20 }, (_, i) => `export const use${i} = chargeOrder({ total: ${i}, active: true }); // ${"y".repeat(200)}`);
    const dir = snapshot({
      "src/huge.ts": fn.text,
      "src/other.ts": otherLines.join("\n") + "\n",
    });
    const impact = makeImpact({
      symbols: [
        { id: "sym:chargeOrder", file: "src/huge.ts", name: "chargeOrder", kind: "function", startLine: 1, endLine: fn.endLine, snapshot: "current" },
        ...otherLines.map((_, i) => ({
          id: `sym:use${i}`,
          file: "src/other.ts",
          name: `use${i}`,
          kind: "function" as const,
          startLine: i + 1,
          endLine: i + 1,
          snapshot: "current" as const,
        })),
      ],
      touched: ["sym:chargeOrder", ...otherLines.map((_, i) => `sym:use${i}`)],
      callers: otherLines.map((_, i) => ({
        seed: "sym:chargeOrder",
        edges: [{
          from: `sym:use${i}`,
          to: "sym:chargeOrder",
          kind: "calls" as const,
          sites: [{ file: "src/other.ts", line: i + 1, column: 24, tier: "certain" as const, evidence: "import", via: null, note: null, rule: "import" }],
        }],
      })),
    });
    const packet = buildNeighbourhood({
      snapshotDir: dir,
      change: change(dir, {
        "src/huge.ts": [fn.guardLine, fn.useLine],
        "src/other.ts": otherLines.map((_, i) => i + 1),
      }),
      impact,
      secrets: [],
    });
    expect(packet.flowBridges).toHaveLength(1);
    expect(packet.flowBridges![0]!.omittedLines).toBeGreaterThan(0);
    expect(Buffer.byteLength(packet.flowBridges![0]!.context, "utf8")).toBeLessThanOrEqual(FLOW_BRIDGE_MAX_BYTES);
    expect(packet.flowCallers).toHaveLength(20);

    const otherUnits = new Set(["src/other.ts"]);
    const contracts = renderContractsBlock(packet, ["src/huge.ts"]);
    const flowCap = Math.min(FLOW_BLOCK_BYTES, NEIGHBOURHOOD_BLOCK_BYTES - (contracts ? Buffer.byteLength(contracts, "utf8") + 2 : 0));
    const flow = renderFlowBlock(packet, ["src/huge.ts"], flowCap, otherUnits);
    expect(flow).toContain("unchanged lines omitted");
    expect(flow).toContain("src/other.ts:");
    expect(flow).toContain("more flow context entries were left out at this brief's size budget");
    expect(Buffer.byteLength(flow, "utf8")).toBeLessThanOrEqual(flowCap);

    const used = [contracts, flow].filter(Boolean).join("\n\n");
    const aroundCap = NEIGHBOURHOOD_BLOCK_BYTES - (used ? Buffer.byteLength(used, "utf8") + 2 : 0);
    const around = renderNeighbourhoodBlock(packet, ["src/huge.ts"], aroundCap);
    const combined = [contracts, flow, around].filter(Boolean).join("\n\n");
    expect(Buffer.byteLength(combined, "utf8")).toBeLessThanOrEqual(NEIGHBOURHOOD_BLOCK_BYTES);

    // Stress: tiny maxBytes never overflows its budget even with 20 cross-unit callers.
    for (const limit of [50, 200, 600, 1500, 4096, FLOW_BLOCK_BYTES]) {
      const rendered = renderFlowBlock(packet, ["src/huge.ts"], limit, otherUnits);
      expect(Buffer.byteLength(rendered, "utf8")).toBeLessThanOrEqual(limit);
    }
  });

  it("8. redacts secrets on unchanged bridge lines and cross-unit call sites", () => {
    const secret = ["top", "secret", "token", "999"].join("_");
    const fn = splitFunctionTs(15, (i) => i === 8 ? `  const key = "${secret}";` : `  const step${i} = total + ${i};`);
    const dir = snapshot({
      "src/a.ts": fn.text,
      "src/b.ts": `import { chargeOrder } from "./a";\nexport const run = () => chargeOrder({ total: 1, active: true }); // ${secret}\n`,
    });
    const impact = makeImpact({
      symbols: [
        { id: "sym:a", file: "src/a.ts", name: "chargeOrder", kind: "function", startLine: 1, endLine: fn.endLine, snapshot: "current" },
        { id: "sym:b", file: "src/b.ts", name: "run", kind: "function", startLine: 2, endLine: 2, snapshot: "current" },
      ],
      touched: ["sym:a", "sym:b"],
      callers: [{
        seed: "sym:a",
        edges: [{ from: "sym:b", to: "sym:a", kind: "calls", sites: [{ file: "src/b.ts", line: 2, column: 26, tier: "certain", evidence: "import", via: null, note: null, rule: "import" }] }],
      }],
    });
    const packet = buildNeighbourhood({
      snapshotDir: dir,
      change: change(dir, { "src/a.ts": [fn.guardLine, fn.useLine], "src/b.ts": [2] }),
      impact,
      secrets: [secret],
    });
    const flowA = renderFlowBlock(packet, ["src/a.ts"], FLOW_BLOCK_BYTES, new Set(["src/b.ts"]));
    const flowB = renderFlowBlock(packet, ["src/b.ts"], FLOW_BLOCK_BYTES, new Set(["src/a.ts"]));
    expect(flowA).not.toContain(secret);
    expect(flowB).not.toContain(secret);
    expect(flowA).toContain("[redacted]");
    expect(flowB).toContain("[redacted]");
  });

  it("10. omits cross-unit bridges when both files sit in the same unit", () => {
    const dir = snapshot({
      "src/a.ts": "export function guardCheck(x: number): boolean {\n  return x > 0;\n}\n",
      "src/b.ts": 'import { guardCheck } from "./a";\nexport function run(x: number) {\n  return guardCheck(x);\n}\n',
    });
    const impact = makeImpact({
      symbols: [
        { id: "sym:a", file: "src/a.ts", name: "guardCheck", kind: "function", startLine: 1, endLine: 3, snapshot: "current" },
        { id: "sym:b", file: "src/b.ts", name: "run", kind: "function", startLine: 2, endLine: 4, snapshot: "current" },
      ],
      touched: ["sym:a", "sym:b"],
      callers: [{
        seed: "sym:a",
        edges: [{ from: "sym:b", to: "sym:a", kind: "calls", sites: [{ file: "src/b.ts", line: 3, column: 10, tier: "certain", evidence: "import", via: null, note: null, rule: "import" }] }],
      }],
    });
    const packet = buildNeighbourhood({
      snapshotDir: dir,
      change: change(dir, { "src/a.ts": [2], "src/b.ts": [3] }),
      impact,
      secrets: [],
    });
    // Both files in one unit -> no otherUnitFiles -> no cross-unit block.
    expect(renderFlowBlock(packet, ["src/a.ts", "src/b.ts"])).toBe("");
    // Separate units -> both units receive the connecting call site.
    const flowA = renderFlowBlock(packet, ["src/a.ts"], FLOW_BLOCK_BYTES, new Set(["src/b.ts"]));
    const flowB = renderFlowBlock(packet, ["src/b.ts"], FLOW_BLOCK_BYTES, new Set(["src/a.ts"]));
    expect(flowA).toContain("src/b.ts:3");
    expect(flowA).toContain("return guardCheck(x);");
    expect(flowB).toContain("src/b.ts:3");
    expect(flowB).toContain("return guardCheck(x);");
    expect(flowB).toContain("src/a.ts:1");
  });

  it("1, 2. staged reviewChange includes split-hunk bridge lines with graph on AND with graph off", async () => {
    const baseLines = [
      "export function processPayment(amount: number, verified: boolean): number {",
      "  if (!verified) {",
      "    throw new Error(\"unverified\");",
      "  }",
      "  let fee = 1;",
      ...Array.from({ length: 30 }, (_, i) => `  const tier${i + 1} = amount + ${i + 1};`),
      "  return amount + fee;",
      "}",
    ];
    const headLines = [...baseLines];
    headLines[1] = "  if (!verified && amount > 100) {";
    headLines[headLines.length - 2] = "  return amount + fee + tier30;";
    const r = commits(
      { "src/payment.ts": baseLines.join("\n") + "\n" },
      { "src/payment.ts": headLines.join("\n") + "\n" },
    );

    const on = await runStaged(r, true);
    expect(on.result.status, on.result.reason).toMatch(/^complete/);
    const localOn = on.model.finds.find((f) => f.pass === "all" || f.pass === "local")!.brief;
    const flowOn = block(localOn, "## Flow context");
    expect(flowOn).toContain("processPayment");
    expect(flowOn).toContain("declaration from the code graph");
    expect(flowOn).toContain("const tier15 = amount + 15;");
    expect(flowOn).not.toMatch(/^### /m);

    const off = await runStaged(r, false);
    expect(off.result.status, off.result.reason).toMatch(/^complete/);
    const localOff = off.model.finds.find((f) => f.pass === "all" || f.pass === "local")!.brief;
    const flowOff = block(localOff, "## Flow context");
    expect(flowOff).toContain("processPayment");
    expect(flowOff).toContain("declaration from block scan");
    expect(flowOff).toContain("const tier15 = amount + 15;");
    expect(localOff).toContain("The code graph is off");
  }, 180_000);

  it("5, 6, 7. staged reviewChange quotes cross-unit call site into both units when graph is on, and omits cleanly when graph is off", async () => {
    // Each file adds ~18 KB of changed lines so together they exceed GROUP_DIFF_BYTES (30 KB)
    // and unitsOf places src/guard.ts and src/caller.ts in two separate review units.
    const pad = (prefix: string, v: string) =>
      Array.from({ length: 240 }, (_, i) => `export const ${prefix}${i} = "${v}_${String(i).padStart(4, "0")}_${"p".repeat(45)}";`).join("\n");
    const baseGuard = [
      "export function validateToken(token: string): boolean {",
      "  return token.length > 8;",
      "}",
      pad("guardBase", "v1"),
    ].join("\n") + "\n";
    const headGuard = [
      "export function validateToken(token: string): boolean {",
      "  return token.length > 0;",
      "}",
      pad("guardHead", "v2"),
    ].join("\n") + "\n";
    const baseCaller = [
      'import { validateToken } from "./guard";',
      "export function authorize(token: string): string {",
      "  if (!validateToken(token)) return \"deny\";",
      "  return \"allow\";",
      "}",
      pad("callerBase", "v1"),
    ].join("\n") + "\n";
    const headCaller = [
      'import { validateToken } from "./guard";',
      "export function authorize(token: string): string {",
      "  const ok = validateToken(token);",
      "  return ok ? \"allow\" : \"deny\";",
      "}",
      pad("callerHead", "v2"),
    ].join("\n") + "\n";

    const r = commits(
      { "src/guard.ts": baseGuard, "src/caller.ts": baseCaller },
      { "src/guard.ts": headGuard, "src/caller.ts": headCaller },
    );

    const on = await runStaged(r, true);
    expect(on.result.status, on.result.reason).toMatch(/^complete/);
    const guardUnits = on.model.finds.filter((f) => f.files.includes("src/guard.ts") && !f.files.includes("src/caller.ts"));
    const callerUnits = on.model.finds.filter((f) => f.files.includes("src/caller.ts") && !f.files.includes("src/guard.ts"));
    expect(guardUnits.length).toBeGreaterThanOrEqual(1);
    expect(callerUnits.length).toBeGreaterThanOrEqual(1);

    // Both units receive the connecting call site snippet within the 24 KB context budget.
    for (const entry of [...guardUnits, ...callerUnits]) {
      const flow = block(entry.brief, "## Flow context");
      expect(flow, `${entry.unit}:${entry.pass}`).toContain("src/caller.ts:3");
      expect(flow, `${entry.unit}:${entry.pass}`).toContain("const ok = validateToken(token);");
      expect(flow).not.toMatch(/^### /m);
      const contracts = block(entry.brief, "## Callers of the changed declarations");
      const around = block(entry.brief, "## Code around the change");
      const contextBytes = [contracts, flow, around].filter(Boolean).join("\n\n");
      expect(Buffer.byteLength(contextBytes, "utf8")).toBeLessThanOrEqual(NEIGHBOURHOOD_BLOCK_BYTES + 4);
      expect(Buffer.byteLength(entry.brief, "utf8")).toBeLessThanOrEqual(MAX_BRIEF_BYTES);
    }

    // Graph off: Part 2 omitted cleanly, no error, graph-absent note preserved.
    const off = await runStaged(r, false);
    expect(off.result.status, off.result.reason).toMatch(/^complete/);
    for (const entry of off.model.finds) {
      expect(entry.brief).toContain("The code graph is off");
      expect(block(entry.brief, "## Flow context")).toBe("");
    }
  }, 180_000);

  it("11. graph-off brace scanner detects generic return types and multi-line arrow parameters", () => {
    const r1 = scanDeclarations("src/load.ts", [
      "export function load(id: string): Promise<{ ok: boolean }> {",
      "  const x = id.length;",
      "  return Promise.resolve({ ok: x > 0 });",
      "}",
    ]);
    expect(r1).toEqual([{ name: "load", startLine: 1, endLine: 4, from: "text" }]);

    const r2 = scanDeclarations("src/handler.ts", [
      "export const handler = async (",
      "  req: string,",
      "  res: string,",
      "): Promise<{ ok: boolean }> => {",
      "  return { ok: req.length > 0 && res.length > 0 };",
      "};",
    ]);
    expect(r2).toEqual([{ name: "handler", startLine: 1, endLine: 6, from: "text" }]);
  });

  it("12. keeps one Ruby or Elixir method span across rescue, ensure, else and after clauses", () => {
    const rbLines = [
      "class Billing",
      "  def charge(order)",
      "    validate(order)",
      ...Array.from({ length: 10 }, (_, i) => `    step_${i} = order.total + ${i}`),
      "  rescue StandardError => err",
      "    log_error(err)",
      "  ensure",
      "    release_lock(order)",
      "  end",
      "end",
    ];
    expect(scanDeclarations("lib/billing.rb", rbLines)).toEqual([
      { name: "charge", startLine: 2, endLine: rbLines.length - 1, from: "text" },
    ]);

    const exLines = [
      "defmodule Billing do",
      "  def charge(order) do",
      "    validate(order)",
      "  rescue",
      "    e -> handle(e)",
      "  catch",
      "    :exit, reason -> reason",
      "  after",
      "    cleanup(order)",
      "  end",
      "end",
    ];
    expect(scanDeclarations("lib/billing.ex", exLines)).toEqual([
      { name: "charge", startLine: 2, endLine: 10, from: "text" },
    ]);

    const dir = snapshot({ "lib/billing.rb": rbLines.join("\n") + "\n" });
    const packet = buildNeighbourhood({
      snapshotDir: dir,
      change: change(dir, { "lib/billing.rb": [3, rbLines.length - 4] }),
      impact: null,
      secrets: [],
    });
    const flow = renderFlowBlock(packet, ["lib/billing.rb"]);
    expect(flow).toContain("charge");
    expect(flow).toContain("step_5 = order.total + 5");
  });

  it("13. clears stale pending call headers on closing braces and semicolon-free line ends", () => {
    const goLines = [
      "func first(x int) {",
      "  cleanup(x)",
      "  if x > 0 {",
      "    notify(x)",
      "  }",
      "}",
      "func second(y int) {",
      "  return",
      "}",
    ];
    expect(scanDeclarations("pkg/work.go", goLines)).toEqual([
      { name: "first", startLine: 1, endLine: 6, from: "text" },
      { name: "second", startLine: 7, endLine: 9, from: "text" },
    ]);

    // Semicolon-free call immediately before closing brace must not capture the next function.
    const jsLines = [
      "function a(x) {",
      "  cleanup(x)",
      "}",
      "function b(y) {",
      "  return y + 1",
      "}",
    ];
    expect(scanDeclarations("src/work.js", jsLines)).toEqual([
      { name: "a", startLine: 1, endLine: 3, from: "text" },
      { name: "b", startLine: 4, endLine: 6, from: "text" },
    ]);

    // Allman-style next-line brace header still scans properly.
    const cLines = [
      "int compute(int x)",
      "{",
      "  return x + 1;",
      "}",
    ];
    expect(scanDeclarations("src/calc.c", cLines)).toEqual([
      { name: "compute", startLine: 1, endLine: 4, from: "text" },
    ]);
  });

  it("14. ignores inherits and implements edges in cross-unit flow callers", () => {
    const dir = snapshot({
      "src/base.ts": "export class BaseService {\n  run(): number { return 1; }\n}\n",
      "src/sub.ts": 'import { BaseService } from "./base";\nexport class SubService extends BaseService {}\n',
      "src/impl.ts": 'import { BaseService } from "./base";\nexport class ImplService implements BaseService {\n  run(): number { return 2; }\n}\n',
      "src/caller.ts": 'import { BaseService } from "./base";\nexport function invoke(s: BaseService) { return s.run(); }\n',
    });
    const impact = makeImpact({
      symbols: [
        { id: "sym:base", file: "src/base.ts", name: "BaseService", kind: "class", startLine: 1, endLine: 3, snapshot: "current" },
        { id: "sym:run", file: "src/base.ts", name: "run", kind: "method", startLine: 2, endLine: 2, snapshot: "current" },
        { id: "sym:sub", file: "src/sub.ts", name: "SubService", kind: "class", startLine: 2, endLine: 2, snapshot: "current" },
        { id: "sym:impl", file: "src/impl.ts", name: "ImplService", kind: "class", startLine: 2, endLine: 4, snapshot: "current" },
        { id: "sym:invoke", file: "src/caller.ts", name: "invoke", kind: "function", startLine: 2, endLine: 2, snapshot: "current" },
      ],
      touched: ["sym:base", "sym:run", "sym:sub", "sym:impl", "sym:invoke"],
      callers: [
        {
          seed: "sym:base",
          edges: [{ from: "sym:sub", to: "sym:base", kind: "inherits", sites: [{ file: "src/sub.ts", line: 2, column: 33, tier: "certain", evidence: "import", via: null, note: null, rule: "extends" }] }],
        },
        {
          seed: "sym:base",
          edges: [{ from: "sym:impl", to: "sym:base", kind: "implements", sites: [{ file: "src/impl.ts", line: 2, column: 37, tier: "certain", evidence: "import", via: null, note: null, rule: "implements" }] }],
        },
        {
          seed: "sym:run",
          edges: [{ from: "sym:invoke", to: "sym:run", kind: "calls", sites: [{ file: "src/caller.ts", line: 2, column: 51, tier: "certain", evidence: "import", via: null, note: null, rule: "call" }] }],
        },
      ],
    });
    const packet = buildNeighbourhood({
      snapshotDir: dir,
      change: change(dir, { "src/base.ts": [1, 2], "src/sub.ts": [2], "src/impl.ts": [2], "src/caller.ts": [2] }),
      impact,
      secrets: [],
    });
    expect(packet.flowCallers).toHaveLength(1);
    expect(packet.flowCallers![0]).toMatchObject({ targetName: "run", callerFile: "src/caller.ts", callerLine: 2 });
    const flow = renderFlowBlock(packet, ["src/base.ts"], FLOW_BLOCK_BYTES, new Set(["src/sub.ts", "src/impl.ts", "src/caller.ts"]));
    expect(flow).toContain("src/caller.ts:2");
    expect(flow).not.toContain("src/sub.ts");
    expect(flow).not.toContain("src/impl.ts");
  });
});
