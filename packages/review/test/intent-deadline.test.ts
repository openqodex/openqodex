// The secret scan of a host's stated intent (guardIntent, textSecrets) when a
// review's deadline is tight or has already passed. Each scan is capped at
// the time still left, and any unscanned intent item is left out with
// INTENT_LEFT_OUT once time runs out.
//
// Ways it could fail, written before the code:
//  1. An already-expired deadline still runs resolveTool or gitleaks instead
//     of leaving out intent items at once.
//  2. Many intent items run past the deadline because each scan gets the full
//     gitleaks timeout, or remaining items still spawn scans after time runs out.
//  3. A slow resolveTool keeps guardIntent waiting past the deadline, or a
//     late rejection leaks as an unhandled promise rejection.
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ContextItem, ResolveTool } from "@openqodex/core";
import { INTENT_LEFT_OUT, guardIntent, textSecrets } from "../src/context.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

function standIn(body: string): ResolveTool {
  const bin = join(tempDir("oq-intent-deadline-bin-"), "gitleaks");
  writeFileSync(bin, `#!/bin/sh\nreport=""\nwhile [ $# -gt 0 ]; do [ "$1" = "--report-path" ] && report="$2"; shift; done\n${body}\nexit 0\n`);
  chmodSync(bin, 0o755);
  return async () => ({ ok: true, tool: { path: bin, version: "0.0.0", env: {} } });
}

describe("stated intent scans under a review deadline", () => {
  it("1. skips resolveTool and omits intent items when deadlineAt has already passed", async () => {
    let calls = 0;
    const resolveTool: ResolveTool = async () => {
      calls += 1;
      return { ok: false, status: "not_installed", reason: "none" };
    };
    const items: ContextItem[] = [
      { kind: "intent", text: "First stated intent", source: "pull request 1" },
      { kind: "lesson", text: "Keep internal helpers private.", source: "lessons ledger" },
      { kind: "intent", text: "Second stated intent", source: "pull request 2" },
    ];
    const now = () => 1_000;
    const out = await guardIntent(items, { resolveTool, scratchRoot: tempDir("oq-intent-deadline-scratch-"), deadlineAt: 1_000, now });
    expect(calls).toBe(0);
    expect(out.items).toEqual([items[1]]);
    expect(out.notes).toEqual([INTENT_LEFT_OUT]);
  });

  it("2. caps each scan at the remaining time and drops unscanned items after timeout", async () => {
    const countFile = join(tempDir("oq-intent-deadline-count-"), "calls");
    const secret = "tok_example_1234567890";
    // Scan 1 writes a secret report and passes; scan 2 hangs until SIGKILL.
    const body = [
      `printf 'call\\n' >> '${countFile}'`,
      `n=$(wc -l < '${countFile}')`,
      `if [ "$n" -eq 1 ]; then`,
      `  printf '[{"RuleID":"test","Description":"Secret","StartLine":1,"Secret":"${secret}"}]' > "$report"`,
      `  exit 0`,
      `fi`,
      `exec sleep 10`,
    ].join("\n");
    const items: ContextItem[] = [
      { kind: "intent", text: `Intent one ${secret}`, source: `pr 1 ${secret}` },
      { kind: "intent", text: "Intent two hangs", source: "pr 2" },
      { kind: "intent", text: "Intent three skipped", source: "pr 3" },
      { kind: "lesson", text: "Always validate scopes.", source: "lessons ledger" },
    ];
    const started = Date.now();
    const out = await guardIntent(items, {
      resolveTool: standIn(body),
      scratchRoot: tempDir("oq-intent-deadline-scratch-"),
      deadlineAt: started + 800,
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    const lines = readFileSync(countFile, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(out.items).toEqual([
      { kind: "intent", text: "Intent one [redacted]", source: "pr 1 [redacted]" },
      items[3],
    ]);
    expect(out.notes).toEqual([INTENT_LEFT_OUT]);
  });

  it("3. returns null without unhandled rejection when resolveTool runs past deadlineAt", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let rejectLater!: (err: Error) => void;
      const resolveTool: ResolveTool = () =>
        new Promise((_, reject) => {
          rejectLater = reject;
        });
      const started = Date.now();
      const secrets = await textSecrets("Stated intent", {
        resolveTool,
        scratchRoot: tempDir("oq-intent-deadline-scratch-"),
        deadlineAt: started + 100,
      });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(secrets).toBeNull();
      rejectLater(new Error("late failure"));
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
