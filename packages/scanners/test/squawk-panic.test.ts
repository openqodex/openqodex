// Failure case: one SQL file makes squawk panic (Rust exit code 101), which
// would abort the whole chunk and drop findings for every other SQL file.
//
// Ways it could fail, written before the code:
//  1. A chunk with one panicking file and one valid file drops the valid
//     file's findings instead of splitting the chunk to isolate the crash.
//  2. The failure omits the exit 101 prefix or the panicking file's name.
import { chmodSync, writeFileSync } from "node:fs";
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
});
