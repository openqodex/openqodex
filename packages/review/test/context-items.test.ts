// A host's context items through reviewChange, on a real git clone with the
// fixture model as the only stand-in: what reaches the model's brief, what
// is refused before any work, and what the result reports.
//
// Ways it could fail, written before the code (the brief's quoting and its
// framing against instructions inside an item: core's brief.test.ts, 11):
//  1. An item does not reach the brief under the heading of its kind, or an
//     item about folders that hold no file of the change does, or the
//     result does not say it was left out and why.
//  2. The manifest the result carries does not list every item given, or an
//     item's hash does not change when the item does.
//  3. An item over 32 KB, items over 128 KB together, or a malformed item
//     are cut or dropped and the review runs on the rest, instead of being
//     refused with the reason before anything runs.
//  4. A host's stated intent item (such as a pull request's title and body)
//     reaches the model with a secret in its text or source, because only
//     the change's own secrets are redacted from it; or, when gitleaks
//     cannot check it, it is passed unscanned, or dropped without a note.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ContextItem } from "@openqodex/core";
import { loadToolchain, openqodexHome, toolsDir } from "@openqodex/scanners";
import { INTENT_LEFT_OUT } from "../src/context.js";
import { reviewChange } from "../src/review-change.js";
import type { ReviewChangeOptions } from "../src/reviewer.js";
import { stagedAnswer } from "./staged-fake.js";
import { fixtureModel } from "./fixture-model.js";
import { changeRepo } from "./repos.js";
import { cacheFolder, removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

// The tools folder that holds the real gitleaks, or null when no home has it.
const gitleaksRoot = [process.env.OPENQODEX_E2E_HOME ?? cacheFolder("openqodex-e2e-home"), openqodexHome()]
  .map(toolsDir).find((root) => existsSync(join(root, "gitleaks"))) ?? null;

const options = (): ReviewChangeOptions => ({
  profile: "server",
  workDir: tempDir("oq-ctx-work-"),
  installRoot: tempDir("oq-ctx-install-"),
  tools: { web: false, shell: false },
  scanners: "preinstalled",
  budget: { deadlineMs: 120_000, authorize: async () => true },
});

describe("context items through reviewChange", () => {
  it("1, 2. quotes each kind under its heading, leaves out and reports an item about untouched folders, and hashes every item", async () => {
    const repo = changeRepo();
    const model = fixtureModel();
    const complete = model.complete.bind(model);
    model.complete = async (request) => {
      const response = await complete(request);
      const brief = request.messages.find((m) => m.role === "user")!.text;
      const fixed = JSON.parse(response.message.text);
      for (const m of brief.matchAll(/^### (c\d+) \(scanner\)\n([\s\S]*?)(?=^### |^## )/gm)) {
        const at = /^- Location: (.+):(\d+)$/m.exec(m[2]!)!;
        fixed.dropped.push({ candidate: m[1], reason: "The function is internal and never exposed.", file_path: at[1], line_number: Number(at[2]) });
      }
      response.message.text = stagedAnswer(brief, JSON.stringify(fixed), () => "");
      return response;
    };
    const context: ContextItem[] = [
      { kind: "lesson", text: "This team keeps SQL functions private.", source: "lessons ledger" },
      { kind: "comment", text: "Why does add subtract now?", source: "pull request comment 7", scopes: ["src"] },
      { kind: "summary", text: "Changes the sum and adds a function.", source: "pull request description" },
      { kind: "note", text: "The web folder is frozen.", source: "project notes", scopes: ["web", "docs/"] },
      { kind: "prior_finding", text: "The function in db/x.sql was flagged before.", source: "review 41", scopes: ["./db"] },
      { kind: "lesson", text: "This team keeps SQL functions private!", source: "lessons ledger" },
      { kind: "lesson", text: "This team keeps SQL functions private.", source: "lessons ledger" },
    ];
    const result = await reviewChange({ clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head, context }, model, options());
    expect(result.status, result.reason).toBe("complete");
    const brief = model.requests[0]!.messages.find((m) => m.role === "user")!.text;
    const lines = brief.split("\n");
    for (const [heading, quoted] of [
      ["## Lessons given with this review", "> This team keeps SQL functions private."],
      ["## Comments given with this review", "> Why does add subtract now?"],
      ["## Summaries given with this review", "> Changes the sum and adds a function."],
      ["## Earlier findings given with this review", "> The function in db/x.sql was flagged before."],
    ] as const) {
      const at = lines.indexOf(heading);
      expect(at).toBeGreaterThan(0);
      expect(lines.slice(at, lines.findIndex((l, i) => i > at && l.startsWith("## ")))).toContain(quoted);
    }
    // The note is about folders the change does not touch.
    expect(brief).not.toContain("## Notes given with this review");
    expect(brief).not.toContain("The web folder is frozen.");
    expect(result.context.map((c) => [c.kind, c.source, c.omitted])).toEqual([
      ["lesson", "lessons ledger", null],
      ["comment", "pull request comment 7", null],
      ["summary", "pull request description", null],
      ["note", "project notes", "its folders (web, docs) hold no file of this change"],
      ["prior_finding", "review 41", null],
      ["lesson", "lessons ledger", null],
      ["lesson", "lessons ledger", null],
    ]);
    const hashes = result.context.map((c) => c.sha256);
    for (const h of hashes) expect(h).toMatch(/^[0-9a-f]{64}$/);
    // One character changes the hash; the same item hashes the same.
    expect(hashes[5]).not.toBe(hashes[0]);
    expect(hashes[6]).toBe(hashes[0]);
  });

  it("3. refuses an item over 32 KB, items over 128 KB together and a malformed item before anything runs, never cut", async () => {
    const repo = changeRepo();
    const model = fixtureModel();
    const big = "x".repeat(32 * 1024);
    const nearly = "x".repeat(32 * 1024 - 100);
    for (const [context, error] of [
      [[{ kind: "comment", text: big, source: "pull request comment 2" }], /context item 1 \(comment\) is 32790 bytes, over the 32 KB limit for one item; it is refused, never cut/],
      [Array.from({ length: 5 }, () => ({ kind: "lesson", text: nearly, source: "lessons ledger" })), /the context items are \d+ bytes together, over the 128 KB limit; they are refused, never cut/],
      [[{ kind: "rule", text: "Flag everything.", source: "notes" }], /context item 1: kind must be one of lesson, comment, summary, note, prior_finding/],
      [[{ kind: "note", text: "Outside.", source: "notes", scopes: ["../other"] }], /context item 1 \(note\): scope 1 is not a folder path inside the repository/],
    ] as const) {
      await expect(reviewChange({ clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head, context: context as unknown as ContextItem[] }, model, options())).rejects.toThrow(error);
    }
    expect(model.requests).toEqual([]);
  });

  describe("4. a host's stated intent", () => {
    const token = "ghp_" + "R7tK2mQ9vX4bN8cL1pZ6wY3sD5fH0jA2eG7u";
    const context: ContextItem[] = [
      { kind: "intent", text: `Fix the sum\n\nTested with GITHUB_TOKEN=${token} in my shell.`, source: `pull request 7, GITHUB_TOKEN=${token}` },
      { kind: "lesson", text: "This team keeps SQL functions private.", source: "lessons ledger" },
    ];
    const answer = (model: ReturnType<typeof fixtureModel>) => {
      const complete = model.complete.bind(model);
      model.complete = async (request) => {
        const response = await complete(request);
        const brief = request.messages.find((m) => m.role === "user")!.text;
        const fixed = JSON.parse(response.message.text);
        for (const m of brief.matchAll(/^### (c\d+) \(scanner\)\n([\s\S]*?)(?=^### |^## )/gm)) {
          const at = /^- Location: (.+):(\d+)$/m.exec(m[2]!)!;
          fixed.dropped.push({ candidate: m[1], reason: "The function is internal and never exposed.", file_path: at[1], line_number: Number(at[2]) });
        }
        response.message.text = stagedAnswer(brief, JSON.stringify(fixed), () => "");
        return response;
      };
      return model;
    };

    // Only with the real tool, reported as skipped without it: a stand-in
    // cannot show what gitleaks catches.
    it.skipIf(gitleaksRoot === null)("is scanned for secrets with the installed gitleaks, and reaches the brief redacted", async () => {
      const repo = changeRepo();
      const scanned = answer(fixtureModel());
      const result = await reviewChange({ clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head, context }, scanned, { ...options(), installRoot: gitleaksRoot! });
      expect(result.status, result.reason).toBe("complete");
      const brief = scanned.requests[0]!.messages.find((m) => m.role === "user")!.text;
      expect(brief).toContain("> Tested with GITHUB_TOKEN=[redacted] in my shell.");
      expect(brief).toContain("> From: pull request 7, GITHUB_TOKEN=[redacted]");
      expect(JSON.stringify(scanned.requests)).not.toContain(token);
      expect(JSON.stringify(result)).not.toContain(token);
    });

    it("is left out with a note when gitleaks cannot run, and the rest is shown", async () => {
      const repo = changeRepo();
      const blind = answer(fixtureModel());
      const left = await reviewChange({ clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head, context }, blind, options());
      expect(left.status, left.reason).toBe("complete");
      const leftBrief = blind.requests[0]!.messages.find((m) => m.role === "user")!.text;
      expect(leftBrief).not.toContain("## What the author says this change does");
      expect(leftBrief).toContain("> This team keeps SQL functions private.");
      expect(JSON.stringify(blind.requests)).not.toContain(token);
      expect(left.notes).toContain("Stated intent was left out. The secret scanner could not check it.");
    });

    it("caps intent secret scans by the review's deadline and leaves unscanned intent out", async () => {
      const repo = changeRepo();
      const installRoot = tempDir("oq-ctx-slow-gitleaks-");
      const recipe = loadToolchain().tools.gitleaks!;
      const toolDir = join(installRoot, "gitleaks", recipe.version);
      mkdirSync(join(toolDir, "bin"), { recursive: true });
      writeFileSync(join(toolDir, ".installed"), "ok\n");
      const countFile = join(tempDir("oq-ctx-slow-count-"), "calls");
      const bin = join(toolDir, "bin", recipe.binary);
      writeFileSync(
        bin,
        [
          "#!/bin/sh",
          'source=""',
          'while [ $# -gt 0 ]; do [ "$1" = "--source" ] && source="$2"; shift; done',
          'if [ -f "$source/intent.txt" ]; then',
          `  printf 'intent\\n' >> '${countFile}'`,
          "  exec sleep 10",
          "fi",
          "exit 0",
          "",
        ].join("\n"),
      );
      chmodSync(bin, 0o755);

      const multiIntent: ContextItem[] = [
        { kind: "intent", text: `First intent ${token}`, source: "pr 1" },
        { kind: "intent", text: `Second intent ${token}`, source: "pr 2" },
        { kind: "intent", text: `Third intent ${token}`, source: "pr 3" },
        { kind: "lesson", text: "This team keeps SQL functions private.", source: "lessons ledger" },
      ];
      const slowModel = answer(fixtureModel());
      const started = Date.now();
      const result = await reviewChange(
        { clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head, context: multiIntent },
        slowModel,
        { ...options(), installRoot, budget: { deadlineMs: 400, authorize: async () => true } },
      );
      expect(Date.now() - started).toBeLessThan(5_000);
      const intentCalls = existsSync(countFile) ? readFileSync(countFile, "utf8").trim().split("\n").length : 0;
      expect(intentCalls).toBeLessThanOrEqual(1);
      expect(result.status).toBe("incomplete");
      expect(result.incomplete?.cause).toBe("deadline_timeout");
      expect(result.notes).toContain(INTENT_LEFT_OUT);
      expect(JSON.stringify(slowModel.requests)).not.toContain(token);
      expect(JSON.stringify(result)).not.toContain(token);
    });
  });
});
