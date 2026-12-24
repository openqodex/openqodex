// Ways it could fail, written before the code:
//  1. A planted doc-drift case's stale line (the unchanged doc, docstring,
//     schema or code line that the change contradicts) never reaches the
//     staged contracts finder brief, so the reviewer cannot see the drift
//     without reading the file itself.
//  2. A doc-only edit or a comment-only edit gets no code context: the
//     contracts brief neither shows the code the doc names nor asks for an
//     analysis entry on the comment.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "@openqodex/core";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";
import { benchRoot, buildCase, listCases, readCase } from "../../../benchmark/lib/cases.mjs";
import { reviewChange } from "../src/review-change.js";
import type { ModelRequest, ModelReviewer } from "../src/reviewer.js";
import { git } from "./repos.js";

afterAll(removeTempDirs);

type Evidence = { file: string; lines: [number, number] };
type Bug = { id: string; evidence: Evidence[] };

const root = join(benchRoot, "suites/doc-drift");
const planted = (listCases(root) as string[]).filter((id) => !readCase(id, root).clean);

// Two cases have no unchanged stale line to deliver: the false line is the
// changed line itself. Their contracts brief must show what the plan gives
// them instead. A doc-only edit gets the code its other flags reach, and a
// comment-only hunk above a declaration gets the rule that it needs an entry.
const INSTEAD: Record<string, string[]> = {
  "go-doc-claims-absent-flag": [
    "- `--dry-run`: Print planned file operations without modifying `--dest`.",
    "cmd/syncer/main.go:27 (code): `return config{}, fmt.Errorf(\"both --source and --dest are required\")`",
  ],
  "py-false-comment-hunk": [
    "+# Pure check: never mutates timestamps and excludes entries at exactly now - window_seconds.",
    "A comment-only hunk on or directly above a declaration also needs an entry: check that the comment is still true.",
  ],
};

// A model that rules out every hunk, so only the finder briefs are recorded.
function recorder(contracts: string[]): ModelReviewer {
  return {
    kind: "model",
    model: "fixture-model",
    maxOutputTokens: 4096,
    async complete(request: ModelRequest) {
      const brief = request.messages.find((m) => m.role === "user")?.text ?? "";
      const changeId = /`change_id`: `([0-9a-f]{12})`/.exec(brief)?.[1] ?? "missing";
      const pass = /^Pass: (all|local|contracts)$/m.exec(brief)?.[1];
      if (pass === "all" || pass === "contracts") contracts.push(brief);
      const hunks = [...brief.matchAll(/^### (h\d+) /gm)].map((m) => m[1]!);
      const answer = pass
        ? { version: "find-2", change_id: changeId, unit: /^Unit: (u\d+)$/m.exec(brief)![1], examined: hunks, analysis: [{ hunks, changed: "Fixture.", could_break: "Fixture.", outcome: "ruled_out", why: "Fixture." }], candidates: [] }
        : { version: 2, change_id: changeId, summary: "Fixture.", findings: [], dropped: [] };
      return { message: { text: JSON.stringify(answer), toolCalls: [] }, usage: { model: "fixture-model", inputTokens: 100, outputTokens: 50, costUsd: 0.001 } };
    },
  };
}

describe("doc-drift suite: the stale line reaches the contracts brief", () => {
  it("covers the 6 planted cases", () => {
    expect(planted).toHaveLength(6);
    for (const id of Object.keys(INSTEAD)) expect(planted).toContain(id);
  });

  for (const id of planted) {
    it(`${id}: the contracts finder brief shows the stale line`, { timeout: 120_000 }, async () => {
      const dir = join(tempDir(`oq-doc-drift-brief-${id}-`), "repo");
      const { spec } = buildCase(id, dir, root) as { spec: { bugs: Bug[] } };
      const baseSha = git(dir, "rev-parse", "HEAD");
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "Change");
      const headSha = git(dir, "rev-parse", "HEAD");
      const contracts: string[] = [];
      const result = await reviewChange(
        { clonePath: dir, mergeBaseSha: baseSha, headSha, config: { ...DEFAULT_CONFIG, stages: true } },
        recorder(contracts),
        {
          profile: "server",
          workDir: tempDir("oq-doc-drift-brief-work-"),
          installRoot: tempDir("oq-doc-drift-brief-install-"),
          tools: { web: false, shell: false },
          scanners: "preinstalled",
          budget: { deadlineMs: 120_000, authorize: async () => true },
        },
      );
      expect(result.status, result.reason).toMatch(/^complete/);
      expect(contracts.length, "no contracts finder brief was sent").toBeGreaterThan(0);
      const briefs = contracts.join("\n");
      const instead = INSTEAD[id];
      if (instead) {
        for (const line of instead) expect(briefs, `${id}: the contracts brief lacks ${line}`).toContain(line);
        return;
      }
      for (const bug of spec.bugs) {
        for (const ev of bug.evidence) {
          const lines = readFileSync(join(dir, ev.file), "utf8").split("\n").slice(ev.lines[0] - 1, ev.lines[1]).map((l) => l.trim()).filter((l) => l.length > 3);
          expect(lines.some((l) => briefs.includes(l)), `${id}/${bug.id}: none of ${ev.file}:${ev.lines.join("-")} is in a contracts brief`).toBe(true);
        }
      }
    });
  }
});
