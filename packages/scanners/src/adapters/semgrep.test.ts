import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseSemgrepJson, readRulePack, rulePackHash, runSemgrep } from "./semgrep.js";
import { scratchAt } from "../scratch.js";
import type { Scratch } from "../scratch.js";

const temps: string[] = [];
function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

describe("parseSemgrepJson", () => {
  it("empty output yields no findings instead of a parse error", () => {
    expect(parseSemgrepJson("")).toEqual([]);
    expect(parseSemgrepJson("   ")).toEqual([]);
  });

  it("a semgrep result keeps its check id, file, line span and first reference, and ERROR ranks high", () => {
    const raw = {
      results: [
        {
          check_id: "javascript.lang.security.audit.path-traversal-source",
          path: "src/server.ts",
          start: { line: 12, col: 3 },
          end: { line: 14, col: 8 },
          extra: {
            severity: "ERROR",
            message:
              "Tainted source from req.params flows to fs.readFileSync.",
            metadata: { references: ["https://owasp.org/path-traversal"] },
          },
        },
      ],
    };
    const findings = parseSemgrepJson(JSON.stringify(raw));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      source: "semgrep",
      ruleId: "javascript.lang.security.audit.path-traversal-source",
      filePath: "src/server.ts",
      lineStart: 12,
      lineEnd: 14,
      severity: "high",
      reference: "https://owasp.org/path-traversal",
    });
  });

  it("a result with no end line spans only its start line", () => {
    const raw = {
      results: [
        {
          check_id: "a",
          path: "p",
          start: { line: 5 },
          end: {},
          extra: { severity: "WARNING", message: "m" },
        },
      ],
    };
    const out = parseSemgrepJson(JSON.stringify(raw));
    expect(out[0].lineEnd).toBe(5);
  });

  it("a null or empty result row is skipped without failing the whole parse", () => {
    const raw = {
      results: [
        null,
        {},
        { check_id: "ok", path: "p", start: { line: 1 }, end: { line: 1 } },
      ],
    };
    const out = parseSemgrepJson(JSON.stringify(raw));
    expect(out).toHaveLength(1);
    expect(out[0].ruleId).toBe("ok");
  });
});

// The Semgrep registry hands out one pack in more than one byte form: every
// response its origin makes lists the same rules in another order (two
// CloudFront edges served p/default at 2195213 bytes with other bytes on
// 2026-10-11), and an edge can serve the YAML form, because the cache key
// ignores the Accept header semgrep sends. Two fetches of one rule set must
// get one sha256, and a change to any rule must get another.
describe("rulePackHash", () => {
  const gets = { id: "c.gets", pattern: "gets(...)", message: "Avoid gets.", languages: ["c"], severity: "WARNING", metadata: { cwe: ["CWE-676"] } };
  const evalRule = { id: "js.eval", patterns: [{ pattern: "eval($X)" }, { "pattern-not": 'eval("...")' }], message: "No eval.", languages: ["js"], severity: "ERROR" };
  const secret = { id: "yaml.secret", "pattern-regex": "\\$\\{\\{\\s*secrets\\.", message: "A secret in env.", languages: ["yaml"], severity: "WARNING" };
  const json = (rules: unknown[], missed = 1856) => JSON.stringify({ rules, missed });

  it("two fetches that list the same rules in another order get one sha256", () => {
    const first = rulePackHash(json([gets, evalRule, secret]));
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(rulePackHash(json([secret, gets, evalRule]))).toBe(first);
  });

  it("a rule whose keys come in another order gets the same sha256", () => {
    const reordered = { severity: gets.severity, metadata: gets.metadata, languages: gets.languages, message: gets.message, pattern: gets.pattern, id: gets.id };
    expect(rulePackHash(json([reordered, evalRule]))).toBe(rulePackHash(json([gets, evalRule])));
  });

  it("the YAML form of a pack gets the sha256 of its JSON form, whose count of rules left out is not rule content", () => {
    const yaml = [
      "rules:",
      "- id: js.eval",
      "  patterns:",
      "  - pattern: eval($X)",
      "  - pattern-not: eval(\"...\")",
      "  message: No eval.",
      "  languages:",
      "  - js",
      "  severity: ERROR",
      "- id: c.gets",
      "  pattern: gets(...)",
      "  message: Avoid gets.",
      "  languages:",
      "  - c",
      "  severity: WARNING",
      "  metadata:",
      "    cwe:",
      "    - CWE-676",
      "",
    ].join("\n");
    expect(rulePackHash(yaml)).toBe(rulePackHash(json([gets, evalRule])));
    expect(rulePackHash(json([gets, evalRule], 12))).toBe(rulePackHash(json([gets, evalRule])));
  });

  it("a one-byte change inside a rule's pattern gets another sha256", () => {
    const text = json([gets, evalRule, secret]);
    const at = text.indexOf("gets(...)");
    const altered = Buffer.from(text);
    altered[at] = "f".charCodeAt(0);
    expect(altered.length).toBe(Buffer.byteLength(text));
    expect(rulePackHash(altered)).toMatch(/^[0-9a-f]{64}$/);
    expect(rulePackHash(altered)).not.toBe(rulePackHash(text));
  });

  it("is the sha256 of the documented form, so anyone can recompute it from the docs: rules by id, keys sorted, compact JSON, rules only", () => {
    const pack = JSON.stringify({ missed: 3, rules: [{ message: "m", id: "b", pattern: "x" }, { pattern: "y", id: "a", metadata: { z: 1, a: [2, 1] } }] });
    const documented = '{"rules":[{"id":"a","metadata":{"a":[2,1],"z":1},"pattern":"y"},{"id":"b","message":"m","pattern":"x"}]}';
    expect(rulePackHash(pack)).toBe(createHash("sha256").update(documented).digest("hex"));
  });

  it("two rules with one id are ordered by their own normal form, as the docs say, so either order gets one sha256", () => {
    const later = { id: "a", pattern: "z" };
    const earlier = { pattern: "b", id: "a" };
    const documented = '{"rules":[{"id":"a","pattern":"b"},{"id":"a","pattern":"z"}]}';
    const expected = createHash("sha256").update(documented).digest("hex");
    expect(rulePackHash(JSON.stringify({ rules: [later, earlier] }))).toBe(expected);
    expect(rulePackHash(JSON.stringify({ rules: [earlier, later] }))).toBe(expected);
  });

  it("a rules list with an entry that is not a rule with a string id gets no sha256, so the record never names a hash of something else", () => {
    expect(rulePackHash('{"rules":[null]}')).toBeNull();
    expect(rulePackHash('{"rules":[["c.gets"]]}')).toBeNull();
    expect(rulePackHash('{"rules":[{"pattern":"gets(...)"}]}')).toBeNull();
    expect(rulePackHash('{"rules":[{"id":3,"pattern":"gets(...)"}]}')).toBeNull();
    expect(rulePackHash(JSON.stringify({ rules: [gets, null] }))).toBeNull();
    expect(readRulePack(JSON.stringify({ rules: [gets, evalRule], missed: 2 }))).toEqual([gets, evalRule]);
    expect(readRulePack('{"rules":[null]}')).toBeNull();
  });

  it("bytes that are not a rule pack get no sha256, so the record never names a hash of something else", () => {
    expect(rulePackHash("<html>Bad gateway</html>")).toBeNull();
    expect(rulePackHash('{"error":"not found"}')).toBeNull();
    expect(rulePackHash("")).toBeNull();
  });
});

describe("runSemgrep environment and rule-download failure diagnosis", () => {
  const savedEnv = { ...process.env };
  beforeEach(() => {
    delete process.env.OPENQODEX_OFFLINE;
  });
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  });

  function makeScratch(): Scratch {
    return scratchAt(tempDir("oq-sg-scratch-"));
  }

  function makeRepo(): string {
    const repo = tempDir("oq-sg-repo-");
    writeFileSync(path.join(repo, "app.js"), "const x = 1;\n");
    return repo;
  }

  function standIn(scriptBody: string): { path: string; version: string; env: Record<string, string> } {
    const dir = tempDir("oq-sg-bin-");
    const bin = path.join(dir, "semgrep");
    writeFileSync(bin, `#!${process.execPath}\n${scriptBody}\n`);
    chmodSync(bin, 0o755);
    return { path: bin, version: "1.94.0", env: {} };
  }

  const PKG_RESOURCES_WARN =
    "/Users/dev/.openqodex/tools/semgrep/1.94.0/lib/python3.11/site-packages/semgrep/commands/scan.py:42: UserWarning: pkg_resources is deprecated as an API. See https://setuptools.pypa.io/en/latest/pkg_resources.html. The pkg_resources package is slated for removal as early as 2025-11-30. Refrain from using this package or pin to Setuptools<81.\n  import pkg_resources\n";

  it("reports semgrep.dev with exit N prefix when semgrep exits 2 silently with no rule files", async () => {
    const tool = standIn("process.exit(2);");
    const res = await runSemgrep({ repoDir: makeRepo(), changedPaths: ["app.js"], tool, scratch: makeScratch() });
    expect(res.failed).toBe(true);
    expect(res.error).toBe("semgrep exit 2: semgrep did not get its rules from semgrep.dev. Allow that host in this environment's network settings, or check its certificate settings.");
  });

  it("ignores the setuptools pkg_resources warning when deciding whether stderr is silent", async () => {
    const tool = standIn(`process.stderr.write(${JSON.stringify(PKG_RESOURCES_WARN)}); process.exit(2);`);
    const res = await runSemgrep({ repoDir: makeRepo(), changedPaths: ["app.js"], tool, scratch: makeScratch() });
    expect(res.failed).toBe(true);
    expect(res.error).toBe("semgrep exit 2: semgrep did not get its rules from semgrep.dev. Allow that host in this environment's network settings, or check its certificate settings.");
  });

  it("does not treat unreadable rule files as missing rule files when all three entries exist (item 7)", async () => {
    const tool = standIn([
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "fs.writeFileSync(path.join(process.env.TMPDIR, 'semgrep-0.rules'), '{\"rules\":[]}');",
      "fs.writeFileSync(path.join(process.env.TMPDIR, 'semgrep-1.rules'), '{\"rules\":[]}');",
      "fs.mkdirSync(path.join(process.env.TMPDIR, 'semgrep-2.rules'));",
      "process.exit(2);",
    ].join("\n"));
    const res = await runSemgrep({ repoDir: makeRepo(), changedPaths: ["app.js"], tool, scratch: makeScratch() });
    expect(res.failed).toBe(true);
    expect(res.error).toMatch(/^semgrep exit 2:/);
    expect(res.error).not.toContain("semgrep.dev");
  });

  it("keeps real stderr when semgrep exits 2 with an error message", async () => {
    const tool = standIn(`process.stderr.write(${JSON.stringify(PKG_RESOURCES_WARN)} + "bad rule syntax\\n"); process.exit(2);`);
    const res = await runSemgrep({ repoDir: makeRepo(), changedPaths: ["app.js"], tool, scratch: makeScratch() });
    expect(res.failed).toBe(true);
    expect(res.error).toContain("semgrep exit 2:");
    expect(res.error).toContain("bad rule syntax");
    expect(res.error).not.toContain("semgrep.dev");
  });

  it("keeps the old exit reason when all three rule files were written before exit 2", async () => {
    const tool = standIn([
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(process.env.TMPDIR, `semgrep-${i}.rules`), '{\"rules\":[]}');",
      "process.exit(2);",
    ].join("\n"));
    const res = await runSemgrep({ repoDir: makeRepo(), changedPaths: ["app.js"], tool, scratch: makeScratch() });
    expect(res.failed).toBe(true);
    expect(res.error).toMatch(/^semgrep exit 2:/);
    expect(res.error).not.toContain("semgrep.dev");
  });

  it("keeps timed out and mentions semgrep.dev as a possible cause on silent timeout with missing rule files", async () => {
    const tool = standIn(`process.stderr.write(${JSON.stringify(PKG_RESOURCES_WARN)}); setTimeout(() => {}, 10000);`);
    const res = await runSemgrep({ repoDir: makeRepo(), changedPaths: ["app.js"], tool, scratch: makeScratch(), timeoutMs: 250 });
    expect(res.failed).toBe(true);
    expect(res.error).toMatch(/timed out/);
    expect(res.error).toContain("semgrep.dev");
    expect(res.error).not.toContain("did not get its rules");
  });

  it("sets REQUESTS_CA_BUNDLE from SSL_CERT_FILE when REQUESTS_CA_BUNDLE is unset", async () => {
    const caDir = tempDir("oq-sg-ca-");
    const caFile = path.join(caDir, "proxy-ca.pem");
    writeFileSync(caFile, "pem\n");
    const outFile = path.join(caDir, "env.json");
    process.env.SSL_CERT_FILE = caFile;
    delete process.env.REQUESTS_CA_BUNDLE;

    const tool = standIn([
      "const fs = require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(process.env));`,
      "process.stdout.write(JSON.stringify({ results: [] }));",
    ].join("\n"));
    const res = await runSemgrep({ repoDir: makeRepo(), changedPaths: ["app.js"], tool, scratch: makeScratch() });
    expect(res.error).toBeNull();
    const seenEnv = JSON.parse(readFileSync(outFile, "utf8")) as Record<string, string>;
    expect(seenEnv.SSL_CERT_FILE).toBe(caFile);
    expect(seenEnv.REQUESTS_CA_BUNDLE).toBe(caFile);
  });

  it("records packs from a cut output-overflow run and clears rulesKnown when cut-run packs cannot be told apart (item 4)", async () => {
    const repo = tempDir("oq-sg-overflow-repo-");
    writeFileSync(path.join(repo, "a.js"), "const a = 1;\n");
    writeFileSync(path.join(repo, "b.js"), "const b = 2;\n");

    const packA = (i: number) => JSON.stringify({ rules: [{ id: `pack-a-${i}` }] });
    const packB = (i: number) => JSON.stringify({ rules: [{ id: `pack-b-${i}` }] });

    // First call (2 files): writes distinct version-A packs, then overflows 8 MB stdout.
    // Split retries (1 file each): write distinct version-B packs and succeed.
    const toolBoth = standIn([
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const sep = process.argv.indexOf('--');",
      "const files = sep === -1 ? [] : process.argv.slice(sep + 1);",
      "const isCut = files.length > 1;",
      "const tag = isCut ? 'a' : 'b';",
      "const baseTime = isCut ? 1700000000 : 1700000100 + files[0].charCodeAt(0) * 10;",
      "for (let i = 0; i < 3; i++) {",
      "  const f = path.join(process.env.TMPDIR, `semgrep-${tag}-${files[0]}-${i}.rules`);",
      "  fs.writeFileSync(f, JSON.stringify({ rules: [{ id: `pack-${tag}-${i}` }] }));",
      "  fs.utimesSync(f, baseTime + i, baseTime + i);",
      "}",
      "if (isCut) {",
      "  process.stdout.write('x'.repeat(9 * 1024 * 1024), () => process.exit(0));",
      "  return;",
      "}",
      "process.stdout.write(JSON.stringify({ results: [] }));",
    ].join("\n"));

    const resBoth = await runSemgrep({ repoDir: repo, changedPaths: ["a.js", "b.js"], tool: toolBoth, scratch: makeScratch() });
    expect(resBoth.error).toBeNull();
    expect(resBoth.rules).toBeDefined();
    const hashes = new Set((resBoth.rules ?? []).map((r) => r.sha256));
    expect(hashes.has(rulePackHash(packA(0))!)).toBe(true);
    expect(hashes.has(rulePackHash(packB(0))!)).toBe(true);

    // Cut run writes only 2 packs (cannot be told apart) before overflowing -> rulesKnown must become false.
    const toolUnknown = standIn([
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const sep = process.argv.indexOf('--');",
      "const files = sep === -1 ? [] : process.argv.slice(sep + 1);",
      "const isCut = files.length > 1;",
      "const count = isCut ? 2 : 3;",
      "const baseTime = isCut ? 1700000000 : 1700000100 + files[0].charCodeAt(0) * 10;",
      "for (let i = 0; i < count; i++) {",
      "  const f = path.join(process.env.TMPDIR, `semgrep-u-${files[0]}-${i}.rules`);",
      "  fs.writeFileSync(f, JSON.stringify({ rules: [{ id: `pack-u-${i}` }] }));",
      "  fs.utimesSync(f, baseTime + i, baseTime + i);",
      "}",
      "if (isCut) {",
      "  process.stdout.write('x'.repeat(9 * 1024 * 1024), () => process.exit(0));",
      "  return;",
      "}",
      "process.stdout.write(JSON.stringify({ results: [] }));",
    ].join("\n"));

    const resUnknown = await runSemgrep({ repoDir: repo, changedPaths: ["a.js", "b.js"], tool: toolUnknown, scratch: makeScratch() });
    expect(resUnknown.error).toBeNull();
    expect(resUnknown.rules).toBeUndefined();
  });
});
