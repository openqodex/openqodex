// Failure case: a scanner that takes a list of files prints more than its
// output limit for the whole list, and is marked failed although each file
// alone fits.
//
// The limits are 8 to 32 MB, so a stand-in for the tool prints 33 MB when it
// gets several files and a clean report when it gets one. How the groups are
// halved, merged and named is tested in src/exec.test.ts.
//
// A second one: Brakeman and golangci-lint check a whole app or module, so
// there is no list to halve. A report cut at the limit is called unreadable
// JSON, which hides the cause.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, expect, it } from "vitest";
import type { BuiltinScanner } from "@openqodex/core";
import { ADAPTERS } from "../src/adapters/index.js";
import { repoFacts } from "../src/detect.js";
import { scratchAt } from "../src/scratch.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const MANIFEST = "apiVersion: v1\nkind: Pod\nmetadata:\n  name: web\nspec:\n  containers: []\n";

// Two files each scanner checks, and its report when it finds nothing.
const CASES: [BuiltinScanner, string[], string, string][] = [
  ["osv-scanner", ["a/package-lock.json", "b/package-lock.json"], "{}", '{"results":[]}'],
  ["oxlint", ["a.ts", "b.ts"], "export {};\n", '{"diagnostics":[]}'],
  ["ruff", ["a.py", "b.py"], "x = 1\n", "[]"],
  ["bandit", ["a.py", "b.py"], "x = 1\n", '{"results":[]}'],
  ["rubocop", ["a.rb", "b.rb"], "x = 1\n", '{"files":[]}'],
  ["hadolint", ["a/Dockerfile", "b/Dockerfile"], "FROM scratch\n", "[]"],
  ["squawk", ["a.sql", "b.sql"], "select 1;\n", "[]"],
  ["sqlfluff", ["a.sql", "b.sql"], "select 1;\n", "[]"],
  ["shellcheck", ["a.sh", "b.sh"], "#!/bin/sh\n", "[]"],
  ["actionlint", [".github/workflows/a.yml", ".github/workflows/b.yml"], "on: push\n", "[]"],
  ["zizmor", [".github/workflows/a.yml", ".github/workflows/b.yml"], "on: push\n", "[]"],
  ["kube-linter", ["a.yaml", "b.yaml"], MANIFEST, '{"Reports":[]}'],
  ["kubeconform", ["a.yaml", "b.yaml"], MANIFEST, '{"resources":[]}'],
  ["semgrep", ["a.ts", "b.ts"], "export {};\n", '{"results":[]}'],
];

// A stand-in for the tool that runs `script`, and the adapter's run with it.
async function run(source: BuiltinScanner, repo: Record<string, string>, script: string) {
  const repoDir = tempDir("oq-limit-repo-");
  for (const [rel, text] of Object.entries(repo)) {
    mkdirSync(dirname(join(repoDir, rel)), { recursive: true });
    writeFileSync(join(repoDir, rel), text);
  }
  const bin = join(tempDir("oq-limit-bin-"), source);
  writeFileSync(bin, `#!${process.execPath}\n${script}\n`);
  chmodSync(bin, 0o755);
  const adapter = ADAPTERS.find((a) => a.source === source)!;
  const facts = repoFacts(repoDir);
  const files = Object.keys(repo);
  const listed = adapter.files(files, facts).length;
  const result = await adapter.run({ repoDir, changedPaths: files, tool: { path: bin, version: "0.0.0", env: {} }, facts, scratch: scratchAt(tempDir("oq-limit-scratch-")) });
  return { listed, result };
}

it.each(CASES)("%s scans smaller groups when the whole list passes its output limit", async (source, files, text, clean) => {
  const { listed, result } = await run(
    source,
    Object.fromEntries(files.map((rel) => [rel, text])),
    // kubeconform gets numbered copies (000001.yaml).
    `const given = process.argv.filter((arg) => ${JSON.stringify(files)}.some((file) => arg.endsWith(file)) || /^\\d{6}\\.yaml$/.test(arg));
process.stdout.write(given.length > 1 ? "x".repeat(33 * 1024 * 1024) : ${JSON.stringify(clean)});`,
  );
  expect(listed).toBe(2);
  expect(result).toMatchObject({ findings: [], error: null });
});

it.each<[BuiltinScanner, Record<string, string>, string]>([
  ["brakeman", { "config/application.rb": "module Shop\n  class Application < Rails::Application\n  end\nend\n", Gemfile: 'gem "rails"\n', "app/controllers/carts_controller.rb": "class CartsController\nend\n" }, "brakeman"],
  ["golangci", { "go.mod": "module example.com/shop\n\ngo 1.22\n", "main.go": "package main\n\nfunc main() {}\n" }, "golangci-lint"],
])("%s names the output limit when it cuts the report of the whole app", async (source, repo, name) => {
  const { result } = await run(source, repo, `process.stdout.write('{"warnings":["' + "x".repeat(33 * 1024 * 1024));`);
  expect(result.findings).toEqual([]);
  expect(result.error).toContain(`${name} printed more output than the limit allows`);
});

it("kubeconform names the file in the repository whose report alone passes the limit, not its numbered copy", async () => {
  const { result } = await run("kubeconform", { "a.yaml": MANIFEST, "deploy/b.yaml": MANIFEST }, `const given = process.argv.filter((arg) => /^\\d{6}\\.yaml$/.test(arg));
process.stdout.write(given.includes("000002.yaml") ? "x".repeat(33 * 1024 * 1024) : '{"resources":[]}');`);
  expect(result.error).toBe("kubeconform printed more output than the limit allows for deploy/b.yaml");
});
