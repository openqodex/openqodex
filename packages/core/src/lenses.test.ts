// Ways the lens catalog and selector could fail:
// 1. A malformed lens (no frontmatter, no name, no description, empty body,
//    bad regex) is accepted instead of failing loudly.
// 2. A shipped lens does not parse, or two share a name.
// 3. The lens folder is looked up from the current directory, or a folder
//    with no markdown in it (the bundle's) is picked.
// 4. A lens fires when its file glob or its content regex does not match.
// 5. More than four lenses are selected, or the ranking is not most specific
//    first, then lowest floor, then name.
// 6. A shipped lens still carries an em dash or private wording.
// 7. A lens a scanner rule covers is still handed to the reviewer though the
//    rule ran on every changed file the lens matches; or it stands down when
//    the rule ran on only some of them, or not at all.
// 8. CRLF frontmatter fences reject a valid lens with mixed line endings.
// 9. A trigger glob over the limit is accepted and silently matches nothing.
// 10. A refusal does not name the lens file and escaped trigger glob.
// 11. A valid trigger glob of exactly 1,024 characters is refused.
// 12. selectLensesForUnit leaks lenses across units, selects lenses for an
//     empty unit, or misses a unit's own lenses when another unit fills the
//     global four-lens cap; or finalize rejects a finding citing any unit's
//     lens when the manifest carries the union of units' lenses.
// 13. doc-drift or config-default-drift misses its target doc/config/schema
//     paths or fires on ordinary code files.
// 14. MAX_UNIT_LENSES_BYTES is smaller than the four largest shipped lenses
//     rendered in a finder brief, causing partBudget to under-reserve.
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeLineSet } from "../../../tests/line-set.mjs";
import { lensBlock } from "./brief.js";
import { buildFindBrief } from "./brief-staged.js";
import { finalizeReview } from "./finalize.js";
import {
  MAX_UNIT_LENSES_BYTES,
  defaultLensDir,
  loadLensCatalog,
  parseLens,
  selectLenses,
  selectLensesForDiff,
  selectLensesForUnit,
  type Lens,
} from "./lenses.js";
import { finding, makeChange, makeConfig, makeManifest, makeScan, makeSubmission } from "./test-fixtures.js";
import type { ReviewUnit } from "./types.js";

const FILE_DIFF = [
  "diff --git a/src/api/billing.ts b/src/api/billing.ts",
  "index 111..222 100644",
  "--- a/src/api/billing.ts",
  "+++ b/src/api/billing.ts",
  "@@ -1,3 +1,5 @@",
  ' import { db } from "./db";',
  "+",
  "+await db.users.upsert({ id, stage: 'active' });",
  " export const x = 1;",
].join("\n");

describe("parseLens", () => {
  it("accepts CRLF fences with mixed line endings", () => {
    const lens = parseLens("---\r\nname: x\ndescription: y\r\n---\r\nbody\r\n");
    expect(lens.name).toBe("x");
    expect(lens.description).toBe("y");
    expect(lens.body).toBe("body");
  });

  it("throws when name or description is missing", () => {
    expect(() => parseLens(`---\ndescription: x\n---\nbody`)).toThrow(/name/);
    expect(() => parseLens(`---\nname: x\n---\nbody`)).toThrow(/description/);
  });

  it("throws when the hunk_regex is invalid", () => {
    expect(() => parseLens(`---\nname: bad\ndescription: bad\ntriggers:\n  hunk_regex: "[unclosed"\n---\nbody`)).toThrow(/regex/);
  });

  it("throws when body is empty", () => {
    expect(() => parseLens(`---\nname: a\ndescription: b\n---\n   `)).toThrow(/body/);
  });

  it("throws when frontmatter delimiters are missing", () => {
    expect(() => parseLens("no frontmatter")).toThrow(/frontmatter/);
  });

  it("refuses a trigger glob over the limit instead of silently matching nothing (9)", () => {
    const glob = "*".repeat(1025);
    expect(() => parseLens(`---\nname: long-glob\ndescription: d\ntriggers:\n  files: ["*.ts", "${glob}"]\n---\nbody`))
      .toThrow(`lens long-glob: trigger file glob exceeds 1024 characters: ${JSON.stringify(glob)}`);
  });

  it("names the lens file and escaped trigger glob in the refusal (10)", () => {
    const dir = mkdtempSync(join(tmpdir(), "openqodex-lens-"));
    const glob = '"\n' + "*".repeat(1025);
    try {
      writeFileSync(join(dir, "long-trigger.md"), `---\nname: long-glob\ndescription: d\ntriggers:\n  files: [${JSON.stringify(glob)}]\n---\nbody`);
      expect(() => loadLensCatalog(dir))
        .toThrow(`failed to parse lens long-trigger.md: lens long-glob: trigger file glob exceeds 1024 characters: ${JSON.stringify(glob)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts a trigger glob of exactly 1024 characters (11)", () => {
    const glob = "*".repeat(1024);
    const lens = parseLens(`---\nname: limit-glob\ndescription: d\ntriggers:\n  files: ["${glob}"]\n---\nbody`);
    expect(lens.triggers.files).toEqual([glob]);
  });
});

function lens(name: string, triggers: Lens["triggers"], floor = 0.7): Lens {
  return { name, description: "d", triggers, confidenceFloor: floor, body: "b" };
}

describe("selectLensesForDiff without file globs", () => {
  it("matches and skips by hunk regex, case-insensitively", () => {
    const catalog = [lens("upsert", { hunkRegex: "\\bupsert\\b" })];
    expect(selectLensesForDiff({ diff: FILE_DIFF.replace("upsert", "UPSERT"), files: [], catalog })).toHaveLength(1);
    expect(selectLensesForDiff({ diff: FILE_DIFF.replace("upsert", "insert"), files: [], catalog })).toEqual([]);
  });

  it("caps the number of selected lenses at 4", () => {
    const catalog = ["l1", "l2", "l3", "l4", "l5", "l6"].map((n) => lens(n, {}));
    expect(selectLensesForDiff({ diff: "", files: [], catalog })).toHaveLength(4);
  });

  it("ranks a content-matched lens ahead of always-on ones", () => {
    const catalog = [lens("a-always", {}), lens("b-always", {}), lens("z-hunk", { hunkRegex: "upsert" })];
    const out = selectLensesForDiff({ diff: FILE_DIFF, files: [], catalog });
    expect(out.map((l) => l.name)).toEqual(["z-hunk", "a-always", "b-always"]);
  });

  it("breaks a specificity tie by lower confidence floor first", () => {
    const catalog = [lens("high", {}, 0.9), lens("low", {}, 0.6), lens("mid", {}, 0.75)];
    const out = selectLensesForDiff({ diff: "", files: [], catalog });
    expect(out.map((l) => l.name)).toEqual(["low", "mid", "high"]);
  });
});

describe("selectLensesForDiff with file globs", () => {
  it("skips a lens when no file matches the glob", () => {
    const py = lens("py-thing", { files: ["*.py", "**/*.py"] });
    expect(selectLensesForDiff({ diff: FILE_DIFF, files: ["src/api/billing.ts"], catalog: [py] })).toEqual([]);
  });

  it("ranks hunk-and-file, then file-only, then always-on", () => {
    const catalog = [
      lens("a-always", {}),
      lens("b-always", {}),
      lens("c-always", {}),
      lens("m-file", { files: ["*.ts", "**/*.ts"] }),
      lens("z-specific", { files: ["*.ts", "**/*.ts"], hunkRegex: "\\bupsert\\b" }),
    ];
    const out = selectLensesForDiff({ diff: FILE_DIFF, files: ["src/api/billing.ts"], catalog });
    expect(out.map((l) => l.name)).toEqual(["z-specific", "m-file", "a-always", "b-always"]);
  });

  it("selects the SQL lenses from the shipped catalog for Java and SQL changes", () => {
    const catalog = loadLensCatalog();
    const select = (diff: string, files: string[]) => selectLensesForDiff({ diff, files, catalog }).map((l) => l.name);
    const java = [
      "+++ b/src/main/java/com/example/EmployeeController.java",
      '+@PostMapping("/employees")',
      '+  String sql = "SELECT * FROM employees WHERE id = " + dto.getId();',
    ].join("\n");
    const picked = select(java, ["src/main/java/com/example/EmployeeController.java"]);
    expect(picked).toContain("sql-string-concatenation");
    expect(picked).toContain("auth-missing-on-state-change-route");

    const fn = `--- a/db/fn.sql\n+++ b/db/fn.sql\n@@\n+CREATE FUNCTION public.do_thing() RETURNS void\n+LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN END $$;\n`;
    expect(select(fn, ["db/fn.sql"])).toContain("supabase-security-definer-no-search-path");
    const migration = `--- /dev/null\n+++ b/migrations/20260610120000_x.sql\n@@\n+-- @include sql/functions/get_all_teams.sql\n`;
    expect(select(migration, ["migrations/20260610120000_x.sql"])).toContain("sql-migration-references-later-object");
    const ui = `--- a/ui/App.tsx\n+++ b/ui/App.tsx\n@@\n+const x = 1;\n`;
    expect(select(ui, ["ui/App.tsx"])).not.toContain("sql-migration-references-later-object");
  });
});

describe("a lens a scanner rule covers (7)", () => {
  const TSX_DIFF = "--- a/web/a.tsx\n+++ b/web/a.tsx\n@@\n+useEffect(() => load(id), []);\n";
  const catalog = () => loadLensCatalog().filter((l) => l.name === "react-use-effect-missing-deps");
  const ranOn = (files: string[]) => (token: string, file: string) => token === "oxlint:react-hooks/exhaustive-deps" && files.includes(file);

  it("stands down when oxlint's react rule ran on every changed file the lens matches", () => {
    const out = selectLensesForDiff({ diff: TSX_DIFF, files: ["web/a.tsx", "web/util.ts"], catalog: catalog(), covered: ranOn(["web/a.tsx"]) });
    expect(out).toEqual([]);
  });

  it("is kept when the rule ran on only some of them, or did not run", () => {
    const files = ["web/a.tsx", "legacy/b.jsx"];
    expect(selectLensesForDiff({ diff: TSX_DIFF, files, catalog: catalog(), covered: ranOn(["web/a.tsx"]) }).map((l) => l.name)).toEqual(["react-use-effect-missing-deps"]);
    expect(selectLensesForDiff({ diff: TSX_DIFF, files, catalog: catalog() }).map((l) => l.name)).toEqual(["react-use-effect-missing-deps"]);
  });
});

describe("the shipped catalog", () => {
  it("parses every lens, 51 of them, with unique names and usable bodies", () => {
    const catalog = loadLensCatalog();
    expect(catalog).toHaveLength(51);
    const names = catalog.map((l) => l.name);
    expect(new Set(names).size).toBe(names.length);
    for (const l of catalog) {
      expect(l.body.length).toBeGreaterThan(50);
      expect(l.confidenceFloor).toBeGreaterThan(0);
      expect(l.confidenceFloor).toBeLessThanOrEqual(1);
    }
  });

  it("carries no em dash and no provenance from another review product", () => {
    const dir = defaultLensDir();
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".md"))) {
      const text = readFileSync(join(dir, file), "utf8");
      expect(text, file).not.toContain(String.fromCharCode(0x2014));
      expect(text, file).not.toMatch(/caught by|motivated this lens|qodex/i);
    }
  });

  it("fits the rendered top four shipped lenses inside MAX_UNIT_LENSES_BYTES (14)", () => {
    const catalog = loadLensCatalog();
    const topFour = [...catalog]
      .sort((a, b) => Buffer.byteLength(lensBlock([b], false, true), "utf8") - Buffer.byteLength(lensBlock([a], false, true), "utf8"))
      .slice(0, 4);
    const bytes = Buffer.byteLength(lensBlock(topFour, false, true), "utf8");
    expect(bytes).toBeLessThanOrEqual(MAX_UNIT_LENSES_BYTES);
  });
});

describe("doc-drift and config-default-drift triggers (13)", () => {
  const catalog = () => loadLensCatalog();

  it("triggers doc-drift on prose and doc paths and not on code files", () => {
    const select = (file: string) =>
      selectLensesForDiff({
        diff: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new\n`,
        files: [file],
        catalog: catalog(),
      }).map((l) => l.name);

    for (const file of ["README.md", "packages/app/README.txt", "docs/cli.md", "site/docs/guide.txt", "notes/intro.mdx", "guide.rst"]) {
      expect(select(file), file).toContain("doc-drift");
    }
    expect(select("src/auth.ts")).not.toContain("doc-drift");
    expect(select("config.yaml")).not.toContain("doc-drift");
  });

  it("triggers config-default-drift on config and schema paths and not on code or markdown files", () => {
    const select = (file: string) =>
      selectLensesForDiff({
        diff: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new\n`,
        files: [file],
        catalog: catalog(),
      }).map((l) => l.name);

    for (const file of [
      "config.yaml",
      "deploy/app.yml",
      "settings.json",
      "pyproject.toml",
      ".env.example",
      "apps/web/.env.example",
      "openapi.spec",
      "api/openapi-v3.yaml",
      "schema.graphql",
      "db/schema.prisma",
    ]) {
      expect(select(file), file).toContain("config-default-drift");
    }
    expect(select("src/auth.ts")).not.toContain("config-default-drift");
    expect(select("README.md")).not.toContain("config-default-drift");
    expect(select("package.json")).not.toContain("config-default-drift");
    expect(select("tsconfig.json")).not.toContain("config-default-drift");
  });
});

describe("selectLensesForUnit and union manifest in finalize (12)", () => {
  const AUTH_DIFF = [
    "diff --git a/src/auth.ts b/src/auth.ts",
    "--- a/src/auth.ts",
    "+++ b/src/auth.ts",
    "@@ -1,2 +1,7 @@",
    " export function register(app: any) {",
    "+  app.post('/admin', (req: any) => {",
    "+    const token = Math.random().toString(36);",
    "+    const parsed = JSON.parse(req.body);",
    "+    eval(parsed.expr);",
    "+    return token;",
    "+  });",
    " }",
  ].join("\n");

  const README_DIFF = [
    "diff --git a/README.md b/README.md",
    "--- a/README.md",
    "+++ b/README.md",
    "@@ -1,2 +1,3 @@",
    " # App",
    "+Run with `--timeout 120` to set the default limit.",
    " End.",
  ].join("\n");

  function authAndReadmeChange(withDiffs: boolean) {
    const fullDiff = `${AUTH_DIFF}\n${README_DIFF}\n`;
    return makeChange({
      files: [
        { path: "src/auth.ts", status: "modified", oldPath: null, binary: false },
        { path: "README.md", status: "modified", oldPath: null, binary: false },
      ],
      changedPaths: ["src/auth.ts", "README.md"],
      coverage: new Map([
        ["src/auth.ts", makeLineSet([2, 3, 4, 5, 6, 7])],
        ["README.md", makeLineSet([2])],
      ]),
      diff: fullDiff,
      ...(withDiffs
        ? {
            diffs: [
              { path: "src/auth.ts", text: `${AUTH_DIFF}\n` },
              { path: "README.md", text: `${README_DIFF}\n` },
            ],
          }
        : {}),
    });
  }

  for (const withDiffs of [false, true]) {
    it(`scopes auth and doc-drift lenses to their own units and accepts both in finalize (diffs=${withDiffs})`, () => {
      const catalog = loadLensCatalog();
      const change = authAndReadmeChange(withDiffs);

      // An empty unit selects no lenses so partBudget measures fixed blocks without lenses.
      expect(selectLensesForUnit(change, [], catalog)).toEqual([]);

      // Globally, four higher-specificity code lenses fill the cap and crowd out doc-drift.
      const globalNames = selectLenses(change).map((l) => l.name);
      expect(globalNames).toHaveLength(4);
      expect(globalNames).toContain("auth-missing-on-state-change-route");
      expect(globalNames).not.toContain("doc-drift");

      // Per unit, each unit gets only its own matching lenses.
      const authLenses = selectLensesForUnit(change, ["src/auth.ts"], catalog);
      const readmeLenses = selectLensesForUnit(change, ["README.md"], catalog);
      expect(authLenses.map((l) => l.name)).toContain("auth-missing-on-state-change-route");
      expect(authLenses.map((l) => l.name)).not.toContain("doc-drift");
      expect(readmeLenses.map((l) => l.name)).toEqual(["doc-drift"]);

      const authUnit: ReviewUnit = {
        id: "u1",
        files: ["src/auth.ts"],
        hunks: [{ id: "h1", path: "src/auth.ts", start: 2, end: 7, deletion: false }],
        diffBytes: 200,
      };
      const readmeUnit: ReviewUnit = {
        id: "u2",
        files: ["README.md"],
        hunks: [{ id: "h2", path: "README.md", start: 2, end: 2, deletion: false }],
        diffBytes: 80,
      };
      const scan = makeScan({ candidates: [] });
      const config = makeConfig();
      const authBrief = buildFindBrief({ change, scan, lenses: authLenses, config, secrets: [] }, authUnit, "local").text;
      const readmeBrief = buildFindBrief({ change, scan, lenses: readmeLenses, config, secrets: [] }, readmeUnit, "local").text;

      expect(authBrief).toContain("### auth-missing-on-state-change-route");
      expect(authBrief).not.toContain("### doc-drift");
      expect(readmeBrief).toContain("### doc-drift");
      expect(readmeBrief).not.toContain("### auth-missing-on-state-change-route");

      // The union of units' lenses lets finalize accept findings citing either unit's lens.
      const union = [...authLenses, ...readmeLenses].map((l) => ({ name: l.name, confidenceFloor: l.confidenceFloor }));
      const manifest = makeManifest(change, { lenses: union });
      const report = finalizeReview({
        change,
        scan,
        manifest,
        config,
        submission: makeSubmission({
          change_id: change.id,
          findings: [
            finding({
              file_path: "src/auth.ts",
              line_number: 2,
              category: "security",
              severity: "major",
              confidence: 0.9,
              title: "Admin route lacks authentication",
              source: "lens:auth-missing-on-state-change-route",
              candidate: null,
            }),
            finding({
              file_path: "README.md",
              line_number: 2,
              category: "bug",
              severity: "minor",
              confidence: 0.85,
              title: "Documented timeout flag does not exist",
              source: "lens:doc-drift",
              candidate: null,
            }),
          ],
          dropped: [],
        }),
      });
      expect(report.findings.map((f) => f.source)).toEqual([
        "lens:auth-missing-on-state-change-route",
        "lens:doc-drift",
      ]);
    });
  }
});
