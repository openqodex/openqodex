// The brief's rows for calls that name a definition that does not exist
// now (the "miss" kind of unbound call). A change that renames or removes a
// function and leaves a call to the old name is often the bug itself, so
// these rows stay in the brief while the other unbound calls are only
// counted.
//
// Ways it could fail, written before the code:
//  1. A call to a name that no longer exists is only counted with the
//     other unbound calls, so the reviewer never sees where it is.
//  2. The rows grow with the number of such calls and crowd the callers
//     out of the brief.
//  3. Past the cap the rest are dropped without a count or a pointer to
//     the file that lists them.
//  4. Rows from the callers' files come before the changed files' own, so
//     the cap cuts the ones the change made.
//  5. The rows are picked from the summary's first 40 unbound calls, so
//     40 calls of another kind above the miss hide it, and the brief says
//     "and N more" under no row at all.
//  6. The changed files' rows come first only by the order the files were
//     read: a caller's file read first takes the rows.
//  7. A call to a name a module exports as a value that is no definition
//     (`export const { run } = ...`, `export const run = wrap(...)`) is listed
//     as a call to a definition that does not exist: the name is there.
import { afterAll, describe, expect, it } from "vitest";
import { getChange } from "@openqodex/core";
import { buildGraph, detectImpact, renderImpactBlock } from "../src/index.js";
import { commitAll, makeRepo, writeFiles } from "./helpers.js";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

// `helpers.py` has `load`. The change edits `save` in store.py so that it
// calls `helpers.<name>` for each name in `missing`, none of which exists.
// `other.py`, a caller of `save`, calls `helpers.<name>` for each name in
// `callerMissing`.
async function brief(missing: string[], callerMissing: string[] = [], opts: { unbound?: number; callerFirst?: boolean } = {}) {
  const calls = (names: string[]) => names.map((m) => `    helpers.${m}(rows)\n`).join("");
  // Calls on a connection of unknown type, above the changed file's misses.
  const unbound = Array.from({ length: opts.unbound ?? 0 }, (_, i) => `    conn.execute("${i}")\n`).join("");
  const before: Record<string, string> = {
    "app/__init__.py": "",
    "app/helpers.py": "def load(rows):\n    return rows\n",
    "app/store.py": "from app import helpers\n\n\ndef save(rows):\n    helpers.load(rows)\n    return 1\n",
    "app/other.py": `from app import helpers\nfrom app.store import save\n\n\ndef run(rows):\n${calls(callerMissing)}    return save(rows)\n`,
  };
  const root = makeRepo(before);
  commitAll(root);
  writeFiles(root, { "app/store.py": `from app import helpers\n\n\ndef save(rows, conn=None):\n${unbound}${calls(missing)}    return 2\n` });
  const change = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
  // Without the change's paths the build reads in git's order, the caller's file first.
  const graph = await buildGraph({ repoRoot: root, store: null, ...(opts.callerFirst ? {} : { files: change.changedPaths }), base: { sha: change.baseSha, files: change.files } });
  const impact = detectImpact(graph, change);
  return { impact, block: renderImpactBlock({ ...impact, packet: ".openqodex-review/graph/" }) };
}

const section = (block: string) => block.slice(block.indexOf("What the graph could not see:"));
const rowsNaming = (block: string, prefix: string) => section(block).split("\n").filter((l) => l.includes(`\`${prefix}`));

describe("calls to a definition that does not exist now, in the brief", () => {
  it("lists where each one is, with its name (1)", async () => {
    const { impact, block } = await brief(["gone_a", "gone_b"]);
    expect(impact.unknown.causes.miss).toBe(2);
    const rows = rowsNaming(block, "gone_");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("app/store.py:5");
    expect(rows[1]).toContain("app/store.py:6");
  }, 60_000);

  it("keeps the rows to a short list, counts the rest and names the file that lists them (2, 3)", async () => {
    const names = Array.from({ length: 30 }, (_, i) => `gone_${i}`);
    const few = await brief(names.slice(0, 8));
    const many = await brief(names);
    expect(many.impact.unknown.causes.miss).toBe(30);
    const shown = rowsNaming(many.block, "gone_").length;
    expect(shown).toBeGreaterThan(0);
    // The list does not grow with the number of such calls.
    expect(shown).toBe(rowsNaming(few.block, "gone_").length);
    expect(section(many.block)).toContain(`and ${30 - shown} more`);
    expect(section(many.block)).toContain("`.openqodex-review/graph/unknowns.json`");
    // The caller row is still there.
    expect(many.block).toContain("app/other.py:");
  }, 60_000);

  it("puts the changed files' own rows before those of the callers' files (4)", async () => {
    const callerNames = Array.from({ length: 30 }, (_, i) => `old_${i}`);
    const { block } = await brief(["gone_a"], callerNames);
    const rows = section(block).split("\n").filter((l) => /`(gone|old)_/.test(l));
    expect(rows[0]).toContain("`gone_a`");
    expect(rows[0]).toContain("app/store.py:");
  }, 60_000);

  it("shows the rows when 40 other unbound calls come before them (5)", async () => {
    const { impact, block } = await brief(["gone_a", "gone_b"], [], { unbound: 45 });
    expect(impact.unknown.causes.miss).toBe(2);
    expect(impact.unknown.nearTotal).toBeGreaterThan(45);
    const rows = rowsNaming(block, "gone_");
    expect(rows).toHaveLength(2);
    expect(section(block)).not.toContain("more, listed in");
  }, 60_000);

  it("never says how many more under no row (5)", async () => {
    const { impact } = await brief(["gone_a", "gone_b"]);
    // A summary whose kept list holds none of its misses.
    const hidden = { ...impact, unknown: { ...impact.unknown, near: impact.unknown.near.filter((u) => u.cause !== "miss") } };
    const text = section(renderImpactBlock({ ...hidden, packet: ".openqodex-review/graph/" }));
    expect(text).toContain("2 calls name a definition that does not exist now");
    expect(text).not.toMatch(/and \d+ more/);
    expect(text).toContain("`.openqodex-review/graph/unknowns.json`");
  }, 60_000);

  it("puts the changed files' rows first whatever order the files were read in (6)", async () => {
    const callerNames = Array.from({ length: 30 }, (_, i) => `old_${i}`);
    const { impact, block } = await brief(["gone_a"], callerNames, { callerFirst: true });
    expect(impact.unknown.near.find((u) => u.cause === "miss")?.file).toBe("app/store.py");
    const rows = section(block).split("\n").filter((l) => /`(gone|old)_/.test(l));
    expect(rows[0]).toContain("app/store.py:");
  }, 60_000);

  it("never lists a call to a value a module exports as a missing definition (7)", async () => {
    const root = makeRepo({
      "src/run.ts": "const wrap = (f: () => number) => f;\nexport const { run } = { run: () => 1 };\nexport const walk = wrap(() => 2);\n",
      "src/use.ts": 'import { run, walk } from "./run";\n\nexport function go(): number {\n  return 1;\n}\n',
    });
    commitAll(root);
    writeFiles(root, { "src/use.ts": 'import { run, walk } from "./run";\n\nexport function go(): number {\n  return run() + walk();\n}\n' });
    const change = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
    const graph = await buildGraph({ repoRoot: root, store: null, files: change.changedPaths, base: { sha: change.baseSha, files: change.files } });
    const sites = graph.unknowns.filter((u) => u.file === "src/use.ts" && ["run", "walk"].includes(u.name ?? ""));
    expect(sites.map((u) => u.name).sort()).toEqual(["run", "walk"]);
    for (const u of sites) {
      expect(u.cause, u.name ?? "").toBe("dynamic");
      expect(u.candidates, u.name ?? "").toEqual(["src/run.ts"]);
    }
    expect(graph.misses.filter((m) => ["run", "walk"].includes(m.name))).toEqual([]);
    const block = renderImpactBlock({ ...detectImpact(graph, change), packet: ".openqodex-review/graph/" });
    expect(block).not.toContain("does not exist now");
  }, 60_000);
});
