// What kind of file a path is. One answer for the review planner, the
// missing-tests hint, the deep pass, the scanners and the code graph.
//   source  code, wherever it lives (a docs or a snapshots folder included)
//   test    a test, and any file in a test folder
//   docs    prose, plain text, a generated lockfile
//   build   what builds, configures or deploys the code
// When in doubt a file is source: reading a build file as code costs little,
// and code read as anything else gets no code review.
export type FileKind = "source" | "test" | "docs" | "build";

// Generated lockfiles whose lines are produced by package managers rather than
// hand-edited manifests (go.mod, pom.xml and requirements*.txt are excluded).
const GENERATED_LOCKFILE =
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|Gemfile\.lock|poetry\.lock|Pipfile\.lock|composer\.lock|go\.sum|mix\.lock|pubspec\.lock|packages\.lock\.json|flake\.lock|uv\.lock)$|\.lock$/;

// Prose by its format, or a project notice with no extension (LICENSE-MIT).
// An extension of code is never prose: src/notice.ts is source.
const PROSE = /\.(?:md|mdx|markdown|rst|adoc|asciidoc|org)$|(?:^|\/)(?:licen[cs]e|copying|notice|authors|changelog|readme)(?:-[^/.]*)?$/i;
const PLAIN_TEXT = /\.(?:txt|text|csv|tsv|svg)$/i;

const TEST_FOLDER = /(?:^|\/)(?:tests?|__tests__|specs?|e2e|__mocks__|testdata|fixtures?)\//i;
// The separator keeps contest.ts and latest.go out.
const TEST_NAME = /[._-](?:test|spec)\.[^/]+$|(?:^|\/)test_[^/]+$|\.snap$/i;
// The names JUnit, Maven and .NET give tests. The case keeps Testament.java
// and Item.java out.
const TEST_CLASS = /(?:Tests?\.(?:java|kt|cs)|(?:TestCase|IT|ITCase)\.java)$|(?:^|\/)(?:Test|IT)[A-Z][^/]*\.java$/;

const BUILD_FORMAT = /\.(?:json|jsonc|json5|ya?ml|toml|ini|cfg|conf|properties|env|xml|plist|tf|tfvars|hcl|nix|sh|bash|zsh|ps1|bat|cmd|mk|cmake|gradle|gradle\.kts|bzl|bazel|sbt|gemspec|podspec|sln|props|targets|(?:cs|fs|vb|vcx)proj|dockerfile)$/i;
const BUILD_NAME = /^(?:(?:GNU)?makefile|dockerfile|containerfile|jenkinsfile|procfile|vagrantfile|gemfile|rakefile|pipfile|podfile|brewfile|justfile|build|workspace|codeowners|go\.(?:mod|work)|setup\.py|mix\.exs|build\.rs|package\.swift|cmakelists\.txt|(?:requirements|constraints)[^/]*\.txt)$|^\./i;
// Makefile.am and Dockerfile.prod. The capital keeps src/dockerfile.ts out.
const BUILD_VARIANT = /^(?:Makefile\.|(?:Docker|Container)file[.-])/;
const REQUIREMENTS_FOLDER = /(?:^|\/)requirements\/[^/]+\.txt$/i;
// vite.config.ts builds the code; src/app/app.config.ts is part of it.
const TOOL_CONFIG = /\.config\.[cm]?[jt]s$/i;
const CODE_FOLDER = /(?:^|\/)(?:src|app|lib)\//i;

export function isGeneratedLockfilePath(path: string): boolean {
  return GENERATED_LOCKFILE.test(path);
}

function isBuildFile(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return BUILD_FORMAT.test(base) || BUILD_NAME.test(base) || BUILD_VARIANT.test(base) || REQUIREMENTS_FOLDER.test(path) || (TOOL_CONFIG.test(base) && !CODE_FOLDER.test(path));
}

// The order matters. Prose is prose in a test folder too, everything else
// there is a test, and only then does a name decide: unit-test.yml is a
// workflow, app.test.ts a test.
export function fileKind(path: string): FileKind {
  if (isGeneratedLockfilePath(path) || PROSE.test(path)) return "docs";
  if (TEST_FOLDER.test(path)) return "test";
  if (isBuildFile(path)) return "build";
  if (TEST_NAME.test(path) || TEST_CLASS.test(path)) return "test";
  return PLAIN_TEXT.test(path) ? "docs" : "source";
}

export function isTestFilePath(path: string): boolean {
  return fileKind(path) === "test";
}
