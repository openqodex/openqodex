import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { scannerConcurrency } from "@openqodex/core";
import { scratchAt } from "../scratch.js";
import { parseSemgrepJson, readRulePack, rulePackHash, runSemgrep } from "./semgrep.js";

delete process.env.OPENQODEX_OFFLINE;

// Tests under src/ are typechecked by packages/scanners/tsconfig.json and
// cannot import tests/temp-dirs.mjs, so this file tracks and removes its own
// temp folders in afterAll.
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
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

// Reproducing tests for issue #684 (Semgrep timeout on large repositories).
// Real subprocesses only (this machine's Node binary wrapped as a tool script).
//
// Failure list, written before the code:
//   1. runSemgrep omits -j <jobs> (letting Semgrep spawn all CPU cores on top
//      of concurrent scanners) or uses --timeout 30 instead of --timeout 10.
//   2. runSemgrep passes a minified bundle under 1 MB to Semgrep instead of
//      excluding it, or skips normal source files / short files / multi-line
//      secret files, or passes --exclude-minified-files (which Semgrep 1.94.0
//      rejects with exit 2).
//   3. Multi-chunk Semgrep scans re-fetch p/default, p/security-audit and
//      p/secrets on chunk 2 instead of reusing the validated local rule files
//      from chunk 1 with --no-rewrite-rule-ids, or double-count/drop rules
//      metadata, or leave temp folders behind.
//   4. When chunk 1 overflows stdout (OutputLimitError) after downloading the
//      three packs, halved sub-chunks re-fetch from the registry instead of
//      reusing the validated local rule files.
//   5. Partial, invalid, or symlinked semgrep-*.rules files are reused instead
//      of falling back safely to the registry packs.
//   6. Large file lists with short names are sent in one giant chunk instead
//      of capping chunk file count so completed chunks keep their findings if
//      a later chunk fails.
describe.skipIf(process.platform === "win32")("runSemgrep large-repo reliability (issue 684)", () => {
  type CallRecord = {
    argv: string[];
    configs: string[];
    files: string[];
    noRewriteRuleIds: boolean;
    configFilesReadable: boolean;
  };

  function makeTool(body: string): { path: string; version: string; env: Record<string, string>; logFile: string } {
    const binDir = tempDir("oq-semgrep-tool-");
    const scriptPath = path.join(binDir, "fake-semgrep.cjs");
    const wrapperPath = path.join(binDir, "semgrep");
    const logFile = path.join(binDir, "calls.jsonl");
    fs.writeFileSync(scriptPath, body, "utf8");
    fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
    return { path: wrapperPath, version: "1.94.0", env: {}, logFile };
  }

  function makeScratch() {
    return scratchAt(fs.realpathSync(tempDir("oq-semgrep-scratch-")));
  }

  function readCalls(logFile: string): CallRecord[] {
    if (!fs.existsSync(logFile)) return [];
    return fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as CallRecord);
  }

  // Standard stub script that mimics Semgrep 1.94.0:
  // - Rejects --exclude-minified-files with exit 2 (matching real Semgrep 1.94.0).
  // - Writes three semgrep-*.rules files into TMPDIR with distinct mtimes when
  //   given registry packs (p/default, p/security-audit, p/secrets).
  // - Logs argv, parsed --config values, target files, and whether every local
  //   --config file was readable and contained valid rule JSON.
  function semgrepStub(logFile: string, extraBehavior = ""): string {
    return `
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
if (argv.includes("--exclude-minified-files")) {
  process.stderr.write("Error: No such option '--exclude-minified-files'.\\n");
  process.exit(2);
}
const configs = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--config" && i + 1 < argv.length) configs.push(argv[i + 1]);
}
const sep = argv.indexOf("--");
const files = sep >= 0 ? argv.slice(sep + 1) : [];
const noRewriteRuleIds = argv.includes("--no-rewrite-rule-ids");
const isRegistry = configs.some((c) => c.startsWith("p/"));
let configFilesReadable = true;
if (!isRegistry) {
  for (const c of configs) {
    try {
      const parsed = JSON.parse(fs.readFileSync(c, "utf8"));
      if (!Array.isArray(parsed.rules)) configFilesReadable = false;
    } catch {
      configFilesReadable = false;
    }
  }
}
const logFile = ${JSON.stringify(logFile)};
const callIndex = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\\n").filter(Boolean).length : 0;
fs.appendFileSync(logFile, JSON.stringify({ argv, configs, files, noRewriteRuleIds, configFilesReadable }) + "\\n");

const tmpDir = process.env.TMPDIR;
const packBodies = [
  JSON.stringify({ rules: [{ id: "pack.default.rule", pattern: "eval($X)" }] }),
  JSON.stringify({ rules: [{ id: "pack.security.rule", pattern: "exec($X)" }] }),
  JSON.stringify({ rules: [{ id: "pack.secrets.rule", pattern: "secret($X)" }] }),
];
function writePacks(count = 3) {
  const baseSec = 1700000000 + callIndex * 10;
  for (let i = 0; i < count; i++) {
    const p = path.join(tmpDir, "semgrep-call" + callIndex + "-" + i + ".rules");
    fs.writeFileSync(p, packBodies[i]);
    fs.utimesSync(p, baseSec + i, baseSec + i);
  }
}
${extraBehavior || "writePacks(3);"}
const results = files.slice(0, 1).map((f) => ({
  check_id: "test.rule",
  path: f,
  start: { line: 1 },
  end: { line: 1 },
  extra: { severity: "WARNING", message: "hit in " + f },
}));
process.stdout.write(JSON.stringify({ results }));
`;
  }

  it("passes -j computed from host parallelism and scannerConcurrency, and --timeout 10 (1)", async () => {
    const repo = tempDir("oq-semgrep-repo-");
    fs.writeFileSync(path.join(repo, "app.py"), "x = 1\n");
    const scratch = makeScratch();
    const logDir = tempDir("oq-semgrep-log-");
    const logFile = path.join(logDir, "calls.jsonl");
    const tool = makeTool(semgrepStub(logFile));

    const result = await runSemgrep({ repoDir: repo, changedPaths: ["app.py"], tool, scratch });
    expect(result.error).toBeNull();
    const calls = readCalls(logFile);
    expect(calls).toHaveLength(1);
    const argv = calls[0]!.argv;
    const expectedJobs = Math.max(1, Math.floor(os.availableParallelism() / scannerConcurrency()));
    const jIdx = argv.indexOf("-j");
    expect(jIdx).toBeGreaterThan(-1);
    expect(argv[jIdx + 1]).toBe(String(expectedJobs));
    const tIdx = argv.indexOf("--timeout");
    expect(tIdx).toBeGreaterThan(-1);
    expect(argv[tIdx + 1]).toBe("10");
  });

  it("excludes minified bundles under 1 MB while keeping normal code, short files, and dense multi-line secret files (2)", async () => {
    const repo = tempDir("oq-semgrep-minified-");
    fs.writeFileSync(path.join(repo, "app.js"), "function greet(name) {\n  return eval(name);\n}\n");
    // 20 KB single-line minified bundle (under 1 MB)
    fs.writeFileSync(path.join(repo, "bundle.min.js"), "function a(x){return eval(x);}".repeat(700));
    // 20 KB minified bundle preceded by a copyright banner comment
    fs.writeFileSync(
      path.join(repo, "vendor.js"),
      "/*! Copyright Example Corp\n * MIT License\n */\n" + "function b(x){return eval(x);}".repeat(700),
    );
    // Short 1-line file (under 4 KB) must NOT be skipped
    fs.writeFileSync(path.join(repo, "tiny.js"), "function c(x){return eval(x);}".repeat(10));
    // Dense multi-line .env file (> 4 KB, < 7% whitespace, ~80 bytes/line) must NOT be skipped
    fs.writeFileSync(
      path.join(repo, "config.env"),
      Array.from({ length: 80 }, (_, i) => `SERVICE_TOKEN_${String(i).padStart(2, "0")}=example_placeholder_value_${"a".repeat(45)}`).join("\n") + "\n",
    );
    // Normal 8 KB source file with one 4.5 KB embedded string near the top must NOT be skipped
    fs.writeFileSync(
      path.join(repo, "with-blob.js"),
      "const header = 'hello world';\n".repeat(60) + `const blob = "${"a".repeat(4500)}";\n` + "export function run(x) { return eval(x); }\n".repeat(50),
    );
    // Normal 12 KB source file with 4 ordinary code lines and one 10 KB string literal must NOT be skipped
    fs.writeFileSync(
      path.join(repo, "with-10kb-literal.js"),
      Array.from({ length: 4 }, (_, i) => `const v${i} = req.query.k${i};`).join("\n") + `\nconst payload = "${"a".repeat(10_000)}";\n`,
    );
    // Normal 50 KB source file with long literals at BOTH ends and ordinary code in the middle must NOT be skipped
    fs.writeFileSync(
      path.join(repo, "large-with-top-blob.js"),
      `const head = "${"x".repeat(17_000)}";\n` +
        Array.from({ length: 20 }, (_, i) => `export function h${i}(req) { return eval(req.body.f${i}); }`).join("\n") +
        `\nconst tail = "${"y".repeat(17_000)}";\n`,
    );

    const scratch = makeScratch();
    const logDir = tempDir("oq-semgrep-log-");
    const logFile = path.join(logDir, "calls.jsonl");
    const tool = makeTool(semgrepStub(logFile));

    const result = await runSemgrep({
      repoDir: repo,
      changedPaths: ["app.js", "bundle.min.js", "vendor.js", "tiny.js", "config.env", "with-blob.js", "with-10kb-literal.js", "large-with-top-blob.js"],
      tool,
      scratch,
    });
    expect(result.error).toBeNull();
    expect(result.note).toBe("skipped 2 minified files");
    const calls = readCalls(logFile);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.argv).not.toContain("--exclude-minified-files");
    expect(calls[0]!.files).toEqual(["app.js", "tiny.js", "config.env", "with-blob.js", "with-10kb-literal.js", "large-with-top-blob.js"]);

    // When every target is minified, semgrep is not spawned and reports a skip reason.
    const onlyMin = await runSemgrep({ repoDir: repo, changedPaths: ["bundle.min.js", "vendor.js"], tool, scratch });
    expect(onlyMin).toEqual({ findings: [], error: null, skipped: "skipped 2 minified files" });
    expect(readCalls(logFile)).toHaveLength(1);
  });

  it("reuses validated local rule packs with --no-rewrite-rule-ids on chunk 2+, keeps rules metadata once, and cleans up temp dir (3)", async () => {
    const repo = tempDir("oq-semgrep-chunks-");
    const files = Array.from({ length: 1_050 }, (_, i) => `f${String(i).padStart(4, "0")}.js`);
    const scratch = makeScratch();
    const logDir = tempDir("oq-semgrep-log-");
    const logFile = path.join(logDir, "calls.jsonl");
    const tool = makeTool(semgrepStub(logFile));

    const result = await runSemgrep({ repoDir: repo, changedPaths: files, tool, scratch });
    expect(result.error).toBeNull();
    const calls = readCalls(logFile);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.configs).toEqual(["p/default", "p/security-audit", "p/secrets"]);
    expect(calls[0]!.noRewriteRuleIds).toBe(false);
    expect(calls[1]!.configs).toHaveLength(3);
    expect(calls[1]!.configs.every((c) => !c.startsWith("p/") && c.endsWith(".rules"))).toBe(true);
    expect(calls[1]!.noRewriteRuleIds).toBe(true);
    expect(calls[1]!.configFilesReadable).toBe(true);
    expect(result.rules).toHaveLength(3);
    expect(result.rules?.map((r) => r.pack)).toEqual(["p/default", "p/security-audit", "p/secrets"]);
    expect(fs.readdirSync(scratch.temp)).toEqual([]);
  });

  it("reuses local rule packs on halved sub-chunks after OutputLimitError on chunk 1 (4)", async () => {
    const repo = tempDir("oq-semgrep-overflow-");
    const files = ["a.js", "b.js"];
    const scratch = makeScratch();
    const logDir = tempDir("oq-semgrep-log-");
    const logFile = path.join(logDir, "calls.jsonl");
    const tool = makeTool(
      semgrepStub(
        logFile,
        `
writePacks(3);
if (files.length > 1) {
  process.stdout.write("x".repeat(9 * 1024 * 1024), () => process.exit(0));
  return;
}
`,
      ),
    );

    const result = await runSemgrep({ repoDir: repo, changedPaths: files, tool, scratch });
    expect(result.error).toBeNull();
    const calls = readCalls(logFile);
    expect(calls).toHaveLength(3);
    expect(calls[0]!.configs).toEqual(["p/default", "p/security-audit", "p/secrets"]);
    for (const sub of calls.slice(1)) {
      expect(sub.configs).toHaveLength(3);
      expect(sub.configs.every((c) => !c.startsWith("p/") && c.endsWith(".rules"))).toBe(true);
      expect(sub.noRewriteRuleIds).toBe(true);
      expect(sub.configFilesReadable).toBe(true);
    }
    expect(result.rules).toHaveLength(3);
    expect(result.findings.map((f) => f.filePath)).toEqual(["a.js", "b.js"]);
  });

  it("does not reuse symlinked or invalid semgrep-*.rules files (5)", async () => {
    const repo = tempDir("oq-semgrep-unsafe-");
    const files = Array.from({ length: 1_050 }, (_, i) => `f${String(i).padStart(4, "0")}.js`);
    const scratch = makeScratch();
    const logDir = tempDir("oq-semgrep-log-");
    const logFile = path.join(logDir, "calls.jsonl");
    const outsideTarget = path.join(logDir, "outside.rules");
    fs.writeFileSync(outsideTarget, JSON.stringify({ rules: [{ id: "outside.rule" }] }));
    const tool = makeTool(
      semgrepStub(
        logFile,
        `
if (callIndex === 0) {
  writePacks(2);
  fs.symlinkSync(${JSON.stringify(outsideTarget)}, path.join(tmpDir, "semgrep-link.rules"));
} else {
  writePacks(3);
}
`,
      ),
    );

    const result = await runSemgrep({ repoDir: repo, changedPaths: files, tool, scratch });
    expect(result.error).toBeNull();
    const calls = readCalls(logFile);
    expect(calls).toHaveLength(2);
    // Chunk 2 must NOT reuse the symlinked pack set; it falls back to registry packs.
    expect(calls[1]!.configs).toEqual(["p/default", "p/security-audit", "p/secrets"]);
    expect(calls[1]!.noRewriteRuleIds).toBe(false);
    expect(result.rules).toBeUndefined();
  });

  it("preserves findings from completed chunks when a later chunk fails on a large short-name file list (6)", async () => {
    const repo = tempDir("oq-semgrep-partial-");
    const files = Array.from({ length: 1_050 }, (_, i) => `f${String(i).padStart(4, "0")}.js`);
    const scratch = makeScratch();
    const logDir = tempDir("oq-semgrep-log-");
    const logFile = path.join(logDir, "calls.jsonl");
    const tool = makeTool(
      semgrepStub(
        logFile,
        `
writePacks(3);
if (callIndex === 1) {
  process.stderr.write("fatal chunk 2 failure\\n");
  process.exit(2);
}
`,
      ),
    );

    const result = await runSemgrep({ repoDir: repo, changedPaths: files, tool, scratch });
    expect(result.failed).toBe(true);
    expect(result.error).toContain("fatal chunk 2 failure");
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.filePath).toBe("f0000.js");
  });

  it("bounds async target filtering by the shared scan budget without stalling the event loop (7)", async () => {
    const repo = tempDir("oq-semgrep-budget-");
    const files: string[] = [];
    const blob = "function a(x){return eval(x);}".repeat(200);
    for (let i = 0; i < 400; i++) {
      const name = `m${String(i).padStart(4, "0")}.js`;
      fs.writeFileSync(path.join(repo, name), blob);
      files.push(name);
    }
    const scratch = makeScratch();
    const logDir = tempDir("oq-semgrep-log-");
    const logFile = path.join(logDir, "calls.jsonl");
    const tool = makeTool(semgrepStub(logFile));

    let timerFired = false;
    const timer = setTimeout(() => {
      timerFired = true;
    }, 1);
    const result = await runSemgrep({ repoDir: repo, changedPaths: files, tool, scratch, timeoutMs: 2 });
    clearTimeout(timer);
    expect(timerFired).toBe(true);
    expect(result.failed).toBe(true);
    expect(result.error).toContain("timed out");
    expect(readCalls(logFile)).toHaveLength(0);
  });
});
