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
async function brief(missing: string[], callerMissing: string[] = []) {
  const calls = (names: string[]) => names.map((m) => `    helpers.${m}(rows)\n`).join("");
  const before: Record<string, string> = {
    "app/__init__.py": "",
    "app/helpers.py": "def load(rows):\n    return rows\n",
    "app/store.py": "from app import helpers\n\n\ndef save(rows):\n    helpers.load(rows)\n    return 1\n",
    "app/other.py": `from app import helpers\nfrom app.store import save\n\n\ndef run(rows):\n${calls(callerMissing)}    return save(rows)\n`,
  };
  const root = makeRepo(before);
  commitAll(root);
  writeFiles(root, { "app/store.py": `from app import helpers\n\n\ndef save(rows):\n${calls(missing)}    return 2\n` });
  const change = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
  const graph = await buildGraph({ repoRoot: root, store: null, files: change.changedPaths, base: { sha: change.baseSha, files: change.files } });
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
});
