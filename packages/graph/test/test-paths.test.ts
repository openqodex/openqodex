// Which files the code graph calls tests: it lists their call sites after the
// production ones, and says when only tests could hide a caller.
//
// Failure guarded, written before the code: the graph keeps a list of its own,
// so a file is a test to the missing-tests hint and source to the graph, or
// the other way round.
import { fileKind } from "@openqodex/core";
import { expect, it } from "vitest";
import { isTestPath } from "../src/index.js";

it("calls a file a test that the shared file kinds call source, or misses one of theirs", () => {
  for (const [path, test] of [
    // One the graph's own list missed.
    ["e2e/checkout.ts", true],
    ["src/__mocks__/fs.js", true],
    ["Tests/Unit.cs", true],
    ["app/test_helper.rb", true],
    // One the hint's own list missed.
    ["pkg/testdata/main.go", true],
    ["app/fixtures/users.py", true],
    ["src/app-test.js", true],
    ["a/FooIT.java", true],
    // Named after tests, and no test.
    ["src/contest.ts", false],
    ["a/Testament.java", false],
    [".github/workflows/unit-test.yml", false],
    ["tests/README.md", false],
  ] as const) {
    expect(isTestPath(path), path).toBe(test);
    expect(fileKind(path) === "test", path).toBe(test);
  }
});
