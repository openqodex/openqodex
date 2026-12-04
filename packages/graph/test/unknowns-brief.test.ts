// The brief's "What the graph could not see" section, for a change whose
// file holds many calls the graph could not bind (a method on a value of
// unknown type, such as a database connection).
//
// Ways it could fail, written before the code:
//  1. Every unbound call near the change prints as its own row, so the
//     section grows with the number of such calls and crowds the callers
//     the reviewer needs out of the brief.
//  2. Cutting those rows also cuts what the reviewer acts on: a caller
//     row, the floor of a caller list, or the count of the unbound calls.
//  3. The count line no longer says where the full list is.
import { afterAll, describe, expect, it } from "vitest";
import { getChange } from "@openqodex/core";
import { buildGraph, detectImpact, renderImpactBlock } from "../src/index.js";
import { commitAll, makeRepo, writeFiles } from "./helpers.js";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const CALLERS = 5;

// A change to `save`, whose body makes `unbound` calls on a connection of unknown type.
async function brief(unbound: number) {
  const body = (tag: string) => Array.from({ length: unbound }, (_, i) => `    conn.execute("${tag} ${i}")\n`).join("");
  const before: Record<string, string> = { "app/__init__.py": "", "app/store.py": `def save(conn, rows):\n${body("a")}    return 1\n` };
  for (let i = 0; i < CALLERS; i++) before[`app/c${i}.py`] = `from app.store import save\n\n\ndef use${i}(conn):\n    return save(conn, [])\n`;
  const root = makeRepo(before);
  commitAll(root);
  writeFiles(root, { "app/store.py": `def save(conn, rows):\n${body("b")}    return 2\n` });
  const change = await getChange({ repoRoot: root, scope: { uncommitted: true }, exclude: [] });
  const graph = await buildGraph({ repoRoot: root, store: null, files: change.changedPaths, base: { sha: change.baseSha, files: change.files } });
  const impact = detectImpact(graph, change);
  return { impact, block: renderImpactBlock({ ...impact, packet: ".openqodex-review/graph/" }) };
}

const section = (block: string) => block.slice(block.indexOf("What the graph could not see:"));

describe("unbound calls near the change in the brief", () => {
  it("does not grow with the number of unbound calls (1)", async () => {
    const few = await brief(4);
    const many = await brief(40);
    expect(many.impact.unknown.nearTotal).toBeGreaterThanOrEqual(40);
    expect(section(many.block)).toContain("What the graph could not see:");
    // The two sections differ only in the digits of their counts.
    const digitsOut = (s: string) => s.replace(/\d+/g, "N");
    expect(digitsOut(section(many.block))).toBe(digitsOut(section(few.block)));
    expect(section(many.block)).not.toMatch(/`execute`/);
  }, 60_000);

  it("keeps every caller row and the counts (2)", async () => {
    const { impact, block } = await brief(40);
    for (let i = 0; i < CALLERS; i++) expect(block).toContain(`app/c${i}.py:5`);
    expect(section(block)).toContain(`${impact.unknown.nearTotal} call sites`);
    for (const [cause, count] of Object.entries(impact.unknown.causes)) if (count) expect(section(block)).toContain(`${count} ${cause}`);
  }, 60_000);

  it("names the file that holds the full list, even when the list is short (3)", async () => {
    const { block } = await brief(4);
    expect(section(block)).toContain("`.openqodex-review/graph/unknowns.json`");
  }, 60_000);
});
