// A boundary breach fails a staged review as incomplete, for every reviewer,
// whatever its driver's `traced` says. The sessions are scripted reviewer
// sessions (the stand-in the repo's rules allow); the staged review, its
// checks and the snapshot folder are real.
//
// Ways it could fail, written before the code:
//  1. A finder's first attempt uses a tool it was not given (the driver
//     killed it and said so), and the retry answers well: the retry's
//     answer is taken and nothing is recorded missing (T18).
//  2. The other finders keep running after the breach, or a later finder
//     or the verifiers still start (T18).
//  3. The same with a verifier: its retry erases the breach (T19).
//  4. A read outside the review copy, or the copy changed, is retried like
//     any other failure (T19).
//  5. A traced reviewer (Claude Code) whose turn failed with "read outside
//     the snapshot" is retried, and the good retry makes the review
//     complete (T22).
//  6. The breach line is missing from `missing`, or its cause is not
//     boundary_breach.
//  7. A traced finder whose turn failed for another reason also read
//     outside the snapshot: the other failure hides the read and it is
//     retried (Codex review finding 14).
//  8. An assembly correction reads outside the snapshot: only its answer
//     is dropped, the review goes on and its verdict was set before the
//     breach was counted (solution review gap 3, Codex findings 15, 31).
//  9. A verifier whose driver reports a breach only after its last answer
//     (agy's late tool call) halts the review, but its verdicts still
//     confirm findings in the report (review of the late breach fix,
//     finding 2).
// 10. The same late breach, on a verifier whose batch holds a scanner
//     candidate: the candidate is left owned by no answer, and the staged
//     review throws instead of ending incomplete with the breach as its
//     cause (issue 542).
// 11. A finder whose session breaches after its last answer still leaves its
//     rejected low-confidence entries in the report (issue 549).
// 12. A single-pass reviewer answers with findings and candidate counts, then
//     breaches after close(): the incomplete report keeps the findings or
//     loses the candidate total (issue 548).
// 13. A single-pass reviewer modifies the snapshot while answering cleanly:
//     the incomplete report still keeps findings or loses the candidate total.
// 14. A single-pass traced reviewer answers cleanly in round 1 and reads outside
//     the snapshot in round 2: the incomplete report still keeps round 1's findings
//     or loses the candidate total.
// 15. An agent reviewer whose error text quotes breach words without flagging
//     a breach loses its round 1 findings or turns the review into a breach.
// 16. A staged agent reviewer whose failure text quotes breach words without
//     flagging a breach halts the review instead of retrying and keeping findings.
// 17. A single-pass agent reviewer that flags a breach with innocent text
//     keeps its round 1 findings or loses submission errors.
// 18. A staged reviewer or assembly correction that flags a breach with
//     innocent text keeps its answer or fails to record boundary_breach.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import type { FindAnswer, ReviewUnit, VerifyAnswer, VerifyBatch } from "@openqodex/core";
import { makeConfig } from "../../core/src/test-fixtures.js";
import { decideIncremental } from "../src/incremental.js";
import { runReviewCore } from "../src/review-change.js";
import { serverScope } from "../src/scoped.js";
import { runStagedReview } from "../src/stages.js";
import type { StagedArgs } from "../src/stages.js";
import { reviewerError } from "../src/agents/driver.js";
import type { ReviewerDriver, Turn } from "../src/agents/driver.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";
import { git, SQL, write } from "./scope-fixture.js";
import { candidate, cleanupFixtures, fixture, scanner, verdict } from "./staged-fixture.js";

afterAll(() => {
  cleanupFixtures();
  removeTempDirs();
});

const usage = { turns: 1, input_tokens: 10, output_tokens: 5, cost_usd: null };
const answerTurn = (value: unknown): Turn => ({ finalText: JSON.stringify(value), calls: [], usage, sessionId: null, failure: null });
const failTurn = (failure: string, boundary = true): Turn => ({ finalText: "", calls: [], usage, sessionId: null, failure, ...(boundary ? { boundary: true as const } : {}) });

type Brief = { unit?: ReviewUnit; batch?: VerifyBatch; pass?: string };
// `first`: what a session's first turn does, by role; undefined answers well.
// A session that waits (`hold`) answers once released or killed.
// `edit` changes a verifier's good answer, by role; `extra` adds tool calls
// to a session's answer, by role. `late`: the breach a session's driver
// reports after its last answer, by role.
function harness(first: (role: string) => Turn | "hold" | undefined, opts: { traced?: boolean; files?: string[]; edit?: (role: string, answer: VerifyAnswer) => void; extra?: (role: string) => Turn["calls"]; late?: (role: string) => string | null } = {}) {
  const f = fixture(opts.files);
  const started: string[] = [];
  const killed: string[] = [];
  const releases: (() => void)[] = [];
  const good = (brief: Brief, role: string): Turn => {
    if (brief.unit) {
      const answer: FindAnswer = { version: "find-2", change_id: f.change.id, unit: brief.unit.id, examined: brief.unit.hunks.map((h) => h.id), analysis: (brief.unit.hunks.length ? [{ hunks: brief.unit.hunks.map((h) => h.id), changed: "The operation changed.", could_break: "Inputs can be unsafe.", outcome: "ruled_out" as const, why: "No defect here." }] : []), candidates: brief.pass === "all" || brief.pass === "local" ? [candidate(brief.unit.files[0]!)] : [] };
      return answerTurn(answer);
    }
    const answer: VerifyAnswer = { version: "verify-1", change_id: f.change.id, verdicts: brief.batch!.candidates.map((c) => verdict(c)) };
    opts.edit?.(role, answer);
    return { ...answerTurn(answer), calls: opts.extra?.(role) ?? [] };
  };
  const args: StagedArgs = {
    snapshotDir: f.dir, change: f.change, scan: f.scan, config: f.config, manifest: f.manifest, secrets: [], deadline: Date.now() + 60_000, now: Date.now, traced: opts.traced ?? false, say: () => {},
    findBrief: (unit, pass) => ({ text: JSON.stringify({ unit, pass }), diffFiles: new Set(unit.files), carried: unit.hunks }),
    verifyBrief: (batch) => ({ text: JSON.stringify({ batch }) }),
    openSession: (role) => {
      started.push(role);
      let turns = 0;
      let alive = true;
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      releases.push(release);
      return {
        async send(text: string): Promise<Turn> {
          const brief = JSON.parse(text.split("\nPrevious answer:")[0]!) as Brief;
          const how = turns++ === 0 ? first(role) : undefined;
          if (how === "hold") await released;
          if (!alive) return failTurn("the reviewer was stopped", false);
          if (how !== undefined && how !== "hold") return how;
          return good(brief, role);
        },
        kill() { alive = false; killed.push(role); release(); },
        async close() { release(); },
        breach: () => opts.late?.(role) ?? null,
      };
    },
  };
  return { f, args, started, killed };
}

const SEARCH = "the reviewer used a tool it was not given (search_web)";

it("T18. a finder's first attempt breaches: no retry, siblings killed, no verifier, the breach is missing work", async () => {
  const h = harness((role) => role === "finder:u1:all" ? failTurn(SEARCH) : role.startsWith("finder:") ? "hold" : undefined, { files: ["a.txt", "b.txt", "c.txt", "d.txt"] });
  const r = await runStagedReview(h.args);
  expect(h.started).not.toContain("finder:u1:all:retry1");
  expect(h.started.some((role) => role.startsWith("verifier:"))).toBe(false);
  // The three other finders were live when the breach came back.
  expect(h.killed).toEqual(expect.arrayContaining(["finder:u2:all", "finder:u3:all", "finder:u4:all"]));
  expect(r.missing[0]).toBe(SEARCH);
  expect(r.causes[0]).toEqual({ cause: "boundary_breach" });
  expect(r.report.verdict).toBe("incomplete");
  expect(r.submission.findings).toEqual([]);
});

it("T19. a verifier's first attempt breaches: no retry, live verifiers killed, no later verifier starts", async () => {
  // Four files with pool size 3: three verifiers live at once, fourth never starts.
  const h = harness((role) => role === "verifier:u1:1" ? failTurn("the reviewer read outside the snapshot (/etc/passwd, outside the review copy)") : role.startsWith("verifier:") ? "hold" : undefined, { files: ["a.txt", "b.txt", "c.txt", "d.txt"] });
  h.args.sessionConcurrency = 3;
  const r = await runStagedReview(h.args);
  expect(h.started).not.toContain("verifier:u1:1:retry1");
  const verifiers = h.started.filter((role) => role.startsWith("verifier:"));
  expect(verifiers).toContain("verifier:u1:1");
  expect(verifiers.length).toBeLessThanOrEqual(3);
  expect(h.killed.some((role) => role.startsWith("verifier:") || role.startsWith("finder:"))).toBe(true);
  expect(r.missing[0]).toBe("the reviewer read outside the snapshot (/etc/passwd, outside the review copy)");
  expect(r.report.verdict).toBe("incomplete");
});

it("T19. a review copy that changed under a finder is not retried either", async () => {
  const changed = "the snapshot changed while the reviewer read it (review copy)";
  const h = harness((role) => role === "finder:u1:all" ? failTurn(changed) : undefined, { files: ["a.txt"] });
  const r = await runStagedReview(h.args);
  expect(h.started).not.toContain("finder:u1:all:retry1");
  expect(r.missing[0]).toBe(changed);
  expect(r.causes[0]).toEqual({ cause: "boundary_breach" });
});

it("T22. a flagged breach turn on a traced reviewer, then a good retry: the review is still incomplete", async () => {
  const h = harness((role) => role === "finder:u1:all" ? failTurn("the reviewer read outside the snapshot: /Users/x/.ssh/id_ed25519", true) : undefined, { traced: true, files: ["a.txt"] });
  const r = await runStagedReview(h.args);
  expect(h.started).not.toContain("finder:u1:all:retry1");
  expect(r.missing[0]).toBe("the reviewer read outside the snapshot: /Users/x/.ssh/id_ed25519");
  expect(r.report.verdict).toBe("incomplete");
});

it("a failure that is not a breach is still retried once", async () => {
  const h = harness((role) => role === "finder:u1:all" ? failTurn("claude exited with code 1", false) : undefined, { files: ["a.txt"] });
  const r = await runStagedReview(h.args);
  expect(h.started).toContain("finder:u1:all:retry1");
  expect(r.missing).toEqual([]);
});

const OUTSIDE_READ = [{ tool: "Read", input: { file_path: "/etc/hosts" }, ok: true, read: { path: "/etc/hosts", start: 1, lines: 1 } }];

it("7. a traced finder that failed for another reason but read outside is not retried, and the read comes first", async () => {
  const h = harness((role) => role === "finder:u1:all" ? { ...failTurn("claude exited with code 1", false), calls: OUTSIDE_READ } : undefined, { traced: true, files: ["a.txt"] });
  const r = await runStagedReview(h.args);
  expect(h.started).not.toContain("finder:u1:all:retry1");
  expect(r.missing[0]).toBe("the reviewer read outside the snapshot");
  expect(r.causes[0]).toEqual({ cause: "boundary_breach" });
  expect(r.report.verdict).toBe("incomplete");
});

it("8. an assembly correction that reads outside stops the review, and the verdict counts the breach", async () => {
  const h = harness(() => undefined, {
    traced: true,
    files: ["a.txt"],
    // The first answer cites a missing file for the scanner candidate, so
    // assembly asks for a correction; the correction reads outside.
    edit: (role, answer) => {
      answer.verdicts.forEach((v) => { v.verdict = "refuted"; });
      if (!role.includes(":assembly")) answer.verdicts.find((v) => v.id === "c1")!.file_path = "missing.txt";
    },
    extra: (role) => (role.includes(":assembly") ? OUTSIDE_READ : []),
  });
  h.f.scan.candidates.push(scanner("a.txt"));
  const r = await runStagedReview(h.args);
  expect(h.started.some((role) => role.includes(":assembly"))).toBe(true);
  expect(r.missing[0]).toBe("the reviewer read outside the snapshot");
  expect(r.causes[0]).toEqual({ cause: "boundary_breach" });
  expect(r.report.verdict).toBe("incomplete");
});

it("9. a verifier that breaches after its last answer halts the review, and none of its verdicts counts", async () => {
  const late = "the reviewer used a tool it was not given (run_command)";
  const h = harness(() => undefined, { files: ["a.txt"], late: (role) => (role === "verifier:u1:1" ? late : null) });
  const r = await runStagedReview(h.args);
  expect(h.started).not.toContain("verifier:u1:1:retry1");
  expect(r.missing[0]).toBe(late);
  expect(r.causes[0]).toEqual({ cause: "boundary_breach" });
  expect(r.report.verdict).toBe("incomplete");
  expect(r.report.findings).toEqual([]);
  expect(r.submission.findings).toEqual([]);
  expect(r.verdicts.every((v) => v.verdict === null)).toBe(true);
});

it("10. a late breach on a verifier that holds a scanner candidate ends the review incomplete, never a throw", async () => {
  const late = "the reviewer's output was not read to its end";
  const h = harness(() => undefined, { files: ["a.txt"], late: (role) => (role === "verifier:u1:1" ? late : null) });
  h.f.scan.candidates.push(scanner("a.txt"));
  const r = await runStagedReview(h.args);
  expect(r.missing[0]).toBe(late);
  expect(r.causes[0]).toEqual({ cause: "boundary_breach" });
  expect(r.report.verdict).toBe("incomplete");
  expect(r.report.findings).toEqual([]);
  expect(r.report.not_reviewed.map((c) => c.id)).toEqual(["c1"]);
});

it("11. a finder dropped after a late breach adds no low-confidence entries (issue 549)", async () => {
  const late = "the reviewer used a tool it was not given (run_command)";
  const breachedRole = "finder:u1:all";
  const dropped = { ...candidate("a.txt", "Dropped after late breach"), evidence: [{ file_path: "a.txt", line_number: 1, quote: "invented quote" }] };
  const h = harness(() => undefined, { files: ["a.txt"], late: (role) => (role === breachedRole ? late : null) });
  const baseOpen = h.args.openSession;
  h.args = {
    ...h.args,
    openSession: (role) => {
      const s = baseOpen(role);
      if (role !== breachedRole) return s;
      let firstBrief: Brief | null = null;
      return {
        ...s,
        async send(text: string): Promise<Turn> {
          if (firstBrief === null) firstBrief = JSON.parse(text.split("\nPrevious answer:")[0]!) as Brief;
          if (!firstBrief.unit) return s.send(text);
          const answer: FindAnswer = {
            version: "find-2",
            change_id: h.f.change.id,
            unit: firstBrief.unit.id,
            examined: firstBrief.unit.hunks.map((hd) => hd.id),
            analysis: [{ hunks: firstBrief.unit.hunks.map((hd) => hd.id), changed: "The operation changed.", could_break: "Inputs can be unsafe.", outcome: "candidate", why: "Potential issue." }],
            candidates: [dropped],
          };
          return answerTurn(answer);
        },
      };
    },
  };
  const r = await runStagedReview(h.args);
  expect(r.missing[0]).toBe(late);
  expect(r.causes[0]).toEqual({ cause: "boundary_breach" });
  expect(r.report.verdict).toBe("incomplete");
  expect(r.report.low_confidence).toEqual([]);
  expect(r.sessions.find((s) => s.role === breachedRole)?.dropped).toBeUndefined();
});

it("12. a single-pass reviewer whose session breaches after close discards its findings and candidate counts (issue 548)", async () => {
  const dir = tempDir("oq-single-late-");
  git(dir, "init", "-q", "-b", "main");
  write(dir, "code.txt", "line 1\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "Base");
  const base = git(dir, "rev-parse", "HEAD");
  write(dir, "code.txt", "changed line 1\n");
  write(dir, "q.sql", SQL);
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "Edit");
  const head = git(dir, "rev-parse", "HEAD");
  const decision = await decideIncremental({ clonePath: dir, mergeBaseSha: base, headSha: head });
  if (!decision.ok) throw new Error(decision.reason);
  const work = tempDir("oq-single-late-work-");
  const server = serverScope({ clonePath: dir, workDir: work, exclude: [], decision });
  const late = "the reviewer's output was not read to its end";
  const driver: ReviewerDriver = {
    name: "antigravity",
    traced: false,
    async detect() {
      return { ok: true as const, version: "1.5.22", bin: "/fake/agy" };
    },
    start() {
      let breached = false;
      return {
        pid: 4242,
        async send(text: string): Promise<Turn> {
          const id = /`change_id`: `([0-9a-f]{12})`/.exec(text)?.[1] ?? "missing";
          return {
            finalText: JSON.stringify({
              version: 2,
              change_id: id,
              summary: "Found three issues.",
              findings: [
                {
                  severity: "major",
                  category: "bug",
                  confidence: 0.9,
                  file_path: "code.txt",
                  line_number: 1,
                  title: "Issue before late breach",
                  problem: "The line breaks under edge inputs.",
                  consequence: "Callers fail.",
                  fix: "Handle the edge case.",
                },
              ],
              dropped: [{ candidate: "c1", file_path: "q.sql", line_number: 1, reason: "The function takes no inputs and reads no state." }],
            }),
            calls: [],
            usage,
            sessionId: null,
            failure: null,
          };
        },
        async close() { breached = true; },
        breach() { return breached ? late : null; },
      };
    },
  };
  const result = await runReviewCore(
    { repoRoot: dir, config: makeConfig({ stages: false }), scope: {}, target: head, only: ["sqllint"], noGraph: true, reviewer: "antigravity", web: false, timeoutMs: 30_000, runtimeVersion: "0.0.0-test" },
    {
      drivers: [driver],
      snapshots: server.snapshots,
      scoped: server.scoped,
      resolveTool: async () => { throw new Error("no matching scanner"); },
      resolveTarget: async () => ({ headSha: head, baseRef: "main", baseSource: "the host", baseSha: base, mergeBase: base, notes: [], release: async () => {} }),
      instructions: () => ({ text: "", hash: null }),
      onEvent: () => {},
      now: Date.now,
    },
  );
  expect(result.ended).toBe("reviewed");
  if (result.ended !== "reviewed") return;
  expect(result.report.verdict).toBe("incomplete");
  expect(result.report.summary).toBeNull();
  expect(result.report.findings).toEqual([]);
  expect(result.report.dropped).toEqual([]);
  expect(result.report.not_reviewed.map((c) => c.id)).toEqual(["c1"]);
  expect(result.completion.status).toBe("incomplete");
  expect(result.completion.boundary).toBe(true);
  expect(result.completion.missing).toContain(late);
  expect(result.completion.missing).toContain("1 scanner candidate has no disposition");
  expect(result.completion.candidates).toEqual({ total: 1, disposed: 0 });
  expect(result.submission).toBeNull();
});

async function runSinglePassBreach(driver: ReviewerDriver, reviewer: string, wide = false) {
  const dir = tempDir("oq-single-breach-");
  git(dir, "init", "-q", "-b", "main");
  const lines = wide ? Array.from({ length: 3500 }, (_, i) => `old ${i + 1} ${"x".repeat(70)}`).join("\n") + "\n" : "line 1\n";
  write(dir, "code.txt", lines);
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "Base");
  const base = git(dir, "rev-parse", "HEAD");
  const changed = wide ? Array.from({ length: 3500 }, (_, i) => `new ${i + 1} ${"x".repeat(70)}`).join("\n") + "\n" : "changed line 1\n";
  write(dir, "code.txt", changed);
  write(dir, "q.sql", SQL);
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "Edit");
  const head = git(dir, "rev-parse", "HEAD");
  const decision = await decideIncremental({ clonePath: dir, mergeBaseSha: base, headSha: head });
  if (!decision.ok) throw new Error(decision.reason);
  const work = tempDir("oq-single-breach-work-");
  const server = serverScope({ clonePath: dir, workDir: work, exclude: [], decision });
  return runReviewCore(
    { repoRoot: dir, config: makeConfig({ stages: false }), scope: {}, target: head, only: ["sqllint"], noGraph: true, reviewer, web: false, timeoutMs: 30_000, runtimeVersion: "0.0.0-test" },
    {
      drivers: [driver],
      snapshots: server.snapshots,
      scoped: server.scoped,
      resolveTool: async () => { throw new Error("no matching scanner"); },
      resolveTarget: async () => ({ headSha: head, baseRef: "main", baseSource: "the host", baseSha: base, mergeBase: base, notes: [], release: async () => {} }),
      instructions: () => ({ text: "", hash: null }),
      onEvent: () => {},
      now: Date.now,
    },
  );
}

function cleanSinglePassAnswer(text: string): string {
  const id = /`change_id`: `([0-9a-f]{12})`/.exec(text)?.[1] ?? "missing";
  return JSON.stringify({
    version: 2,
    change_id: id,
    summary: "Found one issue.",
    findings: [
      {
        severity: "major",
        category: "bug",
        confidence: 0.9,
        file_path: "code.txt",
        line_number: 1,
        title: "Issue before boundary check",
        problem: "The line breaks under edge inputs.",
        consequence: "Callers fail.",
        fix: "Handle the edge case.",
      },
    ],
    dropped: [{ candidate: "c1", file_path: "q.sql", line_number: 1, reason: "The function takes no inputs and reads no state." }],
  });
}

it("13. a single-pass reviewer that modifies the snapshot discards its findings and candidate counts", async () => {
  const driver: ReviewerDriver = {
    name: "claude",
    traced: true,
    async detect() {
      return { ok: true as const, version: "2.1.76", bin: "/fake/claude" };
    },
    start({ snapshotDir }) {
      return {
        pid: 4243,
        async send(text: string): Promise<Turn> {
          writeFileSync(join(snapshotDir, "tampered.txt"), "modified\n");
          return { finalText: cleanSinglePassAnswer(text), calls: [], usage, sessionId: null, failure: null };
        },
        async close() {},
      };
    },
  };
  const result = await runSinglePassBreach(driver, "claude");
  expect(result.ended).toBe("reviewed");
  if (result.ended !== "reviewed") return;
  expect(result.completion.boundary).toBe(true);
  expect(result.report.verdict).toBe("incomplete");
  expect(result.report.summary).toBeNull();
  expect(result.report.findings).toEqual([]);
  expect(result.report.dropped).toEqual([]);
  expect(result.report.not_reviewed.map((c) => c.id)).toEqual(["c1"]);
  expect(result.completion.status).toBe("incomplete");
  expect(result.completion.missing).toContain("1 scanner candidate has no disposition");
  expect(result.completion.candidates).toEqual({ total: 1, disposed: 0 });
  expect(result.submission).toBeNull();
});

it("14. a single-pass traced reviewer that reads outside the snapshot in round 2 discards round 1 findings and candidate counts", async () => {
  let round = 0;
  const driver: ReviewerDriver = {
    name: "claude",
    traced: true,
    async detect() {
      return { ok: true as const, version: "2.1.76", bin: "/fake/claude" };
    },
    start() {
      return {
        pid: 4244,
        async send(text: string): Promise<Turn> {
          round++;
          if (round === 1) return { finalText: cleanSinglePassAnswer(text), calls: [], usage, sessionId: null, failure: null };
          return {
            finalText: "",
            calls: [{ tool: "Read", input: { file_path: "/etc/passwd" }, ok: true }],
            usage,
            sessionId: null,
            failure: null,
          };
        },
        async close() {},
      };
    },
  };
  const result = await runSinglePassBreach(driver, "claude", true);
  expect(round).toBe(2);
  expect(result.ended).toBe("reviewed");
  if (result.ended !== "reviewed") return;
  expect(result.completion.boundary).toBe(true);
  expect(result.report.verdict).toBe("incomplete");
  expect(result.report.summary).toBeNull();
  expect(result.report.findings).toEqual([]);
  expect(result.report.dropped).toEqual([]);
  expect(result.report.not_reviewed.map((c) => c.id)).toEqual(["c1"]);
  expect(result.completion.status).toBe("incomplete");
  expect(result.completion.missing).toContain("1 scanner candidate has no disposition");
  expect(result.completion.candidates).toEqual({ total: 1, disposed: 0 });
  expect(result.submission).toBeNull();
});

it("15. an agent reviewer whose error text quotes breach words without a breach keeps its single-pass findings", async () => {
  let round = 0;
  const poison = reviewerError("upstream error: read outside the snapshot or used a tool it was not given (search_web)");
  const driver: ReviewerDriver = {
    name: "claude",
    traced: true,
    async detect() {
      return { ok: true as const, version: "2.1.76", bin: "/fake/claude" };
    },
    start() {
      return {
        pid: 4245,
        async send(text: string): Promise<Turn> {
          round++;
          if (round === 1) return { finalText: cleanSinglePassAnswer(text), calls: [], usage, sessionId: null, failure: null };
          return { finalText: "", calls: [], usage, sessionId: null, failure: poison };
        },
        async close() {},
      };
    },
  };
  const result = await runSinglePassBreach(driver, "claude", true);
  expect(round).toBe(2);
  expect(result.ended).toBe("reviewed");
  if (result.ended !== "reviewed") return;
  expect(result.completion.boundary).toBeUndefined();
  expect(result.completion.status).toBe("incomplete");
  expect(result.completion.missing).toContain(poison);
  expect(result.report.findings.map((f) => f.title)).toEqual(["Issue before boundary check"]);
  expect(result.report.summary).toBe("Found one issue.");
});

it("16. a staged agent reviewer whose error text quotes breach words without a breach retries and keeps its findings", async () => {
  const poison = reviewerError("upstream error: read outside the snapshot or used a tool it was not given (search_web)");
  const h = harness((role) => role === "finder:u1:all" ? failTurn(poison, false) : undefined, { traced: true, files: ["a.txt"] });
  const r = await runStagedReview(h.args);
  expect(h.started).toContain("finder:u1:all:retry1");
  expect(r.causes).toEqual([]);
  expect(r.missing).toEqual([]);
  expect(r.report.verdict).not.toBe("incomplete");
  expect(r.report.findings.length).toBeGreaterThan(0);
});

it("17. a single-pass flagged breach with innocent text discards findings while keeping candidate total and submission errors", async () => {
  let round = 0;
  const driver: ReviewerDriver = {
    name: "antigravity",
    traced: false,
    async detect() {
      return { ok: true as const, version: "1.5.22", bin: "/fake/agy" };
    },
    start() {
      return {
        pid: 4246,
        async send(text: string): Promise<Turn> {
          round++;
          if (round === 1) return { finalText: cleanSinglePassAnswer(text), calls: [], usage, sessionId: null, failure: null };
          return { finalText: "", calls: [], usage, sessionId: null, failure: "stopped cleanly", boundary: true };
        },
        async close() {},
      };
    },
  };
  const result = await runSinglePassBreach(driver, "antigravity", true);
  expect(round).toBe(2);
  expect(result.ended).toBe("reviewed");
  if (result.ended !== "reviewed") return;
  expect(result.completion.boundary).toBe(true);
  expect(result.report.verdict).toBe("incomplete");
  expect(result.report.summary).toBeNull();
  expect(result.report.findings).toEqual([]);
  expect(result.report.dropped).toEqual([]);
  expect(result.report.not_reviewed.map((c) => c.id)).toEqual(["c1"]);
  expect(result.completion.candidates).toEqual({ total: 1, disposed: 0 });
  expect(result.completion.missing).toContain("stopped cleanly");
  expect(result.completion.missing).toContain("1 scanner candidate has no disposition");
  expect(result.submission).toBeNull();
});

it("18. a staged flagged breach with innocent text discards its answer and records boundary_breach", async () => {
  const innocent = "stopped cleanly";
  const h = harness((role) => role === "finder:u1:all" ? failTurn(innocent, true) : undefined, { files: ["a.txt"] });
  const r = await runStagedReview(h.args);
  expect(h.started).not.toContain("finder:u1:all:retry1");
  expect(r.missing[0]).toBe(innocent);
  expect(r.causes[0]).toEqual({ cause: "boundary_breach" });
  expect(r.report.verdict).toBe("incomplete");
  expect(r.report.findings).toEqual([]);

  // Assembly correction late breach with innocent text also reverts owner.answer.
  const h2 = harness(() => undefined, {
    files: ["a.txt"],
    edit: (role, answer) => {
      if (!role.includes(":assembly")) {
        const v = answer.verdicts.find((x) => x.id === "c1")!;
        v.verdict = "refuted";
        v.file_path = "missing.txt";
      } else {
        const v = answer.verdicts.find((x) => x.id === "c1")!;
        v.verdict = "confirmed";
        v.file_path = "a.txt";
      }
    },
    late: (role) => (role.includes(":assembly") ? innocent : null),
  });
  h2.f.scan.candidates.push(scanner("a.txt"));
  const r2 = await runStagedReview(h2.args);
  expect(h2.started.some((role) => role.includes(":assembly"))).toBe(true);
  expect(r2.missing[0]).toBe(innocent);
  expect(r2.causes[0]).toEqual({ cause: "boundary_breach" });
  expect(r2.report.verdict).toBe("incomplete");
  // The assembly correction's "confirmed" verdict was reverted to the prior answer.
  expect(r2.verdicts.find((v) => v.id === "c1")?.verdict).not.toBe("confirmed");
});
