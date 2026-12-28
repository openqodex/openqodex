// The open finder answer (find-3): what a finder may answer, what sends it back
// and what the review makes of it. Read from whole staged reviews of a real
// commit: git, the diff, the snapshot, the code graph, the briefs, the checks,
// the report, its ledger and the checkpoint are real, and the reviewer is the
// only stand-in. The rules one by one are in evidence-check.test.ts.
//
// Failures guarded, written before the code:
//  1. A doubt at the lowest confidence never reaches the verifier, or a unit
//     where nothing looks wrong needs more than an empty list.
//  2. An answer that leaves out a hunk, lists one twice or names one of another
//     unit passes, and the unit counts as read.
//  3. A made-up quote reaches the verifier. Or the only candidate on a hunk was
//     made up, and the hunk still counts as read and clean.
//  4. An answer in the old shape (find-2) passes, or the brief's own example
//     does when a reviewer copies it.
//  5. An answer an older version saved half way crashes the next review, is
//     taken for this version's, is saved again, or takes the good ones with it.
//  6. A finder that gives no summary, or not a text, loses the review its
//     summary or fails it.
//  7. Two briefs of one review differ before their own unit, pass or files, so
//     every session pays again for the part they share.
//  8. The ledger of such a review breaks its contract.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { validateLedger } from "@openqodex/core";
import type { FindCandidate, VerifyVerdict } from "@openqodex/core";
import { makeConfig } from "../../core/src/test-fixtures.js";
import type { ReviewerDriver } from "../src/agents/driver.js";
import { decideIncremental } from "../src/incremental.js";
import { runReviewCore } from "../src/review-change.js";
import { serverScope } from "../src/scoped.js";
import type { StagedCheckpoint, StagedCheckpointData } from "../src/stages.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";
import { git } from "./repos.js";

afterAll(removeTempDirs);

// Each changed file gets about 9 KB of new code in two places, so it is a unit
// of its own with two hunks. Only src/pay.ts has a caller, which the change
// leaves alone, so only its briefs quote one, and it is read first: u1 is
// src/pay.ts, u2 src/cart.ts and u3 src/mail.ts.
const PAD = "x".repeat(200);
const KEPT = Array.from({ length: 12 }, (_, i) => `// Kept line ${i + 1}.`);
const added = (name: string, from: number) => Array.from({ length: 20 }, (_, i) => `export const ${name}${from + i} = "${PAD}";`);
const LAST_ITEM = "export const lastItem = (items: number[]): number => items[items.length]!;";
const FILES = ["src/cart.ts", "src/mail.ts", "src/pay.ts"];

const repo = (() => {
  const dir = tempDir("oq-open-repo-");
  const commit = (message: string, files: Record<string, string[]>) => {
    for (const [path, rows] of Object.entries(files)) writeFileSync(join(dir, path), `${rows.join("\n")}\n`);
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", message);
    return git(dir, "rev-parse", "HEAD");
  };
  git(dir, "init", "-q", "-b", "main");
  mkdirSync(join(dir, "src"));
  const base = commit("Base", { "src/use.ts": ['import { lastItem } from "./pay";', "", "export const tip = (items: number[]): number => lastItem(items);"], ...Object.fromEntries(FILES.map((path) => [path, KEPT])) });
  const head = commit("Change", {
    "src/cart.ts": [...added("cart", 0), ...KEPT, ...added("cart", 20)],
    "src/mail.ts": [...added("mail", 0), ...KEPT, ...added("mail", 20)],
    "src/pay.ts": [LAST_ITEM, ...added("pay", 0), ...KEPT, ...added("pay", 20)],
  });
  return { dir, base, head };
})();

// A finder's brief as its reviewer reads it, and how often it was asked.
type Asked = { brief: string; unit: string; pass: string; file: string; hunks: string[]; round: number };
type Find = (asked: Asked) => Record<string, unknown>;

const doubt = (file_path: string, line_number: number, quote: string, title: string): FindCandidate => ({
  severity: "major", category: "bug", confidence: 0.5, file_path, line_number, title, claim: `${title}. Whether a caller guards it is not settled.`, evidence: [{ file_path, line_number, quote }],
});
const PAY = doubt("src/pay.ts", 1, LAST_ITEM, "Read past the last item");
const CART = doubt("src/cart.ts", 40, "export const cart27", "Cart row without a check");
// With these src/pay.ts fills a verifier batch, and src/cart.ts gets the next.
const PAY_ROWS = [6, 10, 14, 18, 36].map((line) => doubt("src/pay.ts", line, `export const pay${line < 22 ? line - 2 : line - 14} =`, `Pay row ${line} without a check`));
const MADE_UP = doubt("src/pay.ts", 2, "return items[items.length];", "Quote nobody wrote");
const onlyIn = (path: string, answer: Record<string, unknown>): Find => ({ file }) => (file === path ? answer : {});

// The answer of a stand-in reviewer: a finder that read every hunk and raises
// nothing unless told otherwise, and a verifier that confirms what it is given.
function answerTo(brief: string, round: number, find: Find): unknown {
  const change_id = /`change_id`: `([0-9a-f]{12})`/.exec(brief)?.[1];
  if (brief.startsWith("# OpenQodex review brief: find pass")) {
    const hunks = [...brief.matchAll(/^### (h\d+) (\S+) /gm)];
    const asked = { brief, unit: /^Unit: (u\d+)$/m.exec(brief)![1]!, pass: /^Pass: (\w+)$/m.exec(brief)![1]!, file: hunks[0]![2]!, hunks: hunks.map((h) => h[1]!), round };
    return { version: "find-3", change_id, unit: asked.unit, examined: asked.hunks, candidates: [], ...find(asked) };
  }
  if (brief.startsWith("# OpenQodex post-verification reconciliation")) return { version: "reconcile-2", change_id: /"change_id": "([0-9a-f]{12})"/.exec(brief)?.[1], groups: [] };
  const verdicts = [...brief.matchAll(/^### (k\d+) \(finder\)\n([\s\S]*?)(?=^### |^## )/gm)].map(([, id, block]): VerifyVerdict => {
    const [, file_path, line] = /^- Location: (.+?):(\d+)/m.exec(block!)!;
    return {
      id: id!, verdict: "confirmed", reason: `${file_path}:${line} shows the defect.`, severity: "major", category: "bug", confidence: 0.9, file_path: file_path!, line_number: Number(line),
      title: /^- Title: (.*)$/m.exec(block!)![1]!, problem: "The read has no check.", consequence: "The caller gets undefined.", fix: "Check the length first.", tier: "finding", effect: "wrong_result",
    };
  });
  return { version: "verify-2", change_id, verdicts };
}

// One staged review of the head commit, as the command runs it.
async function review(find: Find, { deep = false, checkpoint }: { deep?: boolean; checkpoint?: StagedCheckpoint } = {}) {
  const briefs: Record<string, string> = {};
  const lines: string[] = [];
  const driver: ReviewerDriver = {
    name: "antigravity",
    traced: false,
    detect: async () => ({ ok: true as const, version: "1.5.22", bin: "/fake/agy" }),
    start() {
      let brief: string | null = null;
      let round = 0;
      return {
        pid: 4242,
        send: async (text: string) => {
          brief ??= text;
          return { finalText: JSON.stringify(answerTo(brief, round++, find)), calls: [], usage: { turns: 1, input_tokens: 10, output_tokens: 5, cost_usd: null }, sessionId: null, failure: null };
        },
        close: async () => {},
        breach: () => null,
      };
    },
  };
  const decision = await decideIncremental({ clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head });
  if (!decision.ok) throw new Error(decision.reason);
  const server = serverScope({ clonePath: repo.dir, workDir: tempDir("oq-open-work-"), exclude: [], decision });
  const result = await runReviewCore(
    { repoRoot: repo.dir, config: makeConfig(deep ? { deep } : {}), scope: {}, target: repo.head, only: ["sqllint"], noGraph: false, reviewer: "antigravity", web: false, timeoutMs: 600_000, runtimeVersion: "0.0.0-test", ...(checkpoint ? { checkpoint } : {}) },
    {
      drivers: [driver],
      snapshots: server.snapshots,
      scoped: server.scoped,
      resolveTool: async () => { throw new Error("no matching scanner"); },
      resolveTarget: async () => ({ headSha: repo.head, baseRef: "main", baseSource: "the host", baseSha: repo.base, mergeBase: repo.base, notes: [], release: async () => {} }),
      instructions: () => ({ text: "Keep public names short.", hash: null }),
      onEvent: (e) => {
        if (e.type === "staged-brief") briefs[e.role] = e.brief;
        else if (e.type === "progress") lines.push(e.line);
      },
      now: Date.now,
    },
  );
  if (result.ended !== "reviewed") throw new Error(`the review ended as ${result.ended}`);
  const { report, rounds = [], ledger } = result;
  // 8. Whatever the finders answer.
  expect(validateLedger(ledger!.events)).toEqual({ ok: true, errors: [] });
  return {
    report, briefs, lines, missing: result.completion.missing,
    corrections: rounds.flatMap((r) => r.errors),
    findings: report.findings.map((f) => f.title).sort(),
    sessions: Object.keys(briefs).sort(),
    rejected: ledger!.events.flatMap((e) => (e.at === "rejected" ? [e.reason] : [])),
  };
}

const ALL = ["finder:u1:all", "finder:u2:all", "finder:u3:all"];
const RETRIED = [...ALL, "finder:u1:all:retry1"].sort();

// The brief up to a heading, which must be there.
const upTo = (brief: string, heading: string): string => {
  const at = brief.indexOf(`\n${heading}\n`);
  expect(at, heading).toBeGreaterThan(0);
  return brief.slice(0, at);
};

describe("a review with the open finder answer", () => {
  it("1, 7. takes doubts to the verifier and an empty list as an answer, and starts the briefs of a role alike", async () => {
    const r = await review(({ file, pass }) => (pass === "deep" ? { examined: [] } : { candidates: [PAY, ...PAY_ROWS, CART].filter((c) => c.file_path === file) }), { deep: true });
    expect(r.corrections).toEqual([]);
    expect(r.missing).toEqual([]);
    expect(r.findings).toEqual([PAY, ...PAY_ROWS, CART].map((c) => c.title).sort());
    const deep = ["finder:u1:deep", "finder:u2:deep", "finder:u3:deep"];
    expect(r.sessions).toEqual([...ALL, ...deep, "verifier:1", "verifier:2", "verifier:reconcile"].sort());

    // The units differ in what surrounds them, not only in their diff.
    const callers = "It quotes the code at each caller";
    expect(r.briefs["finder:u1:all"]).toContain(callers);
    expect(r.briefs["finder:u2:all"]).not.toContain(callers);
    const shared = upTo(r.briefs["finder:u1:all"]!, "## Your unit");
    for (const heading of ["## How to work", "## Answer", "## This change", "## Instructions from this repo's owners"]) expect(shared).toContain(`\n${heading}\n`);
    for (const role of [...ALL, ...deep]) expect(upTo(r.briefs[role]!, "## Your unit"), role).toBe(shared);
    for (const unit of ["u1", "u2", "u3"]) expect(upTo(r.briefs[`finder:${unit}:deep`]!, "## Your pass"), unit).toBe(upTo(r.briefs[`finder:${unit}:all`]!, "## Your pass"));
    expect(upTo(r.briefs["verifier:2"]!, "## The file")).toBe(upTo(r.briefs["verifier:1"]!, "## The file"));
  }, 120_000);

  it.each<[string, (ids: string[]) => string[], RegExp]>([
    ["leaves out a hunk", (ids) => ids.slice(1), /^hunk h5 of src\/pay\.ts:1-21 was not examined$/],
    ["lists a hunk twice", (ids) => [...ids, "h5"], /^examined: hunk h5 is listed more than once$/],
    ["names a hunk of another unit", (ids) => [...ids, "h1"], /^hunk h1 is not in unit u1$/],
  ])("2. sends back an answer that %s, and never counts its unit as read", async (_name, examined, error) => {
    const r = await review(({ file, hunks }) => (file === "src/pay.ts" ? { examined: examined(hunks) } : {}));
    expect(r.corrections).toContainEqual(expect.stringMatching(error));
    expect(r.sessions).toEqual(RETRIED);
    expect(r.report.verdict).toBe("incomplete");
    expect(r.missing.join("\n")).toContain("unit u1 was not examined by all");
    expect(r.missing.join("\n")).not.toMatch(/unit u[23] /);
  }, 120_000);

  it("3. never shows the verifier a made-up quote, and leaves the hunk it was the only candidate on unread", async () => {
    const r = await review(onlyIn("src/pay.ts", { candidates: [MADE_UP] }));
    expect(r.corrections).toContainEqual(expect.stringContaining("evidence src/pay.ts:2: "));
    expect(r.corrections).toContain("every candidate raised on h5 failed a check");
    expect(r.sessions).toEqual(RETRIED);
    expect(r.rejected).toEqual(["evidence not found"]);
    expect(r.report.verdict).toBe("incomplete");
    expect(r.missing).toEqual([
      "unit u1 was not examined by all: every candidate raised on h5 failed a check",
      "hunk h5 of src/pay.ts:1-21 was not examined by the all pass",
      "1 changed range was not examined",
      "src/pay.ts:1-21 (part 1 of 1)",
    ]);
  }, 120_000);

  it("3. drops a made-up quote beside a real one on the same hunk, and the review is complete", async () => {
    const r = await review(onlyIn("src/pay.ts", { candidates: [MADE_UP, PAY] }));
    expect(r.missing).toEqual([]);
    expect(r.findings).toEqual([PAY.title]);
    expect(r.sessions).toEqual([...ALL, "verifier:1"]);
    expect(r.briefs["verifier:1"]).not.toContain(MADE_UP.title);
    expect(r.rejected).toEqual(["evidence not found"]);
  }, 120_000);

  it("3. lets the finder take a made-up quote back", async () => {
    const r = await review(({ file, round }) => (file === "src/pay.ts" && round === 0 ? { candidates: [MADE_UP] } : {}));
    expect(r.corrections).toContain("every candidate raised on h5 failed a check");
    expect(r.missing).toEqual([]);
    expect(r.sessions).toEqual(ALL);
    expect(r.report.verdict).toBe("passed");
  }, 120_000);

  const old = (hunks: string[]) => ({ version: "find-2", analysis: [{ hunks, changed: "The code changed.", could_break: "A caller can break.", outcome: "ruled_out", why: "No defect here." }] });
  it.each<[string, Find, RegExp]>([
    ["the old shape", ({ hunks }) => old(hunks), /^version: .*find-3/],
    ["the brief's own example", ({ brief }) => JSON.parse(/```json\n([\s\S]*?)\n```/.exec(brief)![1]!) as Record<string, unknown>, /^unit: use u1$/],
  ])("4. refuses %s as an answer", async (_name, find, error) => {
    const r = await review(find);
    expect(r.corrections).toContainEqual(expect.stringMatching(error));
    expect(r.report.verdict).toBe("incomplete");
    expect(r.report.findings).toEqual([]);
    for (const unit of ["u1", "u2", "u3"]) expect(r.missing.join("\n")).toContain(`unit ${unit} was not examined by all`);
  }, 120_000);

  it("5. reads a unit again when an older version saved its answer, and keeps the answers of this one", async () => {
    let saved: StagedCheckpointData | null = null;
    const resumed = (load: StagedCheckpointData | null) => {
      saved = null;
      return review(onlyIn("src/pay.ts", { candidates: [PAY] }), { deep: true, checkpoint: { load: () => load, save: (data) => { saved = structuredClone(data); } } });
    };
    const versions = () => saved!.finders.map((f) => `${f.passRole} ${f.answer.version}`).sort();
    const current = ["finder:u1:all find-3", "finder:u1:deep find-3", "finder:u2:all find-3", "finder:u2:deep find-3", "finder:u3:all find-3", "finder:u3:deep find-3"];
    const first = await resumed(null);
    expect(first.missing).toEqual([]);
    expect(versions()).toEqual(current);

    // This version's answers are used again: no session starts.
    const kept = structuredClone(saved!);
    const again = await resumed(kept);
    expect(again.sessions).toEqual([]);
    expect(again.report.findings).toEqual(first.report.findings);

    // The same answers as the older version saved them, for the units named.
    const older = (units: string[]) => ({ ...kept, finders: kept.finders.map((f) => (units.includes(f.unitId) ? { ...f, answer: { ...f.answer, ...old(f.hunkIds) } } : f)) }) as unknown as StagedCheckpointData;
    for (const units of [["u1"], ["u1", "u2", "u3"]]) {
      const r = await resumed(older(units));
      expect(r.sessions).toEqual(units.flatMap((unit) => [`finder:${unit}:all`, `finder:${unit}:deep`]));
      expect(r.missing).toEqual([]);
      expect(r.corrections).toEqual([]);
      expect(r.report.findings).toEqual(first.report.findings);
      expect(versions()).toEqual(current);
    }
  }, 240_000);

  it.each<[string, Find, string]>([
    ["some finders", ({ file }) => ({ "src/cart.ts": { summary: "The cart keeps 40 rows. More detail." }, "src/pay.ts": { summary: "  Pay reads\nthe last item." } })[file] ?? {}, "Reviewed units u1, u2, u3. Pay reads the last item. The cart keeps 40 rows. It also changes 1 other file."],
    ["no finder", ({ unit }) => (unit === "u1" ? { summary: 7 } : unit === "u2" ? { summary: "  " } : {}), "Reviewed units u1, u2, u3. It changes 3 files."],
  ])("6. sums up a review from the sentences of %s", async (_name, find, summary) => {
    const r = await review(find);
    expect(r.corrections).toEqual([]);
    expect(r.report.verdict).toBe("passed");
    expect(r.report.summary).toBe(summary);
  }, 120_000);
});
