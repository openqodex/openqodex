// The fast gate's choice of unit tests (scripts/gate-select.mjs).
//
// Ways it could fail, written before the code:
//  1. A change to a package leaves out a package that depends on it, directly
//     or through another one, so a break there passes the fast gate.
//  2. A test that reads another package's files by path (core's tests run
//     packages/cli/dist/bin.js) is left out when that package changes.
//  3. A path outside the packages (root config, the lockfile, tests/,
//     benchmark/), or a file in packages/ that belongs to no package, runs
//     only some tests instead of all of them.
//  4. An empty change, or one that reaches every package, runs a subset.
//  5. A renamed file counts only under its new name, or a staged, unstaged or
//     untracked file is missed; a missing origin/main is read as no change.
//  6. A docs-only change skips a unit test that reads the repository's real
//     docs, or treats scripts, workflows, lockfiles, root config or .changeset
//     files as docs-only.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { isRepoDocPath } from "../../../scripts/ci-scope.mjs";
import { changedPaths, dependencyMap, DOC_TESTS, select } from "../../../scripts/gate-select.mjs";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
// base <- mid <- top, and other alone; side's tests read mid's files.
const map = {
  base: { uses: [], readBy: [] },
  mid: { uses: ["base"], readBy: ["packages/side"] },
  top: { uses: ["mid"], readBy: [] },
  other: { uses: [], readBy: [] },
  side: { uses: [], readBy: [] },
};

describe("the packages a change selects", () => {
  it("a package brings every package that depends on it, directly or not (failure 1)", () => {
    expect(select(["packages/base/src/a.ts"], map)).toMatchObject({ all: false, filters: ["packages/base", "packages/mid", "packages/side", "packages/top"] });
    expect(select(["packages/top/src/a.ts"], map)).toMatchObject({ all: false, filters: ["packages/top"] });
  });

  it("a package brings the tests that read its files, but not their dependents (failure 2)", () => {
    const r = select(["packages/mid/test/x.test.ts"], map);
    expect(r).toMatchObject({ all: false, filters: ["packages/mid", "packages/side", "packages/top"] });
    expect(r.reason).toContain("tests that read them: packages/side");
  });

  it("a path outside the packages, or in no package, runs every test and says which path (failure 3)", () => {
    for (const p of [
      "package.json",
      "vitest.config.ts",
      "pnpm-lock.yaml",
      "scripts/gate-select.mjs",
      ".github/workflows/ci.yml",
      ".changeset/note.md",
      "tests/temp-dirs.mjs",
      "benchmark/run.mjs",
      "packages/README.md",
      "packages/gone/src/a.ts",
    ]) {
      const r = select(["packages/top/src/a.ts", p], map);
      expect(r.all, p).toBe(true);
      expect(r.reason).toContain(p);
    }
  });

  it("an empty change, or one that reaches every package, runs every test (failure 4)", () => {
    expect(select([], map).all).toBe(true);
    expect(select(["packages/base/a.ts", "packages/other/a.ts", "packages/side/a.ts"], map)).toMatchObject({ all: true });
  });

  it("in this repository a core change runs everything, and a cli change runs core's and review's tests too (failures 1, 2)", () => {
    const real = dependencyMap(root);
    // Read from packages/*/package.json and the test files by hand.
    expect(real.scanners.uses).toEqual(["core"]);
    expect(real.review.uses.sort()).toEqual(["core", "graph", "scanners"]);
    expect(real.cli.uses.sort()).toEqual(["core", "graph", "mcp", "review", "scanners"]);
    expect(select(["packages/core/src/types.ts"], real).all).toBe(true);
    // packages/core/test/observations.test.ts runs packages/cli/dist/bin.js;
    // packages/review/test/materialize.test.ts imports packages/cli/src;
    // benchmark/test imports packages/review/dist.
    expect(select(["packages/cli/src/bin.ts"], real)).toMatchObject({ all: false, filters: ["benchmark/test", "packages/cli", "packages/core", "packages/review"] });
  });

  it("documentation-only changes outside packages/ run only the doc unit tests (failure 6)", () => {
    const expected = [
      "benchmark/test/labels.test.mjs",
      "packages/cli/test/instruction-sections.test.ts",
      "packages/cli/test/telemetry.test.ts",
      "packages/cli/test/update-notices.test.ts",
      "packages/core/test/config-docs.test.ts",
      "packages/scanners/test/scanner-page-versions.test.ts",
      "tests/docs-index.test.ts",
    ];
    for (const p of ["README.md", "AGENTS.md", "CONTRIBUTING.md", "SECURITY.md", "CHANGELOG.md", "CODE_OF_CONDUCT.md", "docs/cli.md", "docs/llms.txt"]) {
      const r = select([p], map);
      expect(r, p).toMatchObject({ all: false, filters: expected });
      expect(r.reason).toContain("documentation only");
    }
    expect(select(["AGENTS.md", "docs/config.md"], map).all).toBe(false);
    const mixed = select(["packages/top/src/a.ts", "README.md"], map);
    expect(mixed).toMatchObject({
      all: false,
      filters: [...expected, "packages/top"].sort(),
      reason: "changed: top; docs: README.md",
    });
    const mixedWithReaders = select(["packages/mid/src/a.ts", "README.md"], map);
    expect(mixedWithReaders).toMatchObject({
      all: false,
      filters: [...expected, "packages/mid", "packages/side", "packages/top"].sort(),
      reason: "changed: mid; their dependents: top; tests that read them: packages/side; docs: README.md",
    });
  });

  it("DOC_TESTS lists every unit test that reads the repository's real docs (failure 6)", () => {
    for (const rel of DOC_TESTS) {
      expect(existsSync(join(root, rel)), `DOC_TESTS names missing file ${rel}`).toBe(true);
    }
    // Unit test files that reference repo doc paths through the repo root without
    // testing the repository's own documentation content. Keep short and explicit.
    const allowList = new Set<string>();
    const unitTests: string[] = [];
    const walk = (relDir: string) => {
      const abs = join(root, relDir);
      if (!existsSync(abs)) return;
      for (const e of readdirSync(abs, { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name === "fixtures" || e.name === "dist") continue;
        const rel = `${relDir}/${e.name}`;
        if (e.isDirectory()) {
          if (rel === "tests/e2e") continue;
          walk(rel);
        } else if (/\.test\.(ts|mjs)$/.test(e.name) && !e.name.endsWith(".subprocess.test.ts")) {
          unitTests.push(rel);
        }
      }
    };
    for (const dir of ["packages", "tests", "benchmark/test"]) walk(dir);

    const readers: string[] = [];
    for (const rel of unitTests.sort()) {
      const txt = readFileSync(join(root, rel), "utf8");
      const decls = [...txt.matchAll(/(?:const|let)\s+(\w+)\s*=\s*([^;\n]+)/g)].map((m) => ({ name: m[1]!, rhs: m[2]! }));
      const rootVars = new Set<string>();
      if (/\bimport\b[^;\n]*\brepoRoot\b/.test(txt)) rootVars.add("repoRoot");
      for (const d of decls) {
        if (/import\.meta\.(?:url|dirname)/.test(d.rhs) && !/tempDir|mkdtempSync/.test(d.rhs)) rootVars.add(d.name);
      }
      for (let grew = true; grew; ) {
        grew = false;
        for (const d of decls) {
          if (rootVars.has(d.name) || /tempDir|mkdtempSync|readFileSync|writeFileSync/.test(d.rhs)) continue;
          if ([...rootVars].some((v) => new RegExp(`\\b(?:dirname|resolve|join|fileURLToPath|new\\s+URL)\\([^;\\n]*\\b${v}\\b`).test(d.rhs))) {
            rootVars.add(d.name);
            grew = true;
          }
        }
      }
      const rootFns = new Set<string>();
      for (const v of rootVars) {
        for (const m of txt.matchAll(new RegExp(`(?:const|let)\\s+(\\w+)\\s*=\\s*\\([^)]*\\)\\s*=>[^;\\n]*\\b${v}\\b`, "g"))) rootFns.add(m[1]!);
      }
      let readsRepoDoc = false;
      const checkSegments = (parts: string[]) => {
        const stripped = parts.join("/").replace(/^(?:\.\.\/)+/, "");
        if (isRepoDocPath(stripped) || stripped === "docs") readsRepoDoc = true;
      };
      for (const m of txt.matchAll(/new\s+URL\(\s*["']([^"']+)["']\s*,\s*import\.meta\.url\s*\)/g)) checkSegments([m[1]!]);
      for (const v of rootVars) {
        for (const m of txt.matchAll(new RegExp(`(?:join|resolve)\\(\\s*${v}\\s*,([^)]+)\\)`, "g"))) {
          const lits = [...m[1]!.matchAll(/["']([^"']+)["']/g)].map((x) => x[1]!);
          if (lits.length > 0) checkSegments(lits);
        }
        for (const m of txt.matchAll(new RegExp(`new\\s+URL\\(\\s*["']([^"']+)["']\\s*,\\s*${v}\\s*\\)`, "g"))) checkSegments([m[1]!]);
      }
      for (const fn of rootFns) {
        for (const m of txt.matchAll(new RegExp(`\\b${fn}\\(\\s*["']([^"']+)["']`, "g"))) checkSegments([m[1]!]);
      }
      // Also catch tests that execute a repo script under scripts/ that reads a repo doc path.
      if (/\b(?:execFileSync|spawnSync|execFile|spawn)\b/.test(txt)) {
        for (const m of txt.matchAll(/(?:join|resolve)\([^;\n]*["']scripts\/([\w.-]+\.mjs)["']|(?:join|resolve)\([^;\n]*["']scripts["']\s*,\s*["']([\w.-]+\.mjs)["']/g)) {
          const scriptPath = join(root, "scripts", (m[1] ?? m[2])!);
          if (!existsSync(scriptPath)) continue;
          const scriptTxt = readFileSync(scriptPath, "utf8");
          if (/\breadFileSync\b/.test(scriptTxt) && [...scriptTxt.matchAll(/["']([^"']+)["']/g)].some((x) => isRepoDocPath(x[1]!))) {
            readsRepoDoc = true;
          }
        }
      }
      if (readsRepoDoc && !allowList.has(rel)) readers.push(rel);
    }
    const missing = readers.filter((f) => !DOC_TESTS.includes(f));
    expect(missing, "unit tests reading real repository docs are missing from DOC_TESTS in scripts/gate-select.mjs").toEqual([]);
  });
});

describe("the changed paths of a checkout", () => {
  const sh = (cwd: string, ...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    if (r.status !== 0) throw new Error(r.stderr);
  };
  const repo = () => {
    const dir = tempDir("oq-gate-select-");
    sh(dir, "init", "-q", "-b", "main");
    mkdirSync(join(dir, "packages/a"), { recursive: true });
    for (const f of ["packages/a/old.ts", "packages/a/staged.ts", "packages/a/edited.ts"]) writeFileSync(join(dir, f), `${f}\n`);
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "base");
    return dir;
  };

  it("lists both names of a rename and every staged, unstaged and untracked file (failure 5)", () => {
    const dir = repo();
    sh(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    sh(dir, "mv", "packages/a/old.ts", "packages/a/new.ts");
    sh(dir, "commit", "-qm", "rename");
    writeFileSync(join(dir, "packages/a/staged.ts"), "changed\n");
    sh(dir, "add", "packages/a/staged.ts");
    writeFileSync(join(dir, "packages/a/edited.ts"), "changed\n");
    writeFileSync(join(dir, "packages/a/untracked.ts"), "new\n");
    expect(changedPaths(dir)).toEqual({ paths: ["packages/a/edited.ts", "packages/a/new.ts", "packages/a/old.ts", "packages/a/staged.ts", "packages/a/untracked.ts"], reason: null });
  });

  it("a missing origin/main gives no list and says so, so the whole suite runs (failure 5)", () => {
    const r = changedPaths(repo());
    expect(r.paths).toBeNull();
    expect(r.reason).toContain("origin/main is missing");
  });
});
