// End-to-end runner tests for OSV per-package remediation consolidation:
//   1. Base-advisory diffing drops pre-existing CVEs BEFORE consolidation, so
//      adding 0, 1, or 3 new CVEs beside 10 pre-existing ones keeps only the
//      new advisories as candidates and leaves the 10 pre-existing ones in
//      scan.outside.
//   2. review.disabled_rules drops named advisories BEFORE consolidation.
//   3. Cross-scanner dedup with cargo-deny preserves RUSTSEC-* matching,
//      combines alsoReportedBy, avoids duplicate candidates, and keeps every
//      merged trail pointer targeting the consolidated candidate id.
//   4. Multi-package and multi-bucket (major:1, major:2, no-fix) consolidation
//      preserves every scan.trail and scanner.stages invariant.

import { makeLineSet } from "../../../tests/line-set.mjs";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseConfig } from "@openqodex/core";
import type { ResolveTool, ScanResult } from "@openqodex/core";
import { runScanners } from "../src/run.js";

afterAll(removeTempDirs);

const CONFIG = parseConfig("").config;

type StubVuln = {
  id: string;
  summary: string;
  aliases?: string[];
  severity?: string;
  fixedIn?: string[];
};

type StubPackage = {
  match: string;
  name: string;
  version: string;
  ecosystem: string;
  vulns: StubVuln[];
};

function makeRepo(files: Record<string, string>): string {
  const dir = tempDir("oq-osv-cons-repo-");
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

function lineNumberOf(text: string, needle: string, after?: string): number {
  const lines = text.split("\n");
  const start = after ? lines.findIndex((l) => l.includes(after)) : 0;
  if (start === -1) throw new Error(`after needle not found: ${after}`);
  const rel = lines.slice(start).findIndex((l) => l.includes(needle));
  if (rel === -1) throw new Error(`needle not found: ${needle}`);
  return start + rel + 1;
}

function toOsvPackage(p: StubPackage) {
  return {
    package: { name: p.name, version: p.version, ecosystem: p.ecosystem },
    vulnerabilities: p.vulns.map((v) => ({
      id: v.id,
      summary: v.summary,
      aliases: v.aliases ?? [],
      database_specific: { severity: v.severity ?? "HIGH" },
      affected: [
        {
          package: { name: p.name, ecosystem: p.ecosystem },
          ranges: [
            {
              type: "SEMVER",
              events: [
                { introduced: "0" },
                ...(v.fixedIn ?? []).map((fixed) => ({ fixed })),
              ],
            },
          ],
        },
      ],
    })),
    groups: p.vulns.map((v) => ({
      ids: [v.id],
      aliases: [v.id, ...(v.aliases ?? [])],
    })),
  };
}

function makeStubOsv(opts: {
  repoDir: string;
  headPackages: StubPackage[];
  basePackages?: StubPackage[];
}): { binPath: string; resolveTool: ResolveTool } {
  const dir = tempDir("oq-osv-cons-bin-");
  const cfgPath = path.join(dir, "config.json");
  const binPath = path.join(dir, "stub-osv.mjs");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      repoDir: opts.repoDir,
      headPackages: opts.headPackages,
      basePackages: opts.basePackages ?? opts.headPackages,
    }),
  );
  writeFileSync(
    binPath,
    [
      `#!${process.execPath}`,
      'import fs from "node:fs";',
      'import path from "node:path";',
      `const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(cfgPath)}, "utf8"));`,
      "const cwd = process.cwd();",
      "const args = process.argv.slice(2);",
      "const isBase = fs.realpathSync(cwd) !== fs.realpathSync(cfg.repoDir);",
      "const files = [];",
      'for (let i = 0; i < args.length; i++) if (args[i] === "--lockfile" && args[i + 1]) files.push(args[i + 1]);',
      "const specs = isBase ? cfg.basePackages : cfg.headPackages;",
      "const results = [];",
      "for (const rel of files) {",
      '  const text = fs.readFileSync(path.resolve(cwd, rel), "utf8");',
      "  const packages = [];",
      "  for (const spec of specs) {",
      "    if (!text.includes(spec.match)) continue;",
      "    packages.push(spec.payload);",
      "  }",
      "  if (packages.length > 0) results.push({ source: { path: path.resolve(cwd, rel) }, packages });",
      "}",
      "process.stdout.write(JSON.stringify({ results }));",
      "process.exit(results.length > 0 ? 1 : 0);",
    ].join("\n"),
  );
  // Write payloads pre-shaped so the stub stays tiny.
  writeFileSync(
    cfgPath,
    JSON.stringify({
      repoDir: opts.repoDir,
      headPackages: opts.headPackages.map((p) => ({ match: p.match, payload: toOsvPackage(p) })),
      basePackages: (opts.basePackages ?? opts.headPackages).map((p) => ({ match: p.match, payload: toOsvPackage(p) })),
    }),
  );
  chmodSync(binPath, 0o755);

  const resolveTool: ResolveTool = async (scanner) =>
    scanner === "osv-scanner"
      ? { ok: true, tool: { path: binPath, version: "2.6.0", env: {} } }
      : { ok: false, status: "not_installed", reason: `${scanner} is not installed` };

  return { binPath, resolveTool };
}

function assertTrailInvariants(scan: ScanResult): void {
  const trail = scan.trail ?? [];
  const kept = trail.filter((e) => e.stage === "kept");
  expect(kept.map((e) => e.id).sort()).toEqual(scan.candidates.map((c) => c.id).sort());
  for (const e of kept) {
    const c = scan.candidates.find((x) => x.id === e.id)!;
    expect({
      token: e.token,
      file: e.file,
      lineStart: e.lineStart,
      lineEnd: e.lineEnd,
      severity: e.severity,
    }).toEqual({
      token: c.token,
      file: c.filePath,
      lineStart: c.lineStart,
      lineEnd: c.lineEnd,
      severity: c.severity,
    });
  }
  for (const e of trail.filter((x) => x.stage === "merged")) {
    const c = scan.candidates.find((x) => x.id === e.into);
    expect(c, JSON.stringify(e)).toBeDefined();
    expect([c!.filePath, c!.lineStart, c!.lineEnd]).toEqual([e.file, e.lineStart, e.lineEnd]);
  }
  for (const c of scan.candidates) {
    expect(Object.keys(c)).not.toContain("dependencyFact");
    for (const token of c.alsoReportedBy ?? []) {
      expect(trail.some((e) => e.token === token && e.stage === "merged" && e.into === c.id)).toBe(true);
    }
  }
  for (const s of scan.scanners) {
    const entries = trail.filter((e) => e.token.startsWith(`${s.scanner}:`));
    const count = (...stages: string[]) => entries.filter((e) => stages.includes(e.stage)).length;
    expect(entries.length).toBe(s.rawCount);
    expect(count("kept")).toBe(s.keptCount);
    const stages = s.stages!;
    expect(stages.changedLines).toBe(count("outside-change", "changed-lines"));
    expect(stages.fixtures).toBe(count("fixture"));
    expect(stages.rules).toBe(count("disabled-rule"));
    expect(stages.merged).toBe(count("merged"));
    expect(stages.shown ?? 0).toBe(count("shown"));
    const total =
      s.keptCount +
      stages.changedLines +
      stages.fixtures +
      stages.rules +
      stages.merged +
      (stages.shown ?? 0);
    expect(total).toBe(s.rawCount);
  }
}

describe("OSV per-package remediation consolidation in runScanners", () => {
  it("drops pre-existing base advisories BEFORE consolidation when 0, 1, or 3 new CVEs appear", async () => {
    const base = npmLock({
      "node_modules/foo": { version: "1.0.0" },
    });
    const head = npmLock({
      "node_modules/foo": { version: "1.0.0", integrity: "sha512-touched" },
    });
    const repoDir = makeRepo({ "package-lock.json": head });
    const touchedLine = lineNumberOf(head, '"integrity"');

    const preExisting: StubVuln[] = Array.from({ length: 10 }, (_, i) => ({
      id: `GHSA-base-${String(i + 1).padStart(4, "0")}`,
      aliases: [`CVE-2025-${String(i + 1).padStart(4, "0")}`],
      summary: `Pre-existing issue ${i + 1}`,
      severity: "HIGH",
      fixedIn: ["1.2.0"],
    }));

    const basePkg: StubPackage = {
      match: '"version": "1.0.0"',
      name: "foo",
      version: "1.0.0",
      ecosystem: "npm",
      vulns: preExisting,
    };

    // Case 1: 0 new CVEs -> all 10 move to outside, 0 candidates.
    const zeroNew = makeStubOsv({ repoDir, basePackages: [basePkg], headPackages: [basePkg] });
    const res0 = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: new Map([["package-lock.json", makeLineSet([touchedLine])]]),
      baseText: async () => base,
      config: CONFIG,
      resolveTool: zeroNew.resolveTool,
      only: ["osv-scanner"],
    });
    expect(res0.scan.candidates).toEqual([]);
    expect(res0.scan.outside).toHaveLength(10);
    assertTrailInvariants(res0.scan);

    // Case 2: 1 new CVE beside 10 pre-existing -> 10 move to outside, 1 untouched single candidate.
    const oneNewVuln: StubVuln = {
      id: "GHSA-new-0001",
      aliases: ["CVE-2026-0001"],
      summary: "Newly introduced flaw",
      severity: "CRITICAL",
      fixedIn: ["1.2.1"],
    };
    const oneNew = makeStubOsv({
      repoDir,
      basePackages: [basePkg],
      headPackages: [{ ...basePkg, vulns: [...preExisting, oneNewVuln] }],
    });
    const res1 = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: new Map([["package-lock.json", makeLineSet([touchedLine])]]),
      baseText: async () => base,
      config: CONFIG,
      resolveTool: oneNew.resolveTool,
      only: ["osv-scanner"],
    });
    expect(res1.scan.outside).toHaveLength(10);
    expect(res1.scan.candidates).toHaveLength(1);
    expect(res1.scan.candidates[0]).toMatchObject({
      ruleId: "GHSA-new-0001",
      severity: "critical",
      fixedIn: ["1.2.1"],
      message: "foo@1.0.0: GHSA-new-0001 (CVE-2026-0001). Newly introduced flaw. Fixed in 1.2.1",
    });
    assertTrailInvariants(res1.scan);

    // Case 3: 3 new CVEs beside 10 pre-existing -> 10 move to outside, 1 consolidated card of ONLY 3.
    const threeNewVulns: StubVuln[] = [
      oneNewVuln,
      { id: "GHSA-new-0002", aliases: ["CVE-2026-0002"], summary: "Second new flaw", severity: "HIGH", fixedIn: ["1.2.2"] },
      { id: "GHSA-new-0003", aliases: ["CVE-2026-0003"], summary: "Third new flaw", severity: "MEDIUM", fixedIn: ["1.3.0"] },
    ];
    const threeNew = makeStubOsv({
      repoDir,
      basePackages: [basePkg],
      headPackages: [{ ...basePkg, vulns: [...preExisting, ...threeNewVulns] }],
    });
    const res3 = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: new Map([["package-lock.json", makeLineSet([touchedLine])]]),
      baseText: async () => base,
      config: CONFIG,
      resolveTool: threeNew.resolveTool,
      only: ["osv-scanner"],
    });
    expect(res3.scan.outside).toHaveLength(10);
    expect(res3.scan.candidates).toHaveLength(1);
    const card = res3.scan.candidates[0]!;
    expect(card).toMatchObject({
      ruleId: "GHSA-new-0001",
      severity: "critical",
      fixedIn: ["1.3.0", "1.2.2", "1.2.1"],
    });
    expect(card.message).toContain("foo@1.0.0: 3 advisories");
    expect(card.message).toContain("GHSA-new-0001, GHSA-new-0002, GHSA-new-0003");
    expect(card.message).not.toContain("GHSA-base-");
    expect(card.message).toMatch(/\. Upgrade to >= 1\.3\.0$/);
    expect(res3.scan.scanners[0]).toMatchObject({
      rawCount: 13,
      keptCount: 1,
      stages: { changedLines: 0, fixtures: 0, rules: 0, merged: 2, shown: 10 },
    });
    assertTrailInvariants(res3.scan);
  });

  it("applies review.disabled_rules before consolidation", async () => {
    const head = npmLock({ "node_modules/foo": { version: "1.0.0" } });
    const repoDir = makeRepo({ "package-lock.json": head });
    const versionLine = lineNumberOf(head, '"version": "1.0.0"', '"node_modules/foo"');
    const stub = makeStubOsv({
      repoDir,
      headPackages: [
        {
          match: '"version": "1.0.0"',
          name: "foo",
          version: "1.0.0",
          ecosystem: "npm",
          vulns: [
            { id: "GHSA-crit-0001", summary: "Critical issue", severity: "CRITICAL", fixedIn: ["1.1.0"] },
            { id: "GHSA-high-0002", summary: "High issue", severity: "HIGH", fixedIn: ["1.1.0"] },
            { id: "GHSA-med-0003", summary: "Medium issue", severity: "MODERATE", fixedIn: ["1.1.0"] },
          ],
        },
      ],
    });

    const disableOne = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: new Map([["package-lock.json", makeLineSet([versionLine])]]),
      config: { ...CONFIG, disabledRules: ["osv-scanner:GHSA-crit-0001"] },
      resolveTool: stub.resolveTool,
      only: ["osv-scanner"],
    });
    expect(disableOne.scan.candidates).toHaveLength(1);
    expect(disableOne.scan.candidates[0]).toMatchObject({
      ruleId: "GHSA-high-0002",
      severity: "high",
    });
    expect(disableOne.scan.candidates[0]!.message).toContain("foo@1.0.0: 2 advisories");
    expect(disableOne.scan.candidates[0]!.message).not.toContain("GHSA-crit-0001");
    expect(disableOne.scan.scanners[0]?.stages).toEqual({ changedLines: 0, fixtures: 0, rules: 1, merged: 1 });
    assertTrailInvariants(disableOne.scan);

    const disableTwo = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: new Map([["package-lock.json", makeLineSet([versionLine])]]),
      config: { ...CONFIG, disabledRules: ["osv-scanner:GHSA-crit-0001", "osv-scanner:GHSA-high-0002"] },
      resolveTool: stub.resolveTool,
      only: ["osv-scanner"],
    });
    expect(disableTwo.scan.candidates).toHaveLength(1);
    expect(disableTwo.scan.candidates[0]).toMatchObject({
      ruleId: "GHSA-med-0003",
      severity: "medium",
      message: "foo@1.0.0: GHSA-med-0003. Medium issue. Fixed in 1.1.0",
    });
    expect(disableTwo.scan.scanners[0]?.stages).toEqual({ changedLines: 0, fixtures: 0, rules: 2, merged: 0 });
    assertTrailInvariants(disableTwo.scan);
  });

  it("deduplicates and consolidates Cargo.lock advisories across osv-scanner and cargo-deny without duplicates", async () => {
    const cargoLock = [
      "version = 3",
      "",
      "[[package]]",
      'name = "smallvec"',
      'version = "1.6.0"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      "",
    ].join("\n");
    const repoDir = makeRepo({
      "Cargo.toml": '[workspace]\nmembers = []\n\n[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
      "Cargo.lock": cargoLock,
    });
    const scratchRoot = tempDir("oq-osv-cons-cargo-");

    const osvStub = makeStubOsv({
      repoDir,
      headPackages: [
        {
          match: 'name = "smallvec"\nversion = "1.6.0"',
          name: "smallvec",
          version: "1.6.0",
          ecosystem: "crates.io",
          vulns: [
            {
              id: "RUSTSEC-2021-0003",
              aliases: ["CVE-2021-25900", "GHSA-43w2-9j62-hq99"],
              summary: "Buffer overflow in SmallVec",
              severity: "CRITICAL",
              fixedIn: ["1.6.1"],
            },
            {
              id: "RUSTSEC-2021-0004",
              aliases: ["CVE-2021-25901"],
              summary: "Second memory safety bug in SmallVec",
              severity: "HIGH",
              fixedIn: ["1.6.2"],
            },
          ],
        },
      ],
    });

    const binDir = tempDir("oq-osv-cons-cd-");
    const fakeCargo = path.join(binDir, "cargo");
    writeFileSync(fakeCargo, "#!/bin/sh\necho '{\"packages\":[]}'\n");
    chmodSync(fakeCargo, 0o755);

    const checkLines = [
      JSON.stringify({
        type: "diagnostic",
        fields: {
          code: "vulnerability",
          message: "Buffer overflow in SmallVec",
          labels: [{ span: "smallvec 1.6.0 registry+https://github.com/rust-lang/crates.io-index" }],
          advisory: { id: "RUSTSEC-2021-0003", aliases: ["CVE-2021-25900"] },
          notes: ["Solution: Upgrade to >=1.6.1"],
        },
      }),
      JSON.stringify({
        type: "diagnostic",
        fields: {
          code: "vulnerability",
          message: "Second memory safety bug in SmallVec",
          labels: [{ span: "smallvec 1.6.0 registry+https://github.com/rust-lang/crates.io-index" }],
          advisory: { id: "RUSTSEC-2021-0004", aliases: ["CVE-2021-25901"] },
          notes: ["Solution: Upgrade to >=1.6.2"],
        },
      }),
      JSON.stringify({ type: "summary", fields: {} }),
    ].join("\n") + "\n";

    const checkFixturePath = path.join(binDir, "check.jsonl");
    writeFileSync(checkFixturePath, checkLines);
    const fakeCargoDeny = path.join(binDir, "cargo-deny");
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
      if (scanner === "osv-scanner") return { ok: true, tool: { path: osvStub.binPath, version: "2.6.0", env: {} } };
      if (scanner === "cargo-deny") return { ok: true, tool: { path: fakeCargoDeny, version: "0.18.0", env: { CARGO: fakeCargo } } };
      return { ok: false, status: "not_installed", reason: `${scanner} is not installed` };
    };

    const nameLine = lineNumberOf(cargoLock, 'name = "smallvec"');
    const { scan } = await runScanners({
      repoDir,
      changedPaths: ["Cargo.lock"],
      coverage: new Map([["Cargo.lock", makeLineSet([nameLine, nameLine + 1])]]),
      config: CONFIG,
      resolveTool,
      only: ["osv-scanner", "cargo-deny"],
      scratchRoot,
    });

    expect(scan.candidates).toHaveLength(1);
    const [c] = scan.candidates;
    expect(c).toMatchObject({
      id: "c1",
      source: "osv-scanner",
      ruleId: "RUSTSEC-2021-0003",
      severity: "critical",
      fixedIn: ["1.6.2", "1.6.1"],
      alsoReportedBy: ["cargo-deny:RUSTSEC-2021-0003", "cargo-deny:RUSTSEC-2021-0004"],
    });
    expect(c!.message).toContain("smallvec@1.6.0: 2 advisories");
    expect(c!.message).toContain("RUSTSEC-2021-0003, RUSTSEC-2021-0004");
    expect(c!.message).toMatch(/\. Upgrade to >= 1\.6\.2$/);
    expect(scan.scanners.find((s) => s.scanner === "osv-scanner")).toMatchObject({
      rawCount: 2,
      keptCount: 1,
      stages: { changedLines: 0, fixtures: 0, rules: 0, merged: 1 },
    });
    expect(scan.scanners.find((s) => s.scanner === "cargo-deny")).toMatchObject({
      rawCount: 2,
      keptCount: 0,
      stages: { changedLines: 0, fixtures: 0, rules: 0, merged: 2 },
    });
    assertTrailInvariants(scan);
  });

  it("separates buckets and packages cleanly and satisfies every trail and stage invariant", async () => {
    const head = npmLock({
      "node_modules/alpha": { version: "1.0.0" },
      "node_modules/beta": { version: "3.0.0" },
    });
    const repoDir = makeRepo({ "package-lock.json": head });
    const alphaLine = lineNumberOf(head, '"version": "1.0.0"', '"node_modules/alpha"');
    const betaLine = lineNumberOf(head, '"version": "3.0.0"', '"node_modules/beta"');

    const stub = makeStubOsv({
      repoDir,
      headPackages: [
        {
          match: '"version": "1.0.0"',
          name: "alpha",
          version: "1.0.0",
          ecosystem: "npm",
          vulns: [
            ...Array.from({ length: 8 }, (_, i) => ({
              id: `GHSA-a1-000${i + 1}`,
              summary: `Alpha 1.x bug ${i + 1}`,
              severity: i === 0 ? "CRITICAL" : "HIGH",
              fixedIn: [`1.${i + 1}.0`],
            })),
            { id: "GHSA-a2-0001", summary: "Alpha 2.x bug A", severity: "HIGH", fixedIn: ["2.0.0"] },
            { id: "GHSA-a2-0002", summary: "Alpha 2.x bug B", severity: "MODERATE", fixedIn: ["2.1.0"] },
            { id: "GHSA-nf-0001", summary: "Alpha unfixable A", severity: "HIGH", fixedIn: [] },
            { id: "GHSA-nf-0002", summary: "Alpha unfixable B", severity: "LOW", fixedIn: [] },
          ],
        },
        {
          match: '"version": "3.0.0"',
          name: "beta",
          version: "3.0.0",
          ecosystem: "npm",
          vulns: [{ id: "GHSA-beta-0001", summary: "Single beta bug", severity: "MODERATE", fixedIn: ["3.0.1"] }],
        },
      ],
    });

    const { scan } = await runScanners({
      repoDir,
      changedPaths: ["package-lock.json"],
      coverage: new Map([["package-lock.json", makeLineSet([alphaLine, betaLine])]]),
      baseText: async () => null,
      config: CONFIG,
      resolveTool: stub.resolveTool,
      only: ["osv-scanner"],
    });

    expect(scan.candidates).toHaveLength(4);
    expect(scan.candidates.map((c) => c.ruleId)).toEqual([
      "GHSA-a1-0001",
      "GHSA-a2-0001",
      "GHSA-nf-0001",
      "GHSA-beta-0001",
    ]);
    expect(scan.candidates[0]!.message).toContain("alpha@1.0.0: 8 advisories");
    expect(scan.candidates[0]!.message).toContain("+2 more; highest: critical");
    expect(scan.candidates[0]!.message).toMatch(/\. Upgrade to >= 1\.8\.0$/);
    expect(scan.candidates[1]!.message).toMatch(/\. Upgrade to >= 2\.1\.0$/);
    expect(scan.candidates[2]!.message).toMatch(/\. No fixed version published$/);
    expect(scan.candidates[3]!.message).toBe("beta@3.0.0: GHSA-beta-0001. Single beta bug. Fixed in 3.0.1");

    expect(scan.scanners[0]).toMatchObject({
      rawCount: 13,
      keptCount: 4,
      stages: { changedLines: 0, fixtures: 0, rules: 0, merged: 9 },
    });
    assertTrailInvariants(scan);
  });
});
