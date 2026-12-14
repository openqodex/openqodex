// Skipped-release visibility in update --status and doctor, and bakedVersion
// with Windows separators (#604).
//
// Ways it could fail, written before the code:
//  1. update --status and doctor hide skipped releases, so a stuck install
//     shows "last error none" with no reason and no retry date.
//  2. A skipped release that is already installed or older still appears in
//     update --status.
//  3. update --status promises a retry when updates are off, paused, or
//     skip_version covers the skipped release, or prints a past retry date
//     once the 7-day wait has expired.
//  4. bakedVersion returns null when the launcher's bin= line uses Windows
//     backslashes (or an apostrophe-quoted path), so staleRuntimes fails to
//     protect the baked runtime.
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LAUNCHER_MARKER, bakedVersion, staleRuntimes } from "../src/launcher.js";
import { cli, env, sandbox, type Sandbox } from "./init-helpers.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const DAY = 24 * 60 * 60 * 1000;

function launch(s: Sandbox, args: string[]) {
  const e = env(s);
  for (const key of ["CI", "OPENQODEX_OFFLINE", "OPENQODEX_AUTO_UPDATE"]) delete e[key];
  return spawnSync("sh", [join(s.oqHome, "bin/openqodex"), ...args], { encoding: "utf8", env: e, cwd: s.repo, timeout: 120_000 });
}

function installed(): Sandbox {
  const s = sandbox();
  const r = cli(s, ["init", "--yes", "--hook", "none", "--no-repo", "--no-review", "--agent", "claude-code"]);
  expect(r.status, r.stderr).toBe(0);
  return s;
}

describe("skipped releases in update --status and doctor (failures 1, 2 and 3)", () => {
  it("prints newer skipped releases with retry date or next check, and omits older ones", () => {
    const s = installed();
    const now = Date.now();
    const oneDayAgo = new Date(now - DAY).toISOString();
    const eightDaysAgo = new Date(now - 8 * DAY).toISOString();
    const expectedRetryDate = new Date(Date.parse(oneDayAgo) + 7 * DAY).toISOString().slice(0, 10);

    writeFileSync(
      join(s.oqHome, "update.json"),
      `${JSON.stringify({
        latestSeen: "0.99.2",
        lastError: null,
        skipped: [
          { version: "0.0.1", reason: "it did not install: could not unpack: old", at: oneDayAgo },
          { version: "0.99.1", reason: "the provenance signature does not verify", at: oneDayAgo },
          { version: "0.99.2", reason: "it did not install: could not unpack: tar failed", at: eightDaysAgo },
        ],
      })}\n`,
    );

    const status = launch(s, ["update", "--status"]);
    const doc = launch(s, ["doctor"]);

    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).not.toContain("0.0.1");
    expect(status.stdout).toContain(`skipped      0.99.1: the provenance signature does not verify. Will try again on or after ${expectedRetryDate}.`);
    expect(status.stdout).toContain("skipped      0.99.2: it did not install: could not unpack: tar failed. Will try again at the next check.");
    expect(status.stdout).not.toContain("\u2014");

    expect(doc.status, doc.stderr).toBe(0);
    expect(doc.stdout).toContain(`  skipped      0.99.1: the provenance signature does not verify. Will try again on or after ${expectedRetryDate}.`);
    expect(doc.stdout).toContain("  skipped      0.99.2: it did not install: could not unpack: tar failed. Will try again at the next check.");
  });

  it("does not promise a retry when updates are off, updates are paused, or skip_version covers the release", () => {
    const s = installed();
    const oneDayAgo = new Date(Date.now() - DAY).toISOString();
    const expectedRetryDate = new Date(Date.parse(oneDayAgo) + 7 * DAY).toISOString().slice(0, 10);

    writeFileSync(
      join(s.oqHome, "update.json"),
      `${JSON.stringify({
        latestSeen: "0.99.3",
        lastError: null,
        skipped: [
          { version: "0.99.2", reason: "the provenance signature does not verify", at: oneDayAgo },
          { version: "0.99.3", reason: "it did not install: could not unpack: tar failed", at: oneDayAgo },
        ],
      })}\n`,
    );

    const configPath = join(s.oqHome, "config.yaml");

    writeFileSync(configPath, "update: off\n");
    const off = launch(s, ["update", "--status"]);
    expect(off.status, off.stderr).toBe(0);
    expect(off.stdout).toContain("skipped      0.99.2: the provenance signature does not verify. Will not try again while updates are off.");
    expect(off.stdout).not.toContain("Will try again");

    writeFileSync(configPath, "skip_version: not-a-version\n");
    const paused = launch(s, ["update", "--status"]);
    expect(paused.status, paused.stderr).toBe(0);
    expect(paused.stdout).toContain("skipped      0.99.2: the provenance signature does not verify. Will not try again while updates are paused.");
    expect(paused.stdout).not.toContain("Will try again");

    writeFileSync(configPath, "skip_version: 0.99.2\n");
    const covered = launch(s, ["update", "--status"]);
    expect(covered.status, covered.stderr).toBe(0);
    expect(covered.stdout).toContain("skipped      0.99.2: the provenance signature does not verify. Will not try again because skip_version covers it.");
    expect(covered.stdout).toContain(`skipped      0.99.3: it did not install: could not unpack: tar failed. Will try again on or after ${expectedRetryDate}.`);

    rmSync(configPath, { force: true });
  });
});

describe("bakedVersion with Windows and POSIX separators (failure 4)", () => {
  function writeLauncher(home: string, binLine: string): void {
    mkdirSync(join(home, "bin"), { recursive: true });
    writeFileSync(join(home, "bin", "openqodex"), `#!/bin/sh\n${LAUNCHER_MARKER}\n${binLine}\n`);
  }

  it("reads the version from backslash, forward-slash, and apostrophe-quoted bin= lines", () => {
    const winHome = tempDir("oq-baked-win-");
    writeLauncher(winHome, "bin='C:\\Users\\me\\.openqodex\\runtime\\0.29.3\\dist\\bin.js'");
    expect(bakedVersion(winHome)).toBe("0.29.3");

    const quoteHome = tempDir("oq-baked-quote-");
    writeLauncher(quoteHome, "bin='C:\\Users\\O'\\''Brien\\.openqodex\\runtime\\0.29.3\\dist\\bin.js'");
    expect(bakedVersion(quoteHome)).toBe("0.29.3");

    const posixHome = tempDir("oq-baked-posix-");
    writeLauncher(posixHome, "bin='/Users/me/.openqodex/runtime/0.29.3/dist/bin.js'");
    expect(bakedVersion(posixHome)).toBe("0.29.3");

    const badHome = tempDir("oq-baked-bad-");
    writeLauncher(badHome, "bin='C:\\Users\\me\\.openqodex\\runtime\\not-a-version\\dist\\bin.js'");
    expect(bakedVersion(badHome)).toBeNull();
  });

  it("keeps the baked runtime out of staleRuntimes when bin= uses Windows backslashes", () => {
    const home = tempDir("oq-baked-prune-");
    writeLauncher(home, "bin='C:\\Users\\me\\.openqodex\\runtime\\0.29.0\\dist\\bin.js'");
    const rt = join(home, "runtime", "0.29.0");
    mkdirSync(rt, { recursive: true });
    writeFileSync(join(rt, "package.json"), JSON.stringify({ name: "openqodex" }));
    const old = new Date(Date.now() - 10 * DAY);
    utimesSync(rt, old, old);
    expect(staleRuntimes(home)).toEqual([]);
  });
});
