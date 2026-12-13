// Skipped-release visibility in update --status and doctor, unpack-skip
// recovery for older versions, and bakedVersion with Windows separators (#604).
//
// Ways it could fail, written before the code:
//  1. update --status and doctor hide skipped releases, so a stuck install
//     shows "last error none" with no reason and no retry date.
//  2. A skipped release that is already installed or older still appears in
//     update --status.
//  3. A release skipped by an older version because it could not unpack still
//     waits 7 days instead of being tried at the next check once a fixed
//     version runs.
//  4. The 7-day wait is dropped for non-unpack reasons (signature or contract
//     failures) or for an unpack failure recorded by the current version.
//  5. bakedVersion returns null when the launcher's bin= line uses Windows
//     backslashes (or an apostrophe-quoted path), so staleRuntimes fails to
//     protect the baked runtime.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LAUNCHER_MARKER, bakedVersion, staleRuntimes } from "../src/launcher.js";
import { readState, skipStillHolds, updateState, type SkippedRelease } from "../src/update/state.js";
import { BIN, cli, env, sandbox, type Sandbox } from "./init-helpers.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const version = (JSON.parse(readFileSync(join(BIN, "..", "..", "package.json"), "utf8")) as { version: string }).version;
const DAY = 24 * 60 * 60 * 1000;

function launch(s: Sandbox, args: string[]) {
  return spawnSync("sh", [join(s.oqHome, "bin/openqodex"), ...args], { encoding: "utf8", env: env(s), cwd: s.repo, timeout: 120_000 });
}

function installed(): Sandbox {
  const s = sandbox();
  const r = cli(s, ["init", "--yes", "--hook", "none", "--no-repo", "--no-review", "--agent", "claude-code"]);
  expect(r.status, r.stderr).toBe(0);
  return s;
}

describe("skipped releases in update --status and doctor (failures 1 and 2)", () => {
  it("prints each newer skipped release with its reason and retry date, and omits older ones", () => {
    const s = installed();
    const now = Date.now();
    const oneDayAgo = new Date(now - DAY).toISOString();
    const expectedRetryDate = new Date(Date.parse(oneDayAgo) + 7 * DAY).toISOString().slice(0, 10);
    const todayBefore = new Date(now).toISOString().slice(0, 10);

    writeFileSync(
      join(s.oqHome, "update.json"),
      `${JSON.stringify({
        latestSeen: "0.99.2",
        lastError: null,
        skipped: [
          // Older than running: must not appear.
          { version: "0.0.1", reason: "it did not install: could not unpack: old", at: oneDayAgo },
          // Skipped by current version (7-day wait holds).
          { version: "0.99.1", reason: "the provenance signature does not verify", at: oneDayAgo, by: version },
          // Skipped by an older version for unpack (tried at next check).
          { version: "0.99.2", reason: "it did not install: could not unpack: tar failed", at: oneDayAgo },
        ],
      })}\n`,
    );

    const status = launch(s, ["update", "--status"]);
    const doc = launch(s, ["doctor"]);
    const todayAfter = new Date().toISOString().slice(0, 10);
    const nextCheckPattern = new RegExp(
      `skipped      0\\.99\\.2: it did not install: could not unpack: tar failed\\. Will try again at the next check \\((?:${todayBefore}|${todayAfter})\\)\\.`,
    );

    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).not.toContain("0.0.1");
    expect(status.stdout).toContain(`skipped      0.99.1: the provenance signature does not verify. Will try again on ${expectedRetryDate}.`);
    expect(status.stdout).toMatch(nextCheckPattern);
    expect(status.stdout).not.toContain("\u2014");

    expect(doc.status, doc.stderr).toBe(0);
    expect(doc.stdout).toContain(`  skipped      0.99.1: the provenance signature does not verify. Will try again on ${expectedRetryDate}.`);
    expect(doc.stdout).toMatch(new RegExp(`  ${nextCheckPattern.source}`));
  });
});

describe("retry rule for skipped releases (failures 3 and 4)", () => {
  const now = Date.parse("2026-12-14T12:00:00.000Z");
  const oneDayAgo = new Date(now - DAY).toISOString();
  const eightDaysAgo = new Date(now - 8 * DAY).toISOString();
  const unpackReason = "it did not install: could not unpack: tar: Cannot connect to C: resolve failed";
  const sigReason = "the provenance signature does not verify";

  // Every combination of reason, recorded version, and age.
  const cases: [string, SkippedRelease, string, boolean][] = [
    ["unpack skip with no by (older version), 1 day old -> retry now", { version: "0.29.4", reason: unpackReason, at: oneDayAgo }, "0.29.4", false],
    ["unpack skip by older version, 1 day old -> retry now", { version: "0.29.5", reason: unpackReason, at: oneDayAgo, by: "0.29.0" }, "0.29.4", false],
    ["unpack skip by same version, 1 day old -> wait 7 days", { version: "0.29.5", reason: unpackReason, at: oneDayAgo, by: "0.29.4" }, "0.29.4", true],
    ["unpack skip by same version, 8 days old -> retry now", { version: "0.29.5", reason: unpackReason, at: eightDaysAgo, by: "0.29.4" }, "0.29.4", false],
    ["unpack skip by newer version, 1 day old -> wait 7 days", { version: "0.29.6", reason: unpackReason, at: oneDayAgo, by: "0.29.5" }, "0.29.4", true],
    ["non-unpack skip with no by, 1 day old -> wait 7 days", { version: "0.29.5", reason: sigReason, at: oneDayAgo }, "0.29.4", true],
    ["non-unpack skip by older version, 1 day old -> wait 7 days", { version: "0.29.5", reason: sigReason, at: oneDayAgo, by: "0.29.0" }, "0.29.4", true],
    ["non-unpack skip with no by, 8 days old -> retry now", { version: "0.29.5", reason: sigReason, at: eightDaysAgo }, "0.29.4", false],
    ["unparseable timestamp -> retry now", { version: "0.29.5", reason: sigReason, at: "not-a-date", by: "0.29.4" }, "0.29.4", false],
  ];

  it.each(cases)("%s", (_name, entry, running, holds) => {
    expect(skipStillHolds(entry, running, now)).toBe(holds);
  });

  it("readState and updateState keep the optional by field and still read legacy entries without it", () => {
    const home = tempDir("oq-state-by-");
    updateState(home, {
      skipped: [
        { version: "0.29.3", reason: unpackReason, at: oneDayAgo },
        { version: "0.29.4", reason: sigReason, at: oneDayAgo, by: "0.29.3" },
      ],
    });
    expect(readState(home).skipped).toEqual([
      { version: "0.29.3", reason: unpackReason, at: oneDayAgo },
      { version: "0.29.4", reason: sigReason, at: oneDayAgo, by: "0.29.3" },
    ]);
  });
});

describe("bakedVersion with Windows and POSIX separators (failure 5)", () => {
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
