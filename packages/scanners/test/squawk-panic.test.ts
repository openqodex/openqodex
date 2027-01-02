// Failure case: one SQL file makes squawk panic (Rust exit code 101), which
// would abort the whole chunk and drop findings for every other SQL file.
//
// Ways it could fail, written before the code:
//  1. A chunk with one panicking file and one valid file drops the valid
//     file's findings instead of splitting the chunk to isolate the crash.
//  2. The failure omits the exit 101 prefix or the panicking file's name.
//  3. A broken squawk binary that panics on every file starts ~2n processes
//     across a multi-file chunk instead of stopping once crashes repeat.
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runSquawk } from "../src/adapters/squawk.js";
import { scratchAt } from "../src/scratch.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

describe("runSquawk when one file panics with exit 101 (issue 684)", () => {
  it("isolates the panicking file and keeps findings from the other SQL files (1, 2)", async () => {
    const repo = tempDir("oq-squawk-panic-repo-");
    writeFileSync(join(repo, "good.sql"), "CREATE INDEX idx ON users (email);\n");
    writeFileSync(join(repo, "bad.sql"), "ALTER TABLE t MERGE PARTITIONS (USER);\n");
    const bin = join(tempDir("oq-squawk-panic-bin-"), "squawk");
    const finding = JSON.stringify([
      {
        file: "good.sql",
        line: 0,
        line_end: 0,
        message: "Creating an index blocks writes.",
        rule_name: "require-concurrent-index-creation",
      },
    ]);
    writeFileSync(
      bin,
      `#!${process.execPath}
if (process.argv.some((a) => a.endsWith("bad.sql"))) {
  process.stderr.write("panicked at crates/squawk_parser/src/lib.rs:1000:9:\\nthe parser seems stuck\\n   0: squawk::main\\n");
  process.exit(101);
}
process.stdout.write(${JSON.stringify(finding)});
process.exit(1);
`,
    );
    chmodSync(bin, 0o755);

    const result = await runSquawk({
      repoDir: repo,
      changedPaths: ["good.sql", "bad.sql"],
      tool: { path: bin, version: "2.66.0", env: {} },
      scratch: scratchAt(tempDir("oq-squawk-panic-scratch-")),
    });

    expect(result.findings.map((f) => [f.filePath, f.ruleId])).toEqual([
      ["good.sql", "require-concurrent-index-creation"],
    ]);
    expect(result.failed).toBe(true);
    expect(result.error).toContain("squawk exit 101:");
    expect(result.error).toContain("bad.sql");
  });

  it("stops splitting when a broken squawk binary panics on every file (3)", async () => {
    const repo = tempDir("oq-squawk-all-panic-repo-");
    const files = Array.from({ length: 32 }, (_, i) => {
      const name = `m${String(i).padStart(2, "0")}.sql`;
      writeFileSync(join(repo, name), "SELECT 1;\n");
      return name;
    });
    const log = join(tempDir("oq-squawk-all-panic-log-"), "calls.txt");
    const bin = join(tempDir("oq-squawk-all-panic-bin-"), "squawk");
    writeFileSync(
      bin,
      `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(log)}, "1\\n");
process.stderr.write("panicked at crates/squawk/src/main.rs:1:1:\\nbroken install\\n   0: squawk::main\\n");
process.exit(101);
`,
    );
    chmodSync(bin, 0o755);

    const result = await runSquawk({
      repoDir: repo,
      changedPaths: files,
      tool: { path: bin, version: "2.66.0", env: {} },
      scratch: scratchAt(tempDir("oq-squawk-all-panic-scratch-")),
    });

    const runs = readFileSync(log, "utf8").trim().split("\n").length;
    expect(result.failed).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.error).toContain("squawk exit 101:");
    // Unbounded splitting over 32 files runs 2*32 - 1 = 63 processes.
    expect(runs).toBeLessThan(20);
  });
});
