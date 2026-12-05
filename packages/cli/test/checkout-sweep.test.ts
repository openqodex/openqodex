// The sweep of leftover snapshots under <home>/checkouts/. It removes only a
// folder OpenQodex made: one with a valid marker, or one whose name is the
// one OpenQodex gives its snapshots and that holds nothing but a `tree`
// folder. Anything else under the checkouts folder is the developer's own,
// however old, and stays.
//
// Ways it could fail, written before the code:
//  1. An old folder the developer put there, with no marker, is removed.
//  2. An old folder named like a snapshot but holding other files is removed.
//  3. A real leftover a removal cut short (only `tree/`, or nothing) stays forever.
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHECKOUT_MARKER, sweepCheckouts } from "../src/checkout.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const old = new Date(Date.now() - 25 * 3600_000);
let home: string;
let checkouts: string;
const saved = { home: process.env.OPENQODEX_HOME };

beforeEach(() => {
  home = tempDir("oq-sweep-home-");
  checkouts = join(home, "checkouts");
  mkdirSync(checkouts, { mode: 0o700 });
  process.env.OPENQODEX_HOME = home;
});
afterEach(() => {
  if (saved.home === undefined) delete process.env.OPENQODEX_HOME;
  else process.env.OPENQODEX_HOME = saved.home;
});

// A folder named as OpenQodex names a snapshot: a prefix and six characters from mkdtemp.
const snapshotFolder = (prefix: string) => mkdtempSync(join(checkouts, prefix));
const age = (path: string) => utimesSync(path, old, old);

describe("sweepCheckouts", () => {
  it("leaves an old folder with no marker that OpenQodex did not make", async () => {
    const foreign = join(checkouts, "photos");
    mkdirSync(foreign);
    writeFileSync(join(foreign, "keep.txt"), "the developer's own\n");
    age(foreign);
    await sweepCheckouts();
    expect(existsSync(join(foreign, "keep.txt"))).toBe(true);
  });

  it("leaves an old folder named like a snapshot that holds other files", async () => {
    const lookalike = snapshotFolder("work-");
    mkdirSync(join(lookalike, "tree"));
    writeFileSync(join(lookalike, "keep.txt"), "the developer's own\n");
    age(lookalike);
    await sweepCheckouts();
    expect(existsSync(join(lookalike, "keep.txt"))).toBe(true);
  });

  it("leaves an old folder whose name only nearly matches a snapshot's", async () => {
    for (const name of ["work-abc", "work-abcdefg", "WORK-abcdef", "0123456789ab-abc.ef", "0123456789AB-abcdef"]) {
      const folder = join(checkouts, name);
      mkdirSync(join(folder, "tree"), { recursive: true });
      writeFileSync(join(folder, "tree", "keep.txt"), "the developer's own\n");
      age(folder);
    }
    await sweepCheckouts();
    for (const name of ["work-abc", "work-abcdefg", "WORK-abcdef", "0123456789ab-abc.ef", "0123456789AB-abcdef"]) {
      expect(existsSync(join(checkouts, name, "tree", "keep.txt")), name).toBe(true);
    }
  });

  it("removes an old snapshot whose marker is gone, and keeps a young one", async () => {
    const leftover = snapshotFolder("work-");
    mkdirSync(join(leftover, "tree"));
    writeFileSync(join(leftover, "tree", "keep.txt"), "left behind\n");
    age(leftover);
    const empty = snapshotFolder("3f9a1c0b2d4e-");
    age(empty);
    const young = snapshotFolder("work-");
    mkdirSync(join(young, "tree"));
    await sweepCheckouts();
    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(empty)).toBe(false);
    expect(existsSync(join(young, "tree"))).toBe(true);
  });

  it("removes an old folder with a valid marker, whatever its name", async () => {
    const marked = join(checkouts, "anything");
    mkdirSync(join(marked, "tree"), { recursive: true });
    writeFileSync(join(marked, CHECKOUT_MARKER), JSON.stringify({ repo: join(home, "gone"), sha: "0".repeat(40), created: old.toISOString() }));
    age(join(marked, CHECKOUT_MARKER));
    await sweepCheckouts();
    expect(existsSync(marked)).toBe(false);
  });
});
