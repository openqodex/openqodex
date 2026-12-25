// Failure cases: a rejected changed lockfile loses a valid tree's findings;
// a tree failure loses completed chunks, hides an error, or fails changed findings.
//
// Every case runs the real osv-scanner on a fixed advisory database, never on
// osv.dev: live advisories are withdrawn and merged upstream, and a count read
// from them moved with no change here (issue 293). osv-scanner's own offline
// mode (--offline-vulnerabilities) reads the database from
// $OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY/osv-scalibr/npm/all.zip. The database
// is fixtures/osv-db/npm.json, two lodash advisories that both affect 4.17.15,
// zipped at the start of the file. The adapter's command line is unchanged:
// a two-line script before the binary adds the one flag after `scan source`.
// That nothing but osv.dev is opened in the adapter's own mode stays with
// adapters.subprocess.test.ts.
import { makeLineSet } from "../../../tests/line-set.mjs";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { parseConfig, scanReport } from "@openqodex/core";
import type { ResolvedTool, ToolResolution } from "@openqodex/core";
import { createToolResolver } from "@openqodex/scanners";
import { makeChange } from "../../core/src/test-fixtures.js";
import { getBaseAdvisoryMap, isUnanchoredFinding, runOsvScanner } from "../src/adapters/osv-scanner.js";
import { runScanners } from "../src/run.js";
import { ARG_BUDGET_BYTES } from "../src/exec.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";
import "./subprocess-support.js";

// CRC-32 of the stored zip entry. node:zlib has crc32 only from Node 22.2,
// and the package allows Node 22.0.
function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

afterAll(removeTempDirs);

// The osv-scanner version the toolchain table pins, as the scan row reports it.
const PINNED = (JSON.parse(readFileSync(new URL("../toolchain.json", import.meta.url), "utf8")) as { tools: { "osv-scanner": { version: string } } }).tools["osv-scanner"].version;

// The two advisories of the fixed database, both on lodash 4.17.15.
const ADVISORIES = ["GHSA-35jh-r3h4-6jhm", "GHSA-p6mc-m468-83gw"];

// A zip archive of `files`, stored without compression: the format
// osv-scanner reads its offline database in.
function storedZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, "utf8");
    const nameBytes = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length / 2, 8);
  end.writeUInt16LE(centrals.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// A folder osv-scanner reads as its offline npm database.
function advisoryDatabase(advisories: { id: string }[]): string {
  const db = tempDir("oq-osv-db-");
  mkdirSync(join(db, "osv-scalibr", "npm"), { recursive: true });
  writeFileSync(join(db, "osv-scalibr", "npm", "all.zip"), storedZip(Object.fromEntries(advisories.map((a) => [`${a.id}.json`, JSON.stringify(a)]))));
  return db;
}

let offlineTool: (tool: ResolvedTool) => ResolvedTool = () => { throw new Error("the fixed advisory database is not set up"); };
beforeAll(() => {
  const advisories = JSON.parse(readFileSync(new URL("./fixtures/osv-db/npm.json", import.meta.url), "utf8")) as { id: string }[];
  const db = advisoryDatabase(advisories);
  const bin = tempDir("oq-osv-bin-");
  offlineTool = (tool) => {
    const script = join(bin, "osv-scanner");
    // The flag goes after `scan source`, the only command line the adapter
    // writes; any other line fails loudly (97) instead of going online.
    if (tool.path.includes("'")) throw new Error(`the osv-scanner path holds a single quote: ${tool.path}`);
    writeFileSync(script, `#!/bin/sh\n[ "$1" = scan ] && [ "$2" = source ] || exit 97\nshift 2\nexec '${tool.path}' scan source --offline-vulnerabilities "$@"\n`);
    chmodSync(script, 0o755);
    return { ...tool, path: script, env: { ...tool.env, OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: db } };
  };
});
const installed = createToolResolver({ allowInstall: false, installBudgetMs: null });
// The installed osv-scanner, reading the fixed database.
const installedOnly = () => async (name: Parameters<typeof installed>[0]): Promise<ToolResolution> => {
  const resolved = await installed(name);
  return resolved.ok && name === "osv-scanner" ? { ok: true, tool: offlineTool(resolved.tool) } : resolved;
};
const lock = JSON.stringify({ name: "tiny", lockfileVersion: 3, packages: { "": { name: "tiny" }, "node_modules/lodash": { version: "4.17.15" } } });
const rejected = "broken/package-lock.json";
function plant() {
  const repoDir = tempDir("oq-osv-failures-");
  writeFileSync(join(repoDir, "package-lock.json"), lock);
  mkdirSync(join(repoDir, "broken"));
  writeFileSync(join(repoDir, rejected), "{bad json");
  return repoDir;
}

it("keeps tree advisories beside a rejected changed lockfile in the real adapter and report input", async () => {
  const repoDir = plant();
  const resolveTool = installedOnly();
  const resolved = await resolveTool("osv-scanner");
  expect(resolved.ok).toBe(true);
  if (!resolved.ok) throw new Error(resolved.reason);
  const args = { repoDir, changedPaths: [rejected], treePaths: ["package-lock.json"], tool: resolved.tool };
  const result = await runOsvScanner(args);
  expect(result.error).toMatch(/osv-scanner exit|parse:/);
  expect(result.findings).toContainEqual(expect.objectContaining({ filePath: "package-lock.json", ruleId: "GHSA-35jh-r3h4-6jhm" }));
  const { scan } = await runScanners({ ...args, inventory: [rejected, "package-lock.json"], config: parseConfig("").config, resolveTool, only: ["osv-scanner"] });
  expect(scan.scanners[0]).toMatchObject({ status: "failed", reason: expect.stringContaining("extraction failed") });
  expect(scan.outside).toContainEqual(expect.objectContaining({ filePath: "package-lock.json", ruleId: "GHSA-35jh-r3h4-6jhm" }));
  const report = scanReport({ change: makeChange({ changedPaths: [rejected] }), scan, config: parseConfig("").config });
  expect(report.outside_change).toContainEqual(expect.objectContaining({ title: "GHSA-35jh-r3h4-6jhm" }));
});

it("keeps the pre-change scan without inventory when coverage misses advisories", async () => {
  // Line 1 misses the resolved lodash entry and must drop its advisories:
  // both advisories of the fixed database stop at the changed-lines stage.
  const repoDir = plant();
  writeFileSync(join(repoDir, "package-lock.json"), JSON.stringify(JSON.parse(lock), null, 2));
  const { scan } = await runScanners({ repoDir, changedPaths: ["package-lock.json"], coverage: new Map([["package-lock.json", makeLineSet([1])]]), config: parseConfig("").config, resolveTool: installedOnly(), only: ["osv-scanner"] });
  expect(scan.trail).toEqual(ADVISORIES.map((id) => ({ token: `osv-scanner:${id}`, file: "package-lock.json", lineStart: 8, lineEnd: 9, severity: "high", stage: "changed-lines" })));
  expect(scan).not.toHaveProperty("outside");
  const { durationMs: _duration, resolveMs: _resolve, ...row } = scan.scanners[0]!;
  expect(row).toEqual({ scanner: "osv-scanner", status: "ran", version: PINNED, rawCount: 2, keptCount: 0, files: 1, reason: null, stages: { changedLines: 2, fixtures: 0, rules: 0, merged: 0 } });
  expect(scan.candidates).toEqual([]);
});

it("keeps changed-lockfile candidates when inventory discovery throws", async () => {
  const { scan } = await runScanners({ repoDir: plant(), changedPaths: ["package-lock.json"], coverage: new Map([["package-lock.json", makeLineSet([1])]]), config: parseConfig("").config, resolveTool: installedOnly(), only: ["osv-scanner"],
    inventory: async () => { throw new Error("git ls-files failed: inventory unavailable"); } });
  expect(scan.scanners[0]).toMatchObject({ status: "ran", reason: expect.stringContaining("Repository lockfiles: git ls-files failed: inventory unavailable") });
  expect(scan.candidates).toContainEqual(expect.objectContaining({ ruleId: "GHSA-35jh-r3h4-6jhm" }));
});

it.each([false, true])("keeps completed tree chunks when a later chunk fails, changed lockfile: %s", async (hasChanged) => {
  const repoDir = plant();
  const rel = [...Array.from({ length: 3 }, () => "p".repeat(200)), "package-lock.json"].join("/");
  mkdirSync(dirname(join(repoDir, rel)), { recursive: true });
  writeFileSync(join(repoDir, rel), lock);
  // Fill the first chunk with a real, long path. The rejected file is in
  // the next chunk, so findings can survive only through `completed`.
  const treePaths = [...Array.from({ length: Math.ceil(ARG_BUDGET_BYTES / (Buffer.byteLength(rel) + 1)) }, () => rel), rejected];
  const resolved = await installedOnly()("osv-scanner");
  if (!resolved.ok) throw new Error(resolved.reason);
  const result = await runOsvScanner({ repoDir, changedPaths: hasChanged ? ["package-lock.json"] : [], treePaths, tool: resolved.tool });
  expect(result.findings).toContainEqual(expect.objectContaining({ filePath: rel, ruleId: "GHSA-35jh-r3h4-6jhm" }));
  if (hasChanged) {
    expect(result.error).toBeNull();
    expect(result.note).toMatch(/^Repository lockfiles:/);
    expect(result.findings).toContainEqual(expect.objectContaining({ filePath: "package-lock.json" }));
  } else expect(result.error).toMatch(/^Repository lockfiles:/);
});

it("keeps untouched lodash outside across package-lock Case B and Case C, pnpm, yarn and bun, and counts bumps", async () => {
  const cfg = parseConfig("").config;
  const resolveTool = installedOnly();
  const scanFile = async (rel: string, content: string, changedLines: number[], base: string | null = "{}") => {
    const repoDir = tempDir("oq-osv-anchor-");
    writeFileSync(join(repoDir, rel), content);
    return (await runScanners({
      repoDir,
      changedPaths: [rel],
      inventory: [rel],
      coverage: new Map([[rel, makeLineSet(changedLines)]]),
      baseText: async () => base,
      config: cfg,
      resolveTool,
      only: ["osv-scanner"],
    })).scan;
  };

  // Case B: root dependencies comma edit + sibling added after untouched node_modules/lodash.
  const caseB = JSON.stringify({
    name: "tiny",
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "tiny", version: "1.0.0", dependencies: { lodash: "4.17.15", "lodash-es": "4.18.1" } },
      "node_modules/lodash": { version: "4.17.15", resolved: "https://registry.npmjs.org/lodash/-/lodash-4.17.15.tgz" },
      "node_modules/lodash-es": { version: "4.18.1", resolved: "https://registry.npmjs.org/lodash-es/-/lodash-es-4.18.1.tgz" },
    },
  }, null, 2) + "\n";
  // Changed lines: line 11 (root lodash comma), line 12 (root lodash-es), lines 18-22 (closing brace comma + lodash-es entry).
  const scanB = await scanFile("package-lock.json", caseB, [11, 12, 18, 19, 20, 21, 22]);
  expect(scanB.candidates).toEqual([]);
  expect(scanB.outside?.map((c) => c.ruleId).sort()).toEqual(ADVISORIES);

  // Case C: superstring package at the exact same version 4.17.15.
  const caseC = JSON.stringify({
    name: "tiny",
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": { name: "tiny", version: "1.0.0" },
      "node_modules/lodash": { version: "4.17.15" },
      "node_modules/lodash-es": { version: "4.17.15" },
    },
  }, null, 2) + "\n";
  // Changed lines: line 14 (closing brace comma) and lines 15-17 (node_modules/lodash-es).
  const scanC = await scanFile("package-lock.json", caseC, [14, 15, 16, 17]);
  expect(scanC.candidates).toEqual([]);
  expect(scanC.outside?.map((c) => c.ruleId).sort()).toEqual(ADVISORIES);

  // pnpm-lock.yaml v9: untouched lodash beside added lodash-es, then lodash bumped.
  const pnpm = [
    "lockfileVersion: '9.0'",
    "",
    "importers:",
    "  .:",
    "    dependencies:",
    "      lodash:",
    "        specifier: 4.17.15",
    "        version: 4.17.15",
    "      lodash-es:",
    "        specifier: 4.18.1",
    "        version: 4.18.1",
    "",
    "packages:",
    "  lodash@4.17.15:",
    "    resolution: {integrity: sha512-abc}",
    "  lodash-es@4.18.1:",
    "    resolution: {integrity: sha512-def}",
    "",
  ].join("\n");
  const pnpmOutside = await scanFile("pnpm-lock.yaml", pnpm, [9, 10, 11, 16, 17]);
  expect(pnpmOutside.candidates).toEqual([]);
  expect(pnpmOutside.outside?.map((c) => c.ruleId).sort()).toEqual(ADVISORIES);
  const pnpmBumped = await scanFile("pnpm-lock.yaml", pnpm, [8, 14, 15]);
  expect(pnpmBumped.candidates.map((c) => c.ruleId)).toEqual([ADVISORIES[0]]);
  expect(pnpmBumped.candidates[0]!.message).toContain(ADVISORIES[1]!);
  expect(pnpmBumped.outside).toBeUndefined();

  // yarn.lock: lodash-es added before untouched lodash, then lodash's own version line bumped.
  const yarn = [
    "# yarn lockfile v1",
    "",
    "lodash-es@^4.18.1:",
    '  version "4.18.1"',
    '  resolved "https://registry.yarnpkg.com/lodash-es/-/lodash-es-4.18.1.tgz"',
    "",
    "lodash@^4.17.15:",
    '  version "4.17.15"',
    '  resolved "https://registry.yarnpkg.com/lodash/-/lodash-4.17.15.tgz"',
    "",
  ].join("\n");
  const yarnOutside = await scanFile("yarn.lock", yarn, [3, 4, 5, 6]);
  expect(yarnOutside.candidates).toEqual([]);
  expect(yarnOutside.outside?.map((c) => c.ruleId).sort()).toEqual(ADVISORIES);
  // Only the version line (line 8) inside lodash's entry changed, while header line 7 already carries 4.17.15.
  const yarnBumped = await scanFile("yarn.lock", yarn, [8]);
  expect(yarnBumped.candidates.map((c) => c.ruleId)).toEqual([ADVISORIES[0]]);
  expect(yarnBumped.candidates[0]!.message).toContain(ADVISORIES[1]!);
  expect(yarnBumped.outside).toBeUndefined();

  // bun.lock: untouched lodash beside added lodash-es, then lodash bumped.
  const bun = [
    "{",
    '  "lockfileVersion": 1,',
    '  "workspaces": {',
    '    "": {',
    '      "dependencies": {',
    '        "lodash": "^4.17.15",',
    '        "lodash-es": "^4.18.1",',
    "      },",
    "    },",
    "  },",
    '  "packages": {',
    '    "lodash": ["lodash@4.17.15", "", {}, "sha512-abc"],',
    '    "lodash-es": ["lodash-es@4.18.1", "", {}, "sha512-def"],',
    "  },",
    "}",
    "",
  ].join("\n");
  const bunOutside = await scanFile("bun.lock", bun, [7, 13]);
  expect(bunOutside.candidates).toEqual([]);
  expect(bunOutside.outside?.map((c) => c.ruleId).sort()).toEqual(ADVISORIES);
  const bunBumped = await scanFile("bun.lock", bun, [12]);
  expect(bunBumped.candidates.map((c) => c.ruleId)).toEqual([ADVISORIES[0]]);
  expect(bunBumped.candidates[0]!.message).toContain(ADVISORIES[1]!);
  expect(bunBumped.outside).toBeUndefined();
});

it("anchors real osv-scanner 2.6.0 output offline across Rust, Go, Python, Ruby, PHP and Maven lockfiles", async () => {
  const raw = await installed("osv-scanner");
  if (!raw.ok) throw new Error(raw.reason);
  const adv = (id: string, ecosystem: string, name: string, fixed: string, type = "ECOSYSTEM") => ({
    id,
    summary: `Test advisory in ${name}`,
    modified: "2026-01-01T00:00:00Z",
    published: "2026-01-01T00:00:00Z",
    database_specific: { severity: "HIGH" },
    affected: [{ package: { name, ecosystem }, ranges: [{ type, events: [{ introduced: "0" }, { fixed }] }] }],
  });
  const db = tempDir("oq-osv-eco-db-");
  const ecosystems: Record<string, ReturnType<typeof adv>[]> = {
    "crates.io": [adv("RUSTSEC-2026-0001", "crates.io", "serde", "1.0.2", "SEMVER")],
    Go: [adv("GO-2026-0001", "Go", "github.com/a/b", "1.2.4", "SEMVER")],
    PyPI: [adv("PYSEC-2026-0001", "PyPI", "foo-bar", "2.0.0")],
    RubyGems: [adv("GHSA-ruby-0001", "RubyGems", "rack", "2.2.8")],
    Packagist: [adv("GHSA-php-0001", "Packagist", "monolog/monolog", "2.9.2")],
    Maven: [adv("GHSA-mvn-0001", "Maven", "org.apache.logging.log4j:log4j-core", "2.17.1")],
  };
  for (const [eco, list] of Object.entries(ecosystems)) {
    mkdirSync(join(db, "osv-scalibr", eco), { recursive: true });
    writeFileSync(join(db, "osv-scalibr", eco, "all.zip"), storedZip(Object.fromEntries(list.map((a) => [`${a.id}.json`, JSON.stringify(a)]))));
  }
  const baseTool = offlineTool(raw.tool);
  const ecoTool: ResolvedTool = { ...baseTool, env: { ...baseTool.env, OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: db } };
  const resolveTool = async (name: Parameters<typeof installed>[0]): Promise<ToolResolution> =>
    name === "osv-scanner" ? { ok: true, tool: ecoTool } : installed(name);
  const cfg = parseConfig("").config;

  const cases: { name: string; file: string; id: string; content: string; unrelatedLines: number[]; bumpedLines: number[] }[] = [
    {
      name: "Cargo.lock",
      file: "Cargo.lock",
      id: "RUSTSEC-2026-0001",
      content: 'version = 3\n\n[[package]]\nname = "serde"\nversion = "1.0.1"\n\n[[package]]\nname = "serde_json"\nversion = "1.0.100"\ndependencies = [\n "serde",\n]\n',
      unrelatedLines: [7, 8, 9, 10, 11, 12],
      bumpedLines: [5],
    },
    {
      name: "go.mod",
      file: "go.mod",
      id: "GO-2026-0001",
      content: "module example.com/app\n\ngo 1.21.0\n\nrequire (\n\tgithub.com/a/b v1.2.3\n\tgithub.com/a/b/v2 v2.0.0\n)\n",
      unrelatedLines: [7],
      bumpedLines: [6],
    },
    {
      name: "requirements.txt (PEP 503)",
      file: "requirements.txt",
      id: "PYSEC-2026-0001",
      content: "Foo_Bar==1.0.0\nfoo_bar_extra==1.0.0\n",
      unrelatedLines: [2],
      bumpedLines: [1],
    },
    {
      name: "poetry.lock (PEP 503)",
      file: "poetry.lock",
      id: "PYSEC-2026-0001",
      content: '[[package]]\nname = "foo_bar"\nversion = "1.0.0"\n\n[[package]]\nname = "foo_bar_extra"\nversion = "1.0.0"\n',
      unrelatedLines: [5, 6, 7],
      bumpedLines: [3],
    },
    {
      name: "Gemfile.lock",
      file: "Gemfile.lock",
      id: "GHSA-ruby-0001",
      content: "GEM\n  remote: https://rubygems.org/\n  specs:\n    rack (2.2.7)\n    rack-test (2.1.0)\n      rack (>= 1.3)\n\nPLATFORMS\n  ruby\n\nDEPENDENCIES\n  rack\n  rack-test\n",
      unrelatedLines: [5, 6],
      bumpedLines: [4],
    },
    {
      name: "composer.lock",
      file: "composer.lock",
      id: "GHSA-php-0001",
      content: JSON.stringify({ packages: [{ name: "monolog/monolog", version: "v2.9.1" }, { name: "monolog/monolog-extra", version: "v2.9.1" }] }, null, 2) + "\n",
      unrelatedLines: [7, 8, 9, 10],
      bumpedLines: [5],
    },
    {
      name: "pom.xml",
      file: "pom.xml",
      id: "GHSA-mvn-0001",
      content: [
        "<project>",
        "  <modelVersion>4.0.0</modelVersion>",
        "  <groupId>com.example</groupId>",
        "  <artifactId>app</artifactId>",
        "  <version>1.0.0</version>",
        "  <dependencies>",
        "    <dependency>",
        "      <groupId>org.apache.logging.log4j</groupId>",
        "      <artifactId>log4j-core</artifactId>",
        "      <version>2.14.1</version>",
        "    </dependency>",
        "    <dependency>",
        "      <groupId>org.apache.logging.log4j</groupId>",
        "      <artifactId>log4j-api</artifactId>",
        "      <version>2.14.1</version>",
        "    </dependency>",
        "  </dependencies>",
        "</project>",
        "",
      ].join("\n"),
      unrelatedLines: [12, 13, 14, 15, 16],
      bumpedLines: [10],
    },
    {
      name: "gradle.lockfile",
      file: "gradle.lockfile",
      id: "GHSA-mvn-0001",
      content: "# comment\norg.apache.logging.log4j:log4j-core:2.14.1=compileClasspath\norg.apache.logging.log4j:log4j-api:2.14.1=compileClasspath\nempty=\n",
      unrelatedLines: [3],
      bumpedLines: [2],
    },
  ];

  for (const c of cases) {
    const repoDir = tempDir("oq-osv-eco-repo-");
    writeFileSync(join(repoDir, c.file), c.content);
    const outside = (await runScanners({
      repoDir,
      changedPaths: [c.file],
      inventory: [c.file],
      coverage: new Map([[c.file, makeLineSet(c.unrelatedLines)]]),
      baseText: async () => "base",
      config: cfg,
      resolveTool,
      only: ["osv-scanner"],
    })).scan;
    expect(outside.candidates, `${c.name} unrelated edit should not count`).toEqual([]);
    expect(outside.outside?.map((f) => f.ruleId), `${c.name} unrelated edit outside`).toContain(c.id);

    const counted = (await runScanners({
      repoDir,
      changedPaths: [c.file],
      inventory: [c.file],
      coverage: new Map([[c.file, makeLineSet(c.bumpedLines)]]),
      baseText: async () => "base",
      config: cfg,
      resolveTool,
      only: ["osv-scanner"],
    })).scan;
    expect(counted.candidates.map((f) => f.ruleId), `${c.name} bump should count`).toContain(c.id);
    expect(counted.outside, `${c.name} bump should not duplicate outside`).toBeUndefined();
  }

  // pom.xml with ${property} version resolved by osv-scanner 2.6.0: unanchored on
  // a modified pom.xml (moves to outside), still counted on an added pom.xml.
  const propRepo = tempDir("oq-osv-pom-prop-");
  const propPom = [
    "<project>",
    "  <modelVersion>4.0.0</modelVersion>",
    "  <groupId>com.example</groupId>",
    "  <artifactId>app</artifactId>",
    "  <version>1.0.0</version>",
    "  <properties><log4j.version>2.14.1</log4j.version></properties>",
    "  <dependencies>",
    "    <dependency>",
    "      <groupId>org.apache.logging.log4j</groupId>",
    "      <artifactId>log4j-core</artifactId>",
    "      <version>${log4j.version}</version>",
    "    </dependency>",
    "  </dependencies>",
    "</project>",
    "",
  ].join("\n");
  writeFileSync(join(propRepo, "pom.xml"), propPom);
  const propModified = (await runScanners({
    repoDir: propRepo,
    changedPaths: ["pom.xml"],
    inventory: ["pom.xml"],
    coverage: new Map([["pom.xml", makeLineSet([1, 6])]]),
    baseText: async () => "<project/>",
    config: cfg,
    resolveTool,
    only: ["osv-scanner"],
  })).scan;
  expect(propModified.candidates).toEqual([]);
  expect(propModified.outside?.map((f) => f.ruleId)).toContain("GHSA-mvn-0001");

  const propAdded = (await runScanners({
    repoDir: propRepo,
    changedPaths: ["pom.xml"],
    inventory: ["pom.xml"],
    coverage: new Map([["pom.xml", makeLineSet([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14])]]),
    baseText: async () => null,
    config: cfg,
    resolveTool,
    only: ["osv-scanner"],
  })).scan;
  expect(propAdded.candidates.map((f) => f.ruleId)).toContain("GHSA-mvn-0001");
  expect(propAdded.outside).toBeUndefined();
});

it("marks findings unanchored at line 1 when lockfile reading hits the size cap, and anchored without it", async () => {
  const repoDir = tempDir("oq-osv-unanchored-limit-");
  writeFileSync(join(repoDir, "package-lock.json"), JSON.stringify(JSON.parse(lock), null, 2) + "\n");
  const resolved = await installedOnly()("osv-scanner");
  if (!resolved.ok) throw new Error(resolved.reason);

  const capped = await runOsvScanner({
    repoDir,
    changedPaths: ["package-lock.json"],
    tool: resolved.tool,
    lockfileLimits: { fileBytes: 10 },
  });
  expect(capped.error).toBeNull();
  expect(capped.findings.map((f) => f.ruleId).sort()).toEqual(ADVISORIES);
  for (const f of capped.findings) {
    expect({ lineStart: f.lineStart, lineEnd: f.lineEnd }).toEqual({ lineStart: 1, lineEnd: 1 });
    expect(isUnanchoredFinding(f)).toBe(true);
  }

  const matched = await runOsvScanner({
    repoDir,
    changedPaths: ["package-lock.json"],
    tool: resolved.tool,
  });
  expect(matched.error).toBeNull();
  expect(matched.findings.map((f) => f.ruleId).sort()).toEqual(ADVISORIES);
  for (const f of matched.findings) {
    expect({ lineStart: f.lineStart, lineEnd: f.lineEnd }).toEqual({ lineStart: 8, lineEnd: 9 });
    expect(isUnanchoredFinding(f)).toBe(false);
  }
});

it("counts changed Gemfile.lock platform gems with real osv-scanner", async () => {
  const raw = await installed("osv-scanner");
  if (!raw.ok) throw new Error(raw.reason);
  const db = tempDir("oq-osv-ruby-platform-db-");
  const advisory = {
    id: "GHSA-ruby-platform",
    summary: "Test advisory in nokogiri",
    modified: "2026-01-01T00:00:00Z",
    published: "2026-01-01T00:00:00Z",
    database_specific: { severity: "HIGH" },
    affected: [{ package: { name: "nokogiri", ecosystem: "RubyGems" }, ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "1.14.0" }] }] }],
  };
  mkdirSync(join(db, "osv-scalibr", "RubyGems"), { recursive: true });
  writeFileSync(join(db, "osv-scalibr", "RubyGems", "all.zip"), storedZip({ [`${advisory.id}.json`]: JSON.stringify(advisory) }));
  const baseTool = offlineTool(raw.tool);
  const gapTool: ResolvedTool = { ...baseTool, env: { ...baseTool.env, OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: db } };
  const resolveTool = async (name: Parameters<typeof installed>[0]): Promise<ToolResolution> =>
    name === "osv-scanner" ? { ok: true, tool: gapTool } : installed(name);
  const cfg = parseConfig("").config;

  const rubyRepo = tempDir("oq-osv-ruby-platform-");
  const gemfileLock = [
    "GEM",
    "  remote: https://rubygems.org/",
    "  specs:",
    "    nokogiri (1.13.10-arm64-darwin)",
    "      racc (~> 1.4)",
    "    racc (1.6.2)",
    "",
    "PLATFORMS",
    "  arm64-darwin-22",
    "",
    "DEPENDENCIES",
    "  nokogiri",
    "",
  ].join("\n");
  writeFileSync(join(rubyRepo, "Gemfile.lock"), gemfileLock);
  const rubyChanged = (await runScanners({
    repoDir: rubyRepo,
    changedPaths: ["Gemfile.lock"],
    inventory: ["Gemfile.lock"],
    coverage: new Map([["Gemfile.lock", makeLineSet([4, 5])]]),
    baseText: async () => "GEM\n",
    config: cfg,
    resolveTool,
    only: ["osv-scanner"],
  })).scan;
  expect(rubyChanged.candidates).toContainEqual(expect.objectContaining({ ruleId: "GHSA-ruby-platform", filePath: "Gemfile.lock", lineStart: 4, lineEnd: 5 }));
  expect(rubyChanged.outside).toBeUndefined();

  const rubyUnrelated = (await runScanners({
    repoDir: rubyRepo,
    changedPaths: ["Gemfile.lock"],
    inventory: ["Gemfile.lock"],
    coverage: new Map([["Gemfile.lock", makeLineSet([6])]]),
    baseText: async () => "GEM\n",
    config: cfg,
    resolveTool,
    only: ["osv-scanner"],
  })).scan;
  expect(rubyUnrelated.candidates).toEqual([]);
  expect(rubyUnrelated.outside?.map((f) => f.ruleId)).toContain("GHSA-ruby-platform");
});

it("counts changed package-lock.json v3 aliases with real osv-scanner while keeping Case B outside", async () => {
  const raw = await installed("osv-scanner");
  if (!raw.ok) throw new Error(raw.reason);
  const db = tempDir("oq-osv-npm-alias-db-");
  const advisory = {
    id: "GHSA-npm-alias",
    summary: "Test advisory in wrap-ansi",
    modified: "2026-01-01T00:00:00Z",
    published: "2026-01-01T00:00:00Z",
    database_specific: { severity: "HIGH" },
    affected: [{ package: { name: "wrap-ansi", ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "7.0.1" }] }] }],
  };
  mkdirSync(join(db, "osv-scalibr", "npm"), { recursive: true });
  writeFileSync(join(db, "osv-scalibr", "npm", "all.zip"), storedZip({ [`${advisory.id}.json`]: JSON.stringify(advisory) }));
  const baseTool = offlineTool(raw.tool);
  const gapTool: ResolvedTool = { ...baseTool, env: { ...baseTool.env, OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: db } };
  const resolveTool = async (name: Parameters<typeof installed>[0]): Promise<ToolResolution> =>
    name === "osv-scanner" ? { ok: true, tool: gapTool } : installed(name);
  const cfg = parseConfig("").config;

  const aliasRepo = tempDir("oq-osv-npm-alias-");
  const aliasLock = JSON.stringify({
    name: "tiny",
    version: "1.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": {
        name: "tiny",
        version: "1.0.0",
        dependencies: {
          "wrap-ansi-cjs": "npm:wrap-ansi@7.0.0",
          other: "1.0.0",
        },
      },
      "node_modules/wrap-ansi-cjs": {
        name: "wrap-ansi",
        version: "7.0.0",
      },
      "node_modules/other": {
        version: "1.0.0",
      },
    },
  }, null, 2) + "\n";
  writeFileSync(join(aliasRepo, "package-lock.json"), aliasLock);
  const aliasLines = aliasLock.split("\n");
  const entryOpenLine = aliasLines.findIndex((l) => l.includes('"node_modules/wrap-ansi-cjs"')) + 1;
  const versionLine = aliasLines.findIndex((l) => l.includes('"version": "7.0.0"')) + 1;
  const rootDepLine = aliasLines.findIndex((l) => l.includes('"wrap-ansi-cjs": "npm:wrap-ansi@7.0.0"')) + 1;
  const otherOpenLine = aliasLines.findIndex((l) => l.includes('"node_modules/other"')) + 1;

  // Adding or bumping the alias entry counts as a candidate anchored to the enclosing entry.
  const aliasChanged = (await runScanners({
    repoDir: aliasRepo,
    changedPaths: ["package-lock.json"],
    inventory: ["package-lock.json"],
    coverage: new Map([["package-lock.json", makeLineSet([entryOpenLine, entryOpenLine + 1, versionLine])]]),
    baseText: async () => "{}",
    config: cfg,
    resolveTool,
    only: ["osv-scanner"],
  })).scan;
  expect(aliasChanged.candidates).toContainEqual(expect.objectContaining({ ruleId: "GHSA-npm-alias", filePath: "package-lock.json", lineStart: entryOpenLine, lineEnd: versionLine }));
  expect(aliasChanged.outside).toBeUndefined();

  // Case B for aliases: editing a sibling in root dependencies does not count untouched wrap-ansi-cjs.
  const aliasCaseB = (await runScanners({
    repoDir: aliasRepo,
    changedPaths: ["package-lock.json"],
    inventory: ["package-lock.json"],
    coverage: new Map([["package-lock.json", makeLineSet([rootDepLine, rootDepLine + 1, otherOpenLine, otherOpenLine + 1])]]),
    baseText: async () => "{}",
    config: cfg,
    resolveTool,
    only: ["osv-scanner"],
  })).scan;
  expect(aliasCaseB.candidates).toEqual([]);
  expect(aliasCaseB.outside?.map((f) => f.ruleId)).toContain("GHSA-npm-alias");
});

it("keeps an untouched Cargo.lock child advisory outside with real osv-scanner when only the parent changes", async () => {
  const raw = await installed("osv-scanner");
  if (!raw.ok) throw new Error(raw.reason);
  const db = tempDir("oq-osv-cargo-parent-db-");
  const advisory = {
    id: "RUSTSEC-2026-0002",
    summary: "Test advisory in openssl",
    modified: "2026-01-01T00:00:00Z",
    published: "2026-01-01T00:00:00Z",
    database_specific: { severity: "HIGH" },
    affected: [{ package: { name: "openssl", ecosystem: "crates.io" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }, { fixed: "0.10.56" }] }] }],
  };
  mkdirSync(join(db, "osv-scalibr", "crates.io"), { recursive: true });
  writeFileSync(join(db, "osv-scalibr", "crates.io", "all.zip"), storedZip({ [`${advisory.id}.json`]: JSON.stringify(advisory) }));
  const baseTool = offlineTool(raw.tool);
  const cargoTool: ResolvedTool = { ...baseTool, env: { ...baseTool.env, OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: db } };
  const resolveTool = async (name: Parameters<typeof installed>[0]): Promise<ToolResolution> =>
    name === "osv-scanner" ? { ok: true, tool: cargoTool } : installed(name);
  const cfg = parseConfig("").config;

  const repoDir = tempDir("oq-osv-cargo-parent-");
  const cargoLock = [
    "version = 3",
    "",
    "[[package]]",
    'name = "parent"',
    'version = "2.0.0"',
    "dependencies = [",
    ' "openssl 0.10.55",',
    "]",
    "",
    "[[package]]",
    'name = "openssl"',
    'version = "0.10.55"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
    "",
    "[[package]]",
    'name = "openssl"',
    'version = "0.10.64"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"',
    "",
  ].join("\n");
  writeFileSync(join(repoDir, "Cargo.lock"), cargoLock);

  // Bumping only the parent package's version line (line 5) must produce no candidate for openssl 0.10.55.
  const parentBumped = (await runScanners({
    repoDir,
    changedPaths: ["Cargo.lock"],
    inventory: ["Cargo.lock"],
    coverage: new Map([["Cargo.lock", makeLineSet([5])]]),
    baseText: async () => "version = 3\n",
    config: cfg,
    resolveTool,
    only: ["osv-scanner"],
  })).scan;
  expect(parentBumped.candidates).toEqual([]);
  expect(parentBumped.outside).toContainEqual(expect.objectContaining({ ruleId: "RUSTSEC-2026-0002", filePath: "Cargo.lock", lineStart: 11, lineEnd: 12 }));

  // Bumping openssl 0.10.55 itself (line 12) counts the advisory at its own block.
  const childBumped = (await runScanners({
    repoDir,
    changedPaths: ["Cargo.lock"],
    inventory: ["Cargo.lock"],
    coverage: new Map([["Cargo.lock", makeLineSet([12])]]),
    baseText: async () => "version = 3\n",
    config: cfg,
    resolveTool,
    only: ["osv-scanner"],
  })).scan;
  expect(childBumped.candidates).toContainEqual(expect.objectContaining({ ruleId: "RUSTSEC-2026-0002", filePath: "Cargo.lock", lineStart: 11, lineEnd: 12 }));
  expect(childBumped.outside).toBeUndefined();
});

// Failure cases (issue 649): lockfiles whose reports pass the output limit only
// together fail the scan; a lockfile that passes it alone hides the lockfiles
// after it, in the change, in the rest of the repository or in the base copies.
it("splits a chunk whose report passes the output limit, and names each lockfile that passes it alone", async () => {
  const resolved = await installedOnly()("osv-scanner");
  if (!resolved.ok) throw new Error(resolved.reason);
  // One advisory per package, with so much text that a lockfile holding `part`
  // prints over a third of the limit and one holding `whole` prints more than it.
  const lockfileLimits = { outputBytes: 64 * 1024 };
  const advisory = (name: string, kilobytes: number) => ({
    id: `GHSA-${name}`,
    modified: "2026-01-01T00:00:00Z",
    details: "x".repeat(kilobytes * 1024),
    affected: [{ package: { name, ecosystem: "npm" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }] }],
  });
  const db = advisoryDatabase([advisory("part", 24), advisory("whole", 65)]);
  const tool = { ...resolved.tool, env: { ...resolved.tool.env, OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: db } };
  const holding = (name: string) => JSON.stringify({ name: "tiny", lockfileVersion: 3, packages: { "": { name: "tiny" }, [`node_modules/${name}`]: { version: "1.0.0" } } });
  const repoDir = tempDir("oq-osv-output-");
  const plantLock = (dir: string, name: string) => {
    mkdirSync(join(repoDir, dir));
    writeFileSync(join(repoDir, dir, "package-lock.json"), holding(name));
    return `${dir}/package-lock.json`;
  };
  const small = ["a", "b", "c"].map((dir) => plantLock(dir, "part"));
  const large = ["x", "y"].map((dir) => plantLock(dir, "whole"));
  const mixed = [large[0]!, small[0]!, large[1]!, small[1]!, small[2]!];
  const reason = `osv-scanner printed more output than the limit allows for ${large.join(", ")}`;
  const lockfilesOf = (findings: { filePath: string }[]) => findings.map((f) => f.filePath);

  const together = await runOsvScanner({ repoDir, changedPaths: [], treePaths: small, tool, lockfileLimits });
  expect(together.error).toBeNull();
  expect(lockfilesOf(together.findings)).toEqual(small);

  const tree = await runOsvScanner({ repoDir, changedPaths: [], treePaths: mixed, tool, lockfileLimits });
  expect(tree.error).toBe(`Repository lockfiles: ${reason}`);
  expect(lockfilesOf(tree.findings)).toEqual(small);

  // The base copy of the first lockfile passes the limit alone; the base
  // advisories of the other two are still read.
  const changed = await runOsvScanner({
    repoDir,
    changedPaths: mixed,
    tool,
    lockfileLimits,
    coverage: new Map(small.map((rel) => [rel, makeLineSet([1])])),
    baseText: async (rel) => holding(rel === small[0] ? "whole" : "part"),
  });
  expect(changed.error).toBe(reason);
  expect(lockfilesOf(changed.findings)).toEqual(small);
  expect([...(getBaseAdvisoryMap(changed)?.keys() ?? [])]).toEqual(small.slice(1));
});
