// Automatic full-gate pull-request scope classifier (scripts/ci-scope.mjs).
//
// Ways it could fail, written before the code:
//  1. A risky change to CI workflows, gate scripts, scanner pins, lockfiles or
//     trust rules runs only the fast tier unless a human adds the full-ci label.
//  2. A large pull request touching 20+ code/test files runs only the fast tier.
//  3. An external fork pull request changing shipped code runs only the fast tier,
//     while a docs-only external pull request is unnecessarily forced to full.
//  4. A symlink, submodule, executable mode change, missing revision or empty diff
//     slips past the classifier instead of failing closed to full.
//  5. An ordinary internal pull request touching a few package files triggers the
//     full tier needlessly.
//  6. A failed or missing scope job in ci.yml causes GitHub to skip macOS or the
//     scanner benchmark instead of failing closed and running them full.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { classifyEntries, classifyGitRange, LARGE_CODE_FILE_THRESHOLD } from "../../../scripts/ci-scope.mjs";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function sh(cwd: string, ...args: string[]) {
  const r = spawnSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@openqodex.invalid", "-c", "commit.gpgsign=false", ...args],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    },
  );
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

function makeRepo() {
  const dir = tempDir("oq-ci-scope-");
  sh(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, "packages/cli/src"), { recursive: true });
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "packages/cli/src/a.ts"), "export const a = 1;\n");
  writeFileSync(join(dir, "docs/cli.md"), "# CLI\n");
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "base");
  const base = sh(dir, "rev-parse", "HEAD");
  return { dir, base };
}

describe("ci-scope classification", () => {
  it("triggers full tier on risky CI, gate, scanner pin, lockfile, harness and trust paths (failure 1)", () => {
    for (const p of [
      ".github/workflows/ci.yml",
      ".github/actions/gate/action.yml",
      "packages/scanners/toolchain.json",
      "packages/scanners/locks/gitleaks.json",
      "scripts/gate.sh",
      "scripts/gate-select.mjs",
      "scripts/ci-scope.mjs",
      "scripts/require-scanners.mjs",
      "scripts/release-ci-check.mjs",
      "vitest.e2e.config.ts",
      "tests/e2e/global-setup.ts",
      "package.json",
      "pnpm-lock.yaml",
      "packages/core/src/trust.ts",
      "packages/scanners/src/custom/index.ts",
      "packages/cli/src/commands/trust.ts",
    ]) {
      const r = classifyEntries([{ oldMode: "100644", newMode: "100644", status: "M", path: p }]);
      expect(r.full, p).toBe(true);
    }
  });

  it("triggers full tier on large pull requests reaching the code file threshold (failure 2)", () => {
    const many = Array.from({ length: LARGE_CODE_FILE_THRESHOLD }, (_, i) => ({
      oldMode: "100644",
      newMode: "100644",
      status: "M",
      path: `packages/cli/src/f${i}.ts`,
    }));
    expect(classifyEntries(many).full).toBe(true);

    const under = many.slice(0, LARGE_CODE_FILE_THRESHOLD - 1);
    expect(classifyEntries(under).full).toBe(false);
  });

  it("triggers full tier for external PRs changing shipped code, keeping docs-only external PRs fast (failure 3)", () => {
    const extCode = classifyEntries(
      [{ oldMode: "100644", newMode: "100644", status: "M", path: "packages/cli/src/a.ts" }],
      { external: true },
    );
    expect(extCode.full).toBe(true);

    const extDocs = classifyEntries(
      [
        { oldMode: "100644", newMode: "100644", status: "M", path: "docs/cli.md" },
        { oldMode: "100644", newMode: "100644", status: "M", path: "README.md" },
        { oldMode: "000000", newMode: "100644", status: "A", path: ".changeset/note.md" },
      ],
      { external: true },
    );
    expect(extDocs.full).toBe(false);
  });

  it("fails closed on symlinks, mode changes, empty diffs and missing refs in real Git repos (failure 4)", () => {
    const { dir, base } = makeRepo();
    expect(classifyGitRange(dir, { base, head: base }).full).toBe(true);
    expect(classifyGitRange(dir, { base, head: "deadbeef" }).full).toBe(true);

    // Symlink -> full.
    sh(dir, "checkout", "-q", "-b", "t-sym", base);
    symlinkSync("cli.md", join(dir, "docs/link.md"));
    sh(dir, "add", "docs/link.md");
    sh(dir, "commit", "-qm", "symlink");
    expect(classifyGitRange(dir, { base, head: sh(dir, "rev-parse", "HEAD") }).full).toBe(true);

    // Mode change -> full.
    sh(dir, "checkout", "-q", "-b", "t-mode", base);
    chmodSync(join(dir, "docs/cli.md"), 0o755);
    sh(dir, "add", "docs/cli.md");
    sh(dir, "commit", "-qm", "chmod");
    expect(classifyGitRange(dir, { base, head: sh(dir, "rev-parse", "HEAD") }).full).toBe(true);
  });

  it("keeps ordinary small internal package changes on the fast tier even when main moved ahead with risky edits (failure 5)", () => {
    const { dir, base } = makeRepo();
    sh(dir, "checkout", "-q", "-b", "t-ordinary", base);
    writeFileSync(join(dir, "packages/cli/src/a.ts"), "export const a = 2;\n");
    sh(dir, "add", "packages/cli/src/a.ts");
    sh(dir, "commit", "-qm", "ordinary edit");
    const prHead = sh(dir, "rev-parse", "HEAD");

    // Advance main with a risky file (package.json) after the branch point.
    sh(dir, "checkout", "-q", "main");
    writeFileSync(join(dir, "package.json"), '{"name":"x"}\n');
    sh(dir, "add", "package.json");
    sh(dir, "commit", "-qm", "main risky edit");
    const newerMain = sh(dir, "rev-parse", "HEAD");

    const r = classifyGitRange(dir, { base: newerMain, head: prHead, external: false });
    expect(r.full).toBe(false);
  });

  it("ci.yml fails closed to running macOS and benchmark if scope fails or outputs empty (failure 6)", () => {
    const ci = parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as {
      jobs: Record<string, { if?: string; needs?: string[] }>;
    };
    const inner = (v: string) => /^\$\{\{\s*([\s\S]*?)\s*\}\}$/.exec(v)?.[1] ?? v;
    const evalIf = (expr: string, ctx: { event_name: string; fullInput: boolean; scopeFull: string; labels?: string[] }) => {
      const js = inner(expr)
        .replace(/contains\(github\.event\.pull_request\.labels\.\*\.name, '([^']+)'\)/g, 'labels.includes("$1")')
        .replace(/needs\.scope\.outputs\.full/g, "scopeFull")
        .replace(/inputs\.full/g, "fullInput")
        .replace(/github\.event_name/g, "event_name")
        .replace(/github\.head_ref/g, "head_ref")
        .replace(/github\.event\.pull_request\.head\.repo\.full_name/g, "head_repo")
        .replace(/github\.repository/g, "repo");
      const fn = new Function(
        "event_name",
        "fullInput",
        "scopeFull",
        "labels",
        "head_ref",
        "head_repo",
        "repo",
        "cancelled",
        `return (${js});`,
      ) as (...a: unknown[]) => boolean;
      return fn(
        ctx.event_name,
        ctx.fullInput,
        ctx.scopeFull,
        ctx.labels ?? [],
        "feat/x",
        "openqodex/openqodex",
        "openqodex/openqodex",
        () => false,
      );
    };

    for (const id of ["gate-macos", "bench-scan"]) {
      const expr = ci.jobs[id].if ?? "";
      expect(ci.jobs[id].needs).toContain("scope");
      // Ordinary PR with scope=false -> skipped.
      expect(evalIf(expr, { event_name: "pull_request", fullInput: false, scopeFull: "false" }), `${id} false`).toBe(false);
      // Scope=true -> runs.
      expect(evalIf(expr, { event_name: "pull_request", fullInput: false, scopeFull: "true" }), `${id} true`).toBe(true);
      // Scope crashed/failed -> output is empty string -> MUST RUN (fail closed!).
      expect(evalIf(expr, { event_name: "pull_request", fullInput: false, scopeFull: "" }), `${id} empty`).toBe(true);
      // Merge queue -> stays fast (false).
      expect(evalIf(expr, { event_name: "merge_group", fullInput: false, scopeFull: "" }), `${id} merge_group`).toBe(false);
      // Nightly / release (inputs.full == true) -> runs.
      expect(evalIf(expr, { event_name: "workflow_call", fullInput: true, scopeFull: "" }), `${id} full`).toBe(true);
    }
  });
});
