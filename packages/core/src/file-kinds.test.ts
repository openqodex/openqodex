// The one answer to "what kind of file is this": source, test, docs or build.
// The review planner, the missing-tests hint, the deep pass and the code graph
// all ask it.
//
// Failures guarded, written before the code:
//  1. A manifest, a workflow, a container file, infrastructure code or a shell
//     script is read as prose or as source. The two that end in .txt
//     (CMakeLists.txt, requirements.txt) are the easy ones to lose.
//  2. Code in a docs or a snapshots folder is read as prose, so nobody reviews
//     it as code.
//  3. A generated lockfile is read as a manifest and crowds out the real ones.
//  4. A test is read as source: by its folder, by its name, or by the names
//     JUnit, Maven and .NET give tests.
//  5. A source file whose name only holds "test", "spec", "notice", "readme",
//     "dockerfile" or "config" is read as a test, prose or a build file.
//  6. Prose or a build file named after the tests counts as a test, so a plan
//     in specs/ or a test workflow silences the missing-tests hint.
//  7. The missing-tests hint counts a build file as source, and asks for a
//     test of a workflow.
// That the code graph asks the same rule is held in packages/graph/test/test-paths.test.ts.
import { describe, expect, it } from "vitest";
import { computeMissingTestSignal, fileKind, isGeneratedLockfilePath, isTestFile, isTestFilePath } from "./index.js";

describe("a build file read as prose or source hides a broken build", () => {
  it.each([
    // Failure 1, the names that end in .txt.
    "CMakeLists.txt",
    "lib/CMakeLists.txt",
    "requirements.txt",
    "requirements-dev.txt",
    "requirements/base.txt",
    "constraints.txt",
    // Manifests.
    "package.json",
    "packages/cli/package.json",
    "go.mod",
    "go.work",
    "Cargo.toml",
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "Gemfile",
    "tool.gemspec",
    "src/App.csproj",
    // Build programs.
    "Makefile",
    "Makefile.am",
    "GNUmakefile",
    "rules/common.mk",
    "cmake/deps.cmake",
    "Rakefile",
    "BUILD.bazel",
    "rules/defs.bzl",
    "vite.config.ts",
    "packages/web/jest.config.cjs",
    // Deploys.
    "Dockerfile",
    "docker/Dockerfile.prod",
    "docker/Dockerfile-dev",
    "api.dockerfile",
    "docker-compose.yml",
    ".github/workflows/ci.yml",
    "Jenkinsfile",
    "Procfile",
    "infra/main.tf",
    "infra/prod.tfvars",
    "infra/vars.hcl",
    "scripts/ci.sh",
    "scripts/ci.bash",
    "scripts/setup.ps1",
    "run.bat",
    // Settings.
    "config/settings.yaml",
    "tsconfig.json",
    ".env",
    ".env.example",
    ".gitignore",
    ".editorconfig",
    ".eslintrc.js",
    // Failure 6: named after the tests, and still the build's.
    ".github/workflows/unit-test.yml",
    "requirements-test.txt",
    "tsconfig.spec.json",
    "scripts/run_test.sh",
  ])("%s is a build file", (path) => {
    expect(fileKind(path)).toBe("build");
    expect(isTestFilePath(path)).toBe(false);
  });
});

describe("prose read as code takes a source session, and prose in a test folder silences the missing-tests hint", () => {
  it.each([
    "README.md",
    "README",
    "docs/guide.mdx",
    "docs/guide.markdown",
    "guide.rst",
    "manual.adoc",
    "notes.txt",
    "CHANGELOG.md",
    "LICENSE",
    "LICENSE.md",
    "LICENSE-MIT",
    "NOTICE",
    "logo.svg",
    "data.csv",
    // Failure 6.
    "tests/README.md",
    "specs/plan.md",
  ])("%s is prose", (path) => {
    expect(fileKind(path)).toBe("docs");
    expect(isTestFilePath(path)).toBe(false);
  });
});

describe("a generated lockfile read as a manifest crowds out the real ones", () => {
  it.each([
    "package-lock.json",
    "npm-shrinkwrap.json",
    "web/pnpm-lock.yaml",
    "yarn.lock",
    "Cargo.lock",
    "Gemfile.lock",
    "poetry.lock",
    "uv.lock",
    "composer.lock",
    "go.sum",
    "flake.lock",
  ])("%s is filed with the prose, not the manifests", (path) => {
    expect(isGeneratedLockfilePath(path)).toBe(true);
    expect(fileKind(path)).toBe("docs");
  });
});

describe("a test read as source asks for a test that is already there", () => {
  it.each([
    // By folder, whatever the file is.
    "test/helpers.ts",
    "src/__tests__/util.ts",
    "spec/models/user.rb",
    "e2e/checkout.ts",
    "src/__mocks__/fs.js",
    "pkg/testdata/input.json",
    "app/fixtures/users.yml",
    "test/repo/package.json",
    "test/run.sh",
    "test/expected.txt",
    // By name.
    "src/app.test.ts",
    "src/app.spec.tsx",
    "src/app-test.js",
    "pkg/server_test.go",
    "app/test_money.py",
    "app/money_test.py",
    "lib/user_spec.rb",
    "src/__snapshots__/app.test.ts.snap",
    "src/app.snap",
    // The names JUnit, Maven and .NET give tests.
    "a/FooTest.java",
    "a/FooTests.kt",
    "a/UnitTests.cs",
    "a/TestFoo.java",
    "a/FooTestCase.java",
    "a/FooIT.java",
    "a/ITFoo.java",
    "a/FooITCase.java",
  ])("%s is a test", (path) => {
    expect(fileKind(path)).toBe("test");
    expect(isTestFilePath(path)).toBe(true);
    // The name the hint and the scanners call it by.
    expect(isTestFile(path)).toBe(true);
  });
});

describe("source read as anything else is not reviewed as code", () => {
  it.each([
    "src/app.ts",
    "app/main.py",
    "cmd/server/main.go",
    "src/App.vue",
    "migrations/001.sql",
    "api/schema.graphql",
    "scripts/deploy",
    "tasks/build.rake",
    "styles/main.css",
    "index.html",
    // Failure 2.
    "docs/example.ts",
    "docs/snippets/run.py",
    "snapshots/render.tsx",
    "src/__snapshots__/render.ts",
    // Failure 5.
    "src/contest.ts",
    "lib/latest.go",
    "src/testimonials.ts",
    "src/inspect.ts",
    "a/Testament.java",
    "a/Item.java",
    "a/Contest.java",
    "src/notice.ts",
    "src/readme.py",
    "src/license-check.ts",
    "src/changelog.go",
    "src/makefile.ts",
    "src/dockerfile.ts",
    "src/config.ts",
    "src/app/app.config.ts",
    "src/requirements.ts",
  ])("%s is source", (path) => {
    expect(fileKind(path)).toBe("source");
    expect(isTestFilePath(path)).toBe(false);
  });
});

describe("the missing-tests hint", () => {
  it("asks for a test of a workflow or a manifest when it counts a build file as source", () => {
    expect(computeMissingTestSignal([".github/workflows/ci.yml", "package.json", "Dockerfile"])).toBe(false);
  });

  it("stays silent on a source change because a plan in specs/ or a test workflow counts as a test", () => {
    expect(computeMissingTestSignal(["src/app.ts", "specs/plan.md"])).toBe(true);
    expect(computeMissingTestSignal(["src/app.ts", ".github/workflows/unit-test.yml"])).toBe(true);
  });

  it("nags when the change does carry a test, a test folder's data file included", () => {
    expect(computeMissingTestSignal(["src/app.ts", "src/app.test.ts"])).toBe(false);
    expect(computeMissingTestSignal(["src/app.ts", "pkg/testdata/input.json"])).toBe(false);
  });
});
