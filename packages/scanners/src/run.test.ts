// The runner, end to end through the real adapters. The only scanner that
// actually runs here is the in-process sqllint, on real .sql files in a temp
// directory; every other builtin is stopped at tool resolution by a real
// resolver that reports it not installed. Custom scanners are given as the
// CustomAdapter values the custom module would hand over.
//
// Failure list, written before the tests:
//   1. sqllint does not run without a resolved tool, or the resolver is
//      asked for it.
//   2. A finding on a line the change did not touch survives.
//   3. Candidate ids are not c1, c2, ... in severity order, the token is not
//      "<source>:<ruleId>", or reviewSeverity is not the mapped scale.
//   4. The resolver is asked for a scanner whose files are not in the change.
//   5. A scanner the resolver reports not installed (or failed, or
//      installing) is missing from the summaries, has the wrong status or
//      no reason, or makes runScanners reject.
//   6. A resolver or a custom scanner that throws makes runScanners reject.
//   7. A scanner in config.disabledScanners runs, or is resolved, or has no
//      "disabled" row.
//   8. `only` and `skip` are ignored.
//   9. A finding in a fixture folder survives without include_fixtures, or
//      is dropped with it.
//  10. A rule matched by disabled_rules survives.
//  11. A matched secret appears in a candidate message, or the fingerprints
//      are missing.
//  12. A custom scanner marked skipped is run, or its row is lost.
//  13. A custom scanner's findings skip the pipeline (changed-line filter,
//      dedup, sort) or come before the builtins'.
//  14. onProgress does not get one line per scanner.
//  15. An absolute path a scanner prints, through a symlinked directory, is
//      not rebased onto the repo root (toRunDirRelative).
//  16. With OPENQODEX_OFFLINE=1, osv-scanner is resolved or started (it
//      would send dependency names to osv.dev), or is not recorded as
//      disabled with its plain reason.
//  17. A scanner's error text carries a matched secret into its saved reason
//      or a progress line.
//  18. A message or reason cut short ends in the first part of a secret, or
//      starts with the last part of one, which full-string redaction misses.
//  19. Two different rules from one scanner on one span collapse into one.
//  20. A changed file named "-app.sh" is never scanned.
//  22. With OPENQODEX_OFFLINE=1, semgrep is resolved or started and fetches
//      its registry rule packs.
//  21. A .sql path that is a symlink to /dev/zero or a FIFO hangs the run;
//      one that leads out of the repo is read; an oversized one is read.
// Added for suppression comments a change adds:
//  23. An added suppression comment yields no candidate when its scanner is
//      not installed, or the candidate names the wrong scanner, rule, line
//      or severity.
//  24. A marker on a line the change did not add yields a candidate.
//  25. A marker in a file its scanner does not check yields a candidate.
//  26. A scanner finding on the same line swallows a suppression or a
//      settings candidate in the cross-scanner dedup.
//  27. A scanner left out with only or skip for one run loses its suppression
//      and settings candidates, though the comment or the file still
//      silences it in every other run; or a scanner switched off with
//      scanners.disable keeps them.
//  28. A whole-repository run, which has no added lines, yields one.
//  29. The candidate's message carries text from the line, such as a secret.
// Added after the code review of the second version:
//  30. The fixture filter drops a changed settings file in a fixture folder,
//      though a config outside it can extend that file and hide findings
//      the report shows (ruff's extend, checked with ruff 0.8.4).
//  31. A suppression comment in a fixture file survives the fixture filter;
//      it only silences findings in its own file, which the filter hides.
//  32. A file over 5 MB is not read, though bandit and the others scan it;
//      or a file semgrep skips for its size still raises a semgrep candidate.
//  33. A file under semgrep's size limit loses its semgrep candidate because
//      its text, decoded, is longer than the file (invalid UTF-8).
//  34. Keeping changed settings files out of the fixture filter takes time
//      that grows with the square of their number; or many thousands of
//      such candidates overflow the call stack and the scan throws.
//  35. A settings file with many thousands of changed lines overflows the
//      call stack while its first changed line is found.
// Added for issue #89, candidate order:
//  36. Candidate ids depend on the order a scanner prints its findings, so
//      one change gets other ids on another run or machine (checkov on Linux
//      prints its framework reports in the order they finish); or ties in
//      severity are not ordered by scanner, file, line start, line end and
//      rule id.
//  37. Of two hits a scanner repeats with one rule on one span, the one kept
//      depends on the order they were printed.
// Added after the code review of the library branch:
//  38. Of two hits a scanner repeats with one rule on one span, the one kept
//      is the lower severity one because its message sorts first, so the
//      candidate's severity drops (and with it a block).
// Added after the code review of the scan trail:
//  39. A custom adapter written for wants() alone, with no paths(), makes
//      runScanners throw or skips the scanner, now that the scan record
//      asks each custom scanner for its file list.
// Added for issue #307:
//  40. An adapter that marks its error as a failure (a Go module that could
//      not type-check) reads as ran because another part gave findings, so
//      the developer is never told a changed package went unchecked; or its
//      findings are lost.
//  41. A scanner that quotes an absolute path inside its message text (not
//      just filePath), such as rubocop's Lint/DuplicateMethods naming both
//      definitions by the path it was given, carries the developer's
//      checkout root into a saved finding (toRunDirRelative).
//  42. Stripping a shorter root before its longer symlinked realpath, or
//      stripping a root without a left path boundary, corrupts a realpath
//      prefixed by another segment (such as /private/tmp/work -> /privateapp)
//      or a path inside a different root prefix.
//  43. On Windows, stripping the run dir from a message fails when the tool
//      prints forward slashes, mixed separators, or different drive or folder
//      casing.
//  44. Stripping the run dir misses paths after bracket, angle, brace, comma,
//      semicolon, or file:// delimiters, or strips paths inside a longer
//      prefix or suffix without a real boundary.
// Added for issue #45:
//  45. A multi-segment anyFolder settings path (config/brakeman.ignore at
//      root or in a subfolder) is missed by basename-only matching, matches
//      a bare basename or partial folder name, loosens root-only entries, is
//      dropped in a fixture folder, or stays when brakeman is disabled.
// Added for bounded scanner pool:
//  46. runScanners starts more scanners concurrently than the pool limit, or
//      reorders scan.scanners or scan.candidates when scanners finish out of
//      order.
//  47. A non-positive or non-finite concurrency override hangs or drops
//      scanners instead of clamping or falling back cleanly.

import { makeLineSet } from "../../../tests/line-set.mjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { REDACTED, scanReport } from "@openqodex/core";
import type {
  BuiltinScanner,
  Change,
  Config,
  ResolveTool,
  StaticFinding,
} from "@openqodex/core";
import { isSettingsFilePath, matchesSettingsFile } from "./adapters/index.js";
import { parseCheckovJson } from "./adapters/checkov.js";
import { redactRunDirFromMessage, runScanners, toRunDirRelative } from "./run.js";
import type { CustomAdapter } from "./run.js";

const SQL = [
  "create or replace function public.admin_get_users() returns setof users", // 1: admin, no revoke (high)
  "language sql security definer", // 2: definer without search_path (high)
  "as $$ select * from users $$;", // 3
  "comment on function admin_get_users() is 'list users';", // 4: unqualified comment (low)
  "",
].join("\n");

const roots: string[] = [];
afterAll(() => {
  for (const d of roots) fs.rmSync(d, { recursive: true, force: true });
});

function repo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openqodex-run-"));
  roots.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

function config(over: Partial<Config> = {}): Config {
  return {
    blockOnSeverity: null,
    severityThreshold: "info",
    defaultBase: null,
    stages: true,
    graph: { enabled: true, budgetMs: 10_000, maxFiles: 4000, maxFileBytes: 512 * 1024, maxCacheMb: 512, maxHeapMb: 1536 },
    exclude: [],
    disabledRules: [],
    includeFixtures: false,
    instructionsFiles: [],
    disabledScanners: [],
    custom: [],
    ...over,
  };
}

function lines(...ns: number[]): ReturnType<typeof makeLineSet> {
  return makeLineSet(ns);
}

// A real resolver: nothing is installed on this imaginary machine. It
// records what it was asked for.
function notInstalled(asked: BuiltinScanner[] = []): ResolveTool {
  return async (scanner) => {
    asked.push(scanner);
    return { ok: false, status: "not_installed", reason: `${scanner} is not installed` };
  };
}

function finding(over: Partial<StaticFinding>): StaticFinding {
  return {
    source: "custom:demo",
    ruleId: "rule",
    filePath: "db/migrate.sql",
    lineStart: 1,
    lineEnd: 1,
    severity: "medium",
    message: "msg",
    reference: null,
    ...over,
  };
}

function custom(over: Partial<CustomAdapter> & Pick<CustomAdapter, "run">): CustomAdapter {
  return { source: "custom:demo", skipped: null, wants: () => true, ...over };
}

describe("runScanners", () => {
  it("redacts matched secrets from every candidate and keeps only fingerprints (11)", async () => {
    // Built at run time so this file holds no secret-shaped literal.
    const secret = ["sk", "live", "Zq8Xk2Lm9Pq4Rs7Tv1Wx3Yz5"].join("_");
    const dir = repo({ "app/config.py": `KEY = "${secret}"\n` });
    const { scan, secrets } = await runScanners({
      repoDir: dir,
      changedPaths: ["app/config.py"],
      coverage: new Map([["app/config.py", lines(1)]]),
      config: config(),
      resolveTool: notInstalled(),
      custom: [
        custom({
          source: "custom:secrets",
          run: async () => ({
            findings: [
              finding({
                source: "custom:secrets",
                ruleId: "key",
                filePath: "app/config.py",
                severity: "high",
                message: `found ${secret} on line 1`,
              }),
            ],
            error: null,
            secrets: [secret],
            version: "1.0.0",
          }),
        }),
      ],
    });
    expect(secrets).toEqual([secret]);
    expect(JSON.stringify(scan)).not.toContain(secret);
    expect(scan.candidates[0]?.message).toBe(`found ${REDACTED} on line 1`);
    expect(scan.secretFingerprints).toEqual([{ length: secret.length, sha256: expect.any(String) }]);
    expect(scan.scanners.find((s) => s.scanner === "custom:secrets")).toMatchObject({ status: "ran", version: "1.0.0" });
  });
});

describe("secrets in reasons and cut text", () => {
  const secret = ["sk", "live", "Zq8Xk2Lm9Pq4Rs7Tv1Wx3Yz5Ab6Cd0Ef"].join("_");
  const holder = (): CustomAdapter =>
    custom({
      source: "custom:holder",
      run: async () => ({ findings: [], error: null, secrets: [secret], version: null }),
    });

  it("redacts a secret from another scanner's error and never prints it (17)", async () => {
    const dir = repo({ "a.txt": "x\n" });
    const progress: string[] = [];
    const { scan } = await runScanners({
      repoDir: dir,
      changedPaths: ["a.txt"],
      coverage: new Map([["a.txt", lines(1)]]),
      config: config(),
      resolveTool: notInstalled(),
      only: ["custom:holder", "custom:leaky"],
      onProgress: (line) => progress.push(line),
      custom: [
        holder(),
        custom({
          source: "custom:leaky",
          run: async () => ({ findings: [], error: `bad input ${secret} here`, version: null }),
        }),
      ],
    });
    expect(JSON.stringify(scan)).not.toContain(secret);
    expect(progress.join("\n")).not.toContain(secret);
    expect(progress.join("\n")).not.toContain("bad input");
    expect(scan.scanners.find((s) => s.scanner === "custom:leaky")?.reason).toBe(`bad input ${REDACTED} here`);
  });

  it("redacts a secret cut at the end of a message or the start of a reason (18)", async () => {
    const dir = repo({ "a.txt": "x\n" });
    const cut = `${"word ".repeat(95)}${secret.slice(0, 20)}...`;
    const { scan } = await runScanners({
      repoDir: dir,
      changedPaths: ["a.txt"],
      coverage: new Map([["a.txt", lines(1)]]),
      config: config(),
      resolveTool: notInstalled(),
      only: ["custom:holder", "custom:cut"],
      custom: [
        holder(),
        custom({
          source: "custom:cut",
          run: async () => ({
            findings: [finding({ source: "custom:cut", filePath: "a.txt", message: cut })],
            error: `${secret.slice(-12)} was rejected`,
            version: null,
          }),
        }),
      ],
    });
    const message = scan.candidates[0]?.message ?? "";
    expect(message).not.toContain(secret.slice(0, 6));
    expect(message.endsWith(`${REDACTED}...`)).toBe(true);
    const reason = scan.scanners.find((s) => s.scanner === "custom:cut")?.reason ?? "";
    expect(reason).not.toContain(secret.slice(-6));
    expect(reason).toBe(`${REDACTED} was rejected`);
  });
});

// Kept through the unit test prune: the dedup fix for failure 38 rewrote the
// loop that keeps one hit per rule, and this is the case that two rules of
// one scanner on one span both stay.
describe("dedup across scanners only", () => {
  it("keeps two rules from one scanner on one span, merges the same class across scanners (19)", async () => {
    const dir = repo({ "app.py": "x\n" });
    const at = { filePath: "app.py", lineStart: 1, lineEnd: 1, severity: "high" as const };
    const { scan } = await runScanners({
      repoDir: dir,
      changedPaths: ["app.py"],
      coverage: new Map([["app.py", lines(1)]]),
      config: config(),
      resolveTool: notInstalled(),
      only: ["custom:a", "custom:b"],
      custom: [
        custom({
          source: "custom:a",
          run: async () => ({
            findings: [
              finding({ ...at, source: "custom:a", ruleId: "sql-injection" }),
              finding({ ...at, source: "custom:a", ruleId: "command-injection" }),
            ],
            error: null,
            version: null,
          }),
        }),
        custom({
          source: "custom:b",
          run: async () => ({
            findings: [finding({ ...at, source: "custom:b", ruleId: "tainted-sql-string" })],
            error: null,
            version: null,
          }),
        }),
      ],
    });
    expect(scan.candidates.map((c) => c.token)).toEqual(["custom:a:command-injection", "custom:a:sql-injection"]);
  });
});

describe("suppression comments the change adds", () => {
  const PY = "import os\nsubprocess.call(cmd, shell=True)  # nosec\n";

  it("raises one candidate per added marker while its scanner is not installed (23)", async () => {
    const dir = repo({ "app.py": PY });
    const { scan } = await runScanners({
      repoDir: dir,
      changedPaths: ["app.py"],
      coverage: new Map([["app.py", lines(1, 2)]]),
      config: config(),
      resolveTool: notInstalled(),
    });
    expect(scan.candidates.map((c) => [c.token, c.filePath, c.lineStart, c.lineEnd, c.reviewSeverity])).toEqual([
      ["bandit:openqodex.suppression-added", "app.py", 2, 2, "minor"],
    ]);
    expect(scan.scanners.find((s) => s.scanner === "bandit")).toMatchObject({ status: "not_installed", keptCount: 1 });
  });

  it("keeps them through only and skip, and leaves out a scanner scanners.disable switches off (27)", async () => {
    const dir = repo({ "app.py": "x = 1  # nosec  # noqa\n", ".gitleaksignore": "x\n" });
    const tokens = async (over: { only?: BuiltinScanner[]; skip?: BuiltinScanner[]; disabledScanners?: BuiltinScanner[] }) => {
      const { scan } = await runScanners({
        repoDir: dir,
        changedPaths: ["app.py", ".gitleaksignore"],
        coverage: new Map([
          ["app.py", lines(1)],
          [".gitleaksignore", lines(1)],
        ]),
        config: config({ disabledScanners: over.disabledScanners ?? [] }),
        resolveTool: notInstalled(),
        only: over.only,
        skip: over.skip,
      });
      return scan.candidates.map((c) => c.token).sort();
    };
    const all = ["bandit:openqodex.suppression-added", "gitleaks:settings-file", "ruff:openqodex.suppression-added"];
    expect(await tokens({})).toEqual(all);
    expect(await tokens({ skip: ["bandit", "gitleaks"] })).toEqual(all);
    expect(await tokens({ only: ["sqllint"] })).toEqual(all);
    expect(await tokens({ disabledScanners: ["ruff", "gitleaks"] })).toEqual(["bandit:openqodex.suppression-added"]);
  });

  it("keeps a changed settings file in a fixture folder, and drops a suppression comment in a fixture file (30, 31)", async () => {
    const dir = repo({ "fixtures/ruff.toml": "[lint]\nignore = [\"E401\"]\n", "testdata/app.py": "x = 1  # nosec\n" });
    const tokens = async (includeFixtures: boolean) => {
      const { scan } = await runScanners({
        repoDir: dir,
        changedPaths: ["fixtures/ruff.toml", "testdata/app.py"],
        coverage: new Map([
          ["fixtures/ruff.toml", lines(1, 2)],
          ["testdata/app.py", lines(1)],
        ]),
        config: config({ includeFixtures }),
        resolveTool: notInstalled(),
      });
      return scan.candidates.map((c) => `${c.token} ${c.filePath}`).sort();
    };
    expect(await tokens(false)).toEqual(["ruff:settings-file fixtures/ruff.toml"]);
    expect(await tokens(true)).toEqual(["bandit:openqodex.suppression-added testdata/app.py", "ruff:settings-file fixtures/ruff.toml"]);
  });

  it("reads a file over 5 MB, and skips semgrep's marker in a file semgrep skips for its size (32)", async () => {
    const big = `x = 1  # nosec nosemgrep\n${"# pad\n".repeat(1_000_000)}`;
    const dir = repo({ "big.py": big });
    const { scan } = await runScanners({
      repoDir: dir,
      changedPaths: ["big.py"],
      coverage: new Map([["big.py", lines(1)]]),
      config: config(),
      resolveTool: notInstalled(),
    });
    expect(scan.candidates.map((c) => c.token)).toEqual(["bandit:openqodex.suppression-added"]);
  }, 20_000);

  it("measures semgrep's size limit on the file, not on its decoded text (33)", async () => {
    const dir = repo({});
    // 400,000 bytes that are not UTF-8 decode to 1,200,000 bytes of U+FFFD.
    fs.writeFileSync(path.join(dir, "data.py"), Buffer.concat([Buffer.from("x = 1  # nosemgrep\n# "), Buffer.alloc(400_000, 0xff), Buffer.from("\n")]));
    const { scan } = await runScanners({
      repoDir: dir,
      changedPaths: ["data.py"],
      coverage: new Map([["data.py", lines(1)]]),
      config: config(),
      resolveTool: notInstalled(),
    });
    expect(scan.candidates.map((c) => c.token)).toEqual(["semgrep:openqodex.suppression-added"]);
  });

  it("keeps changed settings files out of the fixture filter in linear time (34)", async () => {
    // As many scanner findings as settings candidates, so each finding is
    // checked against every settings candidate when the check is a list scan.
    const dir = repo({});
    const time = async (n: number) => {
      const changed = Array.from({ length: n }, (_, k) => `d${k}/ruff.toml`);
      const hits = changed.map((p) => finding({ source: "custom:many", ruleId: "hit", filePath: p, lineStart: 1, lineEnd: 1 }));
      const started = performance.now();
      const { scan } = await runScanners({
        repoDir: dir,
        changedPaths: changed,
        coverage: new Map(changed.map((p) => [p, lines(1)])),
        config: config({ disabledScanners: ["semgrep", "gitleaks"] }),
        resolveTool: notInstalled(),
        only: ["ruff", "custom:many"],
        custom: [custom({ source: "custom:many", run: async () => ({ findings: hits, error: null, version: null }) })],
      });
      expect(scan.candidates).toHaveLength(2 * n);
      return performance.now() - started;
    };
    await time(20_000);
    const small = await time(25_000);
    const large = await time(200_000);
    // Eight times the input: linear work takes about eight times as long,
    // square work about sixty-four times.
    expect(large / small).toBeLessThan(24);
  }, 300_000);

  it("raises the settings candidate of a file with 200,000 changed lines on its first one (35)", async () => {
    const dir = repo({});
    const many = makeLineSet(Array.from({ length: 200_000 }, (_, k) => 200_000 - k));
    const { scan } = await runScanners({
      repoDir: dir,
      changedPaths: [".gitleaksignore"],
      coverage: new Map([[".gitleaksignore", many]]),
      config: config(),
      resolveTool: notInstalled(),
      only: ["gitleaks"],
    });
    expect(scan.candidates.map((c) => `${c.token} ${c.lineStart}`)).toEqual(["gitleaks:settings-file 1"]);
  });

  it("names the marker and the scanner, never the line's text (29)", async () => {
    const secret = ["sk", "live", "Zq8Xk2Lm9Pq4Rs7Tv1Wx3Yz5"].join("_");
    const dir = repo({ "app/config.py": `KEY = "${secret}"  # gitleaks:allow\n` });
    const { scan } = await runScanners({
      repoDir: dir,
      changedPaths: ["app/config.py"],
      coverage: new Map([["app/config.py", lines(1)]]),
      config: config(),
      resolveTool: notInstalled(),
    });
    expect(scan.candidates.map((c) => c.message)).toEqual([
      "This change adds gitleaks:allow, which stops gitleaks reporting what it covers; check that it hides no real problem",
    ]);
    expect(JSON.stringify(scan)).not.toContain(secret);
  });
});

describe("files the change can use against the scan", () => {
  it("scans a file whose name starts with a dash (20)", async () => {
    const dir = repo({ "-app.sh": "echo $1\n" });
    const asked: BuiltinScanner[] = [];
    await runScanners({
      repoDir: dir,
      changedPaths: ["-app.sh"],
      coverage: new Map([["-app.sh", lines(1)]]),
      config: config(),
      resolveTool: notInstalled(asked),
    });
    expect(asked).toContain("shellcheck");
  });

  it("refuses device, FIFO, outside and oversized .sql files without hanging (21)", async () => {
    const outside = repo({ "secret.sql": SQL });
    const dir = repo({ "good.sql": SQL, "big.sql": `${SQL}${"-- pad\n".repeat(800_000)}` });
    fs.symlinkSync("/dev/zero", path.join(dir, "zero.sql"));
    fs.symlinkSync(path.join(outside, "secret.sql"), path.join(dir, "out.sql"));
    fs.symlinkSync(outside, path.join(dir, "linked"));
    execFileSync("mkfifo", [path.join(dir, "pipe.sql")]);
    const changed = ["good.sql", "zero.sql", "pipe.sql", "out.sql", "linked/secret.sql", "big.sql"];
    const { scan } = await runScanners({
      repoDir: dir,
      changedPaths: changed,
      coverage: new Map(changed.map((p) => [p, lines(1, 2, 3, 4)])),
      config: config(),
      resolveTool: notInstalled(),
      only: ["sqllint"],
    });
    expect(new Set(scan.candidates.map((c) => c.filePath))).toEqual(new Set(["good.sql"]));
    const reason = scan.scanners[0]?.reason ?? "";
    expect(reason).toContain("zero.sql: not a regular file");
    expect(reason).toContain("pipe.sql: not a regular file");
    expect(reason).toContain("linked/secret.sql: outside the repo");
    expect(reason).toContain("big.sql: larger than");
  }, 10_000);
});

// Copied from the source product's path round-trip tests.
describe("toRunDirRelative", () => {
  function ruffFinding(filePath: string): StaticFinding {
    return finding({ source: "ruff", ruleId: "S602", filePath, lineStart: 3, lineEnd: 3, severity: "high" });
  }

  it("rebases a path printed through the resolved side of a symlinked run directory (15)", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "openqodex-rebase-"));
    roots.push(base);
    const real = path.join(base, "real");
    const link = path.join(base, "link");
    fs.mkdirSync(path.join(real, "app"), { recursive: true });
    fs.symlinkSync(real, link);
    const printed = path.join(fs.realpathSync(real), "app", "main.py");
    expect(toRunDirRelative([ruffFinding(printed)], link)[0].filePath).toBe("app/main.py");
  });

  it("strips the run dir out of the message text too, not only filePath (40)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openqodex-rebase-msg-"));
    roots.push(dir);
    const relA = path.join("app", "models", "optimized_image.rb:145");
    const relB = path.join("app", "models", "optimized_image.rb:149");
    const defA = path.join(dir, relA);
    const defB = path.join(dir, relB);
    const rubocopFinding = finding({
      source: "rubocop",
      ruleId: "Lint/DuplicateMethods",
      filePath: "app/models/optimized_image.rb",
      lineStart: 145,
      lineEnd: 145,
      severity: "medium",
      message: `Lint/DuplicateMethods: Method \`OptimizedImage.downsize\` is defined at both ${defA} and ${defB}.`,
    });
    const out = toRunDirRelative([rubocopFinding], dir)[0].message;
    expect(out).not.toContain(dir);
    expect(out).toBe(
      `Lint/DuplicateMethods: Method \`OptimizedImage.downsize\` is defined at both ${relA} and ${relB}.`,
    );
  });

  it("strips the longest root first and only at a left path boundary when runDir has a symlinked prefix (42)", () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "openqodex-rebase-msg-prefix-"));
    roots.push(base);
    const real = path.join(base, "private", "work");
    const link = path.join(base, "work");
    fs.mkdirSync(path.join(real, "app"), { recursive: true });
    fs.symlinkSync(real, link);
    const resolved = fs.realpathSync(link);
    const resolvedBase = fs.realpathSync(base);
    // On macOS base is /var/... and resolvedBase is /private/var/..., so
    // base is a suffix of resolvedBase; also test an explicit outer prefix so
    // the left-boundary check is exercised on every OS.
    const outsidePrefix = `${path.sep}prefix${link.startsWith(path.sep) ? "" : path.sep}${link}`;
    const rel = (name: string) => path.join("app", name);
    const msg = [
      `${path.join(resolved, rel("a.rb"))}:1`,
      `(${path.join(link, rel("b.rb"))}:2)`,
      `path=${path.join(resolved, rel("c.rb"))}:3`,
      `at:${path.join(link, rel("d.rb"))}:4`,
      `"${path.join(resolved, rel("e.rb"))}:5"`,
      `'${path.join(link, rel("f.rb"))}:6'`,
      `\`${path.join(resolved, rel("g.rb"))}:7\``,
      `${path.join(outsidePrefix, rel("other.rb"))}:8`,
    ].join(" ");
    const out = toRunDirRelative([finding({ message: msg })], link)[0].message;
    expect(out).toBe(
      [
        `${rel("a.rb")}:1`,
        `(${rel("b.rb")}:2)`,
        `path=${rel("c.rb")}:3`,
        `at:${rel("d.rb")}:4`,
        `"${rel("e.rb")}:5"`,
        `'${rel("f.rb")}:6'`,
        `\`${rel("g.rb")}:7\``,
        `${path.join(outsidePrefix, rel("other.rb"))}:8`,
      ].join(" "),
    );
    const macMsg = `defined at ${path.join(resolvedBase, "app", "a.rb")}:10`;
    expect(toRunDirRelative([finding({ message: macMsg })], base)[0].message).toBe(`defined at ${rel("a.rb")}:10`);
    if (fs.existsSync("/tmp") && fs.realpathSync("/tmp") !== "/tmp") {
      const realTmp = fs.realpathSync("/tmp");
      const tmpMsg = `defined at ${path.join(realTmp, "app", "a.rb")}:10 and ${path.join("/tmp", "app", "b.rb")}:20`;
      expect(toRunDirRelative([finding({ message: tmpMsg })], "/tmp")[0].message).toBe(
        `defined at ${rel("a.rb")}:10 and ${rel("b.rb")}:20`,
      );
    }
  });

  it("strips Windows roots across slash styles and letter case, keeping non-matching paths intact (43)", () => {
    const runDir = "C:\\Work\\LinkRepo\\";
    const realDir = "C:\\Users\\Dev\\Real.Repo";
    const msg = [
      "C:\\Work\\LinkRepo\\app\\a.rb:1",
      "(C:/Users/Dev/Real.Repo/app/b.rb:2)",
      "path=c:\\users\\dev\\REAL.REPO/app\\c.rb:3",
      "at:c:/work/linkrepo/app/d.rb:4",
      "C:\\Work\\LinkRepo-other\\app\\e.rb:5",
      "D:\\prefix\\C:\\Work\\LinkRepo\\app\\f.rb:6",
      "C:\\Users\\Dev\\RealXRepo\\app\\g.rb:7",
    ].join(" ");
    const out = redactRunDirFromMessage(msg, runDir, () => realDir, path.win32);
    expect(out).toBe(
      [
        "app\\a.rb:1",
        "(app/b.rb:2)",
        "path=app\\c.rb:3",
        "at:app/d.rb:4",
        "C:\\Work\\LinkRepo-other\\app\\e.rb:5",
        "D:\\prefix\\C:\\Work\\LinkRepo\\app\\f.rb:6",
        "C:\\Users\\Dev\\RealXRepo\\app\\g.rb:7",
      ].join(" "),
    );

    const uncOut = redactRunDirFromMessage(
      "at \\\\server\\share\\repo\\src\\a.ts and //SERVER/SHARE/REPO/src/b.ts",
      "\\\\server\\share\\repo\\",
      () => "\\\\server\\share\\repo",
      path.win32,
    );
    expect(uncOut).toBe("at src\\a.ts and src/b.ts");

    const posixOut = redactRunDirFromMessage(
      "at /Work/Repo/a.rb and /work/repo/b.rb and \\work\\repo\\c.rb",
      "/work/repo",
      () => "/work/repo",
      path.posix,
    );
    expect(posixOut).toBe("at /Work/Repo/a.rb and b.rb and \\work\\repo\\c.rb");
  });

  it("strips roots after bracket, angle, brace, comma, semicolon, and file:// boundaries without matching inside paths (44)", () => {
    const runDir = "/tmp/work";
    const realDir = "/private/tmp/work";
    const msg = [
      "[/tmp/work/app/a.rb:1]",
      "</private/tmp/work/app/b.rb:2>",
      "{/tmp/work/app/c.rb:3}",
      "first,/private/tmp/work/app/d.rb:4",
      "first;/tmp/work/app/e.rb:5",
      "file:///tmp/work/app/f.rb:6",
      "(file:///private/tmp/work/app/g.rb:7)",
      "/prefix/tmp/work/app/h.rb:8",
      "/other/private/tmp/work/app/i.rb:9",
      "notfile:///tmp/work/app/j.rb:10",
      "https://example.com/tmp/work/app/k.rb:11",
    ].join(" ");
    const out = redactRunDirFromMessage(msg, runDir, () => realDir, path.posix);
    expect(out).toBe(
      [
        "[app/a.rb:1]",
        "<app/b.rb:2>",
        "{app/c.rb:3}",
        "first,app/d.rb:4",
        "first;app/e.rb:5",
        "file://app/f.rb:6",
        "(file://app/g.rb:7)",
        "/prefix/tmp/work/app/h.rb:8",
        "/other/private/tmp/work/app/i.rb:9",
        "notfile:///tmp/work/app/j.rb:10",
        "https://example.com/tmp/work/app/k.rb:11",
      ].join(" "),
    );

    const winMsg = [
      "[C:\\Work\\Repo\\a.rb]",
      "<c:/work/repo/b.rb>",
      "{C:\\Work\\Repo\\c.rb}",
      "x,C:\\Work\\Repo\\d.rb;C:/Work/Repo/e.rb",
      "file:///C:/Work/Repo/f.rb",
      "file://C:\\Work\\Repo\\g.rb",
      "D:\\prefix\\C:\\Work\\Repo\\h.rb",
    ].join(" ");
    const winOut = redactRunDirFromMessage(winMsg, "C:\\Work\\Repo", () => "C:\\Work\\Repo", path.win32);
    expect(winOut).toBe(
      [
        "[a.rb]",
        "<b.rb>",
        "{c.rb}",
        "x,d.rb;e.rb",
        "file:///f.rb",
        "file://g.rb",
        "D:\\prefix\\C:\\Work\\Repo\\h.rb",
      ].join(" "),
    );
  });
});

// ruff reads [tool.ruff] of pyproject.toml, and [project] requires-python
// as its target version, with or without that table; SQLFluff reads [tool.sqlfluff] there and
// its [sqlfluff] sections of setup.cfg, tox.ini and pep8.ini. Those files
// belong to other tools too, so one counts as a settings file only when the
// change alters what the scanner reads from it, by meaning: TOML as a TOML
// parser reads it, INI as Python's configparser reads it for SQLFluff.
describe("a settings file other tools share counts when what the scanner reads from it changed", () => {
  const notes = async (file: string, base: string | null, head: string | null, changed: number[]) => {
    const files: Record<string, string> = { "db/report.sql": "SELECT 1;\n", "app/main.py": "import os\n" };
    if (head !== null) files[file] = head;
    const dir = repo(files);
    const { scan } = await runScanners({
      repoDir: dir,
      changedPaths: ["db/report.sql", "app/main.py", file],
      coverage: new Map([
        ["db/report.sql", lines(1)],
        ["app/main.py", lines(1)],
        [file, lines(...changed)],
      ]),
      baseText: async (p) => (p === file ? base : null),
      config: config(),
      resolveTool: notInstalled(),
    });
    return scan.candidates.filter((c) => c.ruleId === "settings-file").map((c) => c.token);
  };
  const PROJECT = '[project]\nname = "app"\n';

  it("raises the note for a file it cannot read: a duplicate section, a line with no =, a deleted file that held settings, broken TOML", async () => {
    const base = "[sqlfluff]\ndialect = postgres\n";
    expect(await notes("setup.cfg", base, `${base}\n[sqlfluff]\nexclude_rules = CV05\n`, [3, 4, 5])).toEqual(["sqlfluff:settings-file"]);
    expect(await notes("setup.cfg", base, `${base}exclude_rules CV05\n`, [3])).toEqual(["sqlfluff:settings-file"]);
    expect(await notes("tox.ini", base, null, [])).toEqual(["sqlfluff:settings-file"]);
    expect(await notes("pyproject.toml", `${PROJECT}\n[tool.ruff]\nline-length = 100\n`, `${PROJECT}\n[tool.ruff\nline-length = 100\n`, [4])).toEqual(["sqlfluff:settings-file", "ruff:settings-file"]);
  });

  // ruff 0.10 and later read requires-python of a pyproject.toml that has no
  // [tool.ruff] table, so a change to it can silence or raise ruff findings.
  it("raises the ruff note when requires-python changes in a pyproject.toml with no [tool.ruff] table, and none for its name", async () => {
    expect(await notes("pyproject.toml", `${PROJECT}requires-python = ">=3.12"\n`, `${PROJECT}requires-python = ">=3.8"\n`, [3])).toEqual(["ruff:settings-file"]);
    expect(await notes("pyproject.toml", PROJECT, '[project]\nname = "service"\n', [2])).toEqual([]);
  });
});

describe("candidate order", () => {
  // Checkov's own report for test/fixtures/trivy/repo: one list of failed
  // checks per framework (terraform, cloudformation, kubernetes).
  const report = JSON.parse(fs.readFileSync(new URL("../test/fixtures/checkov/report.json", import.meta.url), "utf8")) as { check_type: string; results: { failed_checks: unknown[] } }[];
  const files = { "infra/main.tf": "x\n", "cfn/stack.yaml": "x\n", "k8s/pod.yaml": "x\n" };
  const scan = async (printed: typeof report) => {
    const findings = parseCheckovJson(JSON.stringify(printed), "3.3.22").map((f) => ({ ...f, source: "custom:checkov" as const }));
    const { scan: result } = await runScanners({
      repoDir: repo(files),
      changedPaths: Object.keys(files),
      config: config(),
      resolveTool: notInstalled(),
      only: ["custom:checkov"],
      custom: [custom({ source: "custom:checkov", run: async () => ({ findings, error: null, version: null }) })],
    });
    return result.candidates.map((c) => [c.id, c.ruleId, c.filePath, c.lineStart, c.lineEnd, c.message]);
  };

  it("gives the same ids whatever order the scanner printed its findings in (36)", async () => {
    const printed = await scan(report);
    expect(printed).toHaveLength(30);
    // The framework reports in the order Linux's checkov may finish them.
    expect(await scan([...report].reverse())).toEqual(printed);
    // Every list printed backwards, and the frameworks interleaved.
    expect(await scan(report.map((r) => ({ ...r, results: { ...r.results, failed_checks: [...r.results.failed_checks].reverse() } })).reverse())).toEqual(printed);
    // One severity here, so the order is file, line start, line end, rule id.
    const key = (c: (typeof printed)[number]) => [c[2], c[3], c[4], c[1]] as [string, number, number, string];
    const sorted = [...printed].sort((a, b) => {
      const [x, y] = [key(a), key(b)];
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! < y[i]! ? -1 : 1;
      return 0;
    });
    expect(printed.map((c) => c[0])).toEqual(printed.map((_, i) => `c${i + 1}`));
    expect(printed).toEqual(sorted);
  });

  it("keeps the same one of two hits a scanner repeats with one rule on one span (37)", async () => {
    const dir = repo({ "a.sh": "x\n" });
    const twice = (messages: string[]) =>
      runScanners({
        repoDir: dir,
        changedPaths: ["a.sh"],
        config: config(),
        resolveTool: notInstalled(),
        only: ["custom:demo"],
        custom: [custom({ run: async () => ({ findings: messages.map((message) => finding({ filePath: "a.sh", message })), error: null, version: null }) })],
      }).then((r) => r.scan.candidates.map((c) => c.message));
    expect(await twice(["second wording", "first wording"])).toEqual(["first wording"]);
    expect(await twice(["first wording", "second wording"])).toEqual(["first wording"]);
  });

  it("keeps the higher severity of two hits a scanner repeats with one rule on one span, whatever their messages (38)", async () => {
    const dir = repo({ "a.sh": "x\n" });
    const twice = (hits: Partial<StaticFinding>[]) =>
      runScanners({
        repoDir: dir,
        changedPaths: ["a.sh"],
        config: config(),
        resolveTool: notInstalled(),
        only: ["custom:demo"],
        custom: [custom({ run: async () => ({ findings: hits.map((h) => finding({ filePath: "a.sh", ...h })), error: null, version: null }) })],
      }).then((r) => r.scan.candidates.map((c) => [c.severity, c.message]));
    const high = { severity: "high" as const, message: "Z: the serious wording" };
    const low = { severity: "low" as const, message: "A: the mild wording" };
    expect(await twice([high, low])).toEqual([["high", "Z: the serious wording"]]);
    expect(await twice([low, high])).toEqual([["high", "Z: the serious wording"]]);
  });

  it("runs a custom adapter that has wants() and no paths(), and records it with no file list (39)", async () => {
    const dir = repo({ "a.sh": "x\n" });
    const legacy = (wants: boolean): CustomAdapter => ({
      source: "custom:legacy",
      skipped: null,
      wants: () => wants,
      run: async () => ({ findings: [finding({ source: "custom:legacy", filePath: "a.sh" })], error: null, version: "1.0.0" }),
    });
    const scanWith = (adapter: CustomAdapter) =>
      runScanners({ repoDir: dir, changedPaths: ["a.sh"], coverage: new Map([["a.sh", lines(1)]]), config: config(), resolveTool: notInstalled(), only: ["custom:legacy"], custom: [adapter] });
    const wanted = (await scanWith(legacy(true))).scan;
    expect(wanted.selection?.find((c) => c.scanner === "custom:legacy")).toEqual({ scanner: "custom:legacy", wanted: true, paths: [], projects: [], skip: null });
    expect(wanted.scanners).toEqual([expect.objectContaining({ scanner: "custom:legacy", status: "ran", rawCount: 1, keptCount: 1 })]);
    expect(wanted.trail).toEqual([{ token: "custom:legacy:rule", file: "a.sh", lineStart: 1, lineEnd: 1, severity: "medium", stage: "kept", id: "c1" }]);
    const unwanted = (await scanWith(legacy(false))).scan;
    expect(unwanted.selection?.find((c) => c.scanner === "custom:legacy")).toEqual({ scanner: "custom:legacy", wanted: false, paths: [], projects: [], skip: "nothing to check" });
    expect(unwanted.scanners).toEqual([expect.objectContaining({ scanner: "custom:legacy", status: "no_matching_files" })]);
  });

  it("keeps a scanner failed when it marks its error as a failure beside findings, and keeps the findings (40)", async () => {
    const dir = repo({ "a.sh": "x\n" });
    const partial = (failed: boolean | undefined): CustomAdapter => ({
      source: "custom:partial",
      skipped: null,
      wants: () => true,
      run: async () => ({ findings: [finding({ source: "custom:partial", filePath: "a.sh" })], error: "b: could not type-check", ...(failed === undefined ? {} : { failed }), version: "1.0.0" }),
    });
    const scanWith = (adapter: CustomAdapter) =>
      runScanners({ repoDir: dir, changedPaths: ["a.sh"], coverage: new Map([["a.sh", lines(1)]]), config: config(), resolveTool: notInstalled(), only: ["custom:partial"], custom: [adapter] });
    const failed = (await scanWith(partial(true))).scan;
    expect(failed.scanners).toEqual([expect.objectContaining({ scanner: "custom:partial", status: "failed", reason: "b: could not type-check", rawCount: 1, keptCount: 1 })]);
    expect(failed.candidates.map((c) => c.filePath)).toEqual(["a.sh"]);
    const noted = (await scanWith(partial(undefined))).scan;
    expect(noted.scanners).toEqual([expect.objectContaining({ scanner: "custom:partial", status: "ran", reason: "b: could not type-check" })]);
  });
});

// Failure cases for #227 unanchored osv-scanner routing:
//  - An unanchored advisory in a modified lockfile with line 1 changed becomes a candidate.
//  - An unanchored advisory in a newly added lockfile is lost instead of staying counted.
//  - Omitting or failing baseText falsely counts an unanchored advisory.
//  - An untouched tree lockfile loses its "In the tree before this change." note.
//  - Candidate or ScanResult leaks an internal unanchored property.
describe("unanchored osv-scanner findings routing and notes", () => {
  function stubOsvResolver(dir: string): ResolveTool {
    const bin = path.join(dir, "stub-osv.mjs");
    fs.writeFileSync(bin, [
      `#!${process.execPath}`,
      'const args = process.argv.slice(2);',
      'const files = [];',
      'for (let i = 0; i < args.length; i++) if (args[i] === "--lockfile" && args[i + 1]) files.push(args[i + 1]);',
      'const results = files.map((file) => ({',
      '  source: { path: file },',
      '  packages: [{ package: { name: "ghost-pkg", version: "1.0.0", ecosystem: "npm" }, vulnerabilities: [{ id: "GHSA-ghost-0001", summary: "Ghost bug", database_specific: { severity: "HIGH" } }], groups: [] }],',
      '}));',
      'process.stdout.write(JSON.stringify({ results }));',
      'process.exit(1);',
    ].join("\n"));
    fs.chmodSync(bin, 0o755);
    return async (scanner) =>
      scanner === "osv-scanner"
        ? { ok: true, tool: { path: bin, version: "2.6.0", env: {} } }
        : { ok: false, status: "not_installed", reason: `${scanner} is not installed` };
  }

  const EMPTY_LOCK = JSON.stringify({ name: "tiny", lockfileVersion: 3, packages: {} }, null, 2) + "\n";
  function changeFor(filePath: string): Change {
    return {
      repoRoot: "/tmp/repo",
      baseRef: "origin/main",
      baseSha: "0".repeat(40),
      id: "0".repeat(64),
      shortId: "0".repeat(12),
      files: [{ path: filePath, status: "modified", oldPath: null, binary: false }],
      changedPaths: [filePath],
      coverage: new Map([[filePath, lines(1)]]),
      deletionPoints: new Map(),
      diff: "",
      notReviewed: [],
      stats: { files: 1, additions: 1, deletions: 0 },
    };
  }

  it("moves a modified unanchored advisory to outside with the changed-lockfile note, and drops it without inventory", async () => {
    const dir = repo({ "package-lock.json": EMPTY_LOCK });
    const resolveTool = stubOsvResolver(dir);
    const { scan } = await runScanners({
      repoDir: dir,
      changedPaths: ["package-lock.json"],
      inventory: ["package-lock.json"],
      coverage: new Map([["package-lock.json", lines(1)]]),
      baseText: async () => "{}",
      config: config(),
      resolveTool,
      only: ["osv-scanner"],
    });
    expect(scan.candidates).toEqual([]);
    expect(scan.outside).toEqual([expect.objectContaining({ filePath: "package-lock.json", lineStart: 1, lineEnd: 1, ruleId: "GHSA-ghost-0001" })]);
    expect(Object.keys(scan)).not.toContain("unanchoredOutside");
    expect(Object.keys(scan.outside![0]!)).not.toContain("unanchored");
    const report = scanReport({ change: changeFor("package-lock.json"), scan, config: config() });
    expect(report.outside_change).toEqual([
      expect.objectContaining({
        file_path: "package-lock.json",
        title: "GHSA-ghost-0001",
        notes: ["OpenQodex matched no changed line of this lockfile to this advisory."],
      }),
    ]);

    const noInv = (await runScanners({
      repoDir: dir,
      changedPaths: ["package-lock.json"],
      coverage: new Map([["package-lock.json", lines(1)]]),
      baseText: async () => "{}",
      config: config(),
      resolveTool,
      only: ["osv-scanner"],
    })).scan;
    expect(noInv.candidates).toEqual([]);
    expect(noInv.outside).toBeUndefined();
    expect(noInv.trail).toEqual([expect.objectContaining({ token: "osv-scanner:GHSA-ghost-0001", stage: "changed-lines" })]);
  });

  it("keeps an unanchored advisory counted on a whole-added lockfile and on --all, and treats missing or failing baseText as not added", async () => {
    const dir = repo({ "package-lock.json": EMPTY_LOCK });
    const resolveTool = stubOsvResolver(dir);

    const added = (await runScanners({
      repoDir: dir,
      changedPaths: ["package-lock.json"],
      inventory: ["package-lock.json"],
      coverage: new Map([["package-lock.json", lines(1)]]),
      baseText: async () => null,
      config: config(),
      resolveTool,
      only: ["osv-scanner"],
    })).scan;
    expect(added.candidates).toEqual([expect.objectContaining({ filePath: "package-lock.json", lineStart: 1, lineEnd: 1, ruleId: "GHSA-ghost-0001" })]);
    expect(Object.keys(added.candidates[0]!)).not.toContain("unanchored");
    expect(added.outside).toBeUndefined();

    for (const baseText of [undefined, async () => { throw new Error("git show failed"); }]) {
      const unproved = (await runScanners({
        repoDir: dir,
        changedPaths: ["package-lock.json"],
        inventory: ["package-lock.json"],
        coverage: new Map([["package-lock.json", lines(1)]]),
        ...(baseText ? { baseText } : {}),
        config: config(),
        resolveTool,
        only: ["osv-scanner"],
      })).scan;
      expect(unproved.candidates).toEqual([]);
      expect(unproved.outside).toHaveLength(1);
    }

    const whole = (await runScanners({
      repoDir: dir,
      changedPaths: ["package-lock.json"],
      config: config(),
      resolveTool,
      only: ["osv-scanner"],
    })).scan;
    expect(whole.candidates).toHaveLength(1);
    expect(whole.outside).toBeUndefined();
  });

  it("keeps the tree note for an unanchored advisory in an untouched lockfile", async () => {
    const dir = repo({ "app.js": "export const x = 1;\n", "package-lock.json": EMPTY_LOCK });
    const resolveTool = stubOsvResolver(dir);
    const { scan } = await runScanners({
      repoDir: dir,
      changedPaths: ["app.js"],
      inventory: ["package-lock.json"],
      coverage: new Map([["app.js", lines(1)]]),
      baseText: async () => null,
      config: config(),
      resolveTool,
      only: ["osv-scanner"],
    });
    expect(scan.candidates).toEqual([]);
    expect(scan.outside).toHaveLength(1);
    const report = scanReport({ change: changeFor("app.js"), scan, config: config() });
    expect(report.outside_change).toEqual([
      expect.objectContaining({
        file_path: "package-lock.json",
        notes: ["In the tree before this change."],
      }),
    ]);
  });
});

describe("settings file path matching and brakeman ignore files", () => {
  // Combination table for issue #45: matchesSettingsFile, isSettingsFilePath,
  // and settingsFindings across multi-segment anyFolder paths, lookalikes,
  // root-only entries, fixture folders, and scanners.disable.
  const matchCases: { filePath: string; entry: { path: string; anyFolder?: true }; expected: boolean }[] = [
    { filePath: "config/brakeman.ignore", entry: { path: "config/brakeman.ignore", anyFolder: true }, expected: true },
    { filePath: "backend/config/brakeman.ignore", entry: { path: "config/brakeman.ignore", anyFolder: true }, expected: true },
    { filePath: "apps/api/config/brakeman.ignore", entry: { path: "config/brakeman.ignore", anyFolder: true }, expected: true },
    { filePath: "brakeman.ignore", entry: { path: "config/brakeman.ignore", anyFolder: true }, expected: false },
    { filePath: "myconfig/brakeman.ignore", entry: { path: "config/brakeman.ignore", anyFolder: true }, expected: false },
    { filePath: "config/brakeman.yml", entry: { path: "config/brakeman.ignore", anyFolder: true }, expected: false },
    { filePath: ".github/actionlint.yaml", entry: { path: ".github/actionlint.yaml" }, expected: true },
    { filePath: "sub/.github/actionlint.yaml", entry: { path: ".github/actionlint.yaml" }, expected: false },
    { filePath: "ruff.toml", entry: { path: "ruff.toml", anyFolder: true }, expected: true },
    { filePath: "sub/ruff.toml", entry: { path: "ruff.toml", anyFolder: true }, expected: true },
    { filePath: "myruff.toml", entry: { path: "ruff.toml", anyFolder: true }, expected: false },
  ];

  for (const row of matchCases) {
    it(`matchesSettingsFile(${row.filePath}, ${row.entry.path}, anyFolder=${row.entry.anyFolder ?? false}) is ${row.expected} (41)`, () => {
      expect(matchesSettingsFile(row.filePath, row.entry)).toBe(row.expected);
    });
  }

  it("isSettingsFilePath matches root and nested config/brakeman.ignore and rejects lookalikes and root-only nested paths (41)", () => {
    expect(isSettingsFilePath("config/brakeman.ignore")).toBe(true);
    expect(isSettingsFilePath("backend/config/brakeman.ignore")).toBe(true);
    expect(isSettingsFilePath("apps/api/config/brakeman.ignore")).toBe(true);
    expect(isSettingsFilePath("brakeman.ignore")).toBe(false);
    expect(isSettingsFilePath("myconfig/brakeman.ignore")).toBe(false);
    expect(isSettingsFilePath("config/brakeman.yml")).toBe(false);
    expect(isSettingsFilePath(".github/actionlint.yaml")).toBe(true);
    expect(isSettingsFilePath("sub/.github/actionlint.yaml")).toBe(false);
    expect(isSettingsFilePath("sub/.gitleaks.toml")).toBe(false);
  });

  const cases: { label: string; filePath: string; disabledScanners?: BuiltinScanner[]; expected: string[] }[] = [
    { label: "root config/brakeman.ignore", filePath: "config/brakeman.ignore", expected: ["brakeman:settings-file config/brakeman.ignore"] },
    { label: "nested backend/config/brakeman.ignore", filePath: "backend/config/brakeman.ignore", expected: ["brakeman:settings-file backend/config/brakeman.ignore"] },
    { label: "deep apps/api/config/brakeman.ignore", filePath: "apps/api/config/brakeman.ignore", expected: ["brakeman:settings-file apps/api/config/brakeman.ignore"] },
    { label: "bare brakeman.ignore", filePath: "brakeman.ignore", expected: [] },
    { label: "partial folder myconfig/brakeman.ignore", filePath: "myconfig/brakeman.ignore", expected: [] },
    { label: "overridden config/brakeman.yml", filePath: "config/brakeman.yml", expected: [] },
    { label: "root-only .github/actionlint.yaml", filePath: ".github/actionlint.yaml", expected: ["actionlint:settings-file .github/actionlint.yaml"] },
    { label: "nested root-only sub/.github/actionlint.yaml", filePath: "sub/.github/actionlint.yaml", expected: [] },
    { label: "fixture folder fixtures/config/brakeman.ignore kept", filePath: "fixtures/config/brakeman.ignore", expected: ["brakeman:settings-file fixtures/config/brakeman.ignore"] },
    { label: "disabled brakeman omits config/brakeman.ignore", filePath: "config/brakeman.ignore", disabledScanners: ["brakeman"], expected: [] },
  ];

  for (const row of cases) {
    it(`settingsFindings handles ${row.label} (41)`, async () => {
      const dir = repo({ [row.filePath]: "{}\n" });
      const { scan } = await runScanners({
        repoDir: dir,
        changedPaths: [row.filePath],
        coverage: new Map([[row.filePath, lines(1)]]),
        config: config({ disabledScanners: row.disabledScanners ?? [], includeFixtures: false }),
        resolveTool: notInstalled(),
      });
      const got = scan.candidates.filter((c) => c.ruleId === "settings-file").map((c) => `${c.token} ${c.filePath}`);
      expect(got).toEqual(row.expected);
    });
  }
});

describe("bounded scanner pool", () => {
  function slowCustom(
    index: number,
    delayMs: number,
    tracker: { live: number; maxLive: number },
  ): CustomAdapter {
    const source = `custom:slow-${index}` as const;
    return {
      source,
      skipped: null,
      wants: () => true,
      paths: (changedPaths) => changedPaths,
      run: async () => {
        tracker.live += 1;
        tracker.maxLive = Math.max(tracker.maxLive, tracker.live);
        try {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        } finally {
          tracker.live -= 1;
        }
        return {
          version: "1.0.0",
          error: null,
          findings: [
            {
              source,
              ruleId: `rule-${index}`,
              filePath: "app.sql",
              lineStart: index,
              lineEnd: index,
              severity: "medium",
              message: `finding from scanner ${index}`,
              reference: null,
            },
          ],
        };
      },
    };
  }

  it("caps live concurrent scanners to the pool size and preserves deterministic order (46)", async () => {
    const dir = repo({ "app.sql": `${SQL}\n-- line 5\n-- line 6\n` });
    const delays = [90, 70, 50, 30, 15, 5];
    const tracker = { live: 0, maxLive: 0 };
    const custom = delays.map((delay, i) => slowCustom(i + 1, delay, tracker));
    const coverage = new Map([["app.sql", lines(1, 2, 3, 4, 5, 6)]]);

    const bounded = await runScanners({
      repoDir: dir,
      changedPaths: ["app.sql"],
      coverage,
      config: config(),
      resolveTool: notInstalled(),
      only: ["sqllint", ...custom.map((c) => c.source)],
      custom,
      concurrency: 2,
    });

    expect(tracker.maxLive).toBe(2);
    expect(bounded.scan.scanners.map((s) => s.scanner)).toEqual([
      "sqllint",
      "custom:slow-1",
      "custom:slow-2",
      "custom:slow-3",
      "custom:slow-4",
      "custom:slow-5",
      "custom:slow-6",
    ]);

    const widerTracker = { live: 0, maxLive: 0 };
    const widerCustom = delays.map((delay, i) => slowCustom(i + 1, delay, widerTracker));
    const wider = await runScanners({
      repoDir: dir,
      changedPaths: ["app.sql"],
      coverage,
      config: config(),
      resolveTool: notInstalled(),
      only: ["sqllint", ...widerCustom.map((c) => c.source)],
      custom: widerCustom,
      concurrency: 8,
    });

    expect(bounded.scan.candidates).toEqual(wider.scan.candidates);
    expect(bounded.scan.scanners.map((s) => s.scanner)).toEqual(wider.scan.scanners.map((s) => s.scanner));
  });

  it("clamps non-positive concurrency to 1 and falls back on NaN (47)", async () => {
    const dir = repo({ "app.sql": `${SQL}\n` });
    const coverage = new Map([["app.sql", lines(1, 2, 3)]]);

    const clampedTracker = { live: 0, maxLive: 0 };
    const clampedCustom = [1, 2, 3].map((i) => slowCustom(i, 20, clampedTracker));
    const clamped = await runScanners({
      repoDir: dir,
      changedPaths: ["app.sql"],
      coverage,
      config: config(),
      resolveTool: notInstalled(),
      only: clampedCustom.map((c) => c.source),
      custom: clampedCustom,
      concurrency: 0,
    });
    expect(clampedTracker.maxLive).toBe(1);
    expect(clamped.scan.scanners).toHaveLength(3);

    const nanTracker = { live: 0, maxLive: 0 };
    const nanCustom = [1, 2, 3].map((i) => slowCustom(i, 15, nanTracker));
    const fallback = await runScanners({
      repoDir: dir,
      changedPaths: ["app.sql"],
      coverage,
      config: config(),
      resolveTool: notInstalled(),
      only: nanCustom.map((c) => c.source),
      custom: nanCustom,
      concurrency: Number.NaN,
    });
    expect(nanTracker.maxLive).toBeGreaterThanOrEqual(2);
    expect(fallback.scan.scanners).toHaveLength(3);
  });
});

describe("checkout path redaction before clipping (issue 351)", () => {
  it("hides the full checkout root at every offset in a long scanner error, with and without spaces", async () => {
    for (const dirName of ["plain-repo", "john doe repo"]) {
      const parent = repo({});
      const dir = path.join(parent, dirName);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "a.py"), "x = 1\n");
      const real = fs.realpathSync(dir);
      const token = path.basename(parent);

      // Sweep across positions where front-cuts and end-cuts previously split the path.
      for (const pad of [0, 30, 80, 140, 210, 270, 310, 360]) {
        const longError = `ruff exit 2: ${"w".repeat(pad)} ${real}/ruff.toml ${"z".repeat(Math.max(0, 380 - pad))} Cause: bad config`;
        const { scan } = await runScanners({
          repoDir: dir,
          changedPaths: ["a.py"],
          coverage: new Map([["a.py", lines(1)]]),
          config: config(),
          resolveTool: notInstalled(),
          only: ["custom:fake-ruff"],
          custom: [
            custom({
              source: "custom:fake-ruff",
              run: async () => ({ findings: [], error: longError, version: "1.0.0" }),
            }),
          ],
        });
        const reason = scan.scanners.find((s) => s.scanner === "custom:fake-ruff")?.reason ?? "";
        expect(reason.length, `${dirName} pad=${pad}`).toBeLessThanOrEqual(300);
        expect(reason, `${dirName} pad=${pad}`).not.toContain(token);
        expect(reason, `${dirName} pad=${pad}`).not.toContain("john doe");
        expect(reason, `${dirName} pad=${pad}`).toContain("ruff exit 2:");
        expect(reason, `${dirName} pad=${pad}`).toContain("Cause: bad config");
      }
    }
  });

  it("retains finished chunk findings and marks semgrep failed when a later chunk fails (issue 403)", async () => {
    const dir = repo({ "a.py": "eval(x)\n" });
    const binDir = repo({});
    const stateFile = path.join(binDir, "calls.txt");
    const fakeBin = path.join(binDir, "fake-semgrep");
    // Chunk 1 writes a real finding JSON; chunk 2 exits 2 with a failure.
    fs.writeFileSync(
      fakeBin,
      `#!${process.execPath}
const fs = require("node:fs");
const count = fs.existsSync(${JSON.stringify(stateFile)}) ? Number(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8")) : 0;
fs.writeFileSync(${JSON.stringify(stateFile)}, String(count + 1));
if (count === 0) {
  process.stdout.write(JSON.stringify({
    results: [{ check_id: "python.eval", path: "a.py", start: { line: 1 }, end: { line: 1 }, extra: { severity: "ERROR", message: "avoid eval" } }]
  }));
  process.exit(1);
}
process.stderr.write("chunk 2 boom");
process.exit(2);
`,
      { mode: 0o755 },
    );
    // Create enough real files with long relative paths to exceed ARG_BUDGET_BYTES (100 KB) and force 2 chunks.
    const deepRel = Array.from({ length: 4 }, () => "d".repeat(180)).join("/");
    fs.mkdirSync(path.join(dir, deepRel), { recursive: true });
    const changedPaths = ["a.py"];
    for (let i = 0; i < 160; i++) {
      const rel = `${deepRel}/f${String(i).padStart(4, "0")}.py`;
      fs.writeFileSync(path.join(dir, rel), "x = 1\n");
      changedPaths.push(rel);
    }
    const { scan } = await runScanners({
      repoDir: dir,
      changedPaths,
      coverage: new Map([["a.py", lines(1)]]),
      config: config(),
      resolveTool: async (name) =>
        name === "semgrep"
          ? { ok: true, tool: { path: fakeBin, version: "1.94.0", env: {} } }
          : { ok: false, status: "not_installed", reason: "not installed" },
      only: ["semgrep"],
    });
    const summary = scan.scanners.find((s) => s.scanner === "semgrep");
    expect(summary?.status).toBe("failed");
    expect(summary?.reason).toContain("chunk 2 boom");
    expect(summary?.rules).toBeUndefined();
    expect(scan.candidates.some((c) => c.source === "semgrep" && c.ruleId === "python.eval")).toBe(true);
  });
});
