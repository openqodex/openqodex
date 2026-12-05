// The sweep of leftover snapshots under <home>/checkouts/. It removes only a
// folder OpenQodex made: one with a valid marker, or one whose name is the
// one OpenQodex gives its snapshots and that is empty or holds nothing but a
// marker that does not parse. Anything else under the checkouts folder,
// including a snapshot-named folder with no marker that holds a `tree`
// folder, may be the developer's own, however old, and stays.
//
// Ways it could fail, written before the code:
//  1. An old folder the developer put there, with no marker, is removed.
//  2. An old folder named like a snapshot but holding other files is removed.
//  3. A real leftover with nothing in it stays forever.
//  4. The sweep starts one git process per repository all at once.
//  5. Many dead repositories hold up the start of a review: the prune loop has
//     no deadline over all its git runs.
//  6. An old folder named like a snapshot with no marker that holds a `tree`
//     folder is removed, though nothing proves OpenQodex made it.
//  7. A snapshot whose marker write was cut short, holding only an empty or
//     malformed marker, stays forever.
//  8. A git that ignores the stop signal outlives the prune deadline.
//  9. A file written into an unmarked leftover between the check and the
//     removal is deleted with it.
// 10. A marker that cannot be read counts as broken, and its folder is removed.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHECKOUT_MARKER, removeUnmarkedFolder, sweepCheckouts } from "../src/checkout.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const old = new Date(Date.now() - 25 * 3600_000);
let home: string;
let checkouts: string;
const saved = { home: process.env.OPENQODEX_HOME, path: process.env.PATH };

beforeEach(() => {
  home = tempDir("oq-sweep-home-");
  checkouts = join(home, "checkouts");
  mkdirSync(checkouts, { mode: 0o700 });
  process.env.OPENQODEX_HOME = home;
});
afterEach(() => {
  if (saved.home === undefined) delete process.env.OPENQODEX_HOME;
  else process.env.OPENQODEX_HOME = saved.home;
  process.env.PATH = saved.path;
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
    // Each holds what a real leftover would: nothing but a marker cut short.
    const names = ["work-abc", "work-abcdefg", "WORK-abcdef", "0123456789ab-abc.ef", "0123456789AB-abcdef"];
    for (const name of names) {
      const folder = join(checkouts, name);
      mkdirSync(folder);
      writeFileSync(join(folder, CHECKOUT_MARKER), "");
      age(folder);
    }
    await sweepCheckouts();
    for (const name of names) expect(existsSync(join(checkouts, name, CHECKOUT_MARKER)), name).toBe(true);
  });

  it("leaves an old folder named like a snapshot with no marker that holds a tree", async () => {
    // Whatever the tree holds, even the file git writes in a work tree: with no
    // marker, nothing proves OpenQodex made it.
    const plain = snapshotFolder("work-");
    mkdirSync(join(plain, "tree"));
    writeFileSync(join(plain, "tree", "keep.txt"), "the developer's own\n");
    age(plain);
    const worktree = snapshotFolder("3f9a1c0b2d4e-");
    mkdirSync(join(worktree, "tree"));
    writeFileSync(join(worktree, "tree", ".git"), `gitdir: ${join(home, "repo", ".git", "worktrees", "tree")}\n`);
    writeFileSync(join(worktree, "tree", "keep.txt"), "the developer's own\n");
    age(worktree);
    await sweepCheckouts();
    expect(existsSync(join(plain, "tree", "keep.txt"))).toBe(true);
    expect(existsSync(join(worktree, "tree", "keep.txt"))).toBe(true);
  });

  it("removes an old empty folder named like a snapshot, and keeps a young one", async () => {
    const empty = snapshotFolder("3f9a1c0b2d4e-");
    age(empty);
    const young = snapshotFolder("work-");
    await sweepCheckouts();
    expect(existsSync(empty)).toBe(false);
    expect(existsSync(young)).toBe(true);
  });

  it("leaves an old snapshot whose only entry is a marker it cannot read", { skip: process.getuid?.() === 0 }, async () => {
    // Root reads any file, so the marker would not be unreadable.
    const unreadable = snapshotFolder("work-");
    writeFileSync(join(unreadable, CHECKOUT_MARKER), JSON.stringify({ repo: join(home, "gone"), sha: "0".repeat(40), created: old.toISOString() }));
    chmodSync(join(unreadable, CHECKOUT_MARKER), 0o000);
    age(unreadable);
    try {
      await sweepCheckouts();
      expect(existsSync(join(unreadable, CHECKOUT_MARKER))).toBe(true);
    } finally {
      chmodSync(join(unreadable, CHECKOUT_MARKER), 0o600);
    }
  });

  it("keeps a file written into an unmarked leftover after it was checked", () => {
    // The removal of a folder found empty, or holding only a broken marker,
    // as it runs once something has been written there since.
    const folder = snapshotFolder("work-");
    writeFileSync(join(folder, CHECKOUT_MARKER), "");
    writeFileSync(join(folder, "new.txt"), "written after the check\n");
    removeUnmarkedFolder(folder);
    expect(readFileSync(join(folder, "new.txt"), "utf8")).toBe("written after the check\n");
  });

  it("removes an old snapshot whose only entry is a marker cut short, aged by the folder", async () => {
    const empty = snapshotFolder("work-");
    writeFileSync(join(empty, CHECKOUT_MARKER), "");
    age(empty);
    const broken = snapshotFolder("3f9a1c0b2d4e-");
    writeFileSync(join(broken, CHECKOUT_MARKER), '{"repo":');
    age(broken);
    const young = snapshotFolder("work-");
    writeFileSync(join(young, CHECKOUT_MARKER), "");
    age(join(young, CHECKOUT_MARKER));
    const named = join(checkouts, "photos");
    mkdirSync(named);
    writeFileSync(join(named, CHECKOUT_MARKER), "");
    age(named);
    const linked = snapshotFolder("work-");
    writeFileSync(join(home, "marker"), "");
    symlinkSync(join(home, "marker"), join(linked, CHECKOUT_MARKER));
    age(linked);
    await sweepCheckouts();
    expect(existsSync(empty)).toBe(false);
    expect(existsSync(broken)).toBe(false);
    expect(existsSync(join(young, CHECKOUT_MARKER))).toBe(true);
    expect(existsSync(join(named, CHECKOUT_MARKER))).toBe(true);
    expect(existsSync(join(linked, CHECKOUT_MARKER))).toBe(true);
  });

  it("removes an old folder with a valid marker, whatever its name", async () => {
    const marked = join(checkouts, "anything");
    mkdirSync(join(marked, "tree"), { recursive: true });
    writeFileSync(join(marked, CHECKOUT_MARKER), JSON.stringify({ repo: join(home, "gone"), sha: "0".repeat(40), created: old.toISOString() }));
    age(join(marked, CHECKOUT_MARKER));
    await sweepCheckouts();
    expect(existsSync(marked)).toBe(false);
  });

  it("runs git in one repository at a time", async () => {
    // A stand-in git that records when it starts and ends, and takes a moment.
    const bin = join(home, "bin");
    mkdirSync(bin);
    const log = join(home, "git.log");
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho start >> '${log}'\nsleep 0.2\necho end >> '${log}'\n`);
    chmodSync(join(bin, "git"), 0o755);
    process.env.PATH = `${bin}:${saved.path}`;
    for (let i = 0; i < 4; i++) {
      const repo = join(home, `repo-${i}`);
      mkdirSync(join(repo, ".git"), { recursive: true });
      const marked = snapshotFolder("work-");
      writeFileSync(join(marked, CHECKOUT_MARKER), JSON.stringify({ repo, sha: "0".repeat(40), created: old.toISOString() }));
      age(join(marked, CHECKOUT_MARKER));
    }
    await sweepCheckouts();
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines).toEqual(Array.from({ length: 4 }, () => ["start", "end"]).flat());
  });

  it("stops pruning once the deadline over all repositories has passed", async () => {
    const bin = join(home, "bin");
    mkdirSync(bin);
    const log = join(home, "git.log");
    writeFileSync(log, "");
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho start >> '${log}'\necho end >> '${log}'\n`);
    chmodSync(join(bin, "git"), 0o755);
    process.env.PATH = `${bin}:${saved.path}`;
    for (let i = 0; i < 4; i++) {
      const repo = join(home, `repo-${i}`);
      mkdirSync(join(repo, ".git"), { recursive: true });
      const marked = snapshotFolder("work-");
      writeFileSync(join(marked, CHECKOUT_MARKER), JSON.stringify({ repo, sha: "0".repeat(40), created: old.toISOString() }));
      age(join(marked, CHECKOUT_MARKER));
    }
    // A clock where each git run takes three seconds: the third starts past five.
    const now = () => 3_000 * readFileSync(log, "utf8").split("\n").filter((l) => l === "end").length;
    await sweepCheckouts(now);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    expect(lines).toEqual(["start", "end", "start", "end"]);
  });

  it("stops a git that ignores the stop signal when the deadline passes", async () => {
    // A stand-in git that ignores SIGTERM and would run for ten seconds.
    const bin = join(home, "bin");
    mkdirSync(bin);
    const log = join(home, "git.log");
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho start >> '${log}'\nexec /usr/bin/perl -e '$SIG{TERM} = "IGNORE"; sleep 10'\n`);
    chmodSync(join(bin, "git"), 0o755);
    process.env.PATH = `${bin}:${saved.path}`;
    const repo = join(home, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    const marked = snapshotFolder("work-");
    writeFileSync(join(marked, CHECKOUT_MARKER), JSON.stringify({ repo, sha: "0".repeat(40), created: old.toISOString() }));
    age(join(marked, CHECKOUT_MARKER));
    // A clock where the deadline is one second away when git starts.
    const ticks = [0, 4_000];
    const started = performance.now();
    await sweepCheckouts(() => ticks.shift() ?? 10_000);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(readFileSync(log, "utf8")).toBe("start\n");
  }, 15_000);
});
