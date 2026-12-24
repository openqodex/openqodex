// golangci-lint's cache folders under <scratch root>/cache/golangci, one per
// module folder it ran in. A review runs it in a new snapshot each time, so
// most folders are never used again. The trim keeps the 8 most recently used
// and removes the others that were not used in the last 10 minutes.
//
// Ways it could fail, written before the code:
// 1. Cache folders of snapshots that are gone pile up without bound.
// 2. The trim removes a cache folder a review is using right now.
// 3. The trim removes something that is not a cache folder.
// 4. The trim follows a link and deletes outside the cache.
// 5. One folder that cannot be removed stops the trim of the others, or
//    throws out of the scan.
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { trimGolangciCaches } from "../src/adapters/golangci.js";
import { scratchAt } from "../src/scratch.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const MINUTE = 60_000;

// A cache folder named like the adapter's key, holding one file, last used
// `ago` milliseconds before `now`.
function cache(parent: string, index: number, now: number, ago: number): string {
  const name = index.toString(16).padStart(16, "0");
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "entry"), "cached\n");
  const when = new Date(now - ago);
  utimesSync(dir, when, when);
  return name;
}

function setup() {
  const scratch = scratchAt(tempDir("oq-golangci-cache-"));
  const parent = scratch.cache("golangci");
  return { scratch, parent, now: Date.now() };
}

describe("trimGolangciCaches", () => {
  it("1. keeps only the 8 most recently used cache folders", async () => {
    const { scratch, parent, now } = setup();
    // Twelve folders an hour old and older, the first one the newest.
    const names = Array.from({ length: 12 }, (_, i) => cache(parent, i, now, 60 * MINUTE + i * MINUTE));
    await trimGolangciCaches(scratch, now);
    expect(readdirSync(parent).sort()).toEqual(names.slice(0, 8).sort());
  });

  it("2. keeps a folder past the cap that was used in the last 10 minutes", async () => {
    const { scratch, parent, now } = setup();
    const newest = Array.from({ length: 8 }, (_, i) => cache(parent, i, now, MINUTE));
    const busy = [cache(parent, 8, now, 5 * MINUTE), cache(parent, 9, now, 5 * MINUTE)];
    const idle = cache(parent, 10, now, 11 * MINUTE);
    await trimGolangciCaches(scratch, now);
    expect(readdirSync(parent).sort()).toEqual([...newest, ...busy].sort());
    expect(existsSync(join(parent, idle))).toBe(false);
  });

  it("3. leaves a folder or a file that is not named like a cache folder", async () => {
    const { scratch, parent, now } = setup();
    for (let i = 0; i < 12; i++) cache(parent, i, now, 60 * MINUTE + i * MINUTE);
    mkdirSync(join(parent, "notes"));
    writeFileSync(join(parent, "notes", "keep.txt"), "not a cache\n");
    writeFileSync(join(parent, "readme"), "not a cache\n");
    const old = new Date(now - 48 * 60 * MINUTE);
    utimesSync(join(parent, "notes"), old, old);
    utimesSync(join(parent, "readme"), old, old);
    await trimGolangciCaches(scratch, now);
    expect(existsSync(join(parent, "notes", "keep.txt"))).toBe(true);
    expect(existsSync(join(parent, "readme"))).toBe(true);
    expect(readdirSync(parent)).toHaveLength(10);
  });

  it("4. never follows a link named like a cache folder", async () => {
    const { scratch, parent, now } = setup();
    for (let i = 0; i < 12; i++) cache(parent, i, now, 60 * MINUTE + i * MINUTE);
    const outside = tempDir("oq-golangci-outside-");
    writeFileSync(join(outside, "keep.txt"), "outside the cache\n");
    const old = new Date(now - 48 * 60 * MINUTE);
    utimesSync(outside, old, old);
    symlinkSync(outside, join(parent, "ffffffffffffffff"));
    await trimGolangciCaches(scratch, now);
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
    expect(readdirSync(parent)).toContain("ffffffffffffffff");
  });

  it("5. removes the other folders when one cannot be removed, and does not throw", async () => {
    const { scratch, parent, now } = setup();
    const names = Array.from({ length: 12 }, (_, i) => cache(parent, i, now, 60 * MINUTE + i * MINUTE));
    // The newest folder past the cap, the first one the trim removes, holds
    // a folder its owner cannot write to.
    const locked = join(parent, names[8]!, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "entry"), "cached\n");
    chmodSync(locked, 0o500);
    const when = new Date(now - 68 * MINUTE);
    utimesSync(join(parent, names[8]!), when, when);
    try {
      await expect(trimGolangciCaches(scratch, now)).resolves.toBeUndefined();
      for (const name of names.slice(9)) expect(existsSync(join(parent, name)), name).toBe(false);
      for (const name of names.slice(0, 8)) expect(existsSync(join(parent, name)), name).toBe(true);
    } finally {
      chmodSync(locked, 0o700);
    }
  });
});
