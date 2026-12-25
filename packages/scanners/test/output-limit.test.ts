// Failure case: a scanner that takes a list of files prints more than its
// output limit for the whole list, and is marked failed although each file
// alone fits.
//
// The limits are 8 to 32 MB, so a stand-in for the tool prints 33 MB when it
// gets several files and a clean report when it gets one. How the groups are
// halved, merged and named is tested in src/exec.test.ts.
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
];

it.each(CASES)("%s scans smaller groups when the whole list passes its output limit", async (source, files, text, clean) => {
  const repoDir = tempDir("oq-limit-repo-");
  for (const rel of files) {
    mkdirSync(dirname(join(repoDir, rel)), { recursive: true });
    writeFileSync(join(repoDir, rel), text);
  }
  const bin = join(tempDir("oq-limit-bin-"), source);
  writeFileSync(bin, `#!${process.execPath}
const given = process.argv.filter((arg) => ${JSON.stringify(files)}.some((file) => arg.endsWith(file)));
process.stdout.write(given.length > 1 ? "x".repeat(33 * 1024 * 1024) : ${JSON.stringify(clean)});
`);
  chmodSync(bin, 0o755);
  const adapter = ADAPTERS.find((a) => a.source === source)!;
  const facts = repoFacts(repoDir);
  expect(adapter.files(files, facts)).toHaveLength(2);
  const result = await adapter.run({
    repoDir,
    changedPaths: files,
    tool: { path: bin, version: "0.0.0", env: {} },
    facts,
    scratch: scratchAt(tempDir("oq-limit-scratch-")),
  });
  expect(result).toMatchObject({ findings: [], error: null });
});
