// P5: project review.pr_comment, machine pr_comment, the root fix that an
// unknown machine key warns and never pauses updates, and the rollback warning
// when going back to an older version that does not know pr_comment.
//
// Ways it could fail, written before the code:
//  1. Off in either project config or machine config does not win, or an
//     invalid or unreadable machine config fails open.
//  2. An unknown machine key pauses automatic updates in updatesAllowed, or
//     stops warning via unknownKeysWarning.
//  3. prepared.json is treated as user config keys by readUserConfig.
//  4. Rolling back to an older version (that does not know pr_comment) with
//     pr_comment set fails to print the rollback pause warning, or prints it
//     when pr_comment is unset or the target version knows pr_comment.
//  5. An invalid value for machine pr_comment (`pr_comment: offf`) or project
//     review.pr_comment fails to print one warning naming the key, file, and
//     allowed values (on, off).
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { BIN, cli, env, sandbox, type Sandbox } from "./init-helpers.js";
import { parsePrCommentValue, prCommentEnabled, readUserConfig, unknownKeysWarning, USER_KEYS } from "../src/user-config.js";
import { updatesAllowed } from "../src/update/state.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const version = (JSON.parse(readFileSync(join(BIN, "..", "..", "package.json"), "utf8")) as { version: string }).version;

function laptop(s: Sandbox): NodeJS.ProcessEnv {
  const e = env(s);
  for (const key of ["CI", "OPENQODEX_OFFLINE", "OPENQODEX_AUTO_UPDATE", "OPENQODEX_E2E", "OPENQODEX_LAUNCHER"]) delete e[key];
  return e;
}

function launch(s: Sandbox, args: string[]) {
  return spawnSync("sh", [join(s.oqHome, "bin/openqodex"), ...args], { encoding: "utf8", env: laptop(s), cwd: s.repo, timeout: 120_000 });
}

function installed(): Sandbox {
  const s = sandbox();
  const r = cli(s, ["init", "--yes", "--hook", "none", "--no-repo", "--agent", "claude-code"]);
  expect(r.status, r.stderr).toBe(0);
  return s;
}

describe("1. project and machine pr_comment key table and combinations", () => {
  it("USER_KEYS includes pr_comment and parsePrCommentValue handles every input", () => {
    expect(USER_KEYS).toContain("pr_comment");
    expect(parsePrCommentValue(undefined)).toBe("unset");
    expect(parsePrCommentValue(null)).toBe("unset");
    expect(parsePrCommentValue("on")).toBe("on");
    expect(parsePrCommentValue(true)).toBe("on");
    expect(parsePrCommentValue("off")).toBe("off");
    expect(parsePrCommentValue(false)).toBe("off");
    expect(parsePrCommentValue("maybe")).toBe("invalid");
    expect(parsePrCommentValue(123)).toBe("invalid");
  });

  const rows: [string, boolean | undefined, string | null, boolean][] = [
    ["project default, no user config -> on", undefined, null, true],
    ["project default, machine on -> on", undefined, "pr_comment: on\n", true],
    ["project default, machine true -> on", undefined, "pr_comment: true\n", true],
    ["project default, machine off -> off", undefined, "pr_comment: off\n", false],
    ["project default, machine false -> off", undefined, "pr_comment: false\n", false],
    ["project off, no user config -> off", false, null, false],
    ["project off, machine on -> off", false, "pr_comment: on\n", false],
    ["project off, machine off -> off", false, "pr_comment: off\n", false],
    ["project default, machine invalid -> off (fail closed)", undefined, "pr_comment: maybe\n", false],
    ["project default, unreadable/broken yaml -> off (fail closed)", undefined, "pr_comment: [bad\n", false],
  ];

  it.each(rows)("%s", (_label, projectPrComment, userYaml, expected) => {
    const home = realpathSync(tempDir("oq-p5-combo-"));
    if (userYaml !== null) writeFileSync(join(home, "config.yaml"), userYaml);
    const user = readUserConfig(home);
    expect(prCommentEnabled({ prComment: projectPrComment }, user).enabled).toBe(expected);
  });
});

describe("2 and 3. unknown machine key warns and never pauses updates; prepared.json is separate", () => {
  it("an unknown machine key leaves updatesAllowed on with one warning", () => {
    const home = realpathSync(tempDir("oq-p5-unknown-"));
    writeFileSync(join(home, "config.yaml"), "future_setting: off\n");
    writeFileSync(join(home, "prepared.json"), JSON.stringify({ v: 1, version: "0.30.0", attempts: 0, swept_at: null, notices: [] }));

    expect(updatesAllowed(home, {})).toEqual({ allowed: true, why: "on" });
    const cfg = readUserConfig(home);
    expect(cfg.unknown).toEqual([{ key: "future_setting", nearest: null }]);
    const warn = unknownKeysWarning(cfg);
    expect(warn).toContain("unknown key future_setting");
    expect(warn).not.toContain("paused");
  });
});

describe("4. rollback warning when pr_comment is set and target version is older", () => {
  it("prints the rollback warning for an older runtime lacking pr_comment, and stays silent when unset or known", () => {
    const s = installed();
    const older = "0.29.2";
    const newer = "0.99.0";
    const rtCurrent = join(s.oqHome, "runtime", version);
    const rtOlder = join(s.oqHome, "runtime", older);
    const rtNewer = join(s.oqHome, "runtime", newer);

    // Build an older runtime copy that lacks the "pr_comment" machine key.
    cpSync(rtCurrent, rtOlder, { recursive: true });
    const olderBin = join(rtOlder, "dist", "bin.js");
    writeFileSync(olderBin, readFileSync(olderBin, "utf8").replaceAll(`"${version}"`, `"${older}"`).replaceAll("pr_comment", "pr_c_removed"));

    // Build a newer runtime copy that knows pr_comment.
    cpSync(rtCurrent, rtNewer, { recursive: true });
    const newerBin = join(rtNewer, "dist", "bin.js");
    writeFileSync(newerBin, readFileSync(newerBin, "utf8").replaceAll(`"${version}"`, `"${newer}"`));

    // Case A: pr_comment set, rolling back from current -> older (0.29.2, unknown) prints exact warning.
    writeFileSync(join(s.oqHome, "config.yaml"), "pr_comment: off\n");
    writeFileSync(join(s.oqHome, "runtime", "current"), `${version}\n${older}\n`);
    const rOlder = launch(s, ["update", "--rollback"]);
    expect(rOlder.status, rOlder.stderr).toBe(0);
    expect(rOlder.stdout).toContain(`pr_comment in ~/.openqodex/config.yaml is unknown to ${older}: there, automatic updates pause until you remove it.`);

    // Case B: pr_comment set, rolling back from newer -> current (which knows pr_comment) prints no warning.
    writeFileSync(join(s.oqHome, "config.yaml"), "pr_comment: off\n");
    writeFileSync(join(s.oqHome, "runtime", "current"), `${newer}\n${version}\n`);
    const rKnown = launch(s, ["update", "--rollback"]);
    expect(rKnown.status, rKnown.stderr).toBe(0);
    expect(rKnown.stdout).not.toContain("pr_comment in ~/.openqodex/config.yaml is unknown");

    // Case C: pr_comment NOT set, rolling back from current -> older prints no warning.
    writeFileSync(join(s.oqHome, "config.yaml"), "update: on\n");
    writeFileSync(join(s.oqHome, "runtime", "current"), `${version}\n${older}\n`);
    const rUnset = launch(s, ["update", "--rollback"]);
    expect(rUnset.status, rUnset.stderr).toBe(0);
    expect(rUnset.stdout).not.toContain("pr_comment in ~/.openqodex/config.yaml is unknown");
  }, 120_000);
});

describe("5. invalid pr_comment value warns with key, file, and allowed values", () => {
  it("prints one warning naming pr_comment, file, and on/off for machine pr_comment: offf across commands", () => {
    const s = installed();
    const userCfg = join(s.oqHome, "config.yaml");
    writeFileSync(userCfg, "pr_comment: offf\n");
    const expected = `pr_comment in ${userCfg} is neither on nor off.`;

    const status = launch(s, ["update", "--status"]);
    expect(status.status, status.stderr).toBe(0);
    expect(status.stdout).toMatch(/^updates +on$/m);
    expect(status.stdout.split("\n").filter((l) => l.includes(expected))).toHaveLength(1);

    const doc = launch(s, ["doctor"]);
    expect(doc.status, doc.stderr).toBe(0);
    expect(doc.stdout.split("\n").filter((l) => l.includes(expected))).toHaveLength(1);

    const rev = launch(s, ["review", "--no-install", "--offline"]);
    expect(rev.status, rev.stderr).toBe(0);
    expect(rev.stderr.split("\n").filter((l) => l.includes(expected))).toHaveLength(1);
  }, 120_000);

  it("prints one warning naming review.pr_comment, file, and on/off for project review.pr_comment: offf without stopping review", () => {
    const s = installed();
    mkdirSync(join(s.repo, ".openqodex"), { recursive: true });
    writeFileSync(join(s.repo, ".openqodex", "config.yaml"), "version: 1\nreview:\n  pr_comment: offf\n");
    const expected = "review.pr_comment in .openqodex/config.yaml is neither on nor off.";

    const rev = launch(s, ["review", "--no-install", "--offline"]);
    expect(rev.status, rev.stderr).toBe(0);
    expect(rev.stderr.split("\n").filter((l) => l.includes(expected))).toHaveLength(1);
  }, 120_000);
});
