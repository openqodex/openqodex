// Ways per-unit lens selection in staged review could fail:
// 1. A finder brief for an auth unit receives doc-drift, or a README unit's
//    finder brief receives auth lenses or misses doc-drift when code lenses
//    fill the four-lens global cap.
// 2. A verifier brief prints "not listed in this brief" for a per-unit lens
//    that was not in the global top four, or finalize rejects a finding citing
//    a per-unit lens instead of accepting the union of all units' lenses.
// 3. A config or schema unit fails to receive config-default-drift in staged
//    review.
// 4. A staged review with large instructions and a unit matching four large
//    lenses triggers brief_too_big because partBudget omitted
//    MAX_UNIT_LENSES_BYTES.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "@openqodex/core";
import type { RunManifest } from "@openqodex/core";
import { decideIncremental } from "../src/incremental.js";
import { reviewChange, runReviewCore } from "../src/review-change.js";
import type { ReviewEvent } from "../src/review-change.js";
import { serverScope } from "../src/scoped.js";
import { MAX_BRIEF_BYTES } from "../src/units.js";
import type { ModelRequest, ModelReviewer, ReviewChangeOptions } from "../src/reviewer.js";
import { git } from "./repos.js";
import { stagedAnswer } from "./staged-fake.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

function write(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

function makeStagedModel(
  repoDir: string,
  findings: {
    severity: string;
    category: string;
    confidence: number;
    file_path: string;
    line_number: number;
    title: string;
    problem: string;
    consequence: string;
    fix: string;
    source: string | null;
    candidate: string | null;
  }[],
): ModelReviewer & { briefs: string[] } {
  const briefs: string[] = [];
  const read = (file: string, line: number) => readFileSync(join(repoDir, file), "utf8").split("\n")[line - 1] ?? "";
  return {
    kind: "model",
    model: "fixture-model",
    maxOutputTokens: 4096,
    briefs,
    async complete(request: ModelRequest) {
      const brief = request.messages.find((m) => m.role === "user")?.text ?? "";
      briefs.push(brief);
      const id = /`change_id`: `([0-9a-f]{12})`/.exec(brief)?.[1] ?? "missing";
      const fixed = JSON.stringify({
        version: 2,
        change_id: id,
        summary: "Checked the change.",
        findings,
        dropped: [],
      });
      const text = stagedAnswer(brief, fixed, read);
      return {
        message: { text, toolCalls: [] },
        usage: { model: "fixture-model", servedModel: "fixture-model", inputTokens: 400, outputTokens: 120, cacheReadTokens: 0, costUsd: 0.001 },
      };
    },
  };
}

function serverOptions(extra: Partial<ReviewChangeOptions> = {}): ReviewChangeOptions {
  return {
    profile: "server",
    workDir: tempDir("oq-ul-work-"),
    installRoot: tempDir("oq-ul-install-"),
    tools: { web: false, shell: false },
    scanners: "preinstalled",
    budget: { deadlineMs: 120_000, authorize: async () => true },
    ...extra,
  };
}

describe("staged per-unit lenses", () => {
  it("scopes auth and doc-drift lenses to their own units and accepts both in verify and finalize (1, 2)", async () => {
    const dir = tempDir("oq-ul-repo-");
    git(dir, "init", "-q", "-b", "main");
    write(dir, "README.md", "# Service\n\nDefault port is 3000.\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "Base");
    const base = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "-b", "feature");

    // One >32 KB hunk in src/auth.ts exceeds GROUP_DIFF_BYTES (30 KB), so
    // unitsOf puts README.md and src/auth.ts in separate units, while four
    // code-lens triggers fill the global four-lens cap before doc-drift.
    const filler = Array.from({ length: 420 }, (_, i) => `export const entry${i} = "${"x".repeat(70)}";`).join("\n");
    write(
      dir,
      "src/auth.ts",
      [
        "export function register(app: any) {",
        '  app.post("/admin/delete", (req: any) => {',
        "    const token = Math.random().toString(36);",
        "    const payload = JSON.parse(req.body);",
        "    eval(payload.expr);",
        "    return token;",
        "  });",
        "  return app;",
        "}",
        filler,
        "",
      ].join("\n"),
    );
    write(dir, "README.md", "# Service\n\nRun with `--timeout 999` to start.\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "Change auth and docs");
    const head = git(dir, "rev-parse", "HEAD");

    const model = makeStagedModel(dir, [
      {
        severity: "major",
        category: "security",
        confidence: 0.9,
        file_path: "src/auth.ts",
        line_number: 2,
        title: "Admin route lacks auth check",
        problem: "The admin delete route has no authentication middleware.",
        consequence: "Any unauthenticated caller can delete records.",
        fix: "Add the auth middleware before the route handler.",
        source: "lens:auth-missing-on-state-change-route",
        candidate: null,
      },
      {
        severity: "minor",
        category: "bug",
        confidence: 0.85,
        file_path: "README.md",
        line_number: 3,
        title: "Documented timeout flag does not exist",
        problem: "The README names a timeout flag that the code does not parse.",
        consequence: "Operators passing the documented flag get an unknown flag error.",
        fix: "Remove the flag or document the real flag name.",
        source: "lens:doc-drift",
        candidate: null,
      },
    ]);

    const result = await reviewChange(
      { clonePath: dir, mergeBaseSha: base, headSha: head, config: { ...DEFAULT_CONFIG, stages: true } },
      model,
      serverOptions(),
    );

    expect(result.status, JSON.stringify({ causes: result.causes, missing: result.evidence?.missing, rounds: result.rounds.map((r) => r.errors) })).not.toBe("incomplete");
    expect(result.findings.map((f) => f.source).sort()).toEqual([
      "lens:auth-missing-on-state-change-route",
      "lens:doc-drift",
    ]);

    const findBriefs = model.briefs.filter((b) => b.startsWith("# OpenQodex review brief: find pass"));
    const unitFilesOf = (brief: string) => {
      const section = /## Your unit\n\nUnit: u\d+\n\n([\s\S]*?)(?:\n\n### |\n\n## )/.exec(brief)?.[1] ?? "";
      return section.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
    };
    const authBriefs = findBriefs.filter((b) => unitFilesOf(b).includes("src/auth.ts"));
    const readmeBriefs = findBriefs.filter((b) => unitFilesOf(b).includes("README.md"));
    expect(authBriefs.length).toBeGreaterThan(0);
    expect(readmeBriefs.length).toBeGreaterThan(0);
    for (const brief of authBriefs) expect(unitFilesOf(brief)).not.toContain("README.md");
    for (const brief of readmeBriefs) expect(unitFilesOf(brief)).not.toContain("src/auth.ts");

    for (const brief of authBriefs) {
      expect(brief).toContain("### auth-missing-on-state-change-route");
      expect(brief).not.toContain("### doc-drift");
    }
    for (const brief of readmeBriefs) {
      expect(brief).toContain("### doc-drift");
      expect(brief).not.toContain("### auth-missing-on-state-change-route");
    }

    const verifyBriefs = model.briefs.filter((b) => b.startsWith("# OpenQodex review brief: verify pass"));
    expect(verifyBriefs.length).toBeGreaterThanOrEqual(2);
    for (const brief of verifyBriefs) {
      expect(brief).not.toContain("not listed in this brief");
    }
    expect(verifyBriefs.some((b) => b.includes("- Lens: doc-drift (floor 0.7)"))).toBe(true);
    expect(verifyBriefs.some((b) => b.includes("- Lens: auth-missing-on-state-change-route (floor 0.75)"))).toBe(true);
  });

  it("sends config-default-drift to a schema unit and avoids brief_too_big with large instructions and heavy lenses (3, 4)", async () => {
    const dir = tempDir("oq-ul-budget-");
    git(dir, "init", "-q", "-b", "main");
    const baseLines = Array.from({ length: 1400 }, (_, i) => `export const line${i} = "${"a".repeat(70)}";`).join("\n");
    write(dir, "src/heavy.ts", `${baseLines}\n`);
    write(dir, "schema.yaml", "timeout: 30\n");
    write(
      dir,
      "src/callers.ts",
      [
        'import { handleHeavyRoute, heavyLineHelper } from "./heavy";',
        ...Array.from({ length: 12 }, (_, i) => `export function invokeHeavy${i}(a: any, b: any, c: any) { return [handleHeavyRoute(a, b, c), heavyLineHelper(${i})]; }`),
        "",
      ].join("\n"),
    );
    write(
      dir,
      "docs/heavy.md",
      [
        "# Heavy service",
        "",
        "Pass `--heavy-sync-flag` and set `HEAVY_SYNC_ENDPOINT` when running `handleHeavyRoute()`.",
        ...Array.from({ length: 6 }, (_, i) => `Note ${i + 1}: --heavy-sync-flag and HEAVY_SYNC_ENDPOINT control batch ${i + 1}.`),
        "",
      ].join("\n"),
    );
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "Base");
    const base = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "-b", "feature");

    // Large replacement diff in src/heavy.ts triggering four heavy code lenses,
    // paired with sibling callers/docs filling neighbourhood and surface blocks
    // plus ~110 KB of instructions so only the MAX_UNIT_LENSES_BYTES reservation
    // keeps each finder brief under MAX_BRIEF_BYTES.
    const changedLines = Array.from(
      { length: 1400 },
      (_, i) =>
        i === 0
          ? [
              "/**",
              " * Handles the heavy sync route with retries.",
              ...Array.from({ length: 10 }, (_, j) => ` * Contract line ${j + 1}: validates input before dispatch.`),
              " */",
              'export function handleHeavyRoute(app: any, req: any, res: any) { app.post("/admin/heavy", async () => { const token = Math.random().toString(36); const body = JSON.parse(req.body); eval(body.expr); await fetch("https://example.com/" + req.params.id); const flag = "--heavy-sync-flag"; const ep = process.env["HEAVY_SYNC_ENDPOINT"]; res.json({ ok: true, token, flag, ep }); }); }',
              "export function heavyLineHelper(n: number) { return n + 1; }",
            ].join("\n")
          : `export const line${i} = "${"b".repeat(70)}";`,
    ).join("\n");
    write(dir, "src/heavy.ts", `${changedLines}\n`);
    write(dir, "schema.yaml", "timeout: 60\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "Heavy change and schema update");
    const head = git(dir, "rev-parse", "HEAD");

    const model = makeStagedModel(dir, []);
    const bigInstructions = `${"Keep contracts stable and verify every input.\n".repeat(2400)}`;
    const result = await reviewChange(
      { clonePath: dir, mergeBaseSha: base, headSha: head, config: { ...DEFAULT_CONFIG, stages: true } },
      model,
      serverOptions({ instructions: bigInstructions }),
    );

    expect(result.status, JSON.stringify({ causes: result.causes, missing: result.evidence?.missing, rounds: result.rounds.map((r) => r.errors) })).not.toBe("incomplete");
    expect(result.causes?.some((c) => c.cause === "brief_too_big")).toBeFalsy();

    const findBriefs = model.briefs.filter((b) => b.startsWith("# OpenQodex review brief: find pass"));
    const unitFilesOf = (b: string) => {
      const section = /## Your unit\n\nUnit: u\d+\n\n([\s\S]*?)(?:\n\n### |\n\n## )/.exec(b)?.[1] ?? "";
      return section.split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
    };
    const heavyBriefs = findBriefs.filter((b) => unitFilesOf(b).includes("src/heavy.ts"));
    expect(heavyBriefs.length).toBeGreaterThan(0);
    for (const brief of heavyBriefs) {
      expect(Buffer.byteLength(brief, "utf8")).toBeLessThanOrEqual(MAX_BRIEF_BYTES);
      const lensSectionStart = brief.indexOf("\n## Patterns to weigh\n");
      expect(lensSectionStart).toBeGreaterThan(-1);
      const rest = brief.slice(lensSectionStart + 1);
      const nextSection = rest.search(/\n## (?!#)/);
      const lensBlock = nextSection === -1 ? rest : rest.slice(0, nextSection);
      const lensHeadings = [...lensBlock.matchAll(/^### ([a-z0-9-]+)$/gm)].map((m) => m[1]!);
      expect(lensHeadings).toHaveLength(4);
    }
    const heavyContracts = heavyBriefs.filter((b) => /^Pass: contracts$/m.test(b));
    expect(heavyContracts.length).toBeGreaterThan(0);
    expect(heavyContracts.some((b) => b.includes("## Callers of the changed declarations") || b.includes("## Code around the change"))).toBe(true);
    expect(heavyContracts.some((b) => b.includes("## Docs and surfaces this change touches"))).toBe(true);

    const schemaBriefs = findBriefs.filter((b) => unitFilesOf(b).includes("schema.yaml"));
    expect(schemaBriefs.length).toBeGreaterThan(0);
    for (const brief of schemaBriefs) {
      expect(brief).toContain("### config-default-drift");
    }
  });

  it("emits an updated brief manifest with the union of per-unit lenses for manifest.json", async () => {
    const dir = tempDir("oq-ul-manifest-");
    git(dir, "init", "-q", "-b", "main");
    write(dir, "README.md", "# Service\n\nDefault port is 3000.\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "Base");
    const base = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "-b", "feature");

    const filler = Array.from({ length: 420 }, (_, i) => `export const entry${i} = "${"x".repeat(70)}";`).join("\n");
    write(
      dir,
      "src/auth.ts",
      [
        "export function register(app: any) {",
        '  app.post("/admin/delete", (req: any) => {',
        "    const token = Math.random().toString(36);",
        "    const payload = JSON.parse(req.body);",
        "    eval(payload.expr);",
        "    return token;",
        "  });",
        "  return app;",
        "}",
        filler,
        "",
      ].join("\n"),
    );
    write(dir, "README.md", "# Service\n\nRun with `--timeout 999` to start.\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "Change auth and docs");
    const head = git(dir, "rev-parse", "HEAD");

    const model = makeStagedModel(dir, []);
    const decision = await decideIncremental({ clonePath: dir, mergeBaseSha: base, headSha: head });
    if (!decision.ok) throw new Error(decision.reason);
    const work = tempDir("oq-ul-manifest-work-");
    const scope = serverScope({ clonePath: dir, workDir: work, exclude: [], decision });
    const manifests: RunManifest[] = [];
    const result = await runReviewCore(
      {
        repoRoot: dir,
        config: { ...DEFAULT_CONFIG, stages: true },
        scope: {},
        target: head,
        noGraph: true,
        reviewer: "auto",
        web: false,
        timeoutMs: 120_000,
        runtimeVersion: "0.0.0-test",
      },
      {
        drivers: [],
        snapshots: scope.snapshots,
        scoped: scope.scoped,
        resolveTool: async () => { throw new Error("no matching scanner"); },
        resolveTarget: async () => ({ headSha: head, baseRef: "main", baseSource: "the host", baseSha: base, mergeBase: base, notes: [], release: async () => {} }),
        instructions: () => ({ text: "", hash: null }),
        onEvent: (e: ReviewEvent) => {
          if (e.type === "brief") manifests.push(e.manifest);
        },
        now: Date.now,
        model: { reviewer: model, budget: { deadlineMs: 120_000, authorize: async () => true } },
      },
    );

    expect(result.ended).toBe("model-reviewed");
    expect(manifests.length).toBe(2);
    expect(manifests[0]!.lenses.map((l) => l.name)).not.toContain("doc-drift");
    const recorded = manifests[manifests.length - 1]!.lenses.map((l) => l.name);
    expect(recorded).toContain("auth-missing-on-state-change-route");
    expect(recorded).toContain("doc-drift");
  });
});
