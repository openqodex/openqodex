// Failure cases for issue #570 (base vs head lockfile advisory diffing):
//   a. Pre-existing foo@1.0.0 advisory on a touched block stays a candidate
//      instead of moving to outside.
//   b. One-for-one version bump foo@1.0.0 -> foo@1.0.1 keeping the same
//      advisory at the same severity stays a candidate; or a severity
//      escalation (medium -> high) or flipped alias leader is misclassified.
//   c. Clean foo@2.0.0 in yarn.lock with child range "^1.0.0" hides a newly
//      added vulnerable foo@1.0.0.
//   d. Keeping vulnerable foo@1.0.0 while adding a second vulnerable copy
//      foo@0.9.0 drops 0.9.0 (whether 1.0.0 is touched or untouched), or
//      fails to move 1.0.0 to outside.
//   e. A newly added package bar@2.0.0 with an advisory is moved to outside.
//   f. Added lockfile (baseText null), throwing baseText, missing baseText,
//      oversized baseText, failing base scan or timed-out base scan drops
//      candidates or fails the head scan.
//   g. Pre-existing Cargo.lock advisory emitted by both osv-scanner and
//      cargo-deny leaves either finding in candidates instead of moving both
//      to outside.
//   h. A change with no surviving lockfile advisory (or a whole-repo scan)
//      still spawns a base scan process.
//   i. Combined timeout guard fails to skip the base scan when head uses
//      the timeout budget, letting head + base exceed one OSV_TIMEOUT_MS.

import { makeLineSet } from "../../../tests/line-set.mjs";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { outsideFromScan, parseConfig } from "@openqodex/core";
import type { Change, ResolveTool } from "@openqodex/core";
import { getBaseAdvisoryMap, runOsvScanner } from "../src/adapters/osv-scanner.js";
import { runScanners } from "../src/run.js";
import { scratchAt } from "../src/scratch.js";

afterAll(removeTempDirs);

const CONFIG = parseConfig("").config;

type StubRule = {
  // Substring that must appear in the lockfile text for this package entry to be reported.
  match: string;
  // Substring that must NOT appear in the lockfile text (optional).
  unless?: string;
  pkg: { name: string; version: string; ecosystem: string };
  vulnerabilities: {
    id: string;
    summary: string;
    aliases?: string[];
    database_specific?: { severity: string };
  }[];
  groups?: { ids: string[]; aliases?: string[]; max_severity?: string }[];
};

type StubOsvOptions = {
  repoDir: string;
  headRules: StubRule[];
  baseRules?: StubRule[];
  headDelayMs?: number;
  baseDelayMs?: number;
  baseExitCode?: number;
  baseStdout?: string;
};

// Creates a real Node executable acting as osv-scanner. It reads the real
// lockfile files passed on `--lockfile`, distinguishes head runs (cwd ===
// repoDir) from base runs (cwd in scratch), records every invocation to a log
// file, and prints real osv-scanner JSON.
function makeStubOsv(opts: StubOsvOptions): {
  toolPath: string;
  calls: () => { cwd: string; args: string[] }[];
  resolveTool: ResolveTool;
} {
  const dir = tempDir("oq-stub-osv-");
  const cfgPath = path.join(dir, "config.json");
  const logPath = path.join(dir, "calls.jsonl");
  const binPath = path.join(dir, "stub-osv.mjs");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      repoDir: opts.repoDir,
      headRules: opts.headRules,
      baseRules: opts.baseRules ?? opts.headRules,
      headDelayMs: opts.headDelayMs ?? 0,
      baseDelayMs: opts.baseDelayMs ?? 0,
      baseExitCode: opts.baseExitCode ?? null,
      baseStdout: opts.baseStdout ?? null,
    }),
  );
  writeFileSync(
    binPath,
    [
      `#!${process.execPath}`,
      'import fs from "node:fs";',
      'import path from "node:path";',
      `const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(cfgPath)}, "utf8"));`,
      `const logPath = ${JSON.stringify(logPath)};`,
      "const cwd = process.cwd();",
      "const args = process.argv.slice(2);",
      'fs.appendFileSync(logPath, JSON.stringify({ cwd, args }) + "\\n");',
      "const realCwd = fs.realpathSync(cwd);",
      "const realRepo = fs.realpathSync(cfg.repoDir);",
      "const isBase = realCwd !== realRepo;",
      "const delay = isBase ? cfg.baseDelayMs : cfg.headDelayMs;",
      "if (delay > 0) await new Promise((r) => setTimeout(r, delay));",
      "if (isBase && cfg.baseExitCode !== null) {",
      '  if (cfg.baseStdout !== null) process.stdout.write(cfg.baseStdout);',
      '  process.stderr.write("base scan failure\\n");',
      "  process.exit(cfg.baseExitCode);",
      "}",
      "const files = [];",
      'for (let i = 0; i < args.length; i++) if (args[i] === "--lockfile" && args[i + 1]) files.push(args[i + 1]);',
      "const rules = isBase ? cfg.baseRules : cfg.headRules;",
      "const results = [];",
      "for (const rel of files) {",
      "  const text = fs.readFileSync(path.resolve(cwd, rel), \"utf8\");",
      "  const packages = [];",
      "  for (const rule of rules) {",
      "    if (!text.includes(rule.match)) continue;",
      "    if (rule.unless && text.includes(rule.unless)) continue;",
      "    packages.push({",
      "      package: rule.pkg,",
      "      vulnerabilities: rule.vulnerabilities,",
      "      groups: rule.groups ?? [],",
      "    });",
      "  }",
      "  if (packages.length > 0) results.push({ source: { path: path.resolve(cwd, rel) }, packages });",
      "}",
      "if (results.length === 0) {",
      '  process.stdout.write(JSON.stringify({ results: [] }));',
      "  process.exit(0);",
      "}",
      "process.stdout.write(JSON.stringify({ results }));",
      "process.exit(1);",
    ].join("\n"),
  );
  chmodSync(binPath, 0o755);

  const calls = () => {
    try {
      const raw = readFileSync(logPath, "utf8").trim();
      if (!raw) return [];
      return raw.split("\n").map((line) => JSON.parse(line) as { cwd: string; args: string[] });
    } catch {
      return [];
    }
  };

  const resolveTool: ResolveTool = async (scanner) =>
    scanner === "osv-scanner"
      ? { ok: true, tool: { path: binPath, version: "2.6.0", env: {} } }
      : { ok: false, status: "not_installed", reason: `${scanner} is not installed` };

  return { toolPath: binPath, calls, resolveTool };
}

function makeRepo(files: Record<string, string>): string {
  const dir = tempDir("oq-lockdiff-repo-");
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  return dir;
}

function npmLock(packages: Record<string, Record<string, unknown>>): string {
  return JSON.stringify({ name: "app", version: "1.0.0", lockfileVersion: 3, packages }, null, 2) + "\n";
}

function lineNumberOf(text: string, needle: string): number {
  const idx = text.split("\n").findIndex((l) => l.includes(needle));
  if (idx === -1) throw new Error(`needle not found: ${needle}`);
  return idx + 1;
}

function fooRule(version: string, severity = "HIGH", id = "GHSA-foo-0001", aliases: string[] = ["CVE-2026-0001"]): StubRule {
  return {
    match: `"version": "${version}"`,
    pkg: { name: "foo", version, ecosystem: "npm" },
    vulnerabilities: [{ id, summary: `Vuln in foo@${version}`, aliases, database_specific: { severity } }],
    groups: [{ ids: [id], aliases: [id, ...aliases] }],
  };
}

describe("issue #570: base vs head lockfile advisory diffing", () => {
  it("moves a pre-existing advisory on a touched block to outside, not candidates (a)", async () => {
    const base = npmLock({
      "node_modules/foo": { version: "1.0.0", resolved: "https://registry.npmjs.org/foo/-/foo-1.0.0.tgz" },
    });
    const head = npmLock({
      "node_modules/foo": { version: "1.0.0", resolved: "https://registry.npmjs.org/foo/-/foo-1.0.0.tgz", integrity: "sha512-new" },
    });
    const repoDir = makeRepo({ "package-lock.json": head });
    const stub = makeStubOsv({ repoDir, headRules: [fooRule("1.0.0")] });
    const touchedLine = lineNumberOf(head, '"integrity"');

    const { scan } = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: new Map([["package-lock.json", makeLineSet([touchedLine])]]),
      baseText: async () => base,
      config: CONFIG,
      resolveTool: stub.resolveTool,
      only: ["osv-scanner"],
    });

    expect(scan.candidates).toEqual([]);
    expect(scan.outside).toEqual([
      expect.objectContaining({ filePath: "package-lock.json", ruleId: "GHSA-foo-0001", outsideReason: "base_advisory" }),
    ]);
    const outsideReport = outsideFromScan(scan, {
      files: [{ path: "package-lock.json", status: "modified", binary: false, additions: 1, deletions: 1, hunks: [] }],
    } as unknown as Change);
    expect(outsideReport[0]?.notes).toEqual(["Already in the base lockfile before this change."]);
    expect(Object.keys(scan.outside![0]!)).not.toContain("dependencyFact");
    expect(stub.calls()).toHaveLength(2);
  });

  it("moves a one-for-one version bump keeping the same advisory at the same severity to outside, but reports severity escalation and handles alias leader flips (b)", async () => {
    const base = npmLock({ "node_modules/foo": { version: "1.0.0" } });
    const head = npmLock({ "node_modules/foo": { version: "1.0.1" } });
    const repoDir = makeRepo({ "package-lock.json": head });
    const versionLine = lineNumberOf(head, '"version": "1.0.1"');

    // Same severity: pre-existing -> outside.
    const sameSev = makeStubOsv({
      repoDir,
      headRules: [fooRule("1.0.1", "HIGH")],
      baseRules: [fooRule("1.0.0", "HIGH")],
    });
    const sameResult = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: new Map([["package-lock.json", makeLineSet([versionLine])]]),
      baseText: async () => base,
      config: CONFIG,
      resolveTool: sameSev.resolveTool,
      only: ["osv-scanner"],
    });
    expect(sameResult.scan.candidates).toEqual([]);
    expect(sameResult.scan.outside).toEqual([expect.objectContaining({ ruleId: "GHSA-foo-0001" })]);

    // Severity escalation (MEDIUM in base -> HIGH in head): stays a candidate.
    const escalated = makeStubOsv({
      repoDir,
      headRules: [fooRule("1.0.1", "HIGH")],
      baseRules: [fooRule("1.0.0", "MEDIUM")],
    });
    const escalatedResult = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: new Map([["package-lock.json", makeLineSet([versionLine])]]),
      baseText: async () => base,
      config: CONFIG,
      resolveTool: escalated.resolveTool,
      only: ["osv-scanner"],
    });
    expect(escalatedResult.scan.candidates).toEqual([expect.objectContaining({ ruleId: "GHSA-foo-0001", severity: "high" })]);
    expect(escalatedResult.scan.outside).toBeUndefined();

    // Alias group leader flipped between base (GHSA-a) and head (GHSA-b): still pre-existing.
    const flipped = makeStubOsv({
      repoDir,
      baseRules: [
        {
          match: '"version": "1.0.0"',
          pkg: { name: "foo", version: "1.0.0", ecosystem: "npm" },
          vulnerabilities: [
            { id: "GHSA-flip-a", summary: "Alias A", database_specific: { severity: "HIGH" } },
            { id: "GHSA-flip-b", summary: "Alias B", database_specific: { severity: "HIGH" } },
          ],
          groups: [{ ids: ["GHSA-flip-a", "GHSA-flip-b"], aliases: ["CVE-2026-9999"] }],
        },
      ],
      headRules: [
        {
          match: '"version": "1.0.1"',
          pkg: { name: "foo", version: "1.0.1", ecosystem: "npm" },
          vulnerabilities: [
            { id: "GHSA-flip-b", summary: "Alias B", database_specific: { severity: "HIGH" } },
            { id: "GHSA-flip-a", summary: "Alias A", database_specific: { severity: "HIGH" } },
          ],
          groups: [{ ids: ["GHSA-flip-b", "GHSA-flip-a"], aliases: ["CVE-2026-9999"] }],
        },
      ],
    });
    const flippedResult = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: new Map([["package-lock.json", makeLineSet([versionLine])]]),
      baseText: async () => base,
      config: CONFIG,
      resolveTool: flipped.resolveTool,
      only: ["osv-scanner"],
    });
    expect(flippedResult.scan.candidates).toEqual([]);
    expect(flippedResult.scan.outside).toEqual([expect.objectContaining({ ruleId: "GHSA-flip-b" })]);
  });

  it("keeps newly added vulnerable foo@1.0.0 in yarn.lock as a candidate when base only held clean foo@2.0.0 referencing ^1.0.0 (c)", async () => {
    const base = [
      "# yarn lockfile v1",
      "",
      "foo@^2.0.0:",
      '  version "2.0.0"',
      '  resolved "https://registry.yarnpkg.com/foo/-/foo-2.0.0.tgz"',
      "  dependencies:",
      '    child "^1.0.0"',
      "",
    ].join("\n");
    const head = [
      base,
      "foo@^1.0.0:",
      '  version "1.0.0"',
      '  resolved "https://registry.yarnpkg.com/foo/-/foo-1.0.0.tgz"',
      "",
    ].join("\n");
    const repoDir = makeRepo({ "yarn.lock": head });
    const stub = makeStubOsv({
      repoDir,
      headRules: [
        {
          match: 'version "1.0.0"',
          pkg: { name: "foo", version: "1.0.0", ecosystem: "npm" },
          vulnerabilities: [{ id: "GHSA-foo-0001", summary: "Vuln in foo@1.0.0", database_specific: { severity: "HIGH" } }],
          groups: [{ ids: ["GHSA-foo-0001"] }],
        },
      ],
    });
    const addedLine = lineNumberOf(head, 'version "1.0.0"');

    const { scan } = await runScanners({
      repoDir,
      changedPaths: ["yarn.lock"],
      coverage: new Map([["yarn.lock", makeLineSet([addedLine])]]),
      baseText: async () => base,
      config: CONFIG,
      resolveTool: stub.resolveTool,
      only: ["osv-scanner"],
    });

    expect(scan.candidates).toEqual([expect.objectContaining({ filePath: "yarn.lock", ruleId: "GHSA-foo-0001" })]);
    expect(scan.outside).toBeUndefined();
    expect(stub.calls()).toHaveLength(2);
  });

  it("keeps an added second vulnerable copy foo@0.9.0 as a candidate while moving pre-existing foo@1.0.0 to outside (d)", async () => {
    const base = npmLock({
      "node_modules/foo": { version: "1.0.0" },
    });
    const head = npmLock({
      "node_modules/foo": { version: "1.0.0", integrity: "sha512-touched" },
      "node_modules/bar/node_modules/foo": { version: "0.9.0" },
    });
    const repoDir = makeRepo({ "package-lock.json": head });
    const stub = makeStubOsv({
      repoDir,
      headRules: [fooRule("1.0.0"), fooRule("0.9.0")],
    });
    const line100 = lineNumberOf(head, '"integrity"');
    const line090 = lineNumberOf(head, '"version": "0.9.0"');

    // Both 1.0.0 and 0.9.0 are in coverage.
    const bothTouched = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: new Map([["package-lock.json", makeLineSet([line100, line090])]]),
      baseText: async () => base,
      config: CONFIG,
      resolveTool: stub.resolveTool,
      only: ["osv-scanner"],
    });
    expect(bothTouched.scan.candidates).toHaveLength(1);
    expect(bothTouched.scan.candidates[0]?.message).toContain("foo@0.9.0");
    expect(bothTouched.scan.outside).toHaveLength(1);
    expect(bothTouched.scan.outside![0]?.message).toContain("foo@1.0.0");

    // Only 0.9.0 is in coverage while 1.0.0 stays untouched in head.
    const onlyAddedTouched = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      inventory: ["package-lock.json"],
      coverage: new Map([["package-lock.json", makeLineSet([line090])]]),
      baseText: async () => base,
      config: CONFIG,
      resolveTool: stub.resolveTool,
      only: ["osv-scanner"],
    });
    expect(onlyAddedTouched.scan.candidates).toHaveLength(1);
    expect(onlyAddedTouched.scan.candidates[0]?.message).toContain("foo@0.9.0");
    expect(onlyAddedTouched.scan.outside).toHaveLength(1);
    expect(onlyAddedTouched.scan.outside![0]?.message).toContain("foo@1.0.0");
  });

  it("keeps a newly added package bar@2.0.0 with an advisory as a candidate (e)", async () => {
    const base = npmLock({
      "node_modules/foo": { version: "1.0.0" },
    });
    const head = npmLock({
      "node_modules/foo": { version: "1.0.0", integrity: "sha512-touched" },
      "node_modules/bar": { version: "2.0.0" },
    });
    const repoDir = makeRepo({ "package-lock.json": head });
    const stub = makeStubOsv({
      repoDir,
      headRules: [
        fooRule("1.0.0"),
        {
          match: '"version": "2.0.0"',
          pkg: { name: "bar", version: "2.0.0", ecosystem: "npm" },
          vulnerabilities: [{ id: "GHSA-bar-0001", summary: "Vuln in bar", database_specific: { severity: "CRITICAL" } }],
          groups: [{ ids: ["GHSA-bar-0001"] }],
        },
      ],
    });
    const lineFoo = lineNumberOf(head, '"integrity"');
    const lineBar = lineNumberOf(head, '"version": "2.0.0"');

    const { scan } = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: new Map([["package-lock.json", makeLineSet([lineFoo, lineBar])]]),
      baseText: async () => base,
      config: CONFIG,
      resolveTool: stub.resolveTool,
      only: ["osv-scanner"],
    });

    expect(scan.candidates).toEqual([expect.objectContaining({ ruleId: "GHSA-bar-0001" })]);
    expect(scan.outside).toEqual([expect.objectContaining({ ruleId: "GHSA-foo-0001" })]);
  });

  it("keeps all advisories as candidates when baseText is null, throws, missing, oversized, or when the base scan fails or times out (f)", async () => {
    const base = npmLock({ "node_modules/foo": { version: "1.0.0" } });
    const head = npmLock({ "node_modules/foo": { version: "1.0.0", integrity: "sha512-x" } });
    const repoDir = makeRepo({ "package-lock.json": head });
    const touched = new Map([["package-lock.json", makeLineSet([lineNumberOf(head, '"integrity"')])]]);

    // Added lockfile (baseText returns null): 0 base scans, stays candidate.
    const addedStub = makeStubOsv({ repoDir, headRules: [fooRule("1.0.0")] });
    const added = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: touched,
      baseText: async () => null,
      config: CONFIG,
      resolveTool: addedStub.resolveTool,
      only: ["osv-scanner"],
    });
    expect(added.scan.candidates).toEqual([expect.objectContaining({ ruleId: "GHSA-foo-0001" })]);
    expect(added.scan.outside).toBeUndefined();
    expect(addedStub.calls()).toHaveLength(1);

    // Throwing baseText: 0 base scans, stays candidate.
    const throwingStub = makeStubOsv({ repoDir, headRules: [fooRule("1.0.0")] });
    const throwing = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: touched,
      baseText: async () => {
        throw new Error("git show failed");
      },
      config: CONFIG,
      resolveTool: throwingStub.resolveTool,
      only: ["osv-scanner"],
    });
    expect(throwing.scan.candidates).toEqual([expect.objectContaining({ ruleId: "GHSA-foo-0001" })]);
    expect(throwingStub.calls()).toHaveLength(1);

    // Missing baseText: 0 base scans, stays candidate.
    const missingStub = makeStubOsv({ repoDir, headRules: [fooRule("1.0.0")] });
    const missing = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: touched,
      config: CONFIG,
      resolveTool: missingStub.resolveTool,
      only: ["osv-scanner"],
    });
    expect(missing.scan.candidates).toEqual([expect.objectContaining({ ruleId: "GHSA-foo-0001" })]);
    expect(missingStub.calls()).toHaveLength(1);

    // Oversized baseText (over fileBytes cap): 0 base scans, no base advisory map.
    const oversizedStub = makeStubOsv({ repoDir, headRules: [fooRule("1.0.0")] });
    const oversizedRes = await runOsvScanner({
      repoDir,
      changedPaths: ["package-lock.json"],
      tool: { path: oversizedStub.toolPath, version: "2.6.0", env: {} },
      coverage: touched,
      baseText: async () => `${base}${" ".repeat(200)}`,
      lockfileLimits: { fileBytes: Buffer.byteLength(head, "utf8") + 10 },
    });
    expect(oversizedRes.error).toBeNull();
    expect(oversizedRes.findings).toHaveLength(1);
    expect(getBaseAdvisoryMap(oversizedRes)).toBeUndefined();
    expect(oversizedStub.calls()).toHaveLength(1);

    // Failing base scan (non-zero exit with empty stdout): head succeeds, stays candidate.
    const failingBase = makeStubOsv({ repoDir, headRules: [fooRule("1.0.0")], baseExitCode: 2, baseStdout: "" });
    const failed = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: touched,
      baseText: async () => base,
      config: CONFIG,
      resolveTool: failingBase.resolveTool,
      only: ["osv-scanner"],
    });
    expect(failed.scan.scanners[0]).toMatchObject({ scanner: "osv-scanner", status: "ran" });
    expect(failed.scan.candidates).toEqual([expect.objectContaining({ ruleId: "GHSA-foo-0001" })]);
    expect(failed.scan.outside).toBeUndefined();
    expect(failingBase.calls()).toHaveLength(2);

    // Timed-out base scan: head succeeds, no base advisory map attached.
    const timedOutBase = makeStubOsv({ repoDir, headRules: [fooRule("1.0.0")], baseDelayMs: 5_000 });
    const timedOutRes = await runOsvScanner({
      repoDir,
      changedPaths: ["package-lock.json"],
      tool: { path: timedOutBase.toolPath, version: "2.6.0", env: {} },
      coverage: touched,
      baseText: async () => base,
      timeoutMs: 1_500,
    });
    expect(timedOutRes.error).toBeNull();
    expect(timedOutRes.findings).toHaveLength(1);
    expect(getBaseAdvisoryMap(timedOutRes)).toBeUndefined();
    expect(timedOutBase.calls()).toHaveLength(2);
  });

  it("moves a pre-existing Cargo.lock advisory emitted by both osv-scanner and cargo-deny to outside (g)", async () => {
    const cargoLock = readFileSync(new URL("./fixtures/cargo-deny/Cargo.lock.txt", import.meta.url), "utf8");
    const checkJsonl = readFileSync(new URL("./fixtures/cargo-deny/check.jsonl", import.meta.url), "utf8");
    const repoDir = makeRepo({
      "Cargo.toml": '[workspace]\nmembers = []\n\n[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
      "Cargo.lock": cargoLock,
    });
    const scratchRoot = tempDir("oq-cargo-scratch-");

    // Stub osv-scanner reporting RUSTSEC-2021-0003 on smallvec@1.6.0 (matching check.jsonl).
    const osvStub = makeStubOsv({
      repoDir,
      headRules: [
        {
          match: 'name = "smallvec"\nversion = "1.6.0"',
          pkg: { name: "smallvec", version: "1.6.0", ecosystem: "crates.io" },
          vulnerabilities: [
            {
              id: "GHSA-43w2-9j62-hq99",
              summary: "Buffer overflow in SmallVec",
              aliases: ["CVE-2021-25900", "RUSTSEC-2021-0003"],
              database_specific: { severity: "CRITICAL" },
            },
            {
              id: "RUSTSEC-2021-0003",
              summary: "Buffer overflow in SmallVec",
              aliases: ["CVE-2021-25900", "GHSA-43w2-9j62-hq99"],
              database_specific: { severity: "HIGH" },
            },
          ],
          groups: [{ ids: ["GHSA-43w2-9j62-hq99", "RUSTSEC-2021-0003"], aliases: ["CVE-2021-25900"], max_severity: "9.8" }],
        },
      ],
    });

    // Stub cargo + cargo-deny returning the real check.jsonl fixture.
    const binDir = tempDir("oq-stub-cargo-deny-");
    const fakeCargo = path.join(binDir, "cargo");
    writeFileSync(fakeCargo, `#!/bin/sh\necho '{"packages":[]}'\n`);
    chmodSync(fakeCargo, 0o755);

    const fakeCargoDeny = path.join(binDir, "cargo-deny");
    const checkFixturePath = path.join(binDir, "check.jsonl");
    writeFileSync(checkFixturePath, checkJsonl);
    writeFileSync(
      fakeCargoDeny,
      [
        `#!${process.execPath}`,
        'import fs from "node:fs";',
        "const args = process.argv.slice(2);",
        'if (args.includes("fetch")) process.exit(0);',
        `process.stderr.write(fs.readFileSync(${JSON.stringify(checkFixturePath)}, "utf8"));`,
        "process.exit(1);",
      ].join("\n"),
    );
    chmodSync(fakeCargoDeny, 0o755);

    const resolveTool: ResolveTool = async (scanner) => {
      if (scanner === "osv-scanner") return { ok: true, tool: { path: osvStub.toolPath, version: "2.6.0", env: {} } };
      if (scanner === "cargo-deny") return { ok: true, tool: { path: fakeCargoDeny, version: "0.18.0", env: { CARGO: fakeCargo } } };
      return { ok: false, status: "not_installed", reason: `${scanner} is not installed` };
    };

    // Touch smallvec's lines in Cargo.lock (lines 15-16 in Cargo.lock.txt).
    const smallvecNameLine = lineNumberOf(cargoLock, 'name = "smallvec"');
    const { scan } = await runScanners({
      repoDir,
      changedPaths: ["Cargo.lock"],
      coverage: new Map([["Cargo.lock", makeLineSet([smallvecNameLine, smallvecNameLine + 1])]]),
      baseText: async () => cargoLock,
      config: CONFIG,
      resolveTool,
      only: ["osv-scanner", "cargo-deny"],
      scratchRoot,
    });

    expect(scan.candidates).toEqual([]);
    expect(scan.outside?.map((c) => `${c.source}:${c.ruleId}`).sort()).toEqual([
      "cargo-deny:RUSTSEC-2021-0003",
      "osv-scanner:RUSTSEC-2021-0003",
    ]);

    // Medium-severity base advisory: cargo-deny still hardcodes "high", so both
    // twins must still move to outside instead of leaving cargo-deny counted.
    const osvMediumStub = makeStubOsv({
      repoDir,
      headRules: [
        {
          match: 'name = "smallvec"\nversion = "1.6.0"',
          pkg: { name: "smallvec", version: "1.6.0", ecosystem: "crates.io" },
          vulnerabilities: [
            {
              id: "RUSTSEC-2021-0003",
              summary: "Medium advisory in SmallVec",
              aliases: ["CVE-2021-25900"],
              database_specific: { severity: "MODERATE" },
            },
          ],
          groups: [{ ids: ["RUSTSEC-2021-0003"], aliases: ["CVE-2021-25900"], max_severity: "5.3" }],
        },
      ],
    });
    const resolveMediumTool: ResolveTool = async (scanner) => {
      if (scanner === "osv-scanner") return { ok: true, tool: { path: osvMediumStub.toolPath, version: "2.6.0", env: {} } };
      if (scanner === "cargo-deny") return { ok: true, tool: { path: fakeCargoDeny, version: "0.18.0", env: { CARGO: fakeCargo } } };
      return { ok: false, status: "not_installed", reason: `${scanner} is not installed` };
    };
    const { scan: mediumScan } = await runScanners({
      repoDir,
      changedPaths: ["Cargo.lock"],
      coverage: new Map([["Cargo.lock", makeLineSet([smallvecNameLine, smallvecNameLine + 1])]]),
      baseText: async () => cargoLock,
      config: CONFIG,
      resolveTool: resolveMediumTool,
      only: ["osv-scanner", "cargo-deny"],
      scratchRoot: tempDir("oq-cargo-med-scratch-"),
    });
    expect(mediumScan.candidates).toEqual([]);
    expect(mediumScan.outside?.map((c) => `${c.source}:${c.ruleId}`).sort()).toEqual([
      "cargo-deny:RUSTSEC-2021-0003",
      "osv-scanner:RUSTSEC-2021-0003",
    ]);
  });

  it("starts zero base scans when no head lockfile advisory overlaps coverage or on a whole-repo scan (h)", async () => {
    const head = npmLock({
      "node_modules/foo": { version: "1.0.0" },
      "node_modules/safe": { version: "3.0.0" },
    });
    const repoDir = makeRepo({ "package-lock.json": head });
    const safeLine = lineNumberOf(head, '"version": "3.0.0"');

    // Untouched vulnerable entry: coverage only hits safe@3.0.0.
    const untouchedStub = makeStubOsv({ repoDir, headRules: [fooRule("1.0.0")] });
    let baseReads = 0;
    const untouched = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: new Map([["package-lock.json", makeLineSet([safeLine])]]),
      baseText: async () => {
        baseReads++;
        return head;
      },
      config: CONFIG,
      resolveTool: untouchedStub.resolveTool,
      only: ["osv-scanner"],
    });
    expect(untouched.scan.candidates).toEqual([]);
    expect(untouchedStub.calls()).toHaveLength(1);
    expect(baseReads).toBe(0);

    // Clean lockfile (zero head advisories at all): zero base scans.
    const cleanStub = makeStubOsv({ repoDir, headRules: [] });
    await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: new Map([["package-lock.json", makeLineSet([1, safeLine])]]),
      baseText: async () => {
        baseReads++;
        return head;
      },
      config: CONFIG,
      resolveTool: cleanStub.resolveTool,
      only: ["osv-scanner"],
    });
    expect(cleanStub.calls()).toHaveLength(1);
    expect(baseReads).toBe(0);

    // Whole-repo scan (coverage omitted): zero base scans.
    const wholeStub = makeStubOsv({ repoDir, headRules: [fooRule("1.0.0")] });
    const whole = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      baseText: async () => {
        baseReads++;
        return head;
      },
      config: CONFIG,
      resolveTool: wholeStub.resolveTool,
      only: ["osv-scanner"],
    });
    expect(whole.scan.candidates).toEqual([expect.objectContaining({ ruleId: "GHSA-foo-0001" })]);
    expect(wholeStub.calls()).toHaveLength(1);
    expect(baseReads).toBe(0);
  });

  it("skips the base scan when head consumes the timeout budget so total time stays within one budget (i)", async () => {
    const head = npmLock({ "node_modules/foo": { version: "1.0.0", integrity: "sha512-x" } });
    const repoDir = makeRepo({ "package-lock.json": head });
    const touched = new Map([["package-lock.json", makeLineSet([lineNumberOf(head, '"integrity"')])]]);
    const timeoutMs = 1_500;
    // Head consumes 650 ms, leaving ~850 ms (< 1_000 ms floor), so base scan
    // must be skipped even though baseDelayMs would have overrun the budget.
    const stub = makeStubOsv({
      repoDir,
      headRules: [fooRule("1.0.0")],
      headDelayMs: 650,
      baseDelayMs: 5_000,
    });
    const scratch = scratchAt(tempDir("oq-timeout-scratch-"));
    const started = Date.now();
    const res = await runOsvScanner({
      repoDir,
      changedPaths: ["package-lock.json"],
      tool: { path: stub.toolPath, version: "2.6.0", env: {} },
      coverage: touched,
      baseText: async () => head,
      scratch,
      timeoutMs,
    });
    const elapsed = Date.now() - started;

    expect(res.error).toBeNull();
    expect(res.findings).toHaveLength(1);
    expect(getBaseAdvisoryMap(res)).toBeUndefined();
    expect(stub.calls()).toHaveLength(1);
    expect(elapsed).toBeLessThan(timeoutMs);
  });
});
