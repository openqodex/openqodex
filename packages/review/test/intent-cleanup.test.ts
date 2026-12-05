// The secret scan of a stated intent (textSecrets, guardIntent) when its
// temporary copy cannot be removed afterwards. The scan has answered by
// then, so the review goes on with that answer, and one line says the copy
// was left. The gitleaks here is a script, given through the resolveTool
// dependency; to make the removal fail for real, it locks the folder the
// copy sits in (the scratch folder's temp), as a folder this user may not
// write to.
//
// Ways it could fail, written before the code:
//  1. The failed removal rejects the scan, and the rejection aborts the
//     review that called it, on the laptop or on a server.
//  2. The failed removal is swallowed and nobody hears a copy of the text
//     was left on disk.
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ResolveTool } from "@openqodex/core";
import { guardIntent, textSecrets } from "../src/context.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

// Folders a script locked, opened again so they can be removed.
const locked: string[] = [];
afterAll(() => {
  for (const dir of locked) if (existsSync(dir)) chmodSync(dir, 0o700);
  return removeTempDirs();
});

// A gitleaks script that writes no report (the adapter reads that as no
// secret found) after `body`, which sees the scanned folder as $source.
function standIn(body = ":"): ResolveTool {
  const bin = join(tempDir("oq-intent-cleanup-"), "gitleaks");
  writeFileSync(bin, `#!/bin/sh\nsource=""\nwhile [ $# -gt 0 ]; do [ "$1" = "--source" ] && source="$2"; shift; done\n${body}\nexit 0\n`);
  chmodSync(bin, 0o755);
  return async () => ({ ok: true, tool: { path: bin, version: "0.0.0", env: {} } });
}

// A stand-in that locks the folder holding the copy, and the mark file that names it.
function locking() {
  const mark = join(tempDir("oq-intent-mark-"), "dir");
  const resolveTool = standIn(`d=$(dirname "$source")\nprintf '%s' "$d" > '${mark}'\nchmod 555 "$d"`);
  return { resolveTool, unlock: () => locked.push(readFileSync(mark, "utf8")) };
}

const root = typeof process.getuid === "function" && process.getuid() === 0;

describe.skipIf(root)("a stated intent's temporary copy that cannot be removed", () => {
  it("keeps the scan's answer and says the copy was left, in one line", async () => {
    const { resolveTool, unlock } = locking();
    const notes: string[] = [];
    const secrets = await textSecrets("Fix the count", { resolveTool, scratchRoot: tempDir("oq-intent-scratch-"), notes });
    unlock();
    expect(secrets).toEqual([]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^The temporary copy of the stated intent was not removed: EACCES: permission denied/);
    expect(notes[0]).not.toContain("\n");
  });

  it("lets a host's review go on with the item, and the note", async () => {
    const { resolveTool, unlock } = locking();
    const item = { kind: "intent" as const, text: "Fix the count", source: "Pull request title and body" };
    const out = await guardIntent([item], { resolveTool, scratchRoot: tempDir("oq-intent-scratch-") });
    unlock();
    expect(out.items).toEqual([item]);
    expect(out.notes).toHaveLength(1);
    expect(out.notes[0]).toMatch(/^The temporary copy of the stated intent was not removed/);
  });
});

describe("a stated intent's temporary copy that is removed", () => {
  it("says nothing", async () => {
    const notes: string[] = [];
    expect(await textSecrets("Fix the count", { resolveTool: standIn(), scratchRoot: tempDir("oq-intent-scratch-"), notes })).toEqual([]);
    expect(notes).toEqual([]);
  });
});
