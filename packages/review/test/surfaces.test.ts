// Ways it could fail, written before the code:
//  1. String literals on changed code lines drop flags, env vars, routes,
//     config keys or error codes because codeOf strips string literals, or
//     codeOf itself changes and breaks identifier filtering.
//  2. Changed prose lines miss backticked spans, fenced-command tokens, or
//     plain un-backticked --flag and UPPER_SNAKE tokens.
//  3. Reverse tokens extracted from prose match other prose files instead of
//     requiring a code or schema file hit.
//  4. Matching is case-insensitive or matches partial token prefixes/suffixes.
//  5. A noisy token appearing on more than 15 prose lines floods the block
//     instead of being dropped, or a token with 15 prose lines is dropped.
//  6. A surface keeps more than 6 hits, or changed hits crowd out unchanged
//     stale hits.
//  7. A 5,000-file snapshot exceeds the 10 s walk budget or renders a surface
//     block over SURFACE_BLOCK_BYTES (8 KB).
//  8. An untouched doc comment 12 lines above a changed declaration (outside
//     the 3-line hunk context) is omitted, exceeds 20 lines, or duplicates a
//     short comment already inside the 3-line hunk context.
//  9. A prose-only unit receives an empty neighbourhood because codeOf
//     returns "" for prose files.
// 10. Rendered surface block emits ### headings that interfere with verifier
//     candidate parsing, or emits a block when there are no hits or comments.
// 11. Renaming a CLI flag in code fails to deliver the stale unchanged
//     README.md line into both the contracts finder brief and the verifier
//     brief (and the one-step brief).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "@openqodex/core";
import type { Change } from "@openqodex/core";
import { makeChange } from "../../core/src/test-fixtures.js";
import { makeLineSet } from "../../../tests/line-set.mjs";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";
import {
  buildNeighbourhood,
  codeOf,
  NEIGHBOURHOOD_TIME_MS,
  renderNeighbourhoodBlock,
} from "../src/neighbourhood.js";
import {
  extractAdjacentDocComments,
  extractSurfaces,
  renderSurfaceBlock,
  searchSurfaces,
  SURFACE_BLOCK_BYTES,
  SURFACE_MAX_ADJACENT_COMMENT_LINES,
} from "../src/surfaces.js";
import type { Surface } from "../src/surfaces.js";
import { reviewChange } from "../src/review-change.js";
import type { ModelRequest, ModelReviewer } from "../src/reviewer.js";
import { git } from "./repos.js";

afterAll(removeTempDirs);

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

function makeSnapshot(files: Record<string, string>): string {
  const dir = tempDir("oq-surfaces-");
  writeFiles(dir, files);
  return dir;
}

function makeTestChange(dir: string, lines: Record<string, number[]>, diffs: Change["diffs"] = []): Change {
  const paths = [...new Set([...Object.keys(lines), ...diffs!.map((d) => d.path)])];
  return makeChange({
    repoRoot: dir,
    files: paths.map((path) => ({ path, status: "modified", oldPath: null, binary: false })),
    changedPaths: Object.keys(lines),
    coverage: new Map(Object.entries(lines).map(([path, numbers]) => [path, makeLineSet(numbers)])),
    deletionPoints: new Map(),
    diffs,
    diff: diffs!.map((d) => d.text).join("\n"),
  });
}

function blockOf(brief: string, heading: string): string {
  const start = brief.indexOf(`\n${heading}\n`);
  if (start === -1) return "";
  const next = brief.slice(start + 1).search(/\n## (?!#)/);
  return next === -1 ? brief.slice(start + 1) : brief.slice(start + 1, start + 1 + next);
}

describe("surface extraction", () => {
  it("1. extracts all 6 surface kinds from code string literals and declarations without changing codeOf", () => {
    const flagLine = 'if (argv.includes("--dry-run")) return;';
    const envLine = 'const token = process.env["OPENQODEX_API_TOKEN"];';
    const routeLine = 'app.get("/api/v1/reviews/:id", handleReview);';
    const configLine = 'const limit = config.get("review.max_retries");';
    const errorLine = 'throw new CliError("ERR_AUTH_EXPIRED", "session expired");';
    const nameLine = "export function computeReviewScore(items: number[]): number {";

    // codeOf must still strip string literals on code lines.
    expect(codeOf("src/cli.ts", flagLine)).not.toContain("--dry-run");
    expect(codeOf("src/env.ts", envLine)).not.toContain("OPENQODEX_API_TOKEN");

    expect(extractSurfaces("src/cli.ts", flagLine, 10)).toContainEqual({
      kind: "flag", token: "--dry-run", from: { path: "src/cli.ts", line: 10 },
    });
    expect(extractSurfaces("src/env.ts", envLine, 11)).toContainEqual({
      kind: "env", token: "OPENQODEX_API_TOKEN", from: { path: "src/env.ts", line: 11 },
    });
    expect(extractSurfaces("src/routes.ts", routeLine, 12)).toContainEqual({
      kind: "route", token: "/api/v1/reviews/:id", from: { path: "src/routes.ts", line: 12 },
    });
    expect(extractSurfaces("src/config.ts", configLine, 13)).toContainEqual({
      kind: "configKey", token: "review.max_retries", from: { path: "src/config.ts", line: 13 },
    });
    expect(extractSurfaces("src/errors.ts", errorLine, 14)).toContainEqual({
      kind: "errorCode", token: "ERR_AUTH_EXPIRED", from: { path: "src/errors.ts", line: 14 },
    });
    expect(extractSurfaces("src/score.ts", nameLine, 15)).toContainEqual({
      kind: "name", token: "computeReviewScore", from: { path: "src/score.ts", line: 15 },
    });
  });

  it("2. extracts backticked spans, fenced-command tokens, and plain un-backticked flags and UPPER_SNAKE from changed prose", () => {
    const backticked = extractSurfaces("README.md", "Call `computeReviewScore()` or set `review.max_retries` with `GET /api/v1/items`.", 4);
    expect(backticked.map((s) => [s.kind, s.token])).toEqual(expect.arrayContaining([
      ["name", "computeReviewScore"],
      ["configKey", "review.max_retries"],
      ["route", "/api/v1/items"],
    ]));

    const plain = extractSurfaces("docs/cli.md", "Pass --strict-mode and set OPENQODEX_REGION before running.", 8);
    expect(plain.map((s) => [s.kind, s.token])).toEqual(expect.arrayContaining([
      ["flag", "--strict-mode"],
      ["env", "OPENQODEX_REGION"],
    ]));

    const fenced = extractSurfaces("README.md", "$ mytool --output-format json /v2/health", 12);
    expect(fenced.map((s) => [s.kind, s.token])).toEqual(expect.arrayContaining([
      ["flag", "--output-format"],
      ["route", "/v2/health"],
    ]));

    const inFencePlain = extractSurfaces("README.md", "mytool --output-format json /v2/health", 13, { inFence: true });
    expect(inFencePlain.map((s) => [s.kind, s.token])).toEqual(expect.arrayContaining([
      ["flag", "--output-format"],
      ["route", "/v2/health"],
    ]));
  });

  it("skips generic structural YAML keys while keeping real domain config keys", () => {
    for (const generic of ["name: ci", "steps:", "jobs:", "uses: actions/checkout@v4", "working-directory: ./app", "timeout-minutes: 15", "version: 2"]) {
      expect(extractSurfaces(".github/workflows/ci.yml", generic, 1), generic).toEqual([]);
    }
    const domain = [
      ["total_cents: 100", "total_cents"],
      ["allowPrivilegeEscalation: false", "allowPrivilegeEscalation"],
      ["default_timeout: 30", "default_timeout"],
      ["max_retries: 5", "max_retries"],
    ] as const;
    for (const [line, token] of domain) {
      expect(extractSurfaces("config/service.yaml", line, 1)).toContainEqual({
        kind: "configKey",
        token,
        from: { path: "config/service.yaml", line: 1 },
      });
    }
  });
});

describe("surface search and rendering", () => {
  it("3, 4. keeps reverse prose tokens only on code/schema hits and enforces exact case-sensitive boundaries", () => {
    const dir = makeSnapshot({
      "README.md": "Use --format and API_TOKEN or `ghostSymbol`.\n",
      "docs/other.md": "Mention `ghostSymbol` and --format-json and api_token and MY_API_TOKEN.\n",
      "src/cli.ts": 'const f = "--format";\nconst f2 = "--format-json";\nconst f3 = "--FORMAT";\nconst low = "api_token";\n',
      ".env.example": "API_TOKEN=replace-me\nMY_API_TOKEN=other\napi_token=wrong-case\n",
    });

    const surfaces: Surface[] = [
      ...extractSurfaces("README.md", "Use --format and API_TOKEN or `ghostSymbol`.", 1),
    ];
    const hits = searchSurfaces(dir, surfaces);

    expect(hits.filter((h) => h.surface.token === "ghostSymbol")).toEqual([]);
    const flagHits = hits.filter((h) => h.surface.token === "--format");
    expect(flagHits).toHaveLength(1);
    expect(flagHits[0]).toMatchObject({ path: "src/cli.ts", line: 1, kind: "code" });

    const envHits = hits.filter((h) => h.surface.token === "API_TOKEN");
    expect(envHits).toHaveLength(1);
    expect(envHits[0]).toMatchObject({ path: ".env.example", line: 1, kind: "schema" });
  });

  it("5. drops a token matching more than 15 prose lines and keeps one matching exactly 15", () => {
    const noisyLines = Array.from({ length: 16 }, (_, i) => `Line ${i + 1} mentions --noisy-flag here.`).join("\n") + "\n";
    const okLines = Array.from({ length: 15 }, (_, i) => `Line ${i + 1} mentions --exact-flag here.`).join("\n") + "\n";
    const dir = makeSnapshot({
      "src/cli.ts": 'if (a === "--noisy-flag" || a === "--exact-flag") {}\n',
      "docs/noisy.md": noisyLines,
      "docs/ok.md": okLines,
    });

    const surfaces = extractSurfaces("src/cli.ts", 'if (a === "--noisy-flag" || a === "--exact-flag") {}', 1);
    const hits = searchSurfaces(dir, surfaces);

    expect(hits.filter((h) => h.surface.token === "--noisy-flag")).toEqual([]);
    const kept = hits.filter((h) => h.surface.token === "--exact-flag");
    expect(kept.length).toBe(6);
  });

  it("6. caps each surface at 6 hits and places unchanged hits before changed hits", () => {
    const dir = makeSnapshot({
      "src/cli.ts": 'const x = "--dry-run";\n',
      "docs/a-changed.md": Array.from({ length: 5 }, (_, i) => `Changed ${i + 1}: --dry-run`).join("\n") + "\n",
      "docs/z-unchanged.md": Array.from({ length: 4 }, (_, i) => `Unchanged ${i + 1}: --dry-run`).join("\n") + "\n",
    });

    const surfaces = extractSurfaces("src/cli.ts", 'const x = "--dry-run";', 1);
    const changedLines = new Map<string, Set<number>>([
      ["src/cli.ts", new Set([1])],
      ["docs/a-changed.md", new Set([1, 2, 3, 4, 5])],
    ]);
    const hits = searchSurfaces(dir, surfaces, { changedLines });

    expect(hits).toHaveLength(6);
    expect(hits.slice(0, 4).every((h) => h.path === "docs/z-unchanged.md")).toBe(true);
    expect(hits.slice(4).every((h) => h.path === "docs/a-changed.md")).toBe(true);
  });

  it("7, 10. enforces the 8 KB cap on a 5,000-file fixture within the 10 s walk and emits no ### headings", () => {
    const files: Record<string, string> = {};
    const surfaces: Surface[] = [];
    for (let i = 0; i < 40; i++) {
      const token = `--surface-option-${String(i).padStart(2, "0")}`;
      surfaces.push({ kind: "flag", token, from: { path: "src/cli.ts", line: i + 1 } });
    }
    files["src/cli.ts"] = surfaces.map((s) => `const flag = "${s.token}";`).join("\n") + "\n";
    for (let i = 0; i < 5000; i++) {
      if (i < 160) {
        const idx = i % 40;
        const token = `--surface-option-${String(idx).padStart(2, "0")}`;
        files[`docs/page-${String(i).padStart(4, "0")}.md`] = `Use ${token} to enable mode ${i} with a descriptive documentation sentence.\n`;
      } else {
        files[`src/mod-${String(i).padStart(4, "0")}.ts`] = `export const value${i} = ${i};\n`;
      }
    }
    const dir = makeSnapshot(files);

    const started = Date.now();
    const hits = searchSurfaces(dir, surfaces, { timeMs: NEIGHBOURHOOD_TIME_MS });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(NEIGHBOURHOOD_TIME_MS);
    expect(hits.length).toBeGreaterThan(40);

    const rendered = renderSurfaceBlock(hits, ["src/cli.ts"]);
    expect(rendered).toContain("## Docs and surfaces this change touches");
    expect(Buffer.byteLength(rendered, "utf8")).toBeLessThanOrEqual(SURFACE_BLOCK_BYTES);
    expect(rendered).not.toMatch(/^### /m);
    expect(renderSurfaceBlock([], ["src/cli.ts"], [])).toBe("");
  }, 60_000);

  it("8. extracts an untouched doc comment 12 lines above a changed function and skips short in-context comments", () => {
    const longDoc = [
      "/**",
      " * Computes the retry backoff delay.",
      " * Default base delay is 100 ms.",
      " * Default maximum attempts is 3.",
      " * Exponential factor is 2.",
      " * Jitter is disabled by default.",
      " * Line 7 of doc.",
      " * Line 8 of doc.",
      " * Line 9 of doc.",
      " * Line 10 of doc.",
      " * Line 11 of doc.",
      " */",
      "export function retryDelay(attempt: number, baseMs = 250): number {",
      "  return baseMs * Math.pow(2, attempt);",
      "}",
      "",
      "/** Short in-context doc. */",
      "export function shortHelper(): number {",
      "  return 42;",
      "}",
    ];
    const comments = extractAdjacentDocComments(
      "src/retry.ts",
      longDoc,
      [{ start: 13, end: 13 }, { start: 18, end: 18 }],
      [],
      [],
    );
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({
      path: "src/retry.ts",
      declaration: "retryDelay",
      declarationLine: 13,
      startLine: 1,
      endLine: 12,
    });
    expect(comments[0]!.text).toContain("Default base delay is 100 ms.");

    const rendered = renderSurfaceBlock([], ["src/retry.ts"], comments);
    expect(rendered).toContain("## Docs and surfaces this change touches");
    expect(rendered).toContain("Default base delay is 100 ms.");
    expect(rendered).not.toMatch(/^### /m);

    // A doc comment longer than 20 lines is trimmed to SURFACE_MAX_ADJACENT_COMMENT_LINES.
    const oversizedDoc = [
      "/**",
      ...Array.from({ length: 26 }, (_, i) => ` * Detail line ${i + 1}.`),
      " */",
      "export function oversizedHelper(x: number): number {",
      "  return x + 1;",
      "}",
    ];
    const trimmedComments = extractAdjacentDocComments("src/bigdoc.ts", oversizedDoc, [{ start: 29, end: 29 }], [], []);
    expect(trimmedComments).toHaveLength(1);
    expect(trimmedComments[0]!.endLine - trimmedComments[0]!.startLine + 1).toBe(SURFACE_MAX_ADJACENT_COMMENT_LINES);
    expect(trimmedComments[0]!.text.split("\n")).toHaveLength(SURFACE_MAX_ADJACENT_COMMENT_LINES);
  });

  it("tracks nested markdown fences by character and length so inner fences do not flip state", () => {
    const readme = [
      "````markdown",
      "```js",
      "curl https://api.test /v2/nested-endpoint",
      "```",
      "````",
      "Plain prose line with /v2/after-fence and plainCall() outside fence.",
    ].join("\n") + "\n";
    const dir = makeSnapshot({
      "README.md": readme,
      "src/routes.ts": [
        'app.get("/v2/nested-endpoint", nestedHandler);',
        'app.get("/v2/after-fence", afterHandler);',
        "export function plainCall() { return 1; }",
      ].join("\n") + "\n",
    });
    const packet = buildNeighbourhood({
      snapshotDir: dir,
      change: makeTestChange(dir, { "README.md": [1, 2, 3, 4, 5, 6] }),
      impact: null,
      secrets: [],
    });
    expect(packet.surfaceHits?.some((h) => h.surface.token === "/v2/nested-endpoint" && h.path === "src/routes.ts")).toBe(true);
    expect(packet.surfaceHits?.some((h) => h.surface.token === "/v2/after-fence")).toBe(false);
    expect(packet.surfaceHits?.some((h) => h.surface.token === "plainCall")).toBe(false);
  });

  it("does not enter a false Python docstring state at the closing triple quote of a value string", () => {
    const dir = makeSnapshot({
      "README.md": "Use --query-mode with `runQuery()`.\n",
      "app/query.py": [
        'QUERY = """',
        "SELECT * FROM items",
        '"""',
        'FLAG = "--query-mode"',
        "def runQuery():",
        '    """Real docstring mentioning runQuery."""',
        "    return runQuery",
      ].join("\n") + "\n",
      "src/other.ts": "export function runQuery() { return 1; }\n",
    });
    const revSurfaces = extractSurfaces("README.md", "Use --query-mode with `runQuery()`.", 1);
    const revHits = searchSurfaces(dir, revSurfaces);
    expect(revHits.some((h) => h.surface.token === "--query-mode" && h.path === "app/query.py" && h.line === 4 && h.kind === "code")).toBe(true);

    const fwdSurfaces = extractSurfaces("src/other.ts", "export function runQuery() { return 1; }", 1);
    const fwdHits = searchSurfaces(dir, fwdSurfaces);
    expect(fwdHits.some((h) => h.path === "app/query.py" && h.line === 6 && h.kind === "comment")).toBe(true);
    expect(fwdHits.some((h) => h.path === "app/query.py" && (h.line === 5 || h.line === 7))).toBe(false);
  });

  it("prevents earlier code hits from crowding out later doc and schema hits", () => {
    const dir = makeSnapshot({
      "a-code.ts": Array.from({ length: 30 }, (_, i) => `const v${i} = process.env["CUSTOM_SURFACE_ENV"];`).join("\n") + "\n",
      "src/env.ts": 'export const env = process.env["CUSTOM_SURFACE_ENV"];\n',
      "z-config.yaml": "CUSTOM_SURFACE_ENV: production\n",
      "z-docs.md": "Set CUSTOM_SURFACE_ENV before starting the worker.\n",
    });
    const surfaces = extractSurfaces("src/env.ts", 'export const env = process.env["CUSTOM_SURFACE_ENV"];', 1);
    const hits = searchSurfaces(dir, surfaces);
    expect(hits.some((h) => h.path === "z-docs.md" && h.kind === "doc")).toBe(true);
    expect(hits.some((h) => h.path === "z-config.yaml" && h.kind === "schema")).toBe(true);
  });

  it("does not adopt an earlier declaration for a top-level hunk and strips Python trailing comments on def signatures", () => {
    const pyLines = [
      "def prev_fn():",
      '    """Previous function docstring."""',
      "    return 1",
      "",
      "MAX_RETRIES = 5",
      "",
      "CONFIG = {",
      '    "retries": 5,',
      "}",
      "",
      "def compute(x: int) -> int:  # returns doubled value",
      '    """Computes twice x.',
      "    Line 2.",
      "    Line 3.",
      "    Line 4.",
      '    """',
      "    return x * 2",
    ];
    // Hunks on top-level constant and top-level dict entry must not adopt prev_fn.
    expect(extractAdjacentDocComments("app/mod.py", pyLines, [{ start: 5, end: 5 }], [], [])).toEqual([]);
    expect(extractAdjacentDocComments("app/mod.py", pyLines, [{ start: 8, end: 8 }], [], [])).toEqual([]);

    // Changed def line with trailing comment still finds its docstring.
    const comments = extractAdjacentDocComments("app/mod.py", pyLines, [{ start: 11, end: 11 }], [], []);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ declaration: "compute", declarationLine: 11, startLine: 12, endLine: 16 });
    expect(comments[0]!.text).toContain("Computes twice x.");
  });

  it("keeps removed-line surface hits on the replacement line or next unchanged line after a deletion", () => {
    const dir = makeSnapshot({
      "src/cli.ts": [
        "export function run(argv: string[]) {",
        "  // legacy note still mentions --removed-flag",
        "  return argv;",
        "}",
      ].join("\n") + "\n",
    });
    const diff = [
      "diff --git a/src/cli.ts b/src/cli.ts",
      "--- a/src/cli.ts",
      "+++ b/src/cli.ts",
      "@@ -1,4 +1,4 @@",
      " export function run(argv: string[]) {",
      '-  if (argv.includes("--removed-flag")) return [];',
      "+  // legacy note still mentions --removed-flag",
      "   return argv;",
      " }",
    ].join("\n") + "\n";
    const packet = buildNeighbourhood({
      snapshotDir: dir,
      change: makeTestChange(dir, { "src/cli.ts": [2] }, [{ path: "src/cli.ts", text: diff }]),
      impact: null,
      secrets: [],
    });
    expect(packet.surfaceHits?.some((h) => h.surface.token === "--removed-flag" && h.path === "src/cli.ts" && h.line === 2)).toBe(true);
  });

  it("9. seeds a prose-only unit neighbourhood from reverse tokens found in code", () => {
    const dir = makeSnapshot({
      "README.md": "Run with --dry-run or call `computeTotal()` using `BILLING_MODE`.\n",
      "src/cli.ts": 'export function parseArgs(argv: string[]) {\n  return argv.includes("--dry-run");\n}\n',
      "src/billing.ts": "export function computeTotal(n: number) {\n  return n * 2;\n}\n",
      ".env.example": "BILLING_MODE=sandbox\n",
    });

    const packet = buildNeighbourhood({
      snapshotDir: dir,
      change: makeTestChange(dir, { "README.md": [1] }),
      impact: null,
      secrets: [],
    });

    const block = renderNeighbourhoodBlock(packet, ["README.md"]);
    expect(block).toContain("## Code around the change");
    expect(block).toContain("computeTotal");
    expect(block).toContain("src/billing.ts");
    expect(packet.surfaceHits?.some((h) => h.path === "src/cli.ts" && h.surface.token === "--dry-run")).toBe(true);
    expect(packet.surfaceHits?.some((h) => h.path === ".env.example" && h.surface.token === "BILLING_MODE")).toBe(true);
  });
});

describe("end-to-end surface block delivery in staged and one-step review", () => {
  it("11. delivers a stale unchanged README.md line into contracts finder, verifier, and one-step briefs when a CLI flag is renamed", async () => {
    const dir = tempDir("oq-surfaces-e2e-");
    git(dir, "init", "-q", "-b", "main");
    writeFiles(dir, {
      "src/cli.ts": [
        "export function runCli(argv: string[]): string {",
        '  if (argv.includes("--old-flag")) {',
        '    return "dry";',
        "  }",
        '  return "run";',
        "}",
        "",
      ].join("\n"),
      "README.md": [
        "# Tool",
        "",
        "Pass `--old-flag` to run without writing files.",
        "",
      ].join("\n"),
    });
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "Base");
    const baseSha = git(dir, "rev-parse", "HEAD");

    writeFiles(dir, {
      "src/cli.ts": [
        "export function runCli(argv: string[]): string {",
        '  if (argv.includes("--new-flag")) {',
        '    return "dry";',
        "  }",
        '  return "run";',
        "}",
        "",
      ].join("\n"),
    });
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "Rename flag");
    const headSha = git(dir, "rev-parse", "HEAD");

    const finds = new Map<string, string>();
    const verifies: string[] = [];
    const oneStepBriefs: string[] = [];

    const makeModel = (): ModelReviewer => ({
      kind: "model",
      model: "fixture-model",
      maxOutputTokens: 4096,
      async complete(request: ModelRequest) {
        const brief = request.messages.find((m) => m.role === "user")?.text ?? "";
        const changeId = /`change_id`: `([0-9a-f]{12})`/.exec(brief)?.[1] ?? "missing";
        if (brief.startsWith("# OpenQodex review brief: find pass")) {
          const pass = /^Pass: (local|contracts)$/m.exec(brief)![1]!;
          finds.set(pass, brief);
          const hunks = [...brief.matchAll(/^### (h\d+) /gm)].map((m) => m[1]!);
          const answer = {
            version: "find-2",
            change_id: changeId,
            unit: /^Unit: (u\d+)$/m.exec(brief)![1],
            examined: hunks,
            analysis: [{
              hunks,
              changed: "The CLI flag changed from --old-flag to --new-flag.",
              could_break: "README.md still documents --old-flag.",
              outcome: pass === "contracts" ? "candidate" : "ruled_out",
              ...(pass === "contracts" ? {} : { why: "Local logic is valid." }),
            }],
            candidates: pass === "contracts" ? [{
              severity: "minor",
              category: "bug",
              confidence: 0.9,
              file_path: "src/cli.ts",
              line_number: 2,
              title: "README still documents removed flag",
              claim: "The CLI now checks --new-flag instead of --old-flag, while README.md still documents --old-flag.",
              evidence: [
                { file_path: "src/cli.ts", line_number: 2, quote: '  if (argv.includes("--new-flag")) {' },
                { file_path: "README.md", line_number: 3, quote: "Pass `--old-flag` to run without writing files." },
              ],
            }] : [],
          };
          return { message: { text: JSON.stringify(answer), toolCalls: [] }, usage: { model: "fixture-model", inputTokens: 100, outputTokens: 50, costUsd: 0.001 } };
        }
        if (brief.startsWith("# OpenQodex review brief: verify pass")) {
          verifies.push(brief);
          const ids = [...brief.matchAll(/^### (k\d+) \(finder\)\n[\s\S]*?^- Location: src\/cli\.ts:(\d+)$[\s\S]*?^- Title: (.*)$/gm)];
          const answer = {
            version: "verify-1",
            change_id: changeId,
            verdicts: ids.map((m) => ({
              id: m[1],
              verdict: "confirmed",
              reason: "src/cli.ts:2 now checks --new-flag while README.md:3 documents --old-flag.",
              duplicate_of: null,
              severity: "minor",
              category: "bug",
              confidence: 0.9,
              file_path: "src/cli.ts",
              line_number: Number(m[2]),
              title: m[3],
              problem: "The CLI renamed --old-flag to --new-flag without updating README.md.",
              consequence: "Users following README.md pass a flag the CLI ignores.",
              fix: "Update README.md line 3 to document --new-flag.",
              suggested_change: null,
              tier: "finding",
              relied_on: [{ file_path: "README.md", line_number: 3 }],
            })),
          };
          return { message: { text: JSON.stringify(answer), toolCalls: [] }, usage: { model: "fixture-model", inputTokens: 100, outputTokens: 50, costUsd: 0.001 } };
        }
        oneStepBriefs.push(brief);
        const answer = {
          version: 2,
          change_id: changeId,
          summary: "Renames --old-flag to --new-flag.",
          findings: [],
          dropped: [],
        };
        return { message: { text: JSON.stringify(answer), toolCalls: [] }, usage: { model: "fixture-model", inputTokens: 100, outputTokens: 50, costUsd: 0.001 } };
      },
    });

    const staged = await reviewChange(
      { clonePath: dir, mergeBaseSha: baseSha, headSha, config: { ...DEFAULT_CONFIG, stages: true } },
      makeModel(),
      {
        profile: "server",
        workDir: tempDir("oq-surfaces-work-"),
        installRoot: tempDir("oq-surfaces-install-"),
        tools: { web: false, shell: false },
        scanners: "preinstalled",
        budget: { deadlineMs: 120_000, authorize: async () => true },
      },
    );
    expect(staged.status, staged.reason).toMatch(/^complete/);

    const contractsSurface = blockOf(finds.get("contracts")!, "## Docs and surfaces this change touches");
    expect(contractsSurface).toContain("--old-flag");
    expect(contractsSurface).toContain("README.md:3");
    expect(contractsSurface).toContain("Pass `--old-flag` to run without writing files.");
    expect(blockOf(finds.get("local")!, "## Docs and surfaces this change touches")).toBe("");

    expect(verifies.length).toBeGreaterThan(0);
    const verifySurface = blockOf(verifies[0]!, "## Docs and surfaces this change touches");
    expect(verifySurface).toContain("--old-flag");
    expect(verifySurface).toContain("README.md:3");
    expect(verifySurface).toContain("Pass `--old-flag` to run without writing files.");
    expect(verifySurface).not.toMatch(/^### /m);

    const oneStep = await reviewChange(
      { clonePath: dir, mergeBaseSha: baseSha, headSha, config: { ...DEFAULT_CONFIG, stages: false } },
      makeModel(),
      {
        profile: "server",
        workDir: tempDir("oq-surfaces-work-one-"),
        installRoot: tempDir("oq-surfaces-install-one-"),
        tools: { web: false, shell: false },
        scanners: "preinstalled",
        budget: { deadlineMs: 120_000, authorize: async () => true },
      },
    );
    expect(oneStep.status, oneStep.reason).toMatch(/^complete/);
    expect(oneStepBriefs.length).toBe(1);
    const oneStepSurface = blockOf(oneStepBriefs[0]!, "## Docs and surfaces this change touches");
    expect(oneStepSurface).toContain("README.md:3");
  });
});
