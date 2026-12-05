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
//  3. Gitleaks stages no file (the copy is a link, which it never follows)
//     and scans nothing, and the text passes as if it held no secret.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { ResolveTool } from "@openqodex/core";
import { guardIntent, textSecrets } from "../src/context.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

const fail = vi.hoisted(() => ({ rm: false, link: false }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  // Removes the folder for real, so nothing is left, then fails as a locked folder would.
  const rm = async (...args: Parameters<typeof real.rm>) => {
    await real.rm(...args);
    if (fail.rm) throw Object.assign(new Error(`EACCES: permission denied, rmdir '${String(args[0])}'`), { code: "EACCES" });
  };
  // Writes the copy beside its folder and leaves a link in its place, so gitleaks stages nothing.
  const writeFile = async (...args: Parameters<typeof real.writeFile>) => {
    if (!fail.link) return real.writeFile(...args);
    const at = String(args[0]);
    await real.writeFile(`${at}.real`, args[1], args[2]);
    await real.symlink(`${at}.real`, at);
  };
  return { ...real, rm, writeFile, default: { ...real, rm, writeFile } };
});

afterAll(removeTempDirs);
afterEach(() => {
  fail.rm = false;
  fail.link = false;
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

describe("a stated intent gitleaks staged no file of", () => {
  it("is unchecked, never clean: the scan answers null and a host's item is left out", async () => {
    fail.link = true;
    expect(await textSecrets("token ghp_0123456789abcdefghijklmnopqrstuvwxyzAB", { resolveTool, scratchRoot: tempDir("oq-intent-scratch-") })).toBeNull();
    const out = await guardIntent([{ kind: "intent", text: "Fix the count", source: "Pull request title and body" }], { resolveTool, scratchRoot: tempDir("oq-intent-scratch-") });
    expect(out.items).toEqual([]);
    expect(out.notes).toContain("Stated intent was left out. The secret scanner could not check it.");
  });
});
