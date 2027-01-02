// Reviewers side by side in the review core: two or three seats review one
// snapshot at the same time, each on its own, and their reports join. The
// login tools are scripted drivers and the keyed model a scripted model
// provider, the two stand-ins the repo's rules allow; git, the snapshot,
// the brief and the checks are real.
//
// Ways it could fail, written before the code:
//  1. The seats run one after another, so the wait doubles.
//  2. One seat's "cannot serve" stops the other seat's live session, or its
//     failure loses the other seat's findings.
//  2c. An exception from the host event handler stops only one seat or drops
//     the handler's error message.
//  3. A boundary check runs while another seat reads the snapshot (Codex's
//     probe writes files into it), or a stand-in's check runs after the
//     seats started.
//  4. A seat that left its boundary hides behind the other seat's clean
//     result, and the review reads complete.
//  5. One seat blocks and the other passes, and the review passes.
//  6. A keyed seat sends the change without the line that names where it
//     goes, or its findings are not named after it.
//  7. The phase timings are wrong with two seats: a phase counted twice, or
//     the reviewer phase missing.
//  8. A seat's events carry no seat, so the host mixes two seats' records.
//  4b2. A change to the snapshot after one seat finished blames only the seat
//     that saw it: the seat that finished first keeps its findings, though
//     nobody can say what it read.
//  4b4. A change to one seat's own review copy (Antigravity's) fails every
//      seat and drops every seat's findings, though the shared snapshot
//      never changed (judge item 7, bug B).
//  4b5. A seat whose driver saw a breach only after the last answer (agy's
//      late tool call) is merged as complete (judge item 7, bug A).
//  4b6. In stages, a seat whose verifier breached after its last answer,
//      on a batch holding a scanner candidate, throws in assembly: the
//      seat reads as failed, and the other seat's answer becomes a
//      complete review (issue 542).
//  4c. The text of a seat that left its boundary reaches the report: its
//     summary as the review's, or as its own seat's.
//  10. In stages, the seats' finders and verifiers mix, or a seat's findings
//     lose its name.
//  11. In stages, a seat whose every session crashed, or that timed out
//     before any answer, counts as one that answered: its findings are
//     "kept" and it joins the merge.
//  12. A stand-in of the same tool and model as another seat takes that
//     seat's name, so found-by, the tallies and the usage mix the two.
//  13. A keyed seat that could not start is recorded as a login tool.
//  14. After a stand-in takes a seat, its lines still carry the name of the
//     reviewer it replaced.
//  15. In stages, each seat cuts the change into parts again and says so.
//  9. A run with no side by side set changes: it makes a seat-tagged event or
//     a side by side result.
//  16. In stages, a seat whose first finder attempt breached (its driver
//      killed it with a breach line) and whose retry answered well is
//      merged, and the review reads complete (T21).
//  17. A list whose entry breached in one session while another session of
//      it hit a limit moves on to the next entry, which erases the breach
//      (T20).
//  18. The mode a side by side review ran in (--stages) is missing from its
//      merged report, so the push receipt never says it and a review in
//      another mode than review.stages counts for a push.
//  25. The findings a seat hides below the threshold are lost on the way to
//      the merge, in one step, by key or in stages (issue 536).
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, onTestFinished } from "vitest";
import type { ReviewerEntry } from "@openqodex/core";
import { makeConfig } from "../../core/src/test-fixtures.js";
import { runReviewCore } from "../src/review-change.js";
import type { ReviewCoreResult, ReviewDeps, ReviewEvent, ReviewModeInput } from "../src/review-change.js";
import { createSessionPool } from "../src/session-pool.js";
import { serverScope } from "../src/scoped.js";
import { decideIncremental } from "../src/incremental.js";
import { reviewerError } from "../src/agents/driver.js";
import type { ReviewerDriver, ReviewerSession, Turn } from "../src/agents/driver.js";
import type { ModelReviewer } from "../src/reviewer.js";
import { ProviderError } from "../src/providers/openai-chat.js";
import { fixtureModel } from "./fixture-model.js";
import { SQL } from "./scope-fixture.js";
import { reviewAnswer } from "../../../tests/chat-stub.mjs";
import { tempDir, removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const LIMIT = reviewerError("You've hit your usage limit. Upgrade to Pro or try again later.");

type Found = { line: number; title: string; severity?: string; category?: string; file_path?: string; source?: string; candidate?: string };
const v2 = (f: Found) => ({ severity: f.severity ?? "minor", category: f.category ?? "bug", confidence: 0.9, file_path: "code.txt", line_number: f.line, title: f.title, problem: `${f.title}.`, consequence: "It breaks.", fix: "Fix it.", ...(f.candidate ? { file_path: f.file_path, source: f.source, candidate: f.candidate } : {}) });

// A shared log of what happened, in order, across every seat.
type Log = string[];

// A login tool. `findings`: what it answers. `limit`: its first turn fails
// with a usage limit. `hold`: its turn waits for what this returns first.
// `write`: its turn writes a file into the snapshot. `cannot`: it cannot start.
type Tool = ReviewerDriver & { starts: number };
// `breach`: its trace shows a shell call, a tool it was not given.
// `staged`: it answers the staged briefs, raising and confirming these
// lines of code.txt. `crash`: every turn ends with the process exiting.
// `hang`: no turn ever answers. `script`: called with the driver's send
// count (from 0) before anything else; a turn it gives is the answer.
function tool(name: string, log: Log, how: { findings?: Found[]; limit?: boolean; hold?: () => Promise<void>; write?: boolean; cannot?: boolean; probe?: boolean; probeThrows?: boolean; detectThrows?: boolean; breach?: boolean; staged?: Found[]; crash?: boolean; hang?: boolean; script?: (n: number) => Turn | null | Promise<Turn | null> } = {}): Tool {
  let sends = 0;
  const driver: Tool = {
    name,
    traced: how.breach === true,
    starts: 0,
    async detect() {
      if (how.detectThrows) throw new Error(`${name} --version could not run`);
      return how.cannot ? { ok: false as const, missing: `${name} is not logged in`, fix: `run ${name} login` } : { ok: true as const, version: "9.9.9", bin: `/fake/${name}` };
    },
    ...(how.probe ? { async check() { log.push(`check ${name}`); return null; } } : {}),
    ...(how.probeThrows ? { async check(): Promise<string | null> { throw new Error("EPERM: operation not permitted, unlink 'probe.txt'"); } } : {}),
    start(opts): ReviewerSession {
      driver.starts++;
      log.push(`start ${name}`);
      let alive = true;
      return {
        pid: null,
        async send(text: string): Promise<Turn> {
          const usage = { turns: 1, input_tokens: 10, output_tokens: 5, cost_usd: 0.01 };
          const scripted = how.script ? await how.script(sends++) : null;
          if (scripted !== null) return scripted;
          if (how.hold) await how.hold();
          if (!alive) return { finalText: "", calls: [], usage, sessionId: null, failure: "the reviewer was stopped" };
          if (how.limit) return { finalText: "", calls: [], usage, sessionId: null, failure: LIMIT };
          if (how.crash) return { finalText: "", calls: [], usage, sessionId: null, failure: `${name} exited with code 1` };
          if (how.hang) return await new Promise<Turn>(() => {});
          if (how.staged) {
            const read = (file: string, line: number) => readFileSync(join(opts.snapshotDir, file), "utf8").split("\n")[line - 1] ?? "";
            log.push(`answer ${name}`);
            return { finalText: reviewAnswer(text, how.staged.map((f) => ({ file: "code.txt", line: f.line, title: f.title, severity: f.severity })), read), calls: [], usage, sessionId: null, failure: null };
          }
          if (how.write) writeFileSync(join(opts.snapshotDir, "planted.txt"), "x\n");
          const id = /`change_id`: `([0-9a-f]{12})`/.exec(text)?.[1] ?? "missing";
          log.push(`answer ${name}`);
          const calls = how.breach ? [{ tool: "Bash", input: { command: "ls" }, ok: true, read: null }] : [];
          return { finalText: JSON.stringify({ version: 2, change_id: id, summary: `Reviewed by ${name}.`, findings: (how.findings ?? []).map(v2), dropped: [] }), calls, usage, sessionId: null, failure: null };
        },
        kill() { alive = false; log.push(`kill ${name}`); },
        async close() { log.push(`close ${name}`); },
      };
    },
  };
  return driver;
}

async function review(opts: { sql?: boolean; wide?: boolean; seats: ReviewerEntry[]; standIns?: ReviewerEntry[]; drivers: ReviewerDriver[]; keyed?: Record<string, ModelReviewer>; blockOn?: "major"; threshold?: "minor"; log?: Log; stages?: boolean; timeoutMs?: number; sessionConcurrency?: number; fallback?: boolean; noKey?: string[]; host?: string; mode?: ReviewModeInput; onEvent?: (event: ReviewEvent) => void; intent?: ReviewDeps["intent"] }) {
  const dir = tempDir("oq-sbs-repo-");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const count = opts.wide ? 3500 : 30;
  const pad = opts.wide ? ` ${"x".repeat(70)}` : "";
  writeFileSync(join(dir, "code.txt"), Array.from({ length: count }, (_, i) => `old ${i + 1}${pad}`).join("\n") + "\n");
  git("add", ".");
  git("commit", "-qm", "Base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "code.txt"), Array.from({ length: count }, (_, i) => `new ${i + 1}${pad}`).join("\n") + "\n");
  // `sql`: the change also adds a SQL function the in-process sqllint flags,
  // so the scan has a candidate a verifier must decide.
  if (opts.sql) writeFileSync(join(dir, "q.sql"), SQL);
  git("add", ".");
  git("commit", "-qm", "Edit");
  const head = git("rev-parse", "HEAD");
  const decision = await decideIncremental({ clonePath: dir, mergeBaseSha: base, headSha: head });
  if (!decision.ok) throw new Error(decision.reason);
  const work = tempDir("oq-sbs-work-");
  const server = serverScope({ clonePath: dir, workDir: work, exclude: [], decision });
  const events: ReviewEvent[] = [];
  const log = opts.log ?? [];
  const models: ReviewDeps["models"] = (entry) => {
    const k = opts.keyed?.[entry.provider];
    if (k === undefined) return { ok: false, reason: `${entry.provider} is not set up on this machine` };
    const reviewer: ModelReviewer = { ...k, complete: (request) => { log.push(`request ${entry.provider}`); return k.complete.call(k, request); } };
    const host = opts.host ?? `${entry.provider}.example`;
    return { ok: true, reviewer, host, baseUrl: `https://${host}/v1`, keyEnv: opts.noKey?.includes(entry.provider) ? null : `${entry.provider.toUpperCase()}_KEY`, fallback: opts.fallback ?? false };
  };
  const result: ReviewCoreResult = await runReviewCore(
    { repoRoot: dir, config: makeConfig({ stages: opts.stages ?? false, ...(opts.blockOn ? { blockOnSeverity: opts.blockOn } : {}), ...(opts.threshold ? { severityThreshold: opts.threshold } : {}) }), scope: {}, target: head, only: [opts.sql ? "sqllint" : "osv-scanner"], noGraph: true, reviewer: opts.standIns ?? "auto", sideBySide: opts.seats, web: false, timeoutMs: opts.timeoutMs ?? 30_000, ...(opts.sessionConcurrency !== undefined ? { sessionConcurrency: opts.sessionConcurrency } : {}), runtimeVersion: "0.0.0-test", ...(opts.mode ? { mode: opts.mode } : {}) },
    {
      drivers: opts.drivers,
      snapshots: server.snapshots,
      scoped: server.scoped,
      resolveTool: async () => { throw new Error("no matching scanner"); },
      resolveTarget: async () => ({ headSha: head, baseRef: "main", baseSource: "the host", baseSha: base, mergeBase: base, notes: [], release: async () => {} }),
      instructions: () => ({ text: "", hash: null }),
      ...(opts.intent ? { intent: opts.intent } : {}),
      onEvent: (e) => {
        events.push(e);
        if (e.type === "warning") log.push(`warning ${e.line}`);
        opts.onEvent?.(e);
      },
      now: Date.now,
      models,
      retry: { delaysMs: [5, 5, 5], perSeat: 16, maxRetryAfterMs: 60_000, staggerMs: 0, jitter: () => 0 },
    },
  );
  return { result, events, log };
}

// Both seats must reach their turn before either answers: a run that starts
// them one after the other never opens the gate, and the test times out.
function gate(n: number): { arrive: () => Promise<void> } {
  let count = 0;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { arrive: () => { count++; if (count === n) open(); return opened; } };
}

const sideBySide = (r: ReviewCoreResult) => {
  if (r.ended !== "side-by-side") throw new Error(`expected a side by side result, got ${r.ended}`);
  return r;
};

describe("reviewers side by side in the review core", () => {
  it("1, 8. two seats start before either ends; one shared finding names both, a lone one names its seat", async () => {
    const log: Log = [];
    const g = gate(2);
    const claude = tool("claude", log, { hold: g.arrive, findings: [{ line: 3, title: "Shared" }, { line: 20, title: "Only claude" }] });
    const codex = tool("codex", log, { hold: g.arrive, findings: [{ line: 3, title: "Shared" }] });
    const { result, events } = await review({ seats: [{ tool: "claude", model: "opus" }, { tool: "codex" }], drivers: [claude, codex], log });
    const r = sideBySide(result);
    expect(log.indexOf("start codex")).toBeLessThan(log.indexOf("answer claude"));
    expect(log.indexOf("start claude")).toBeLessThan(log.indexOf("answer codex"));
    const byTitle = Object.fromEntries(r.report.findings.map((f) => [f.title, f.found_by]));
    expect(byTitle).toEqual({ Shared: ["claude:opus", "codex"], "Only claude": ["claude:opus"] });
    expect(r.report.seats?.map((s) => [s.name, s.status, s.lead, s.findings, s.alone])).toEqual([["claude:opus", "complete", true, 2, 1], ["codex", "complete", false, 1, 0]]);
    expect(r.report.verdict).toBe("passed");
    expect(r.report.completion?.status).toBe("complete");
    const started = events.filter((e) => e.type === "started");
    expect(started.map((e) => e.seat).sort()).toEqual([1, 2]);
    expect(r.seats.map((s) => s.name)).toEqual(["claude:opus", "codex"]);
  });

  it("2. seat 1 cannot serve while seat 2 is mid-turn: seat 2 is not stopped and its findings make the review complete", async () => {
    const log: Log = [];
    let release!: () => void;
    const later = new Promise<void>((resolve) => (release = resolve));
    const claude = tool("claude", log, { limit: true });
    const codex = tool("codex", log, { hold: () => later, findings: [{ line: 5, title: "Codex found" }] });
    const run = review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [claude, codex], log });
    // Seat 1 fails at once; seat 2 answers only after that.
    const wait = setInterval(() => { if (log.includes("close claude")) { clearInterval(wait); release(); } }, 5);
    // A failure before claude closes still stops the polling and lets codex answer.
    onTestFinished(() => { clearInterval(wait); release(); });
    const { result } = await run;
    const r = sideBySide(result);
    expect(log).not.toContain("kill codex");
    expect(r.report.findings.map((f) => [f.title, f.found_by])).toEqual([["Codex found", ["codex"]]]);
    expect(r.report.completion?.status).toBe("complete");
    const seats = r.report.seats!;
    expect(seats.map((s) => [s.name, s.status, s.lead])).toEqual([["claude", "failed", false], ["codex", "complete", true]]);
    expect(seats[0]!.reason).toMatch(/usage or plan limit/);
  });

  it("3. a stand-in takes a seat whose tool cannot start, and every boundary check ran before any seat started", async () => {
    const log: Log = [];
    const claude = tool("claude", log, { cannot: true });
    const codex = tool("codex", log, { probe: true, findings: [] });
    const cursor = tool("cursor", log, { probe: true, findings: [] });
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], standIns: [{ tool: "cursor" }], drivers: [claude, codex, cursor], log });
    const r = sideBySide(result);
    const lastCheck = Math.max(log.lastIndexOf("check codex"), log.lastIndexOf("check cursor"));
    const firstStart = Math.min(...["start codex", "start cursor"].map((s) => log.indexOf(s)));
    expect(lastCheck).toBeGreaterThanOrEqual(0);
    expect(lastCheck).toBeLessThan(firstStart);
    expect(r.report.seats!.map((s) => [s.name, s.status])).toEqual([["cursor", "complete"], ["codex", "complete"]]);
    expect(r.report.seats![0]!.passed?.map((p) => [p.tool, p.outcome])).toEqual([["claude", "skipped"]]);
  });

  it("4. a seat that used a tool it was not given makes the review incomplete; the other seat's findings stay as findings so far", async () => {
    const log: Log = [];
    const claude = tool("claude", log, { findings: [{ line: 4, title: "Clean find" }] });
    const codex = tool("codex", log, { breach: true, findings: [{ line: 9, title: "Breach find" }] });
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [claude, codex], log });
    const r = sideBySide(result);
    expect(r.report.verdict).toBe("incomplete");
    expect(r.report.completion?.status).toBe("incomplete");
    expect(r.report.completion?.missing.join("; ")).toMatch(/used a tool it was not given: Bash/);
    expect(r.report.findings.map((f) => f.title)).toEqual(["Clean find"]);
    expect(r.report.seats!.find((s) => s.name === "codex")).toMatchObject({ status: "boundary", merged: false, lead: true });
    expect(r.report.seats!.find((s) => s.name === "claude")).toMatchObject({ status: "complete", merged: true, lead: false });
  });

  it("4b2. the snapshot changes after the first seat finished: every seat that ran is out, each with the reason, and no finding is used", async () => {
    const log: Log = [];
    // Codex writes only once claude's seat has closed and hashed the snapshot.
    const afterClaude = () => new Promise<void>((resolve) => { const t = setInterval(() => { if (log.includes("close claude")) { clearInterval(t); resolve(); } }, 5); onTestFinished(() => { clearInterval(t); resolve(); }); });
    const claude = tool("claude", log, { findings: [{ line: 4, title: "Clean find" }] });
    const codex = tool("codex", log, { hold: afterClaude, write: true, findings: [{ line: 9, title: "Breach find" }] });
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [claude, codex], log });
    const r = sideBySide(result);
    expect(r.report.verdict).toBe("incomplete");
    expect(r.report.findings).toEqual([]);
    expect(r.report.completion?.missing.filter((m) => m === "the snapshot changed while the reviewer read it")).toHaveLength(1);
    expect(r.report.seats!.map((s) => [s.name, s.status, s.reason, s.merged])).toEqual([
      ["claude", "boundary", "the snapshot changed while the reviewer read it", false],
      ["codex", "boundary", "the snapshot changed while the reviewer read it", false],
    ]);
    // Its record says so too, never "complete" beside a lost seat (review finding 39).
    expect(r.report.seats!.find((s) => s.name === "claude")!.completion?.status).toBe("incomplete");
  });

  it("4b3. a snapshot change one seat recorded and that was put back before the end still fails every seat (review findings 12, 39)", async () => {
    const log: Log = [];
    // Claude puts the snapshot back only once codex's seat has closed with
    // the change on its record, then answers.
    let snapshotDir = "";
    const restore = () => new Promise<void>((resolve) => { const t = setInterval(() => { if (log.includes("close codex")) { clearInterval(t); rmSync(join(snapshotDir, "planted.txt"), { force: true }); resolve(); } }, 5); onTestFinished(() => { clearInterval(t); resolve(); }); });
    const claude = tool("claude", log, { hold: restore, findings: [{ line: 4, title: "Clean find" }] });
    const startClaude = claude.start.bind(claude);
    claude.start = (opts) => { snapshotDir = opts.snapshotDir; return startClaude(opts); };
    const codex = tool("codex", log, { write: true, findings: [{ line: 9, title: "Breach find" }] });
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [claude, codex], log });
    const r = sideBySide(result);
    expect(r.report.verdict).toBe("incomplete");
    expect(r.report.findings).toEqual([]);
    const seats = r.report.seats!;
    expect(seats.map((s) => [s.name, s.status])).toEqual([["claude", "boundary"], ["codex", "boundary"]]);
    const claudeSeat = seats.find((s) => s.name === "claude")!;
    expect(claudeSeat.lead).toBe(false);
    expect(claudeSeat.completion?.status).toBe("incomplete");
    expect(claudeSeat.completion?.missing).toContain("the snapshot changed while the reviewer read it");
  });

  it("4b4. one seat's own review copy changed: that seat alone is out, the other's findings stand, and the review is incomplete", async () => {
    const log: Log = [];
    const claude = tool("claude", log, { findings: [{ line: 4, title: "Clean find" }] });
    const codex = tool("codex", log, { findings: [{ line: 9, title: "Copy find" }] });
    codex.copyUnchanged = () => false;
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [claude, codex], log });
    const r = sideBySide(result);
    expect(r.report.verdict).toBe("incomplete");
    expect(r.report.completion?.missing).toContain("the snapshot changed while the reviewer read it");
    expect(r.report.findings.map((f) => f.title)).toEqual(["Clean find"]);
    expect(r.report.seats!.map((s) => [s.name, s.status, s.merged])).toEqual([["claude", "complete", true], ["codex", "boundary", false]]);
  });

  it("4b5. a seat whose driver saw a breach after its last answer is out; the other's findings stand, and the review is incomplete", async () => {
    const log: Log = [];
    const claude = tool("claude", log, { findings: [{ line: 4, title: "Clean find" }] });
    const codex = tool("codex", log, { findings: [{ line: 9, title: "Late find" }] });
    const startCodex = codex.start.bind(codex);
    codex.start = (opts) => ({ ...startCodex(opts), breach: () => "the reviewer used a tool it was not given (run_command)" });
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [claude, codex], log });
    const r = sideBySide(result);
    expect(r.report.verdict).toBe("incomplete");
    expect(r.report.completion?.missing).toContain("the reviewer used a tool it was not given (run_command)");
    expect(r.report.findings.map((f) => f.title)).toEqual(["Clean find"]);
    expect(r.report.seats!.map((s) => [s.name, s.status, s.merged])).toEqual([["claude", "complete", true], ["codex", "boundary", false]]);
  });

  it("4b6. in stages, a seat whose verifier breached after its last answer on a scanner candidate is a boundary failure, and the review is incomplete", async () => {
    const log: Log = [];
    const late = "the reviewer's output was not read to its end";
    const claude = tool("claude", log, { staged: [] });
    const codex = tool("codex", log, { staged: [] });
    const startCodex = codex.start.bind(codex);
    // Only a verifier's driver sees the breach, once its answer is in.
    codex.start = (opts) => {
      const session = startCodex(opts);
      let verifier = false;
      const send = session.send.bind(session);
      return { ...session, send: (text: string) => { if (text.startsWith("# OpenQodex review brief: verify")) verifier = true; return send(text); }, breach: () => (verifier ? late : null) };
    };
    const { result, events } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [claude, codex], log, stages: true, sql: true });
    const scan = events.find((e): e is Extract<ReviewEvent, { type: "scan" }> => e.type === "scan")!.scan;
    expect(scan.candidates.map((c) => c.filePath)).toEqual(["q.sql"]);
    const r = sideBySide(result);
    expect(r.report.verdict).toBe("incomplete");
    expect(r.report.completion?.status).toBe("incomplete");
    expect(r.report.completion?.missing).toContain(late);
    expect(r.report.seats!.map((s) => [s.name, s.status, s.merged])).toEqual([["claude", "complete", true], ["codex", "boundary", false]]);
  });

  it("2b. a seat that throws fails alone: the other seat's findings stand (review finding 11)", async () => {
    const log: Log = [];
    const claude = tool("claude", log, { findings: [{ line: 4, title: "Claude found" }] });
    const codex = tool("codex", log, {});
    codex.start = () => { throw new Error("the brief could not be written"); };
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [claude, codex], log });
    const r = sideBySide(result);
    expect(r.report.findings.map((f) => [f.title, f.found_by])).toEqual([["Claude found", ["claude"]]]);
    expect(r.report.seats!.map((s) => [s.name, s.status])).toEqual([["claude", "complete"], ["codex", "failed"]]);
    expect(r.report.seats![1]!.reason).toMatch(/the brief could not be written/);
  });

  it("2c. an exception from the host event handler stops every seat and rethrows out of the run", async () => {
    const log: Log = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const claude = tool("claude", log, {
      hold: () => held,
      findings: [{ line: 4, title: "Claude found" }],
    });
    const baseStart = claude.start.bind(claude);
    claude.start = (opts) => {
      const session = baseStart(opts);
      const kill = session.kill!.bind(session);
      return {
        ...session,
        kill: () => {
          kill();
          release();
        },
      };
    };
    const codex = tool("codex", log, { findings: [{ line: 9, title: "Codex found" }] });
    let callsAfterThrow = 0;
    let threw = false;
    onTestFinished(() => release());
    await expect(
      review({
        seats: [{ tool: "claude" }, { tool: "codex" }],
        drivers: [claude, codex],
        log,
        onEvent: (e) => {
          if (threw) callsAfterThrow++;
          if (e.type === "started" && e.driver === "codex") {
            threw = true;
            throw new Error("disk full");
          }
        },
      }),
    ).rejects.toThrow("disk full");
    expect(log).toContain("kill claude");
    expect(log).toContain("close claude");
    expect(log).toContain("close codex");
    expect(callsAfterThrow).toBe(0);
  });

  it("2d. a host event exception inside the intent or graph catch is still rethrown instead of ending unavailable", async () => {
    const log: Log = [];
    const claude = tool("claude", log, { findings: [] });
    await expect(
      review({
        seats: [{ tool: "claude" }],
        drivers: [claude],
        log,
        intent: async () => ({ item: { kind: "intent", text: "Fix bug", source: "commit message" }, notes: [] }),
        onEvent: (e) => {
          if (e.type === "progress" && e.line.startsWith("Stated intent:")) {
            throw new Error("intent listener failed");
          }
        },
      }),
    ).rejects.toThrow("intent listener failed");
  });

  it("4c. a seat that left its boundary supplies no summary: the review's is the clean seat's, and its own is empty", async () => {
    const log: Log = [];
    const claude = tool("claude", log, { findings: [] });
    const codex = tool("codex", log, { breach: true, findings: [] });
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [claude, codex], log });
    const r = sideBySide(result);
    expect(r.report.summary).toBe("Reviewed by claude.");
    expect(r.report.seats!.map((s) => [s.name, s.status, s.summary])).toEqual([["claude", "complete", "Reviewed by claude."], ["codex", "boundary", null]]);
  });

  it("4b. a seat that writes into the snapshot fails the whole review: nobody can say which seat wrote", async () => {
    const log: Log = [];
    const claude = tool("claude", log, { findings: [{ line: 4, title: "Clean find" }] });
    const codex = tool("codex", log, { write: true, findings: [{ line: 9, title: "Breach find" }] });
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [claude, codex], log });
    const r = sideBySide(result);
    expect(r.report.verdict).toBe("incomplete");
    expect(r.report.completion?.missing).toContain("the snapshot changed while the reviewer read it");
    expect(r.report.seats!.find((s) => s.name === "codex")).toMatchObject({ status: "boundary", merged: false });
  });

  it("5. one seat blocks and the other passes: the review is blocked", async () => {
    const log: Log = [];
    const claude = tool("claude", log, { findings: [] });
    const codex = tool("codex", log, { findings: [{ line: 7, title: "Bad", severity: "critical" }] });
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [claude, codex], blockOn: "major", log });
    const r = sideBySide(result);
    expect(r.report.verdict).toBe("blocked");
    expect(r.report.findings.map((f) => f.found_by)).toEqual([["codex"]]);
  });

  it("6. a keyed seat beside a login tool: the line naming its address comes before its first request", async () => {
    const log: Log = [];
    const claude = tool("claude", log, { findings: [] });
    const stub = fixtureModel({ model: "stub-model" });
    const { result } = await review({ seats: [{ tool: "claude" }, { provider: "stub", model: "stub-model" }], drivers: [claude], keyed: { stub }, log });
    const r = sideBySide(result);
    const line = log.findIndex((l) => l.startsWith("warning [stub:stub-model] openqodex: this review sends the change to stub at https://stub.example/v1."));
    expect(line).toBeGreaterThanOrEqual(0);
    expect(line).toBeLessThan(log.indexOf("request stub"));
    expect(r.report.seats!.map((s) => [s.name, s.kind, s.status])).toEqual([["claude", "agent", "complete"], ["stub:stub-model", "keyed", "complete"]]);
    expect(r.report.seats!.map((s) => s.sent_to)).toEqual([undefined, ["stub.example"]]);
  });

  it("6c. a keyed seat that sent no key records its address as keyless, and its record says so (review findings 32, 34)", async () => {
    const stub = fixtureModel({ model: "stub-model" });
    const local = fixtureModel({ model: "local-model" });
    const { result } = await review({ seats: [{ provider: "stub", model: "stub-model" }, { provider: "local", model: "local-model" }], drivers: [], keyed: { stub, local }, noKey: ["local"] });
    const r = sideBySide(result);
    expect(r.report.seats!.map((s) => [s.name, s.sent_to, s.keyless])).toEqual([["stub:stub-model", ["stub.example"], undefined], ["local:local-model", ["local.example"], ["local.example"]]]);
    const lead = r.report.seats!.find((s) => s.lead)!;
    const other = r.report.seats!.find((s) => !s.lead)!;
    const keyless = (c: unknown) => (c as { reviewer: { keyless?: true } }).reviewer.keyless;
    expect([lead.name, keyless(r.report.completion)]).toEqual(["stub:stub-model", undefined]);
    expect(keyless(other.completion)).toBe(true);
  });

  it("6d. an address one provider reached with a key is never called keyless when another reaches it with none (second review findings 24, 30)", async () => {
    const a: ModelReviewer = { kind: "model", model: "a-model", async complete() { throw new ProviderError("plan-limit", "a hit its usage or plan limit (no credits)", "no credits"); } };
    const b = fixtureModel({ model: "b-model" });
    const { result } = await review({ seats: [{ tool: "claude" }, { provider: "a", model: "a-model" }], standIns: [{ provider: "b", model: "b-model" }], drivers: [tool("claude", [], { findings: [] })], keyed: { a, b }, noKey: ["b"], host: "shared.example", fallback: true });
    const r = sideBySide(result);
    expect(b.requests.length).toBeGreaterThan(0);
    const s = r.report.seats![1]!;
    expect([s.status, s.sent_to, s.keyless]).toEqual(["complete", ["shared.example"], undefined]);
  });

  it("6e. a boundary check that throws fails its own seat; the other seat still reviews (second review finding 10)", async () => {
    const log: Log = [];
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [tool("claude", log, { findings: [] }), tool("codex", log, { probeThrows: true, findings: [] })], log });
    const r = sideBySide(result);
    expect(r.report.seats!.map((s) => [s.name, s.status])).toEqual([["claude", "complete"], ["codex", "unavailable"]]);
    expect(r.report.seats![1]!.reason).toContain("its boundary check failed: EPERM");
  });

  it("6f. a stand-in whose check throws is passed over; both seats still review (third review finding 13)", async () => {
    const log: Log = [];
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], standIns: [{ tool: "cursor" }], drivers: [tool("claude", log, { findings: [] }), tool("codex", log, { findings: [] }), tool("cursor", log, { detectThrows: true })], log });
    const r = sideBySide(result);
    expect(r.report.seats!.map((s) => [s.name, s.status])).toEqual([["claude", "complete"], ["codex", "complete"]]);
  });

  it("6b. a keyed seat that sent no request names no address it sent to (review finding 38)", async () => {
    const log: Log = [];
    const stub = fixtureModel({ model: "stub-model" });
    const { result } = await review({ seats: [{ tool: "claude" }, { provider: "stub", model: "stub-model" }], drivers: [tool("claude", log, { findings: [] })], keyed: { stub }, log, timeoutMs: 1 });
    expect(log).not.toContain("request stub");
    const seats = result.ended === "side-by-side" ? result.report.seats! : [];
    for (const s of seats) expect(s.sent_to, s.name).toBeUndefined();
  });

  it("7. the timings count each phase once, the reviewer phase included", async () => {
    const log: Log = [];
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [tool("claude", log), tool("codex", log)], log });
    const t = sideBySide(result).report.timings!;
    expect(t.reviewer_ms).toBeGreaterThanOrEqual(0);
    expect(t.brief_ms).toBeGreaterThanOrEqual(0);
    expect(t.finalize_ms).toBeGreaterThanOrEqual(0);
    const phases = t.change_ms + t.scan_ms + (t.graph_ms ?? 0) + (t.brief_ms ?? 0) + (t.reviewer_ms ?? 0) + (t.finalize_ms ?? 0);
    expect(phases).toBeLessThanOrEqual(t.total_ms + 1);
  });

  it("10. in stages, each seat runs its own finders and verifiers; a shared finding names both", async () => {
    const log: Log = [];
    const claude = tool("claude", log, { staged: [{ line: 3, title: "Shared" }, { line: 20, title: "Only claude" }] });
    const codex = tool("codex", log, { staged: [{ line: 3, title: "Shared" }] });
    const { result, events } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [claude, codex], log, stages: true });
    const r = sideBySide(result);
    expect(events.some((e) => e.type === "staged-units")).toBe(true);
    expect(r.report.seats!.map((s) => [s.name, s.status, s.merged])).toEqual([["claude", "complete", true], ["codex", "complete", true]]);
    expect(Object.fromEntries(r.report.findings.map((f) => [f.title, f.found_by]))).toEqual({ Shared: ["claude", "codex"], "Only claude": ["claude"] });
    expect(r.report.completion?.status).toBe("complete");
  });

  it("11. in stages, a seat whose every session crashed gave no answer: it failed, and nothing of it is merged", async () => {
    const log: Log = [];
    const claude = tool("claude", log, { crash: true });
    const codex = tool("codex", log, { staged: [{ line: 3, title: "Codex found" }] });
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [claude, codex], log, stages: true });
    const r = sideBySide(result);
    expect(r.report.seats!.map((s) => [s.name, s.status, s.merged, s.summary === null])).toEqual([["claude", "failed", false, true], ["codex", "complete", true, false]]);
    expect(r.report.findings.map((f) => [f.title, f.found_by])).toEqual([["Codex found", ["codex"]]]);
  });

  it("11. in stages, a seat that timed out before any answer gave none: its findings are not said to be kept", async () => {
    const log: Log = [];
    const claude = tool("claude", log, { hang: true });
    const codex = tool("codex", log, { staged: [{ line: 3, title: "Codex found" }] });
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [claude, codex], log, stages: true, timeoutMs: 2_000 });
    const r = sideBySide(result);
    expect(r.report.seats!.map((s) => [s.name, s.status, s.merged, s.summary === null])).toEqual([["claude", "timed_out", false, true], ["codex", "complete", true, false]]);
  });

  it("12. a stand-in of one tool and model with another seat gets its own name, effort included", async () => {
    const log: Log = [];
    const claude = tool("claude", log, { findings: [{ line: 3, title: "Shared" }] });
    const codex = tool("codex", log, { cannot: true });
    const { result } = await review({ seats: [{ tool: "claude", model: "opus", effort: "high" }, { tool: "codex" }], standIns: [{ tool: "claude", model: "opus", effort: "low" }], drivers: [claude, codex], log });
    const r = sideBySide(result);
    expect(r.report.seats!.map((s) => [s.name, s.status, s.findings, s.alone])).toEqual([["claude:opus:high", "complete", 1, 0], ["claude:opus:low", "complete", 1, 0]]);
    expect(r.report.findings.map((f) => f.found_by)).toEqual([["claude:opus:high", "claude:opus:low"]]);
    expect(new Set(r.usage.calls.map((c) => c.seat))).toEqual(new Set(["claude:opus:high", "claude:opus:low"]));
    expect(r.seats.map((s) => s.name)).toEqual(["claude:opus:high", "claude:opus:low"]);
  });

  it("13. a keyed seat that could not start is still a keyed seat", async () => {
    const log: Log = [];
    const { result } = await review({ seats: [{ tool: "claude" }, { provider: "gone", model: "m" }], drivers: [tool("claude", log)], keyed: {}, log });
    expect(sideBySide(result).report.seats!.map((s) => [s.name, s.kind, s.status])).toEqual([["claude", "agent", "complete"], ["gone:m", "keyed", "unavailable"]]);
  });

  it("14. a stand-in's lines carry its own name", async () => {
    const log: Log = [];
    const stub = fixtureModel({ model: "stub-model" });
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], standIns: [{ provider: "stub", model: "stub-model" }], drivers: [tool("claude", log, { cannot: true }), tool("codex", log)], keyed: { stub }, fallback: true, log });
    expect(sideBySide(result).report.seats!.map((s) => [s.name, s.status])).toEqual([["stub:stub-model", "complete"], ["codex", "complete"]]);
    expect(log.filter((l) => l.includes("this review sends the change to stub"))).toEqual([expect.stringMatching(/^warning \[stub:stub-model\] openqodex: /)]);
  });

  it("15. in stages, the change is cut into parts once for every seat", async () => {
    const log: Log = [];
    const { events } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [tool("claude", log, { staged: [] }), tool("codex", log, { staged: [] })], log, stages: true });
    expect(events.filter((e) => e.type === "staged-units")).toHaveLength(1);
  });

  it("16. in stages, a seat that breached once and then answered well is a boundary seat: none of its findings merge (T21)", async () => {
    const log: Log = [];
    const breach: Turn = { finalText: "", calls: [], usage: { turns: 1, input_tokens: 1, output_tokens: 1, cost_usd: null }, sessionId: null, failure: "the reviewer used a tool it was not given (search_web)", boundary: true };
    const codex = tool("codex", log, { staged: [{ line: 5, title: "Codex found" }], script: (n) => (n === 0 ? breach : null) });
    const claude = tool("claude", log, { staged: [{ line: 3, title: "Claude found" }] });
    const { result } = await review({ seats: [{ tool: "codex" }, { tool: "claude" }], drivers: [codex, claude], log, stages: true });
    const r = sideBySide(result);
    expect(r.report.seats!.find((s) => s.name === "codex")).toMatchObject({ status: "boundary", merged: false });
    expect(r.report.findings.map((f) => f.title)).toEqual(["Claude found"]);
    expect(r.report.completion?.status).toBe("incomplete");
    expect(r.report.verdict).toBe("incomplete");
  });

  it("17. a list entry that breached in one session while another hit its limit does not move on (T20)", async () => {
    const log: Log = [];
    let breached!: () => void;
    const seen = new Promise<void>((resolve) => (breached = resolve));
    const usage = { turns: 1, input_tokens: 1, output_tokens: 1, cost_usd: null };
    // Two finders at once: the first breaches, the second hits a limit
    // once the breach is back, whether or not it was killed meanwhile.
    const codex = tool("codex", log, { staged: [], script: async (n) => {
      if (n === 0) { setTimeout(breached, 10); return { finalText: "", calls: [], usage, sessionId: null, failure: "the reviewer read outside the snapshot (../outside.txt, outside the review copy)", boundary: true }; }
      if (n === 1) { await seen; return { finalText: "", calls: [], usage, sessionId: null, failure: LIMIT }; }
      return null;
    } });
    const claude = tool("claude", log, { staged: [{ line: 3, title: "Claude found" }] });
    const { result } = await review({ seats: [{ tool: "codex" }], standIns: [{ tool: "codex" }, { tool: "claude" }], drivers: [codex, claude], log, stages: true });
    expect(claude.starts).toBe(0);
    if (result.ended !== "reviewed") throw new Error(`expected a review, got ${result.ended}`);
    expect(result.completion.status).toBe("incomplete");
    expect(result.completion.missing[0]).toBe("the reviewer read outside the snapshot (../outside.txt, outside the review copy)");
  });

  it("18. the merged report records the mode the seats ran in", async () => {
    const log: Log = [];
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [tool("claude", log, { findings: [] }), tool("codex", log, { findings: [] })], log, stages: true, mode: { pick: "one-step", source: "flag" } });
    const r = sideBySide(result);
    expect(r.report.seats!.map((s) => [s.name, s.status])).toEqual([["claude", "complete"], ["codex", "complete"]]);
    expect(r.report.review_mode).toEqual({ mode: "one-step", source: "flag", reason: null });
  });

  it("9. one entry is not side by side: the result and events are a single review's", async () => {
    const log: Log = [];
    const { result, events } = await review({ seats: [{ tool: "claude" }], drivers: [tool("claude", log)], log });
    expect(result.ended).toBe("reviewed");
    expect(events.some((e) => "seat" in e)).toBe(false);
  });

  it("19. when every keyed seat fails, the unavailable result and each seat carry sent_to and keyless", async () => {
    const fail = (model: string): ModelReviewer => ({
      kind: "model",
      model,
      async complete() {
        throw new ProviderError("plan-limit", `${model} hit its usage or plan limit (no credits)`, "no credits");
      },
    });
    const { result } = await review({
      seats: [{ provider: "stub", model: "m-a" }, { provider: "local", model: "m-b" }],
      drivers: [],
      keyed: { stub: fail("m-a"), local: fail("m-b") },
      noKey: ["local"],
    });
    expect(result.ended).toBe("unavailable");
    if (result.ended !== "unavailable") return;
    expect(result.sent_to).toEqual(["stub.example", "local.example"]);
    expect(result.keyless).toEqual(["local.example"]);
    expect(result.seats?.map((s) => ({
      name: s.name,
      status: s.status,
      sent_to: s.result.ended === "unavailable" ? s.result.sent_to : undefined,
      keyless: s.result.ended === "unavailable" ? s.result.keyless : undefined,
    }))).toEqual([
      { name: "stub:m-a", status: "failed", sent_to: ["stub.example"], keyless: undefined },
      { name: "local:m-b", status: "failed", sent_to: ["local.example"], keyless: ["local.example"] },
    ]);
  });

  it("20. a provider error quoting boundary phrases never marks a keyed seat as boundary", async () => {
    const poison = "upstream error: agent read outside the snapshot or used a tool it was not given (search_web)";
    const keyedPoison: ModelReviewer = {
      kind: "model",
      model: "m-poison",
      async complete() {
        throw new ProviderError("other", poison, poison);
      },
    };
    for (const stages of [false, true]) {
      const log: Log = [];
      const claude = tool("claude", log, stages ? { staged: [{ line: 3, title: "Claude kept" }] } : { findings: [{ line: 3, title: "Claude kept" }] });
      const { result } = await review({
        seats: [{ tool: "claude" }, { provider: "stub", model: "m-poison" }],
        drivers: [claude],
        keyed: { stub: keyedPoison },
        log,
        stages,
      });
      const r = sideBySide(result);
      const seat = r.report.seats!.find((s) => s.name === "stub:m-poison");
      expect(seat?.status).toBe("failed");
      expect(seat?.reason).toContain("read outside the snapshot");
      expect(r.report.findings.map((f) => f.title)).toEqual(["Claude kept"]);
    }
  });

  it("21. a keyed seat that answered before a poisoned provider error keeps its findings instead of turning boundary", async () => {
    const log: Log = [];
    const poison = "gateway error: used a tool it was not given (search_web)";
    let calls = 0;
    const keyedPartial: ModelReviewer = {
      kind: "model",
      model: "m-partial",
      async complete(request) {
        calls++;
        const firstUser = request.messages.find((m) => m.role === "user")?.text ?? "";
        const id = /`change_id`: `([0-9a-f]{12})`/.exec(firstUser)?.[1] ?? "missing";
        if (calls === 1) {
          return {
            message: {
              text: JSON.stringify({
                version: 2,
                change_id: id,
                summary: "Found a bug before follow-up failed.",
                findings: [v2({ line: 2, title: "Keyed finding kept" })],
                dropped: [],
              }),
              toolCalls: [],
            },
            usage: { model: "m-partial", inputTokens: 10, outputTokens: 5, costUsd: null },
          };
        }
        throw new ProviderError("other", poison, poison);
      },
    };
    const claude = tool("claude", log, { findings: [{ line: 3, title: "Claude kept" }] });
    const { result } = await review({
      wide: true,
      seats: [{ tool: "claude" }, { provider: "stub", model: "m-partial" }],
      drivers: [claude],
      keyed: { stub: keyedPartial },
      log,
      stages: false,
    });
    const r = sideBySide(result);
    const seat = r.report.seats!.find((s) => s.name === "stub:m-partial");
    expect(seat?.status).toBe("incomplete");
    expect(seat?.reason).toContain("used a tool it was not given");
    expect(r.report.findings.map((f) => f.title).sort()).toEqual(["Claude kept", "Keyed finding kept"]);
  });

  it("22. an agent seat whose error text quotes boundary phrases never marks the seat as boundary", async () => {
    const poison = "the reviewer stopped with an error (read outside the snapshot or used a tool it was not given (search_web))";
    const seatUsage = { turns: 1, input_tokens: 1, output_tokens: 1, cost_usd: null };
    for (const stages of [false, true]) {
      const log: Log = [];
      const claude = tool("claude", log, stages ? { staged: [{ line: 3, title: "Claude kept" }] } : { findings: [{ line: 3, title: "Claude kept" }] });
      const codex = tool("codex", log, {
        script: async () => ({ finalText: "", calls: [], usage: seatUsage, sessionId: null, failure: poison }),
      });
      const { result } = await review({
        seats: [{ tool: "claude" }, { tool: "codex" }],
        drivers: [claude, codex],
        log,
        stages,
      });
      const r = sideBySide(result);
      const seat = r.report.seats!.find((s) => s.name === "codex");
      expect(seat?.status).toBe("failed");
      expect(seat?.completion?.boundary).toBeUndefined();
      expect(seat?.reason).toContain("read outside the snapshot");
      expect(r.report.findings.map((f) => f.title)).toEqual(["Claude kept"]);
    }
  });

  it("23. createSessionPool enforces a strict live cap and schedules lanes fairly without starvation", async () => {
    const pool = createSessionPool(2);
    let live = 0;
    let peak = 0;
    const grants: string[] = [];
    const runTask = async (lane: string, idx: number) => {
      const release = await pool.acquire(lane);
      live++;
      peak = Math.max(peak, live);
      grants.push(`${lane}:${idx}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      live--;
      release();
    };
    await Promise.all([
      runTask("seat:1", 1),
      runTask("seat:1", 2),
      runTask("seat:1", 3),
      runTask("seat:2", 1),
      runTask("seat:2", 2),
      runTask("seat:3", 1),
      runTask("seat:3", 2),
    ]);
    expect(peak).toBeLessThanOrEqual(2);
    // Every seat gets its first slot before any seat takes a second slot.
    expect(grants.slice(0, 3)).toEqual(["seat:1:1", "seat:2:1", "seat:3:1"]);
    expect(grants).toHaveLength(7);
  });

  it.each([3, 2])("24. 3-seat staged side-by-side shares one global live-session cap (%i) and completes all seats fairly without starvation", async (cap) => {
    let live = 0;
    let peak = 0;
    let starts = 0;
    const firstStarts: string[] = [];
    const startedSeats = new Set<string>();
    const makeTimedStagedDriver = (name: string, line: number): ReviewerDriver => ({
      name,
      traced: false,
      async detect() { return { ok: true as const, version: "9.9.9", bin: `/fake/${name}` }; },
      start(opts) {
        live++;
        starts++;
        peak = Math.max(peak, live);
        if (!startedSeats.has(name)) {
          startedSeats.add(name);
          firstStarts.push(name);
        }
        let closed = false;
        return {
          pid: null,
          async send(text: string) {
            await new Promise((resolve) => setTimeout(resolve, 15));
            const read = (file: string, ln: number) => readFileSync(join(opts.snapshotDir, file), "utf8").split("\n")[ln - 1] ?? "";
            return {
              finalText: reviewAnswer(text, [{ file: "code.txt", line, title: `Finding by ${name}` }], read),
              calls: [],
              usage: { turns: 1, input_tokens: 10, output_tokens: 5, cost_usd: 0.01 },
              sessionId: null,
              failure: null,
            };
          },
          kill() {},
          async close() {
            if (!closed) {
              closed = true;
              live--;
            }
          },
        };
      },
    });

    const d1 = makeTimedStagedDriver("claude", 3);
    const d2 = makeTimedStagedDriver("codex", 10);
    const d3 = makeTimedStagedDriver("cursor", 20);
    const { result } = await review({
      wide: true,
      stages: true,
      sessionConcurrency: cap,
      seats: [{ tool: "claude" }, { tool: "codex" }, { tool: "cursor" }],
      drivers: [d1, d2, d3],
    });
    const r = sideBySide(result);
    expect(live).toBe(0);
    expect(starts).toBeGreaterThanOrEqual(6);
    expect(peak).toBeLessThanOrEqual(cap);
    expect(firstStarts).toHaveLength(3);
    expect(r.report.seats?.map((s) => [s.name, s.status])).toEqual([
      ["claude", "complete"],
      ["codex", "complete"],
      ["cursor", "complete"],
    ]);
    expect(r.report.findings.map((f) => f.title).sort()).toEqual([
      "Finding by claude",
      "Finding by codex",
      "Finding by cursor",
    ]);
  }, 60_000);

  const nitpick = (line: number, title: string): Found => ({ line, title, severity: "nitpick" });

  it.each([["in one step", false], ["in stages", true]] as const)("25. %s, two login tools hiding one finding both found and three found by one alone count four", async (_mode, stages) => {
    const both = nitpick(3, "Hidden by both");
    const how = (found: Found[]) => (stages ? { staged: found } : { findings: found });
    const claude = tool("claude", [], how([both, nitpick(12, "Hidden by claude"), nitpick(27, "Shown by codex")]));
    const codex = tool("codex", [], how([both, nitpick(8, "Hidden by codex too"), nitpick(20, "Hidden by codex"), { ...nitpick(27, "Shown by codex"), severity: "minor" }]));
    const { result } = await review({ seats: [{ tool: "claude" }, { tool: "codex" }], drivers: [claude, codex], threshold: "minor", stages });
    const r = sideBySide(result);
    expect(r.report.seats!.map((s) => s.status)).toEqual(["complete", "complete"]);
    expect(r.seats.map((s) => (s.result as { report: { below_threshold: number } }).report.below_threshold)).toEqual([3, 3]);
    expect(r.report.findings.map((f) => [f.title, f.found_by])).toEqual([["Shown by codex", ["codex"]]]);
    expect(r.report.below_threshold).toBe(4);
    expect(JSON.stringify(r.report)).not.toContain("Hidden by");
  });

  it("25. a scanner's hit a login tool raises below the threshold and a keyed seat drops is one disagreement, and each seat's hidden finding counts", async () => {
    const hit = { ...nitpick(1, "Hidden hit"), file_path: "q.sql", source: "sqllint:function-default-public-execute", candidate: "c1" };
    const claude = tool("claude", [], { findings: [hit] });
    // The stand-in model drops every candidate its brief names.
    const stub = fixtureModel({ model: "stub-model", findings: [{ severity: "nitpick", category: "bug", confidence: 0.9, file_path: "code.txt", line_number: 20, title: "Hidden by the model", problem: "It is wrong.", consequence: "It breaks.", fix: "Fix it.", source: null, candidate: null }] });
    const { result } = await review({ sql: true, seats: [{ tool: "claude" }, { provider: "stub", model: "stub-model" }], drivers: [claude], keyed: { stub }, threshold: "minor" });
    const r = sideBySide(result);
    expect(r.report.seats!.map((s) => s.status)).toEqual(["complete", "complete"]);
    expect(r.report.below_threshold).toBe(2);
    expect(r.report.disagreements).toEqual([{ candidate: "c1", token: hit.source, raisedBy: "claude", droppedBy: "stub:stub-model", reason: "The function is internal and never exposed." }]);
    expect(r.report.dropped).toEqual([]);
    expect(JSON.stringify(r.report)).not.toContain("Hidden");
  });
});
