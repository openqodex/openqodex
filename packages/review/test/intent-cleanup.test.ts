// The secret scan of a stated intent (textSecrets, guardIntent) when its
// temporary copy cannot be removed afterwards. The scan has answered by
// then, so the review goes on with that answer, and one line says the copy
// was left.
//
// Ways it could fail, written before the code:
//  1. The failed removal rejects the scan, and the rejection aborts the
//     review that called it, on the laptop or on a server.
//  2. The failed removal is swallowed and nobody hears a copy of the text
//     was left on disk.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { ResolveTool } from "@openqodex/core";
import { guardIntent, textSecrets } from "../src/context.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

const fail = vi.hoisted(() => ({ rm: false }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  // Removes the folder for real, so nothing is left, then fails as a locked folder would.
  const rm = async (...args: Parameters<typeof real.rm>) => {
    await real.rm(...args);
    if (fail.rm) throw Object.assign(new Error(`EACCES: permission denied, rmdir '${String(args[0])}'`), { code: "EACCES" });
  };
  return { ...real, rm, default: { ...real, rm } };
});

afterAll(removeTempDirs);
afterEach(() => {
  fail.rm = false;
});

// A stand-in gitleaks that writes no report: the adapter reads that as no secret found.
const standIn = (() => {
  const bin = join(tempDir("oq-intent-cleanup-"), "gitleaks");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  return bin;
})();
const resolveTool: ResolveTool = async () => ({ ok: true, tool: { path: standIn, version: "0.0.0", env: {} } });

describe("a stated intent's temporary copy that cannot be removed", () => {
  it("keeps the scan's answer and says the copy was left, in one line", async () => {
    fail.rm = true;
    const notes: string[] = [];
    expect(await textSecrets("Fix the count", { resolveTool, scratchRoot: tempDir("oq-intent-scratch-"), notes })).toEqual([]);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/^The temporary copy of the stated intent was not removed: EACCES: permission denied/);
    expect(notes[0]).not.toContain("\n");
  });

  it("lets a host's review go on with the item, and the note", async () => {
    fail.rm = true;
    const item = { kind: "intent" as const, text: "Fix the count", source: "Pull request title and body" };
    const out = await guardIntent([item], { resolveTool, scratchRoot: tempDir("oq-intent-scratch-") });
    expect(out.items).toEqual([item]);
    expect(out.notes).toHaveLength(1);
    expect(out.notes[0]).toMatch(/^The temporary copy of the stated intent was not removed/);
  });

  it("says nothing when the copy is removed", async () => {
    const notes: string[] = [];
    expect(await textSecrets("Fix the count", { resolveTool, scratchRoot: tempDir("oq-intent-scratch-"), notes })).toEqual([]);
    expect(notes).toEqual([]);
  });
});
