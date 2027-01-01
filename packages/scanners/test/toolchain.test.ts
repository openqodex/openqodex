// The toolchain installs pinned scanners into the OpenQodex home folder.
// These tests import the built package (dist) and install through the built
// CLI, because the install runs in a separate detached process that cannot
// load TypeScript; run `pnpm build` first. actionlint comes from a release
// served by this machine (local-release.ts), so a GitHub outage fails none of
// them; the full tier also installs the real one from GitHub (case 1).
//
// Ways the toolchain could fail, written before the code:
// 1. The first install of a real tool does not leave a working binary at
//    tools/<tool>/<version>/bin/<binary>.
// 2. A second resolve downloads or rewrites anything although the tool is there.
// 3. A download whose sha256 differs from the table is unpacked or installed,
//    or leaves a version folder behind that a later run takes as installed.
// 4. Two resolvers racing on the same tool install it twice or corrupt it.
// 5. With installs off, a missing tool is installed anyway or the reason is
//    not one plain line.
// 6. When the install outlives its budget, the caller blocks, or the install
//    dies with the calling process instead of finishing on its own.
// 7. An archive member such as ../escape is written outside the destination.
// 8. A home folder that cannot be written gives a stack trace or a crash
//    instead of one plain line naming the fix.
// 9. A missing developer runtime (Ruby 3.0 or newer for brakeman, whose pinned
//    gem needs it, Ruby 2.7 or newer for rubocop, Go, Cargo for cargo-deny)
//    is not named.
// 10. openqodexHome ignores OPENQODEX_HOME.
// 11. An installed launcher fails when started the way scanners are started:
//     a small environment (PATH, HOME, TMPDIR, LANG) with the tool env on top.
// 12. An archive member that is a symlink or hardlink selects bytes the
//     checksum never covered.
// 13. The developer's environment (npm_config_*, UV_*, TAR_OPTIONS,
//     GEM_SPEC_CACHE) redirects where an installer reads or writes.
// 14. Two processes both take a stale lock, or a live holder loses its lock.
// 15. The install process started is not a program that installs anything
//     (install-worker-start.test.ts covers which program it is).
// 16. A child that ignores SIGTERM hangs a probe or an install for ever.
// 17. A download that trickles data never ends, or one that never stops
//     growing fills the disk.
// 18. Every resolve starts another install process while one is running.
// 19. A relative OPENQODEX_HOME gives a relative tool path.
// 20. A taker acting on an old view of a dead holder replaces a live lock.
// 21. A worker that lost the lock, or finds the version already installed,
//     publishes over it or deletes a folder it did not create.
// 22. The install process puts a relative home somewhere the caller never looks.
// 23. The caller waits past its budget on a poll interval.
// 24. A registry install (uv, gem) installs a package its lock does not
//     name, or another version of one it does.
// 25. A lock whose pins moved, with the tool's own version unchanged,
//     reuses the tree installed from the old lock.
// 26. A gem lock line in any other shape (a path in the name, no sha256)
//     is installed.
// 27. A gem tool whose launcher names a Ruby that is gone (Ruby upgraded or
//     moved) still counts as installed, so every review fails to start it
//     and nothing installs it again (issue 327).
// 28. A launcher that names no fixed Ruby (`#!/usr/bin/env ruby`), a binary,
//     or a launcher that cannot be read counts as stale and is installed
//     again on every run.
// 29. With installs off, a gem tool whose Ruby is gone fails to start
//     instead of giving the plain not-installed reason.
// 30. After a newer version of a scanner installs, old versions under
//     tools/<scanner>/ that no kept runtime pins stay on disk (both
//     github-release folders and uv/gem version symlinks with their .build-*
//     directories) (issue 512).
// 31. A version still pinned by an older kept runtime under runtime/<x.y.z>/
//     (or the current runtime, including uv/gem lock-hash folders) is
//     deleted when a newer version installs (issue 512).
// 32. Non-version entries (.lock, .lock-*, .error, install.log, .staging-*,
//     in-flight .build-*, folders without .installed, foreign symlinks) or
//     another scanner's folder are deleted during pruning (issue 512).
// 33. When a kept runtime under runtime/ cannot be read safely (missing or
//     corrupt package.json or toolchain.json, missing locks/ for a registry
//     tool, unknown install method, or symlinked runtime/), pruning deletes
//     versions blindly instead of leaving them in place (issue 512).
// 34. A symlinked tools/ or tools/<scanner>/ folder lets pruning delete
//     outside the home, or a cleanup failure breaks publishVersion (issue 512).
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { run } from "../src/toolchain/fetch.js";
import { isInstalled, publishVersion, readGemLock, readLock, takeOverStaleLock } from "../src/toolchain/install.js";
import { currentPlatform, lockedFolder, versionDir, type Recipe } from "../src/toolchain/table.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";
import { localRelease, type LocalRelease } from "./local-release.js";

afterAll(removeTempDirs);

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist", "index.js");
// The program each install runs as: the toolchain finds the built CLI beside
// this package, as the published package finds its own bin.
const bin = join(here, "..", "..", "cli", "dist", "bin.js");
const execFileAsync = promisify(execFile);
// The separate caller, beside the copy of the package it imports.
const caller = (): string => {
  const script = join(release.scanners, "test", "resolve-caller.mjs");
  cpSync(join(here, "resolve-caller.mjs"), script);
  return script;
};
const table = JSON.parse(readFileSync(join(here, "..", "toolchain.json"), "utf8"));
const actionlintVersion: string = table.tools.actionlint.version;

type Toolchain = typeof import("../src/toolchain/index.js");
let tc: Toolchain;
// The built package with actionlint's release served from this machine.
let release: LocalRelease;
let local: Toolchain;

beforeAll(async () => {
  if (!existsSync(dist) || !existsSync(bin)) throw new Error("run pnpm build before these tests");
  tc = (await import(dist)) as Toolchain;
  release = await localRelease();
  local = (await import(release.dist)) as Toolchain;
});
afterAll(() => release?.close());

const savedHome = process.env.OPENQODEX_HOME;
afterEach(() => {
  if (savedHome === undefined) delete process.env.OPENQODEX_HOME;
  else process.env.OPENQODEX_HOME = savedHome;
});

function freshHome(): string {
  const home = tempDir("oq-toolchain-");
  process.env.OPENQODEX_HOME = home;
  return home;
}

function actionlintBin(home: string): string {
  return join(home, "tools", "actionlint", actionlintVersion, "bin", "actionlint");
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return check();
}

describe("toolchain", () => {
  // From the local release on every run; from GitHub on the full tier, which
  // OPENQODEX_GROWTH_TESTS marks, so a pinned address that is gone still shows.
  for (const from of ["this machine", "GitHub"] as const)
    it.skipIf(from === "GitHub" && process.env.OPENQODEX_GROWTH_TESTS !== "1")(`installs actionlint from ${from} end to end, then resolves it again without downloading`, async () => {
      const { createToolResolver } = from === "GitHub" ? tc : local;
      const home = freshHome();
      const asked = release.requests();
      const lines: string[] = [];
      const resolve = createToolResolver({ allowInstall: true, installBudgetMs: null, onProgress: (l) => lines.push(l) });
      const first = await resolve("actionlint");
      expect(first).toMatchObject({ ok: true });
      if (!first.ok) return;
      expect(first.tool.path).toBe(actionlintBin(home));
      expect(first.tool.version).toBe(actionlintVersion);
      expect(execFileSync(first.tool.path, ["--version"], { encoding: "utf8" })).toContain(actionlintVersion);
      expect(lines).toEqual([`installing actionlint ${actionlintVersion} (first run only)`]);

      const marker = join(home, "tools", "actionlint", actionlintVersion, ".installed");
      const before = statSync(marker).mtimeMs;
      const again: string[] = [];
      const second = await createToolResolver({ allowInstall: true, installBudgetMs: null, onProgress: (l) => again.push(l) })("actionlint");
      expect(second).toEqual(first);
      expect(again).toEqual([]);
      expect(statSync(marker).mtimeMs).toBe(before);
      expect(release.requests() - asked).toBe(from === "GitHub" ? 0 : 1);
      expect(readdirSync(join(home, "tools", "actionlint")).filter((n) => n.startsWith(".staging"))).toEqual([]);
    }, 60_000);

  it("refuses a download whose checksum differs and leaves no version folder", async () => {
    const home = freshHome();
    const bad = structuredClone(release.table) as typeof table;
    for (const asset of Object.values(bad.tools.actionlint.assets) as { sha256: string }[]) asset.sha256 = "0".repeat(64);
    await expect(tc.installTool("actionlint", { table: bad })).rejects.toMatchObject({ message: "checksum mismatch" });
    expect(existsSync(join(home, "tools", "actionlint", actionlintVersion))).toBe(false);
    expect(readdirSync(join(home, "tools", "actionlint")).filter((n) => !n.startsWith(".lock"))).toEqual([]);
  }, 60_000);

  it("installs once when two resolvers race", async () => {
    const home = freshHome();
    const asked = release.requests();
    const opts = { allowInstall: true, installBudgetMs: null };
    const [a, b] = await Promise.all([local.createToolResolver(opts)("actionlint"), local.createToolResolver(opts)("actionlint")]);
    expect(a).toMatchObject({ ok: true });
    expect(b).toEqual(a);
    const log = readFileSync(join(home, "tools", "actionlint", "install.log"), "utf8").trim().split("\n");
    expect(log).toHaveLength(1);
    expect(release.requests() - asked).toBe(1);
  }, 60_000);

  it("returns installing past the budget and finishes after the caller exits", async () => {
    const home = freshHome();
    // A separate caller process: resolves with a 1 ms budget, prints the result,
    // exits. The install runs on in the built CLI, and its download is answered
    // only once the caller is gone.
    const started = Date.now();
    const exited = execFileAsync(process.execPath, [caller(), "resolve", "actionlint", "1"], {
      encoding: "utf8",
      env: { ...process.env, OPENQODEX_HOME: home },
      timeout: 15_000,
    });
    release.answerAfter(exited);
    const { stdout: out } = await exited;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(JSON.parse(out)).toEqual({
      ok: false,
      status: "installing",
      reason: "first run only, still installing; it will be included next run",
    });
    expect(await waitFor(() => existsSync(join(home, "tools", "actionlint", actionlintVersion, ".installed")), 60_000)).toBe(true);
    expect(execFileSync(actionlintBin(home), ["--version"], { encoding: "utf8" })).toContain(actionlintVersion);
  }, 90_000);

  it("gives a plain reason when the home folder cannot be written", async () => {
    const parent = tempDir("oq-readonly-");
    chmodSync(parent, 0o555);
    const home = join(parent, "home");
    process.env.OPENQODEX_HOME = home;
    const r = await tc.createToolResolver({ allowInstall: true, installBudgetMs: null })("actionlint");
    chmodSync(parent, 0o755);
    expect(r).toEqual({
      ok: false,
      status: "not_installed",
      reason: `cannot write ${home} here: run \`npx openqodex doctor --install\` in this repository from your own terminal`,
    });
  });

  it("installs bandit from its lock, exactly the packages it names, and runs it from the small scanner environment (11, 13, 24)", async () => {
    const home = freshHome();
    // An index setting in the developer's environment must not reach the installer.
    process.env.UV_INDEX_URL = "http://127.0.0.1:9/simple";
    const r = await tc.createToolResolver({ allowInstall: true, installBudgetMs: null })("bandit").finally(() => {
      delete process.env.UV_INDEX_URL;
    });
    expect(r).toMatchObject({ ok: true });
    if (!r.ok) return;
    const env = { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "", TMPDIR: tmpdir(), LANG: "en_US.UTF-8", ...r.tool.env };
    expect(execFileSync(r.tool.path, ["--version"], { encoding: "utf8", env })).toContain(table.tools.bandit.version);
    const platform = `${process.platform}-${process.arch}`;
    const norm = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-");
    const pins = readFileSync(join(here, "..", "locks", `bandit-${platform}.txt`), "utf8")
      .split("\n")
      .filter((l) => /^[A-Za-z0-9]/.test(l))
      .map((l) => {
        const [name, version] = l.split(" ")[0]!.split("==");
        return `${norm(name!)}==${version}`;
      })
      .sort();
    const site = join(home, "tools", "bandit");
    const folder = readdirSync(site).find((f) => f.startsWith(`${table.tools.bandit.version}-`))!;
    const lib = join(site, folder, "lib");
    const packages = readdirSync(join(lib, readdirSync(lib)[0]!, "site-packages"))
      .filter((f) => f.endsWith(".dist-info"))
      .map((f) => {
        const [name, version] = f.slice(0, -".dist-info".length).split("-");
        return `${norm(name!)}==${version}`;
      })
      .sort();
    expect(packages.map((p) => p.split("==")[0])).toEqual(pins.map((p) => p.split("==")[0]));
    expect(packages).toEqual(pins);
  }, 300_000);

  it("names a registry install's folder for its lock, so moved pins install afresh (25)", () => {
    expect(lockedFolder("1.9.4", "bandit==1.9.4 --hash=sha256:aa\n")).toMatch(/^1\.9\.4-[0-9a-f]{12}$/);
    expect(lockedFolder("1.9.4", "bandit==1.9.4 --hash=sha256:aa\n")).not.toBe(lockedFolder("1.9.4", "bandit==1.9.4 --hash=sha256:bb\n"));
  });

  it("refuses a gem lock line in any other shape (26)", () => {
    const dir = tempDir("oq-gemlock-");
    const good = `# note\nbrakeman 6.2.1 sha256:${"a".repeat(64)}\n`;
    writeFileSync(join(dir, "good.txt"), good);
    expect(readGemLock(join(dir, "good.txt"))).toEqual([{ name: "brakeman", version: "6.2.1", sha256: "a".repeat(64) }]);
    for (const bad of [`../x 1.0 sha256:${"a".repeat(64)}`, "brakeman 6.2.1", `brakeman 6.2.1 md5:${"a".repeat(32)}`]) {
      writeFileSync(join(dir, "bad.txt"), `${bad}\n`);
      expect(() => readGemLock(join(dir, "bad.txt")), bad).toThrow(/cannot read the lock line/);
    }
  });

  it("takes over a lock whose holder is dead", async () => {
    const home = freshHome();
    const dead = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    mkdirSync(join(home, "tools", "actionlint"), { recursive: true });
    writeFileSync(join(home, "tools", "actionlint", ".lock"), `${dead} deadtoken\n`);
    const r = await local.createToolResolver({ allowInstall: true, installBudgetMs: 60_000 })("actionlint");
    expect(r).toMatchObject({ ok: true });
  }, 90_000);

  it("waits on a live lock without starting another install", async () => {
    const home = freshHome();
    const lock = join(home, "tools", "actionlint", ".lock");
    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, `${process.pid} livetoken\n`);
    const r = await local.createToolResolver({ allowInstall: true, installBudgetMs: 1500 })("actionlint");
    expect(r).toMatchObject({ status: "installing" });
    // The holder (this test) lets go without installing. A second install
    // process, had one been started, would now install.
    rmSync(lock);
    await new Promise((done) => setTimeout(done, 6000));
    expect(existsSync(join(home, "tools", "actionlint", actionlintVersion))).toBe(false);
  }, 30_000);

  it("a takeover acting on an old view of a dead holder leaves the new holder's lock in place", () => {
    const home = freshHome();
    const dir = join(home, "tools", "actionlint");
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, ".lock");
    const dead = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    writeFileSync(lock, `${dead} oldtoken\n`);
    const observed = readLock(lock);
    // A and B both saw the dead holder; A takes over first.
    writeFileSync(join(dir, "a"), `${process.pid} tokenA\n`);
    expect(takeOverStaleLock(lock, observed, join(dir, "a"), "tokenA")).toBe(true);
    writeFileSync(join(dir, "b"), `${process.pid} tokenB\n`);
    expect(takeOverStaleLock(lock, observed, join(dir, "b"), "tokenB")).toBe(false);
    expect(readLock(lock)?.token).toBe("tokenA");
  });

  it("a worker that lost the lock publishes nothing and deletes only its own folder", () => {
    const home = freshHome();
    const dir = join(home, "tools", "actionlint");
    const other = join(dir, ".staging-other");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(dir, ".lock"), `${process.pid} someoneelse\n`);
    const built = builtVersion(join(dir, ".staging-mine", "version"), "mine");
    expect(publishVersion(join(home, "tools"), "actionlint", table.tools.actionlint, built, "mytoken", "move")).toBe("lost_lock");
    expect(existsSync(join(dir, actionlintVersion))).toBe(false);
    expect(existsSync(built)).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

  it("publishing over a version another worker already installed keeps theirs", () => {
    const home = freshHome();
    const dir = join(home, "tools", "actionlint");
    builtVersion(join(dir, actionlintVersion), "theirs");
    writeFileSync(join(dir, ".lock"), `${process.pid} mytoken\n`);
    const built = builtVersion(join(dir, ".staging-mine", "version"), "mine");
    expect(publishVersion(join(home, "tools"), "actionlint", table.tools.actionlint, built, "mytoken", "move")).toBe("already_installed");
    expect(readFileSync(actionlintBin(home), "utf8")).toBe("theirs");
    expect(existsSync(built)).toBe(false);
  });

  it("a relative OPENQODEX_HOME installs where the caller looks", async () => {
    const cwd = realpathSync(tempDir("oq-relinstall-"));
    const { stdout: out } = await execFileAsync(process.execPath, [caller(), "resolve", "actionlint", "null"], {
      encoding: "utf8",
      cwd,
      env: { ...process.env, OPENQODEX_HOME: "rel-home" },
      timeout: 60_000,
    });
    const r = JSON.parse(out);
    expect(r.ok).toBe(true);
    expect(r.tool.path).toBe(join(cwd, "rel-home", "tools", "actionlint", actionlintVersion, "bin", "actionlint"));
    expect(existsSync(r.tool.path)).toBe(true);
  }, 90_000);

  it("a 50 ms budget against a live lock returns at its deadline, not after a full poll interval", async () => {
    const home = freshHome();
    mkdirSync(join(home, "tools", "actionlint"), { recursive: true });
    writeFileSync(join(home, "tools", "actionlint", ".lock"), `${process.pid} livetoken\n`);
    const started = Date.now();
    const r = await tc.createToolResolver({ allowInstall: true, installBudgetMs: 50 })("actionlint");
    expect(r).toMatchObject({ status: "installing" });
    expect(Date.now() - started).toBeLessThan(200);
  });

  it("names the missing runtime instead of installing", async () => {
    freshHome();
    // An empty PATH has neither Ruby nor Go; the caller is a separate process
    // so this process keeps its own PATH.
    const caller = `
      const tc = await import(${JSON.stringify(dist)});
      const resolve = tc.createToolResolver({ allowInstall: true, installBudgetMs: null });
      process.stdout.write(JSON.stringify([await resolve("brakeman"), await resolve("rubocop"), await resolve("golangci"), await resolve("cargo-deny")]));
    `;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", caller], {
      encoding: "utf8",
      env: { ...process.env, PATH: "/nonexistent" },
    });
    expect(JSON.parse(out)).toEqual([
      { ok: false, status: "not_installed", reason: "needs Ruby 3.0 or newer" },
      { ok: false, status: "not_installed", reason: "needs Ruby 2.7 or newer" },
      { ok: false, status: "not_installed", reason: "needs Go" },
      { ok: false, status: "not_installed", reason: "needs Cargo (Rust)" },
    ]);
  });
});

// A Ruby the gem tools can be installed with: brakeman's pinned gem needs 3.0.
const haveRuby = spawnSync("ruby", ["-e", "exit(Gem::Version.new(RUBY_VERSION) >= Gem::Version.new('3.0') ? 0 : 1)"], { timeout: 15_000 }).status === 0;

describe("a gem tool whose launcher names a Ruby that is gone (issue 327)", () => {
  const brakeman = table.tools.brakeman;

  it("counts as not installed when its launcher's Ruby is gone (27)", () => {
    const root = join(tempDir("oq-launcher-"), "tools");
    gemInstall(root, "brakeman", brakeman, "#!/nonexistent/ruby\n");
    expect(isInstalled(root, "brakeman", brakeman)).toBe(false);
  });

  it("counts as installed when the launcher's Ruby is there, is found through env, is a binary or cannot be read (28)", () => {
    const cases: [string, string | Buffer][] = [
      ["a Ruby that is there", `#!${process.execPath}\n`],
      ["a Ruby with an argument", `#!${process.execPath} -w\n`],
      ["env", "#!/usr/bin/env ruby\n"],
      ["a binary", Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x0c, 0x00, 0x00, 0x01])],
    ];
    for (const [name, launcher] of cases) {
      const root = join(tempDir("oq-launcher-"), "tools");
      gemInstall(root, "brakeman", brakeman, launcher);
      expect(isInstalled(root, "brakeman", brakeman), name).toBe(true);
    }
    const root = join(tempDir("oq-launcher-"), "tools");
    const bin = gemInstall(root, "brakeman", brakeman, "#!/nonexistent/ruby\n");
    chmodSync(bin, 0o000);
    expect(isInstalled(root, "brakeman", brakeman), "unreadable").toBe(true);
    chmodSync(bin, 0o755);
  });

  it.skipIf(!haveRuby)("with installs off, gives the plain not-installed reason (29)", async () => {
    const home = freshHome();
    gemInstall(join(home, "tools"), "brakeman", brakeman, "#!/nonexistent/ruby\n");
    const r = await tc.createToolResolver({ allowInstall: false })("brakeman");
    expect(r).toEqual({ ok: false, status: "not_installed", reason: "not installed (installs are off)" });
  }, 60_000);

  it.skipIf(!haveRuby)("with installs on, installs it again with the Ruby found now, and it runs (27)", async () => {
    const home = freshHome();
    const old = gemInstall(join(home, "tools"), "brakeman", brakeman, "#!/nonexistent/ruby\n");
    const r = await tc.createToolResolver({ allowInstall: true, installBudgetMs: null })("brakeman");
    expect(r).toMatchObject({ ok: true });
    if (!r.ok) return;
    // The new install replaced the link; the folder it named is not deleted.
    expect(realpathSync(r.tool.path)).not.toBe(realpathSync(old));
    expect(existsSync(old)).toBe(true);
    const interpreter = /^#!(\S+)/.exec(readFileSync(r.tool.path, "utf8"))?.[1] ?? "";
    expect(existsSync(interpreter), interpreter).toBe(true);
    const env = { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "", TMPDIR: tmpdir(), LANG: "en_US.UTF-8", ...r.tool.env };
    expect(execFileSync(r.tool.path, ["--version"], { encoding: "utf8", env })).toContain(brakeman.version);
  }, 300_000);
});

describe("downloadVerified and extractArchive", () => {
  it("refuses an archive member that escapes the destination", async () => {
    const dir = tempDir("oq-tar-");
    const archive = join(dir, "evil.tar.gz");
    writeFileSync(archive, gzipSync(tarOf([["ok.txt", "fine\n"], ["../escape.txt", "outside\n"]])));
    const dest = join(dir, "out");
    mkdirSync(dest);
    await expect(tc.extractArchive(archive, "tar.gz", dest)).rejects.toThrow(/escapes/);
    expect(existsSync(join(dir, "escape.txt"))).toBe(false);
    expect(readdirSync(dest)).toEqual([]);
  });

  it("refuses symlink and hardlink members", async () => {
    const dir = tempDir("oq-tar-");
    const payload = join(dir, "payload");
    writeFileSync(payload, "#!/bin/sh\necho payload\n", { mode: 0o755 });
    for (const [type, link] of [["2", payload], ["1", payload]] as const) {
      const archive = join(dir, `link${type}.tar.gz`);
      writeFileSync(archive, gzipSync(tarOf([["gitleaks", "", type, link]])));
      const dest = mkdtempSync(join(dir, "out-"));
      await expect(tc.extractArchive(archive, "tar.gz", dest)).rejects.toThrow(/link/);
      expect(readdirSync(dest)).toEqual([]);
    }
  });

  // Served from this machine, as the cases below are: a real release asset
  // from GitHub failed this test on a connect timeout (issue 215).
  it("returns the sha256 of what it downloaded and refuses a wrong one", async () => {
    const bytes = randomBytes(64 * 1024);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const server = createServer((_req, res) => {
      res.writeHead(200);
      res.end(bytes);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/asset.tar.gz`;
    const dir = tempDir("oq-dl-");
    try {
      const got = await tc.downloadVerified(url, null, join(dir, "a"));
      expect(got.sha256).toBe(sha256);
      expect(readFileSync(join(dir, "a")).equals(bytes)).toBe(true);
      await expect(tc.downloadVerified(url, "f".repeat(64), join(dir, "b"))).rejects.toThrow("checksum mismatch");
      expect(existsSync(join(dir, "b"))).toBe(false);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 60_000);

  it("stops a download that trickles past its deadline or grows past its cap", async () => {
    const server = createServer((req, res) => {
      res.writeHead(200);
      if (req.url === "/big") {
        res.end(Buffer.alloc(4096));
        return;
      }
      const timer = setInterval(() => res.write("x"), 100);
      res.on("close", () => clearInterval(timer));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const dir = tempDir("oq-dl-");
    try {
      const started = Date.now();
      await expect(tc.downloadVerified(`${base}/slow`, null, join(dir, "a"), { deadlineMs: 1000 })).rejects.toThrow(/download failed/);
      expect(Date.now() - started).toBeLessThan(5000);
      await expect(tc.downloadVerified(`${base}/big`, null, join(dir, "b"), { maxBytes: 1000 })).rejects.toThrow(/download failed/);
      expect(existsSync(join(dir, "b"))).toBe(false);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 20_000);

  it("hard-kills a child that ignores SIGTERM at its deadline", async () => {
    const started = Date.now();
    const out = await run(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { timeoutMs: 500 });
    expect(out.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 20_000);
});

describe("pruning old scanner versions after publish (issue 512)", () => {
  const actionlint = table.tools.actionlint as Recipe;
  const bandit = table.tools.bandit as Recipe;

  function writeKeptRuntime(
    home: string,
    runtimeVersion: string,
    opts: {
      pkgName?: string | null;
      toolchain?: unknown | null;
      rawToolchain?: string;
      locks?: Record<string, string> | null;
    } = {},
  ): string {
    const rt = join(home, "runtime", runtimeVersion);
    mkdirSync(rt, { recursive: true });
    if (opts.pkgName !== null) {
      writeFileSync(join(rt, "package.json"), JSON.stringify({ name: opts.pkgName ?? "openqodex", version: runtimeVersion }));
    }
    if (opts.rawToolchain !== undefined) {
      writeFileSync(join(rt, "toolchain.json"), opts.rawToolchain);
    } else if (opts.toolchain !== null) {
      writeFileSync(join(rt, "toolchain.json"), JSON.stringify(opts.toolchain ?? { schema: 1, tools: {} }));
    }
    if (opts.locks !== undefined && opts.locks !== null) {
      const locksDir = join(rt, "locks");
      mkdirSync(locksDir, { recursive: true });
      for (const [name, body] of Object.entries(opts.locks)) {
        writeFileSync(join(locksDir, name), body);
      }
    }
    return rt;
  }

  function releaseRecipe(version: string) {
    return { method: "github-release", version, binary: "actionlint" };
  }

  function linkedInstall(dir: string, folderName: string, buildName: string, binary: string): { link: string; target: string } {
    const target = join(dir, buildName);
    mkdirSync(join(target, "bin"), { recursive: true });
    writeFileSync(join(target, "bin", binary), "stub\n", { mode: 0o755 });
    writeFileSync(join(target, ".installed"), "{}\n");
    const link = join(dir, folderName);
    symlinkSync(buildName, link);
    return { link, target };
  }

  it("removes unpinned old versions and keeps versions pinned by kept runtimes end to end (30, 31)", async () => {
    const home = freshHome();
    const dir = join(home, "tools", "actionlint");
    builtVersion(join(dir, "1.4.0"), "unpinned");
    builtVersion(join(dir, "1.5.0"), "baked");
    builtVersion(join(dir, "1.6.0"), "previous");
    writeKeptRuntime(home, "0.28.0", { toolchain: { schema: 1, tools: { actionlint: releaseRecipe("1.5.0") } } });
    writeKeptRuntime(home, "0.29.0", { toolchain: { schema: 1, tools: { actionlint: releaseRecipe("1.6.0") } } });
    writeKeptRuntime(home, "0.30.0", { toolchain: { schema: 1, tools: { actionlint: releaseRecipe(actionlintVersion) } } });

    const r = await local.createToolResolver({ allowInstall: true, installBudgetMs: null })("actionlint");
    expect(r).toMatchObject({ ok: true });
    expect(existsSync(join(dir, "1.4.0"))).toBe(false);
    expect(existsSync(join(dir, "1.5.0"))).toBe(true);
    expect(existsSync(join(dir, "1.6.0"))).toBe(true);
    expect(existsSync(join(dir, actionlintVersion))).toBe(true);
  }, 60_000);

  it("removes old unpinned versions when no runtime folder exists (30)", () => {
    const home = freshHome();
    const dir = join(home, "tools", "actionlint");
    builtVersion(join(dir, "1.5.0"), "old");
    builtVersion(join(dir, "1.6.0"), "older");
    writeFileSync(join(dir, ".lock"), `${process.pid} mytoken\n`);
    const built = builtVersion(join(dir, ".staging-new", "version"), "new");

    expect(publishVersion(join(home, "tools"), "actionlint", actionlint, built, "mytoken", "move")).toBe("published");
    expect(existsSync(join(dir, "1.5.0"))).toBe(false);
    expect(existsSync(join(dir, "1.6.0"))).toBe(false);
    expect(existsSync(join(dir, actionlintVersion))).toBe(true);
  });

  it("prunes unpinned uv/gem symlinks and their .build-* directories while keeping pinned lock-hash installs (30, 31)", () => {
    const home = freshHome();
    const root = join(home, "tools");
    const dir = join(root, "bandit");
    mkdirSync(dir, { recursive: true });
    const platform = currentPlatform();
    expect(platform).not.toBeNull();

    const prevLock = "bandit==1.9.4 --hash=sha256:aa\n";
    const prevFolder = lockedFolder("1.9.4", prevLock);
    const oldFolder = lockedFolder("1.8.0", "bandit==1.8.0 --hash=sha256:00\n");
    const sharedOldLink = join(dir, lockedFolder("1.7.0", "bandit==1.7.0 --hash=sha256:11\n"));

    const oldInstall = linkedInstall(dir, oldFolder, ".build-1.8.0-old", "bandit");
    const prevInstall = linkedInstall(dir, prevFolder, ".build-1.9.4-prev", "bandit");
    // An unpinned symlink sharing the same .build-* target as a kept symlink must not delete the shared target.
    symlinkSync(".build-1.9.4-prev", sharedOldLink);

    writeKeptRuntime(home, "0.29.0", {
      toolchain: { schema: 1, tools: { bandit: { method: "uv", version: "1.9.4", binary: "bandit" } } },
      locks: { [`bandit-${platform}.txt`]: prevLock },
    });

    writeFileSync(join(dir, ".lock"), `${process.pid} mytoken\n`);
    const built = join(dir, ".build-1.9.4-new");
    mkdirSync(join(built, "bin"), { recursive: true });
    writeFileSync(join(built, "bin", "bandit"), "new\n", { mode: 0o755 });
    writeFileSync(join(built, ".installed"), "{}\n");

    expect(publishVersion(root, "bandit", bandit, built, "mytoken", "link")).toBe("published");
    expect(lstatSync(oldInstall.link, { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(oldInstall.target)).toBe(false);
    expect(lstatSync(sharedOldLink, { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(prevInstall.link, { throwIfNoEntry: false })?.isSymbolicLink()).toBe(true);
    expect(existsSync(prevInstall.target)).toBe(true);
    expect(existsSync(versionDir(root, "bandit", bandit))).toBe(true);
    expect(existsSync(built)).toBe(true);
  });

  it("never deletes non-version entries, in-flight builds, foreign links or other scanners (32)", () => {
    const home = freshHome();
    const root = join(home, "tools");
    const dir = join(root, "actionlint");
    const otherScanner = join(root, "gitleaks", "8.0.0");
    const outside = tempDir("oq-outside-link-");
    writeFileSync(join(outside, "keep.txt"), "safe\n");

    builtVersion(join(dir, "1.5.0"), "old");
    builtVersion(otherScanner, "other");
    writeFileSync(join(dir, ".lock"), `${process.pid} mytoken\n`);
    writeFileSync(join(dir, ".lock-deadbeef"), "1234 deadbeef\n");
    writeFileSync(join(dir, ".error"), "{\"status\":\"failed\",\"reason\":\"old\"}\n");
    writeFileSync(join(dir, "install.log"), "installed\n");
    mkdirSync(join(dir, ".staging-inflight"), { recursive: true });
    mkdirSync(join(dir, ".build-1.7.7-inflight"), { recursive: true });
    mkdirSync(join(dir, "9.9.9"), { recursive: true }); // no .installed marker
    mkdirSync(join(dir, "notes"), { recursive: true });
    symlinkSync(outside, join(dir, "1.2.3"));

    const built = builtVersion(join(dir, ".staging-mine", "version"), "new");
    expect(publishVersion(root, "actionlint", actionlint, built, "mytoken", "move")).toBe("published");

    expect(existsSync(join(dir, "1.5.0"))).toBe(false);
    expect(existsSync(join(dir, actionlintVersion))).toBe(true);
    expect(existsSync(join(dir, ".lock"))).toBe(true);
    expect(existsSync(join(dir, ".lock-deadbeef"))).toBe(true);
    expect(existsSync(join(dir, ".error"))).toBe(true);
    expect(existsSync(join(dir, "install.log"))).toBe(true);
    expect(existsSync(join(dir, ".staging-inflight"))).toBe(true);
    expect(existsSync(join(dir, ".build-1.7.7-inflight"))).toBe(true);
    expect(existsSync(join(dir, "9.9.9"))).toBe(true);
    expect(existsSync(join(dir, "notes"))).toBe(true);
    expect(lstatSync(join(dir, "1.2.3")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
    expect(existsSync(otherScanner)).toBe(true);
  });

  it("does not delete versions blindly when a kept runtime cannot be read safely (33)", () => {
    const cases: [string, (home: string) => void, Recipe, string][] = [
      ["missing toolchain.json", (home) => writeKeptRuntime(home, "0.29.0", { toolchain: null }), actionlint, "actionlint"],
      ["corrupt toolchain.json", (home) => writeKeptRuntime(home, "0.29.0", { rawToolchain: "{not json" }), actionlint, "actionlint"],
      ["missing package.json", (home) => writeKeptRuntime(home, "0.29.0", { pkgName: null }), actionlint, "actionlint"],
      [
        "unknown install method",
        (home) => writeKeptRuntime(home, "0.29.0", { toolchain: { schema: 1, tools: { actionlint: { method: "future-method", version: "1.6.0", binary: "actionlint" } } } }),
        actionlint,
        "actionlint",
      ],
      [
        "missing locks/ for a registry tool",
        (home) => writeKeptRuntime(home, "0.29.0", { toolchain: { schema: 1, tools: { bandit: { method: "uv", version: "1.9.4", binary: "bandit" } } }, locks: null }),
        bandit,
        "bandit",
      ],
      [
        "symlinked runtime/ folder",
        (home) => {
          const target = tempDir("oq-rt-target-");
          symlinkSync(target, join(home, "runtime"));
        },
        actionlint,
        "actionlint",
      ],
    ];

    for (const [label, setup, recipe, tool] of cases) {
      const home = freshHome();
      const root = join(home, "tools");
      const dir = join(root, tool);
      mkdirSync(dir, { recursive: true });
      setup(home);
      const oldPath =
        recipe.method === "github-release"
          ? builtVersion(join(dir, "1.5.0"), "old")
          : linkedInstall(dir, lockedFolder("1.8.0", "old\n"), ".build-1.8.0-old", recipe.binary).link;
      writeFileSync(join(dir, ".lock"), `${process.pid} mytoken\n`);
      const built = join(dir, recipe.method === "github-release" ? ".staging-new" : ".build-new");
      mkdirSync(join(built, "bin"), { recursive: true });
      writeFileSync(join(built, "bin", recipe.binary), "new\n", { mode: 0o755 });
      writeFileSync(join(built, ".installed"), "{}\n");

      expect(publishVersion(root, tool, recipe, built, "mytoken", recipe.method === "github-release" ? "move" : "link"), label).toBe("published");
      expect(lstatSync(oldPath, { throwIfNoEntry: false }), label).toBeDefined();
    }
  });

  it("ignores non-openqodex folders, in-flight runtime unpacks and runtimes without this tool (33)", () => {
    const home = freshHome();
    const root = join(home, "tools");
    const dir = join(root, "actionlint");
    builtVersion(join(dir, "1.5.0"), "old");
    writeKeptRuntime(home, "0.28.0", { pkgName: "other-package", toolchain: null });
    writeKeptRuntime(home, "0.29.0", { toolchain: { schema: 1, tools: { gitleaks: { method: "github-release", version: "8.21.2", binary: "gitleaks" } } } });
    mkdirSync(join(home, "runtime", "0.31.0.tmp-99999"), { recursive: true });

    writeFileSync(join(dir, ".lock"), `${process.pid} mytoken\n`);
    const built = builtVersion(join(dir, ".staging-new", "version"), "new");
    expect(publishVersion(root, "actionlint", actionlint, built, "mytoken", "move")).toBe("published");
    expect(existsSync(join(dir, "1.5.0"))).toBe(false);
    expect(existsSync(join(dir, actionlintVersion))).toBe(true);
  });

  it("never deletes through a symlinked tools/<scanner> folder and never fails publishVersion on cleanup refusal (34)", () => {
    const home = freshHome();
    const outside = tempDir("oq-symlink-tool-");
    builtVersion(join(outside, "1.5.0"), "outside-old");
    mkdirSync(join(home, "tools"), { recursive: true });
    symlinkSync(outside, join(home, "tools", "actionlint"));

    const dir = join(home, "tools", "actionlint");
    writeFileSync(join(dir, ".lock"), `${process.pid} mytoken\n`);
    const built = builtVersion(join(dir, ".staging-new", "version"), "new");
    expect(publishVersion(join(home, "tools"), "actionlint", actionlint, built, "mytoken", "move")).toBe("published");
    expect(existsSync(join(outside, actionlintVersion))).toBe(true);
    expect(existsSync(join(outside, "1.5.0"))).toBe(true);
  });
});

// A finished version folder as a worker leaves it before publishing.
function builtVersion(dir: string, content: string): string {
  mkdirSync(join(dir, "bin"), { recursive: true });
  writeFileSync(join(dir, "bin", "actionlint"), content);
  writeFileSync(join(dir, ".installed"), "{}\n");
  return dir;
}

// A finished gem install in the layout a gem install leaves: the version
// folder is a link to the worker's own folder, which holds the marker and
// the launcher. Returns the launcher's path.
function gemInstall(root: string, tool: string, recipe: Recipe, launcher: string | Buffer): string {
  const final = versionDir(root, tool, recipe);
  const built = join(dirname(final), ".build-old");
  mkdirSync(join(built, "bin"), { recursive: true });
  writeFileSync(join(built, "bin", recipe.binary), launcher, { mode: 0o755 });
  writeFileSync(join(built, ".installed"), "{}\n");
  symlinkSync(".build-old", final);
  return join(built, "bin", recipe.binary);
}

// A minimal ustar archive, written by hand so a member can carry ../ in its
// name or be a link (type "2" symlink, "1" hardlink) to any path.
function tarOf(files: (readonly [string, string] | readonly [string, string, string, string])[]): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, text, type = "0", link = ""] of files) {
    const body = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, "utf8");
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(body.length.toString(8).padStart(11, "0") + "\0", 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write(type, 156);
    header.write(link, 157, 100, "utf8");
    header.write("ustar\0", 257);
    header.write("00", 263);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
