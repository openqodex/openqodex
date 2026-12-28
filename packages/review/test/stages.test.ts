// 7n. An over-cap change loses removed rows from its last file.
// 6. A code deletion beside store digests loses its brief credit.
// 5. Thousands of unsplit hunks abandon a verifiable candidate.
// 1. Part sessions receive other parts; verifier briefs grow to a whole file.
// 2. Wide neighbouring parts overflow a single-candidate verifier brief.
// 4. Cited deletions overflow, fixed blocks throw, renders grow per part and examined loses ids.
// 3. Two candidates lose their own parts instead of splitting a full batch.
// Round 1 failures: one bad quote discards good candidates, an oversized hunk
// blocks completion, unknown lenses fail assembly, neighbours split batches,
// invalid duplicates hide scanners, idle verifiers accumulate, one bad item
// discards a batch, and concurrent completion changes candidate ids.
// Failure cases: invalid evidence reaches verification, refutations become
// findings, scanners stay unresolved, failed sessions erase other findings,
// same-line defects collapse, retry call ids collide, stop leaves sessions
// open, verifier abandon reasons lose either attempt, and finders use the verifier's reserved time.
// Round 2 failures: a missing file or inverted range discards a good answer,
// a line tie splits duplicate candidates, and refutation prose waits for assembly.
// Cross-file evidence review: a finder candidate folded into a scanner
// candidate as its duplicate loses the lines in other files its verifier
// relied on, so the shown scanner finding carries none of them.
// Issue 315 follow-up: finalize merges a finding and an observation on the
// same lines that the verifier did not link, and the merged finding is moved
// out of the counted findings into the observations.
// Duplicate folding: a folded major duplicate leaves its minor survivor
// minor, so the review passes; the saved submission keeps it minor too; two
// items sharing a key folded through a third fold each other away; an
// observation sharing a counted finding's key folds that finding away; an
// observation's severity reaches a counted finding through a shared key.
// Every fold combination and its test: counted into counted (raises the
// survivor, also along a chain), counted into an observation (never folds),
// observation into counted (never raises it), observation into observation
// (never raises it), an observation sharing a counted key (never folds it,
// never raises it, folded or not, and never lists it when only the
// observation's severity clears the threshold), counted into a below-floor
// finding whose key an observation shares (never folds: that key does not
// count), a key cycle (one key stays), an id cycle (rejected by the
// verifier answer check, evidence-check.test.ts).
// Unit pipeline defects: at 11 or more units, unit 11's verifier sort key
// collides with out-of-unit scanner verifiers so shuffled completion order
// changes saved verdicts and session order; folding near-duplicate finder
// candidates drops a distinct second bug's title and claim from the verifier
// brief and leaves no record of the folded candidate.
// Report assembly: the report, verdicts.json and the ledger end one candidate
// differently, or the ledger breaks its own rules. Every review a test here
// runs is checked for both, by runStagedReview below.
// One verifier pool for every unit, its failures:
//  P1. Small units with one candidate each open a verifier session each,
//      instead of sharing one batch of six.
//  P2. A full batch waits for the finders that still run.
//  P3. The batches, the ids or the ledger depend on which finder ends first.
//  P4. A unit whose finder fails, or that raises nothing, holds the pool up or
//      loses its scanner suspects.
//  P5. Suspects no unit holds open a half-empty session beside the pool, wait
//      although they fill a batch, or are never read when no finder runs.
//  P6. The candidates of a digest share a batch with those of source files.
//  P7. Candidates on one file are cut into two batches because two units
//      raised them, or a file in no unit takes the place of a planned one.
//  P8. A verifier session carries another batch's conversation or candidates.
//  P9. The report lists its findings in the order the plan read them, so two
//      plans of one change give two reports, and a file's neighbours are far off.
import { makeLineSet } from "../../../tests/line-set.mjs";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildFindBrief, buildVerifyBrief, checkPush, completionRecord, gateReceipt, getChange, readCoverage, renderReceipt, validateLedger } from "@openqodex/core";
import type { FindAnswer, ReviewUnit, VerifyAnswer, VerifyBatch, VerifyVerdict } from "@openqodex/core";
import { deliverRanges } from "../src/conversation.js";
import { foldNearDuplicateCandidates, runStagedReview as review } from "../src/stages.js";
import { TIMED_OUT } from "../src/agents/driver.js";
import type { StagedArgs } from "../src/stages.js";
import { modelSession } from "../src/model-loop.js";
import type { ModelSession } from "../src/model-loop.js";
import type { ModelRequest, ModelReviewer } from "../src/reviewer.js";
import { hunkRefs, obligations, MAX_BRIEF_BYTES } from "../src/units.js";
import { perFile, unitsOf } from "./units-of.js";
import { cleanupFixtures, candidate, disagreements, fixture, reply, scanner, sixOn, verdict } from "./staged-fixture.js";

afterAll(cleanupFixtures);
async function runStagedReview(args: StagedArgs) {
  const r = await review(perFile(args));
  expect(validateLedger(r.ledger.events)).toEqual({ ok: true, errors: [] });
  expect(disagreements(r)).toEqual([]);
  return r;
}
// A note that holds at any severity: a design a doc declares, which has no effect.
const DESIGN = "The operation accepts any input by design.";
const asNote = (v: VerifyVerdict): VerifyVerdict => Object.assign(v, { tier: "observation", effect: "none", reason: `declared design: DESIGN.md:1 says "${DESIGN}"` });
type Answerer = (answer: FindAnswer | VerifyAnswer, request: ModelRequest, brief: { unit?: ReviewUnit; batch?: VerifyBatch; pass?: string }) => unknown | Promise<unknown>;
function setup(answerer?: Answerer, files?: string[]) {
  const f = fixture(files);
  writeFileSync(join(f.dir, "DESIGN.md"), `${DESIGN}\n`);
  const requests: ModelRequest[] = [];
  const realBriefs = new Map<string, { unit?: ReviewUnit; batch?: VerifyBatch; pass?: string }>();
  const shared: import("../src/usage.js").CallRecord[] = [];
  const budgetState = { pending: Promise.resolve(), refused: false };
  const opened: ModelSession[] = [];
  let stopped = false;
  let allow = true;
  let decide = (_call: import("../src/reviewer.js").AuthorizeRequest) => allow;
  let clock = Date.now();
  const closed = new Set<number>();
  const budgets: import("../src/reviewer.js").AuthorizeRequest[] = [];
  const model: ModelReviewer = { kind: "model", model: "fixture", maxOutputTokens: 4096, async complete(request) {
    const briefText = request.messages.find((m) => m.role === "user")!.text;
    // It finds no repeats. `requests` holds what the finders and the verifiers are asked.
    if (briefText.startsWith("# OpenQodex post-verification reconciliation")) {
      return reply({ version: "reconcile-2", change_id: f.change.shortId, groups: [] });
    }
    requests.push(structuredClone(request));
    const brief = (realBriefs.get(briefText) ?? JSON.parse(briefText.split("\nPrevious answer:")[0]!)) as { unit?: ReviewUnit; batch?: VerifyBatch; pass?: string };
    const answer: FindAnswer | VerifyAnswer = brief.unit
      ? { version: "find-3", change_id: f.change.id, unit: brief.unit.id, examined: brief.unit.hunks.map((h) => h.id), summary: "The operation changed.", candidates: brief.pass === "all" || brief.pass === "local" ? [candidate(brief.unit.files[0]!)] : [] }
      : { version: "verify-2", change_id: f.change.id, verdicts: brief.batch!.candidates.map((c) => verdict(c)) };
    return reply(answerer ? await answerer(answer, request, brief) : answer);
  } };
  const args: StagedArgs = {
    snapshotDir: f.dir, change: f.change, scan: f.scan, config: f.config, manifest: f.manifest, secrets: [], deadline: clock + 60_000, now: () => clock, traced: true, model: true, say: () => {}, stopped: () => stopped,
    findBrief: (unit, pass) => ({ text: JSON.stringify({ unit, pass }), diffFiles: new Set(unit.files), carried: unit.hunks }),
    verifyBrief: (batch) => ({ text: JSON.stringify({ batch }) }),
    openSession: (role) => {
      const session = modelSession({ reviewer: model, role, shared, budgetState, box: { snapshotDir: f.dir, change: f.change, secrets: [], graph: null, graphNote: null }, now: () => clock, budget: { deadlineMs: 60_000, authorize: async (call) => { budgets.push(call); await new Promise((resolve) => setTimeout(resolve, 0)); return decide(call); } } });
      const id = opened.push(session);
      return { send: (text) => session.send(text), attempts: session.attempts, get sentRounds() { return session.sentRounds; }, kill: () => session.kill(), close: async () => { closed.add(id); await session.close(); } };
    },
  };
  return { ...f, args, requests, realBriefs, opened, budgets, closed, refuse: () => { allow = false; }, budgetBy: (fn: typeof decide) => { decide = fn; }, advance: (ms: number) => { clock += ms; }, stop: () => { stopped = true; opened.forEach((s) => s.kill()); } };
}
function completion(r: Awaited<ReturnType<typeof runStagedReview>>, f: ReturnType<typeof setup>) {
  return completionRecord({ change: f.change, reviewer: { driver: "model", version: "fixture", pid: null, started_at: "now", ended_at: "now", duration_ms: 0, rounds: r.sessions.reduce((n, s) => n + s.rounds, 0), usage: r.sessions[0]!.usage, sessions: r.sessions }, snapshot: { tree: null, before: "same", after: "same" }, candidates: { total: r.required, disposed: r.disposed }, coverage: readCoverage({ change: f.change, trace: [], obligations: r.obligations, briefCarried: r.briefCarried, delivered: r.delivered }), trace: [], submissionErrors: [], wholeRepo: false, missing: r.missing });
}
it("credits a code deletion's brief beside an oversized store root", async () => {
  const store = ".pnpm-store/v11/files/fixture";
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") {
      answer.examined = brief.unit!.digest ? ["d1"] : brief.unit!.hunks.map((h) => h.id);
      answer.candidates = [];
    }
    return answer;
  }, ["Dockerfile"]);
  const code = "FROM python:latest\n\nRUN apt-get update && apt-get install curl\n\nWORKDIR /app\nADD requirements.txt .\nRUN pip install -r requirements.txt\nCOPY app ./app\n\nEXPOSE 5000\nCMD python\n";
  writeFileSync(join(f.dir, "Dockerfile"), code);
  mkdirSync(join(f.dir, ".pnpm-store/v11/files"), { recursive: true });
  writeFileSync(join(f.dir, store), "module.exports = 1;\n".repeat(5000));
  f.change.files.push({ path: store, status: "added", oldPath: null, binary: false });
  f.change.changedPaths.push(store);
  f.change.coverage = new Map([["Dockerfile", makeLineSet([1, 3, 5, 6, 7])], [store, makeLineSet(Array.from({ length: 5000 }, (_, i) => i + 1))]]);
  f.change.deletionPoints.set("Dockerfile", [{ after: 9, lines: 1, anchors: [9, 10] }]);
  // The retained patch is the control for the diff-cap fix on C4.2.
  f.change.diffs = [{ path: "Dockerfile", text: "@@ -9,3 +9,2 @@\n \n-USER app\n EXPOSE 5000\n" }];
  f.args.findBrief = (unit, pass) => {
    const brief = buildFindBrief({ ...f, lenses: [], secrets: [] }, unit, pass);
    f.realBriefs.set(brief.text, { unit, pass });
    return brief;
  };
  let units: ReviewUnit[] = [];
  f.args.onUnits = (value) => { units = value; };
  const r = await runStagedReview(f.args);
  expect(units.some((u) => u.digest?.kind === "store")).toBe(true);
  expect(units.some((u) => !u.digest && u.files.includes("Dockerfile"))).toBe(true);
  expect(r.sessions.filter((s) => s.role.startsWith("finder:"))).toHaveLength(units.length);
  const coverage = readCoverage({ change: f.change, obligations: r.obligations, briefCarried: r.briefCarried, digestCarried: r.digestCarried, delivered: r.delivered, trace: [] });
  expect(coverage.given).toContainEqual(expect.objectContaining({ path: "Dockerfile", start: 9, end: 10, by: "brief" }));
  expect(coverage.unread).toEqual([]);
  expect(r.missing).toEqual([]);
});
it("sends an invented quote back and never verifies the rejected candidate", async () => {
  const f = setup((answer, request) => {
    if (answer.version === "find-3" && answer.candidates.length) {
      if (request.purpose === "find") answer.candidates[0]!.evidence[0]!.quote = "invented quote";
      else answer.candidates = [];
    }
    return answer;
  });
  const r = await runStagedReview(f.args);
  expect(r.rounds.some((round) => round.errors.some((e) => e.includes("quote")))).toBe(true);
  expect(r.submission.findings).toEqual([]);
  expect(f.requests.some((r) => r.purpose === "verify")).toBe(false);
});
it("keeps refuted finder candidates out of findings", async () => {
  const f = setup((answer) => { if (answer.version === "verify-2") answer.verdicts.forEach((v) => { v.verdict = "refuted"; }); return answer; });
  const r = await runStagedReview(f.args);
  expect(r.report.findings).toEqual([]);
  expect(r.submission.findings).toEqual([]);
  expect(r.missing).toEqual([]);
});
it("corrects an unresolved scanner and accepts its second answer", async () => {
  const f = setup((answer, request) => { if (answer.version === "verify-2" && request.purpose === "verify") answer.verdicts.filter((v) => v.id === "c1").forEach((v) => { v.verdict = "unresolved"; }); return answer; });
  f.scan.candidates.push(scanner("a.txt"));
  const r = await runStagedReview(f.args);
  expect(r.rounds.some((round) => round.errors.some((e) => e.includes("a scanner candidate is confirmed or refuted")))).toBe(true);
  expect(r.report.findings.some((f) => f.candidate === "c1")).toBe(true);
  expect(r.disposed).toBe(1);
});
it("retries a failed finder once and keeps other units' checked findings", async () => {
  const f = setup((answer, request) => { if (request.callId.startsWith("finder:u1:all")) throw new Error("provider failed"); return answer; });
  const r = await runStagedReview(f.args);
  expect(r.sessions.filter((s) => s.role.startsWith("finder:u1:all"))).toHaveLength(2);
  expect(r.missing).toContain("hunk h1 of a.txt:1-1 was not examined by the all pass");
  expect(completion(r, f).status).toBe("incomplete");
  expect(r.report.findings.some((f) => f.file_path === "b.txt")).toBe(true);
});
it("leaves failed verifier scanners not reviewed and preserves other findings", async () => {
  const f = setup((answer, _request, brief) => {
    if (brief.batch?.file === "a.txt") throw new Error("provider failed");
    if (brief.unit?.files[0] === "a.txt") answer = { ...(answer as FindAnswer), candidates: sixOn("a.txt") };
    return answer;
  });
  f.scan.candidates.push(scanner("a.txt"));
  const r = await runStagedReview(f.args);
  expect(r.report.not_reviewed.map((c) => c.id)).toEqual(["c1"]);
  expect(r.report.low_confidence).toContainEqual(expect.objectContaining({ file_path: "a.txt", reason: "not verified" }));
  expect(completion(r, f).status).toBe("incomplete");
  expect(r.report.findings.some((f) => f.file_path === "b.txt")).toBe(true);
});
it("a verifier that cannot start loses both attempt failures in its abandon reason", async () => {
  const f = setup(undefined, ["a.txt"]);
  const open = f.args.openSession;
  f.args.openSession = (role) => {
    if (role.startsWith("verifier:")) throw new Error(role.endsWith(":retry1") ? "second start failed" : "first start failed");
    return open(role);
  };
  const r = await runStagedReview(f.args);
  expect(r.missing.join(" ")).toContain("the verifier session failed twice (attempt 1: first start failed; attempt 2: second start failed)");
});
it("a verifier that fails after starting loses both attempt failures in its abandon reason", async () => {
  const f = setup((_answer, request) => {
    if (request.callId.startsWith("verifier:")) throw new Error(request.callId.startsWith("verifier:1:retry1-") ? "second call failed" : "first call failed");
    return _answer;
  }, ["a.txt"]);
  const r = await runStagedReview(f.args);
  expect(r.missing.join(" ")).toContain("the verifier session failed twice (attempt 1: the model call failed: first call failed; attempt 2: the model call failed: second call failed)");
});
it("delivers two distinct same-line candidates to the same verifier", async () => {
  const f = setup((answer) => { if (answer.version === "find-3" && answer.candidates.length) answer.candidates.push({ ...candidate(answer.candidates[0]!.file_path, "A different defect"), category: "security" }); return answer; }, ["a.txt"]);
  await runStagedReview(f.args);
  const briefs = f.requests.filter((r) => r.purpose === "verify" && !r.callId.startsWith("verifier:reconcile")).map((r) => JSON.parse(r.messages[1]!.text).batch as VerifyBatch);
  expect(briefs[0]!.candidates.map((c) => c.id)).toEqual(["k1", "k2"]);
});
it("gives four finders and their verifier sessions unique call ids and merged usage", async () => {
  const f = setup(undefined, ["a.txt", "b.txt", "c.txt", "d.txt"]);
  const r = await runStagedReview(f.args);
  expect(r.sessions.filter((s) => s.role.startsWith("finder:"))).toHaveLength(4);
  const ids = r.usage.calls.map((c) => c.callId);
  expect(new Set(ids).size).toBe(ids.length);
  // What the finders and the verifier were asked, and the reconciler's one call.
  const calls = f.requests.length + 1;
  expect(r.usage.totals.attempts).toBe(calls);
  expect(r.usage.totals.inputTokens).toBe(calls * 10);
  expect(f.budgets.at(-1)!.usageSoFar.attempts).toBeGreaterThan(0);
  expect(f.closed.size).toBe(f.opened.length);
});
it("serializes delayed budget checks across four parallel finders so none see stale invoked counts", async () => {
  const f = setup(undefined, ["a.txt", "b.txt", "c.txt", "d.txt"]);
  await runStagedReview(f.args);
  expect(f.budgets.slice(0, 4).map((call) => call.usageSoFar.invoked)).toEqual([0, 1, 2, 3]);
});
it("closes every open session when stopped while providers are pending", async () => {
  let pending = 0;
  let reached!: () => void;
  const allStarted = new Promise<void>((resolve) => { reached = resolve; });
  const f = setup(async (answer) => { if (++pending === 4) reached(); await new Promise(() => {}); return answer; }, ["a.txt", "b.txt", "c.txt", "d.txt"]);
  const running = runStagedReview(f.args);
  await allStarted;
  f.stop();
  const r = await running;
  expect(f.closed.size).toBe(4);
  expect(r.missing.join(" ")).toContain("the review stopped");
});
it("reserves verifier time when the finder share expires with units unstarted", async () => {
  const f = setup((answer, _request, brief) => { if (brief.unit?.id === "u1") f.advance(31_000); return answer; }, ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]);
  const r = await runStagedReview(f.args);
  expect(r.missing.join(" ")).toContain("was not started: the finders' time ran out");
  expect(f.requests.some((r) => r.purpose === "verify")).toBe(true);
  expect(r.report.findings.length).toBeGreaterThan(0);
});
it("corrects verifier prose before assembly and closes accepted sessions", async () => {
  const f = setup((answer, request) => { if (answer.version === "verify-2" && request.purpose === "verify") answer.verdicts.forEach((v) => { v.problem = `Unsafe ${String.fromCharCode(0x2014)} input.`; }); return answer; });
  const r = await runStagedReview(f.args);
  expect(r.rounds.some((r) => r.errors.some((e) => e.includes("em dash")))).toBe(true);
  expect(r.report.findings).toHaveLength(2);
  expect(r.missing).toEqual([]);
});
it("keeps findings from other batches when one verifier cannot fix its prose", async () => {
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3" && brief.unit!.files[0] === "a.txt") answer.candidates = sixOn("a.txt");
    if (answer.version === "verify-2" && brief.batch?.file === "a.txt") answer.verdicts.forEach((v) => { v.problem = `Unsafe ${String.fromCharCode(0x2014)} input.`; });
    return answer;
  });
  f.scan.candidates.push(scanner("a.txt"));
  const r = await runStagedReview(f.args);
  expect(r.report.not_reviewed.map((c) => c.id)).toEqual(["c1"]);
  expect(r.report.findings.map((f) => f.file_path)).toEqual(["b.txt"]);
  expect(r.missing).toEqual([]);
  expect(r.isolatedUnchecked).toBe(1);
  expect(r.verdicts.find((v) => v.id === "c1")?.reason).toContain("correction rounds");
  expect((r.report.notes ?? []).join(" ")).toContain("correction rounds");
});
it("keeps a duplicate finding when its confirmed survivor is only an observation", async () => {
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = [{ ...candidate(brief.unit!.files[0]!, "First claim"), category: "style" }, candidate(brief.unit!.files[0]!, "Second claim")];
    if (answer.version === "verify-2") { asNote(answer.verdicts[0]!); answer.verdicts[1]!.duplicate_of = answer.verdicts[0]!.id; }
    return answer;
  }, ["a.txt"]);
  f.config.blockOnSeverity = "major";
  const r = await runStagedReview(f.args);
  expect(r.report.findings.map((finding) => finding.title)).toEqual(["Second claim"]);
  // The survivor is shown once, as the kept finding, not again as an observation.
  expect(r.report.observations).toHaveLength(0);
  expect(r.report.verdict).toBe("blocked");
});
it("keeps a finding counted beside an observation on its lines that the verifier did not link (315)", async () => {
  const f = setup((answer) => {
    if (answer.version === "find-3") answer.candidates = [candidate("a.txt", "Counted"), { ...candidate("a.txt", "Style note"), line_number: 5, evidence: [{ file_path: "a.txt", line_number: 5, quote: "unsafe operation" }] }];
    if (answer.version === "verify-2") {
      const note = asNote(answer.verdicts.find((v) => v.title === "Style note")!);
      note.line_number = 1;
      note.problem = "The changed operation accepts unsafe input, and its name does not say so.";
    }
    return answer;
  }, ["a.txt"]);
  writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(5));
  f.change.coverage.set("a.txt", makeLineSet([1, 5]));
  f.config.blockOnSeverity = "major";
  const r = await runStagedReview(f.args);
  expect(r.report.findings.map((finding) => finding.title)).toEqual(["Counted"]);
  expect((r.report.observations ?? []).map((o) => o.title)).toEqual(["Style note"]);
  expect(r.report.verdict).toBe("blocked");
});
it("keeps a finding whose key an observation below the floor shares", async () => {
  // Two lens candidates on one range share a key whatever their titles say.
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = [{ ...candidate(brief.unit!.files[0]!, "First claim"), lens: "shape" }, { ...candidate(brief.unit!.files[0]!, "Second claim"), line_number: 5, evidence: [{ file_path: brief.unit!.files[0]!, line_number: 5, quote: "unsafe operation" }], lens: "shape" }];
    if (answer.version === "verify-2") {
      const [survivor, duplicate] = answer.verdicts;
      asNote(survivor!).confidence = 0.6;
      duplicate!.confidence = 0.95;
      duplicate!.duplicate_of = survivor!.id;
    }
    return answer;
  }, ["a.txt"]);
  writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(5));
  f.change.coverage.set("a.txt", makeLineSet([1, 5]));
  f.manifest.lenses.push({ name: "shape", confidenceFloor: 0.5 });
  f.args.confidenceFloor = 0.7;
  f.config.blockOnSeverity = "major";
  const r = await runStagedReview(f.args);
  expect(r.report.findings.map((finding) => finding.title)).toEqual(["Second claim"]);
  expect(r.report.observations ?? []).toHaveLength(0);
  expect(r.report.verdict).toBe("blocked");
});
it("folds a duplicate into the first shown link of its chain when the chain's end is below the floor", async () => {
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = [[1, 1], [2, 5], [3, 9]].map(([n, line]) => ({ ...candidate("a.txt", `Claim ${n}`), line_number: line!, evidence: [{ file_path: "a.txt", line_number: line!, quote: "unsafe operation" }] }));
    if (answer.version === "verify-2") {
      const byLine = new Map(brief.batch!.candidates.map((c) => [c.kind === "finder" ? c.candidate.line_number : 0, c.id]));
      for (const v of answer.verdicts) {
        const c = brief.batch!.candidates.find((c) => c.id === v.id)!;
        v.line_number = c.kind === "finder" ? c.candidate.line_number : 1;
        v.title = c.kind === "finder" ? c.candidate.title : v.title;
        if (v.line_number === 1) v.confidence = 0.6;
        if (v.line_number === 5) v.duplicate_of = byLine.get(1);
        if (v.line_number === 9) v.duplicate_of = byLine.get(5);
      }
    }
    return answer;
  }, ["a.txt"]);
  writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(9));
  f.change.coverage.set("a.txt", makeLineSet([1, 5, 9]));
  f.args.confidenceFloor = 0.7;
  const r = await runStagedReview(f.args);
  expect(r.report.findings.map((finding) => finding.title)).toEqual(["Claim 2"]);
});
it("carries a folded major duplicate's severity to its minor survivor, so the review still blocks", async () => {
  const f = setup((answer) => {
    if (answer.version === "find-3") answer.candidates = [
      { ...candidate("a.txt", "Survivor"), line_number: 1 },
      { ...candidate("a.txt", "Major duplicate"), line_number: 5, evidence: [{ file_path: "a.txt", line_number: 5, quote: "unsafe operation" }] },
    ];
    if (answer.version === "verify-2") {
      const survivor = answer.verdicts.find((v) => v.title === "Survivor")!;
      survivor.severity = "minor";
      const duplicate = answer.verdicts.find((v) => v.title === "Major duplicate")!;
      duplicate.line_number = 5;
      duplicate.duplicate_of = survivor.id;
    }
    return answer;
  }, ["a.txt"]);
  writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(5));
  f.change.coverage.set("a.txt", makeLineSet([1, 5]));
  f.config.severityThreshold = "minor";
  f.config.blockOnSeverity = "major";
  const r = await runStagedReview(f.args);
  expect(r.report.findings.map((finding) => [finding.title, finding.severity])).toEqual([["Survivor", "major"]]);
  expect(r.report.verdict).toBe("blocked");
  // The saved submission a replay finalizes again carries the same severity.
  expect(r.submission.findings.map((finding) => [finding.title, finding.severity])).toEqual([["Survivor", "major"]]);
});
it("keeps one finding when duplicate links fold two items sharing a key through another, so the review still blocks", async () => {
  // A1 folds into B and B into A2, and A1 and A2 share a finding key.
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = [[1, 1], [2, 5], [3, 9]].map(([n, line]) => ({ ...candidate("a.txt", `Claim ${n}`), line_number: line!, evidence: [{ file_path: "a.txt", line_number: line!, quote: "unsafe operation" }] }));
    if (answer.version === "verify-2") {
      const byLine = new Map(brief.batch!.candidates.map((c) => [c.kind === "finder" ? c.candidate.line_number : 0, c.id]));
      for (const v of answer.verdicts) {
        const c = brief.batch!.candidates.find((c) => c.id === v.id)!;
        const line = c.kind === "finder" ? c.candidate.line_number : 0;
        // The Twin key survives the cycle at minor, so only the transfer from Other blocks.
        if (line === 1) { v.title = "Twin"; v.line_number = 1; v.severity = "minor"; v.duplicate_of = byLine.get(5); }
        if (line === 5) { v.title = "Other"; v.line_number = 5; v.duplicate_of = byLine.get(9); }
        if (line === 9) { v.title = "Twin"; v.line_number = 1; v.severity = "minor"; }
      }
    }
    return answer;
  }, ["a.txt"]);
  writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(9));
  f.change.coverage.set("a.txt", makeLineSet([1, 5, 9]));
  f.config.severityThreshold = "minor";
  f.config.blockOnSeverity = "major";
  const r = await runStagedReview(f.args);
  expect(r.missing).toEqual([]);
  expect(r.report.findings.map((finding) => [finding.title, finding.severity])).toEqual([["Twin", "major"]]);
  expect(r.report.verdict).toBe("blocked");
  expect(r.submission.findings.length).toBeGreaterThan(0);
  expect(r.submission.findings.every((finding) => finding.title === "Twin" && finding.severity === "major")).toBe(true);
});
it("keeps a major finding whose key an observation shares when that observation is a duplicate of another observation", async () => {
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = [[1, 1], [2, 5], [3, 9]].map(([n, line]) => ({ ...candidate("a.txt", `Claim ${n}`), line_number: line!, evidence: [{ file_path: "a.txt", line_number: line!, quote: "unsafe operation" }] }));
    if (answer.version === "verify-2") {
      const byLine = new Map(brief.batch!.candidates.map((c) => [c.kind === "finder" ? c.candidate.line_number : 0, c.id]));
      for (const v of answer.verdicts) {
        const c = brief.batch!.candidates.find((c) => c.id === v.id)!;
        const line = c.kind === "finder" ? c.candidate.line_number : 0;
        if (line === 1) { v.title = "Shared"; v.line_number = 1; }
        if (line === 5) { asNote(v); v.title = "Note"; v.line_number = 5; v.severity = "minor"; }
        if (line === 9) { v.title = "Shared"; v.line_number = 1; v.severity = "minor"; v.tier = "observation"; v.duplicate_of = byLine.get(5); }
      }
    }
    return answer;
  }, ["a.txt"]);
  writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(9));
  f.change.coverage.set("a.txt", makeLineSet([1, 5, 9]));
  f.config.severityThreshold = "minor";
  f.config.blockOnSeverity = "major";
  const r = await runStagedReview(f.args);
  expect(r.missing).toEqual([]);
  expect(r.report.findings.map((finding) => [finding.title, finding.severity])).toEqual([["Shared", "major"]]);
  expect((r.report.observations ?? []).map((o) => [o.title, o.severity])).toEqual([["Note", "minor"]]);
  expect(r.report.verdict).toBe("blocked");
});
// Three finder candidates on lines 1, 5 and 9 of a.txt, verified in one batch.
// Each verdict starts as a hidden nitpick finding titled by its slot (1..3); `edit`
// shapes it, with `id` giving the verdict id of another slot.
async function foldCase(edit: (v: VerifyVerdict, line: number, id: (line: number) => string) => void, threshold: "minor" | "major" = "minor") {
  const phys = (slot: number) => (slot - 1) * 4 + 1;
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = [1, 2, 3].map((slot) => ({ ...candidate("a.txt", `Claim ${slot}`), line_number: phys(slot), evidence: [{ file_path: "a.txt", line_number: phys(slot), quote: "unsafe operation" }] }));
    if (answer.version === "verify-2") {
      const bySlot = new Map(brief.batch!.candidates.map((c) => [c.kind === "finder" ? (c.candidate.line_number - 1) / 4 + 1 : 0, c.id]));
      for (const v of answer.verdicts) {
        const c = brief.batch!.candidates.find((c) => c.id === v.id)!;
        const slot = c.kind === "finder" ? (c.candidate.line_number - 1) / 4 + 1 : 0;
        Object.assign(v, { line_number: phys(slot), title: `Claim ${slot}`, severity: "nitpick" });
        edit(v, slot, (other) => bySlot.get(other)!);
      }
    }
    return answer;
  }, ["a.txt"]);
  writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(9));
  f.change.coverage.set("a.txt", makeLineSet([1, 5, 9]));
  f.config.severityThreshold = threshold;
  f.config.blockOnSeverity = "major";
  const r = await runStagedReview(f.args);
  expect(r.missing).toEqual([]);
  const shown = (list: { title: string; severity: string }[] | undefined) => (list ?? []).map((x) => [x.title, x.severity]);
  return { r, findings: shown(r.report.findings), observations: shown(r.report.observations), saved: shown(r.submission.findings.filter((x) => x.severity !== "nitpick")) };
}
it("carries a major along a chain of counted duplicates to the last survivor", async () => {
  const { r, findings, saved } = await foldCase((v, line, id) => {
    if (line === 1) { v.severity = "major"; v.duplicate_of = id(2); }
    if (line === 2) { v.severity = "minor"; v.duplicate_of = id(3); }
    if (line === 3) v.severity = "minor";
  });
  expect(findings).toEqual([["Claim 3", "major"]]);
  expect(saved).toEqual([["Claim 3", "major"]]);
  expect(r.report.verdict).toBe("blocked");
});
it("never raises a counted finding with the severity of an observation folded into it", async () => {
  const { r, findings, observations } = await foldCase((v, line, id) => {
    if (line === 1) v.severity = "minor";
    if (line === 2) { v.severity = "major"; v.tier = "observation"; v.duplicate_of = id(1); }
  });
  expect(findings).toEqual([["Claim 1", "minor"]]);
  expect(observations).toEqual([]);
  expect(r.report.verdict).toBe("passed");
});
it("never raises an observation with the severity of an observation folded into it", async () => {
  const { r, findings, observations } = await foldCase((v, line, id) => {
    if (line === 1) asNote(v).severity = "minor";
    if (line === 2) { v.severity = "major"; v.tier = "observation"; v.duplicate_of = id(1); }
  });
  expect(findings).toEqual([]);
  expect(observations).toEqual([["Claim 1", "minor"]]);
  expect(r.report.verdict).toBe("passed");
});
it.each([false, true])("never raises a counted finding with the severity of an observation sharing its key, folded: %s", async (folded) => {
  const { r, findings, observations, saved } = await foldCase((v, line, id) => {
    if (line === 1) { v.title = "Shared"; v.severity = "minor"; if (folded) v.duplicate_of = id(2); }
    if (line === 2 && folded) v.severity = "minor";
    if (line === 3) { asNote(v); v.title = "Shared"; v.line_number = 1; v.severity = "major"; }
  });
  expect(findings).toEqual(folded ? [["Claim 2", "minor"]] : [["Shared", "minor"]]);
  expect(observations).toEqual([]);
  expect(saved).toEqual(folded ? [["Claim 2", "minor"]] : [["Shared", "minor"]]);
  expect(r.report.verdict).toBe("passed");
});
it("never folds a counted major into a below-floor finding whose key an observation shares", async () => {
  const { r, findings } = await foldCase((v, line, id) => {
    if (line === 1) { v.severity = "major"; v.duplicate_of = id(2); }
    if (line === 2) { v.title = "Shared"; v.severity = "minor"; v.confidence = 0.6; }
    if (line === 3) { asNote(v); v.title = "Shared"; v.line_number = 5; v.severity = "minor"; }
  });
  expect(findings).toEqual([["Claim 1", "major"]]);
  expect(r.report.verdict).toBe("blocked");
});
it("hides a counted minor finding that only a major observation sharing its key lifted over the threshold", async () => {
  const { r, findings, observations } = await foldCase((v, line) => {
    if (line === 1) { v.title = "Shared"; v.severity = "minor"; }
    if (line === 3) { asNote(v); v.title = "Shared"; v.line_number = 1; v.severity = "major"; }
  }, "major");
  expect(findings).toEqual([]);
  expect(observations).toEqual([]);
  // The hidden minor finding and the nitpick on line 2, as a replay counts them.
  expect(r.report.below_threshold).toBe(2);
  expect(r.hidden.map((f) => [f.title, f.severity])).toEqual([["Shared", "minor"], ["Claim 2", "nitpick"]]);
  expect(r.report.verdict).toBe("passed");
});
it("lets a stopped session leave the budget queue while another session holds the lock", async () => {
  const budgetState = { pending: Promise.resolve(), refused: false };
  const f = fixture(["a.txt"]);
  const reviewer: ModelReviewer = { kind: "model", model: "fixture", maxOutputTokens: 4096, async complete() { return reply({ version: 2, change_id: f.change.id, summary: "Nothing.", findings: [], dropped: [] }); } };
  const open = (role: "finder:u1:local" | "finder:u1:contracts", authorize: () => Promise<boolean>) => modelSession({ reviewer, role, shared: [], budgetState, box: { snapshotDir: f.dir, change: f.change, secrets: [], graph: null, graphNote: null }, now: () => Date.now(), budget: { deadlineMs: 60_000, authorize } });
  const holder = open("finder:u1:local", () => new Promise<boolean>(() => {}));
  const waiter = open("finder:u1:contracts", async () => true);
  const holding = holder.send("first");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const waiting = waiter.send("second");
  await new Promise((resolve) => setTimeout(resolve, 0));
  waiter.kill();
  const outcome = await Promise.race([waiting.then(() => "returned", () => "returned"), new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), 300))]);
  expect(outcome).toBe("returned");
  holder.kill();
  await holding.catch(() => undefined);
});
it.each([
  ["keeps a duplicate finding when its survivor is below the confidence floor", "below confidence"],
  ["keeps a duplicate finding when its survivor is below the severity threshold", "below severity"],
  ["folds a duplicate finding when its survivor is visible at the same tier", "a visible finding"],
])("%s", async (_name, condition) => {
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = [candidate(brief.unit!.files[0]!, "First claim"), { ...candidate(brief.unit!.files[0]!, "Second claim"), category: "security" }];
    if (answer.version === "verify-2") {
      const [survivor, duplicate] = answer.verdicts;
      if (condition === "below confidence") survivor!.confidence = 0.6;
      if (condition === "below severity") survivor!.severity = "minor";
      duplicate!.confidence = 0.95;
      duplicate!.duplicate_of = survivor!.id;
    }
    return answer;
  }, ["a.txt"]);
  f.args.confidenceFloor = 0.7;
  f.config.severityThreshold = "major";
  const r = await runStagedReview(f.args);
  expect(r.report.findings.map((finding) => finding.title)).toEqual([condition === "a visible finding" ? "First claim" : "Second claim"]);
});

// B4's real briefs must be exercised after they replace the contract stubs.
const probe = fixture(["a.txt"]);
let briefsBuilt = false;
try { buildFindBrief({ change: probe.change, scan: probe.scan, config: probe.config, lenses: [], secrets: [] }, unitsOf(probe.change, hunkRefs(probe.change))[0]!, "local"); briefsBuilt = true; } catch (error) { if (!(error instanceof Error) || !error.message.includes("not built yet")) throw error; }
it.skipIf(!briefsBuilt)("accepts the real find and verify briefs through a model provider", async () => {
  const f = setup();
  const shared = { change: f.change, scan: f.scan, config: f.config, lenses: [], secrets: [] };
  f.args.findBrief = (unit, pass) => {
    const brief = buildFindBrief(shared, unit, pass);
    f.realBriefs.set(brief.text, { unit, pass });
    return brief;
  };
  f.args.verifyBrief = (batch) => {
    const brief = buildVerifyBrief(shared, batch);
    f.realBriefs.set(brief.text, { batch });
    return brief;
  };
  const r = await runStagedReview(f.args);
  expect(r.missing).toEqual([]);
  expect(r.report.findings).toHaveLength(2);
});

it("delivers a hunk the brief left out when the finder did not read it, whatever the finder says it examined", async () => {
  const f = setup();
  // The brief carries b.txt but not a.txt, as a hunk over the diff budget leaves the brief.
  f.args.findBrief = (unit, pass) => ({ text: JSON.stringify({ unit, pass }), diffFiles: new Set(unit.files.filter((file) => file !== "a.txt")), carried: unit.hunks.filter((h) => h.path !== "a.txt") });
  const r = await runStagedReview(f.args);
  const finderRounds = r.rounds.filter((round) => round.by.startsWith("finder:") && round.by.endsWith(":all"));
  expect(finderRounds.length).toBeGreaterThan(0);
  expect(finderRounds.every((round) => round.delivered.length > 0 && round.delivered.every((h) => h.path === "a.txt"))).toBe(true);
  expect(r.missing).toEqual([]);
  expect(r.report.findings).toHaveLength(2);
});

// Additional failure cases: observations disappear below the findings'
// threshold, refuted duplicates lose provenance, a refusal restarts calls.
it("shows observations below the findings' severity threshold", async () => {
  const f = setup((answer) => { if (answer.version === "verify-2") answer.verdicts.forEach((v) => { asNote(v).severity = "nitpick"; }); return answer; });
  f.config.severityThreshold = "major";
  const r = await runStagedReview(f.args);
  expect(r.report.observations).toHaveLength(2);
  expect(r.report.below_threshold).toBe(0);
  expect(r.submission.findings).toEqual([]);
});
it("rejects refuted duplicates before accepting a corrected verdict", async () => {
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = [candidate(brief.unit!.files[0]!, "First claim"), { ...candidate(brief.unit!.files[0]!, "Second claim"), category: "security" }];
    if (answer.version === "verify-2" && _request.purpose === "verify") { answer.verdicts[1]!.verdict = "refuted"; answer.verdicts[1]!.duplicate_of = answer.verdicts[0]!.id; }
    return answer;
  });
  const r = await runStagedReview(f.args);
  expect(r.rounds.some((round) => round.errors.some((e) => e.includes("both candidates must be confirmed")))).toBe(true);
  expect(r.report.findings.every((f) => f.found_by === undefined)).toBe(true);
});
it("makes no new calls after a budget refusal and keeps it in missing work", async () => {
  const f = setup(undefined, ["a.txt", "b.txt", "c.txt", "d.txt"]);
  f.refuse();
  const r = await runStagedReview(f.args);
  expect(r.usage.calls.some((c) => c.outcome === "refused")).toBe(true);
  expect(r.sessions.some((s) => s.role.endsWith("retry1"))).toBe(false);
  expect(r.missing.join(" ")).toContain("budget refused");
  expect(f.requests.some((r) => r.purpose === "verify")).toBe(false);
  expect(f.budgets).toHaveLength(1);
});

// A host that keeps money for verification refuses find calls past a
// threshold. That refusal stops the finders only: the verifiers still run,
// each of their calls is still put to the host, and the units the finders
// never reached stay in missing work.
it("still verifies what the finders found after the budget refuses a find call", async () => {
  const f = setup(undefined, ["a.txt", "b.txt", "c.txt", "d.txt"]);
  let finds = 0;
  f.budgetBy((call) => call.reviewer.startsWith("finder:") ? ++finds <= 2 : true);
  const r = await runStagedReview(f.args);
  expect(r.usage.calls.filter((c) => c.outcome === "refused").every((c) => c.reviewer.startsWith("finder:"))).toBe(true);
  expect(r.usage.calls.some((c) => c.outcome === "refused")).toBe(true);
  expect(f.requests.some((request) => request.purpose === "verify")).toBe(true);
  expect(f.budgets.filter((call) => call.reviewer.startsWith("verifier:")).length).toBeGreaterThan(0);
  expect(r.report.findings.length).toBeGreaterThan(0);
  expect(r.missing.join(" ")).toContain("budget refused");
  expect(r.missing.some((line) => / was not (?:started|examined by )/.test(line))).toBe(true);
  expect(r.missing.some((line) => line.includes("were not verified"))).toBe(false);
});

// The refused finder's own turn has not returned yet when another finder
// finishes: its pool worker must still not open the next finder session.
it("opens no finder session once a finder call was refused, before the refused session returns", async () => {
  // The approved finders answer after the refusal, so their workers look for
  // the next job only once the budget has refused.
  let markRefused!: () => void;
  const refused = new Promise<void>((resolve) => { markRefused = resolve; });
  const f = setup(async (answer) => {
    if (answer.version === "find-3") await refused;
    return answer;
  }, ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]);
  f.budgetBy((call) => {
    if (call.reviewer !== "finder:u4:all") return true;
    markRefused();
    return false;
  });
  const open = f.args.openSession;
  const roles: string[] = [];
  const approved = new Set(["finder:u1:all", "finder:u2:all", "finder:u3:all"]);
  let ended = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  f.args.openSession = (role) => {
    roles.push(role);
    const session = open(role);
    return {
      send: async (text) => {
        const turn = await session.send(text);
        if (role === "finder:u4:all" && turn.failure?.startsWith("budget refused")) await held;
        return turn;
      },
      attempts: session.attempts,
      kill: () => session.kill?.(),
      close: async () => {
        await session.close();
        if (approved.has(role) && ++ended === approved.size) setImmediate(release);
      },
    };
  };
  const r = await runStagedReview(f.args);
  expect(r.usage.calls.filter((c) => c.outcome === "refused").map((c) => c.reviewer)).toEqual(["finder:u4:all"]);
  expect(roles.filter((role) => role.startsWith("finder:u5:"))).toEqual([]);
  expect(r.missing.some((line) => line.startsWith("unit u5 was not started"))).toBe(true);
});

it("still verifies other units' findings after the budget refuses a finder correction round", async () => {
  let markRefused!: () => void;
  const correctionRefused = new Promise<void>((resolve) => { markRefused = resolve; });
  const f = setup(async (answer, request) => {
    if (answer.version === "find-3") {
      if (request.callId === "finder:u1:all-1") {
        answer.examined = [];
        return answer;
      }
      // Let the other initial finders answer only after u1:all's correction round is refused.
      await correctionRefused;
    }
    return answer;
  }, ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]);
  f.budgetBy((call) => {
    if (call.reviewer === "finder:u1:all" && call.purpose === "correction") {
      markRefused();
      return false;
    }
    return true;
  });
  const r = await runStagedReview(f.args);
  expect(r.usage.calls).toContainEqual(expect.objectContaining({ reviewer: "finder:u1:all", purpose: "correction", outcome: "refused" }));
  expect(f.requests.some((request) => request.purpose === "verify")).toBe(true);
  expect(r.report.findings.map((finding) => finding.file_path)).toContain("b.txt");
  expect(r.missing.join(" ")).toContain("budget refused");
  expect(r.missing.some((line) => line.startsWith("unit u5 was not started"))).toBe(true);
  expect(r.missing.some((line) => line.includes("were not verified"))).toBe(false);
});

it("stops verification when the budget refuses a verifier call after a finder refusal", async () => {
  let markRefused!: () => void;
  const finderRefused = new Promise<void>((resolve) => { markRefused = resolve; });
  // The first file fills the first batch, so the next two share the second.
  const f = setup(async (answer, _request, brief) => {
    if (answer.version === "find-3") {
      await finderRefused;
      if (brief.unit!.id === "u1") answer.candidates = sixOn("a.txt");
    }
    return answer;
  }, ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]);
  f.budgetBy((call) => {
    if (call.reviewer === "finder:u4:all") {
      markRefused();
      return false;
    }
    return call.reviewer !== "verifier:2";
  });
  const r = await runStagedReview(f.args);
  const refused = r.usage.calls.filter((c) => c.outcome === "refused").map((c) => c.reviewer);
  expect(refused).toContain("finder:u4:all");
  expect(refused).toContain("verifier:2");
  expect(r.sessions.some((s) => s.role === "verifier:2:retry1")).toBe(false);
  expect(r.report.findings.map((finding) => finding.file_path)).toContain("a.txt");
  expect(r.missing.some((line) => line.includes("candidates k1001, k2001 were not verified"))).toBe(true);
  expect(r.missing.some((line) => line.startsWith("unit u5 was not started"))).toBe(true);
  expect(r.causes.some((c) => c.cause === "budget_refused")).toBe(true);
});

it("opens no verifier session once a verifier call was refused, before the refused session returns", async () => {
  let markRefused!: () => void;
  const refused = new Promise<void>((resolve) => { markRefused = resolve; });
  // Each file fills a batch of its own.
  const f = setup(async (answer, _request, brief) => {
    if (answer.version === "verify-2") await refused;
    else answer.candidates = sixOn(brief.unit!.files[0]!);
    return answer;
  }, ["a.txt", "b.txt", "c.txt", "d.txt"]);
  f.args.sessionConcurrency = 3;
  f.budgetBy((call) => {
    if (call.reviewer !== "verifier:3") return true;
    markRefused();
    return false;
  });
  const open = f.args.openSession;
  const roles: string[] = [];
  const approved = new Set(["verifier:1", "verifier:2"]);
  let ended = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  f.args.openSession = (role) => {
    roles.push(role);
    const session = open(role);
    return {
      send: async (text) => {
        const turn = await session.send(text);
        if (role === "verifier:3" && turn.failure?.startsWith("budget refused")) await held;
        return turn;
      },
      attempts: session.attempts,
      kill: () => session.kill?.(),
      close: async () => {
        await session.close();
        if (approved.has(role) && ++ended === approved.size) setImmediate(release);
      },
    };
  };
  const r = await runStagedReview(f.args);
  expect(r.usage.calls.filter((c) => c.outcome === "refused").map((c) => c.reviewer)).toEqual(["verifier:3"]);
  expect(roles.filter((role) => role === "verifier:4")).toEqual([]);
  expect(r.missing.some((line) => line.startsWith("candidates k3001, k3002, k3003, k3004, k3005, k3006 were not verified"))).toBe(true);
  expect(r.causes.filter((c) => c.cause === "budget_refused").length).toBeGreaterThanOrEqual(2);
});

it("refuses a live finder's next tool-result call without asking authorize after another session was refused", async () => {
  const f = setup();
  const shared: import("../src/usage.js").CallRecord[] = [];
  const budgetState = { pending: Promise.resolve(), refused: false };
  const asked: number[] = [];
  let refused!: () => void;
  const refusal = new Promise<void>((resolve) => { refused = resolve; });
  const invoked: ModelRequest[] = [];
  const reviewer: ModelReviewer = { kind: "model", model: "fixture", maxOutputTokens: 4096, async complete(request) {
    invoked.push(request);
    await refusal;
    return { ...reply(null), message: { text: "", toolCalls: [{ id: "read", name: "read_file", args: { path: "a.txt" } }] } };
  } };
  f.args.openSession = (role) => modelSession({ reviewer, role, shared, budgetState, now: f.args.now, box: { snapshotDir: f.dir, change: f.change, secrets: [], graph: null, graphNote: null }, budget: { deadlineMs: 60_000, authorize: async (call) => {
    asked.push(call.usageSoFar.invoked);
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (asked.length === 2) { refused(); return false; }
    return true;
  } } });
  const r = await runStagedReview(f.args);
  expect(asked).toEqual([0, 1]);
  expect(invoked).toHaveLength(1);
  expect(r.usage.calls.filter((call) => call.reviewer === invoked[0]!.callId.slice(0, -2)).map((call) => call.outcome)).toEqual(["ok", "refused"]);
});

it("kills a timed-out finder before awaiting its close so cleanup cannot consume verifier time", async () => {
  const f = setup(undefined, ["a.txt"]);
  const order: string[] = [];
  let opened = 0;
  const open = f.args.openSession;
  f.args.openSession = (role) => {
    if (++opened > 1) return open(role);
    let killed = false;
    let release!: () => void;
    const gone = new Promise<void>((resolve) => { release = resolve; });
    return {
      send: async () => ({ finalText: "", calls: [], usage: { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null }, sessionId: null, failure: TIMED_OUT }),
      kill: () => { killed = true; order.push("kill"); release(); },
      close: async () => { order.push("close"); if (!killed) setTimeout(release, 20); await gone; },
    };
  };
  await runStagedReview(f.args);
  expect(order).toEqual(["kill", "close"]);
  expect(f.requests.some((r) => r.purpose === "verify")).toBe(true);
});

it("names the time cap first in missing when a finder session hit it, in the caller's words", async () => {
  const f = setup();
  const cap = "the reviewer timed out and was stopped at the 1 second cap; pass --timeout <seconds> to allow more";
  f.args.timedOut = cap;
  const open = f.args.openSession;
  let opened = 0;
  f.args.openSession = (role) => {
    if (++opened > 1) return open(role);
    return { send: async () => ({ finalText: "", calls: [], usage: { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null }, sessionId: null, failure: TIMED_OUT }), kill: () => {}, close: async () => {} };
  };
  const r = await runStagedReview(f.args);
  expect(r.missing[0]).toBe(cap);
  expect(r.missing.filter((line) => line === cap)).toHaveLength(1);
  expect(r.sessions[0]!.failure).toBe(cap);
});

it("names the finders' half of the cap when only a finder hit its deadline", async () => {
  const f = setup();
  const cap = "the reviewer timed out and was stopped at the 1 second cap; pass --timeout <seconds> to allow more";
  const half = "the reviewer timed out and was stopped at the finders' half of the 1 second cap; pass --timeout <seconds> to allow more";
  f.args.timedOut = cap;
  f.args.findTimedOut = half;
  const open = f.args.openSession;
  let opened = 0;
  f.args.openSession = (role) => {
    if (++opened > 1) return open(role);
    return { send: async () => ({ finalText: "", calls: [], usage: { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null }, sessionId: null, failure: TIMED_OUT }), kill: () => {}, close: async () => {} };
  };
  const r = await runStagedReview(f.args);
  expect(r.missing[0]).toBe(half);
  expect(r.missing).not.toContain(cap);
  expect(r.sessions[0]!.failure).toBe(half);
});

it("takes the verifier's category for a confirmed scanner finding", async () => {
  const f = setup((answer) => {
    if (answer.version === "find-3") answer.candidates = [];
    if (answer.version === "verify-2") answer.verdicts.forEach((v) => { v.category = "performance"; });
    return answer;
  }, ["a.txt"]);
  f.scan.candidates.push(scanner("a.txt"));
  const r = await runStagedReview(f.args);
  expect(r.report.findings[0]).toMatchObject({ candidate: "c1", category: "performance" });
});

// A host write failure must stop the run, rather than becoming a retry.
it("propagates a failed started-event writer and closes every session", async () => {
  const f = setup(undefined, ["a.txt", "b.txt", "c.txt", "d.txt"]);
  f.args.onStarted = (role) => { if (role === "finder:u4:all") throw new Error("host writer failed"); };
  await expect(runStagedReview(f.args)).rejects.toThrow("host writer failed");
  expect(f.closed.size).toBe(f.opened.length);
  expect(f.opened).toHaveLength(4);
});

it("drops one unmatched evidence candidate and keeps the other with a complete review", async () => {
  const f = setup((answer) => {
    if (answer.version === "find-3" && answer.candidates.length) answer.candidates.push({ ...candidate(answer.candidates[0]!.file_path, "Unproved defect"), evidence: [{ file_path: answer.candidates[0]!.file_path, line_number: 1, quote: "invented" }] });
    return answer;
  }, ["a.txt"]);
  const r = await runStagedReview(f.args);
  expect(r.report.findings).toHaveLength(1);
  expect(r.missing).toEqual([]);
  expect(completion(r, f).status).toBe("complete");
  expect(r.sessions[0]!.dropped).toContainEqual(expect.objectContaining({ title: "Unproved defect", line_number: 1, reason: "evidence not found" }));
  expect(r.report.low_confidence).toContainEqual(expect.objectContaining({ title: "Unproved defect", reason: "evidence not found" }));
});
it("preserves distinct checkFindAnswer rejection causes in dropped and low_confidence records", async () => {
  const em = String.fromCharCode(0x2014);
  const f = setup((answer) => {
    if (answer.version === "find-3" && answer.candidates.length) {
      const path = answer.candidates[0]!.file_path;
      answer.candidates.push(
        { ...candidate(path, `Bad ${em} title`) },
        { ...candidate(path, "Bad claim"), claim: `Line one\nline two` },
        { ...candidate(path, "Bad location"), line_number: 99, evidence: [{ file_path: path, line_number: 1, quote: "unsafe operation" }] },
        { ...candidate(path, "Reversed range"), line_number: 2, line_end: 1, evidence: [{ file_path: path, line_number: 1, quote: "unsafe operation" }] },
        { ...candidate(path, "Bad quote"), evidence: [{ file_path: path, line_number: 1, quote: "not in snapshot" }] },
      );
    }
    return answer;
  }, ["a.txt"]);
  writeFileSync(join(f.dir, "a.txt"), "unsafe operation\nunsafe operation\n");
  f.change.coverage.set("a.txt", makeLineSet([1, 2]));
  const r = await runStagedReview(f.args);
  expect(r.missing).toEqual([]);
  expect(r.report.findings).toHaveLength(1);
  const dropped = r.sessions[0]!.dropped ?? [];
  expect(dropped).toEqual([
    expect.objectContaining({ title: `Bad ${em} title`, reason: "invalid title" }),
    expect.objectContaining({ title: "Bad claim", reason: "invalid claim" }),
    expect.objectContaining({ title: "Bad location", reason: "invalid location" }),
    expect.objectContaining({ title: "Reversed range", reason: "reversed line range" }),
    expect.objectContaining({ title: "Bad quote", reason: "evidence not found" }),
  ]);
  for (const item of dropped) {
    expect(r.report.low_confidence).toContainEqual(expect.objectContaining({ title: item.title, reason: item.reason }));
  }
});
it("reviews a 130 KB hunk in two parts without an indivisible note", async () => {
  const f = setup((answer) => { if (answer.version === "find-3") answer.candidates = []; return answer; }, ["a.txt"]);
  f.change.coverage.set("a.txt", makeLineSet(Array.from({ length: 2000 }, (_, i) => i + 1)));
  const text = Array.from({ length: 2000 }, (_, i) => `line_${i}_${"x".repeat(61)}`).join("\n") + "\n";
  writeFileSync(join(f.dir, "a.txt"), text);
  f.change.diffs = [{ path: "a.txt", text: "@@ -0,0 +1,2000 @@\n" + text.trimEnd().split("\n").map((row) => `+${row}`).join("\n") + "\n" }];
  f.args.findBrief = (unit, pass) => { const b = buildFindBrief({ change: f.change, scan: f.scan, config: f.config, lenses: [], secrets: [] }, unit, pass); f.realBriefs.set(b.text, { unit, pass }); return b; };
  const r = await runStagedReview(f.args);
  expect(r.sessions.filter((session) => session.role.startsWith("finder:"))).toHaveLength(2);
  expect(r.report.notes ?? []).toEqual([]);
  expect(r.briefCarried.map((h) => h.part?.of)).toEqual([2, 2]);
  expect(completion(r, f).status).toBe("complete");
});

it("keeps a candidate with an unknown lens without failing its verifier batch", async () => {
  const f = setup((answer) => { if (answer.version === "find-3") answer.candidates.forEach((c) => { c.lens = "unknown"; }); return answer; }, ["a.txt"]);
  const r = await runStagedReview(f.args);
  expect(r.report.findings).toHaveLength(1);
  expect(r.submission.findings[0]!.source).toBeNull();
  expect(r.missing).toEqual([]);
});
it("batches a scanner and finder on the same line together among more than six candidates", async () => {
  const f = setup((answer) => {
    if (answer.version === "find-3" && answer.candidates.length) answer.candidates = Array.from({ length: 7 }, (_, i) => ({ ...candidate("a.txt", `Defect ${i}`), line_number: i + 1 }));
    return answer;
  }, ["a.txt"]);
  f.scan.candidates.push(scanner("a.txt"));
  await runStagedReview(f.args);
  const batch = f.requests.filter((r) => r.purpose === "verify").map((r) => JSON.parse(r.messages[1]!.text).batch as VerifyBatch).find((b) => b.candidates.some((c) => c.id === "c1"))!;
  expect(batch.candidates.map((c) => c.id)).toEqual(expect.arrayContaining(["c1", "k1"]));
});
it("preserves a good item in the same batch when another item exhausts prose corrections", async () => {
  const f = setup((answer) => {
    if (answer.version === "find-3" && answer.candidates.length) answer.candidates.push({ ...candidate("a.txt", "Another defect"), category: "security" });
    if (answer.version === "verify-2") answer.verdicts[0]!.problem = "";
    return answer;
  }, ["a.txt"]);
  const r = await runStagedReview(f.args);
  expect(r.report.findings.map((f) => f.title)).toEqual(["Another defect"]);
  // Isolated high-confidence (>= 0.6) unresolved item lands in report.possible (non-blocking).
  expect(r.report.possible).toContainEqual(expect.objectContaining({ title: "Unsafe operation", notes: ["verifier could not disprove or confirm: the verifier exhausted its correction rounds"] }));
});

// Failure cases: accepted sessions accumulate, assembly errors expose array
// offsets, and completion order decides candidate ids.
it("closes an accepted verifier before opening its fresh assembly correction", async () => {
  let corrected = false;
  const f = setup((answer, request) => {
    if (answer.version === "verify-2") {
      answer.verdicts.forEach((v) => { v.verdict = "refuted"; });
      if (!request.callId.includes(":assembly")) answer.verdicts.find((v) => v.id === "c1")!.file_path = "missing.txt";
      else {
        corrected = true;
        expect(f.closed.size).toBe(f.opened.length - 1);
        expect(request.messages[1]!.text).toContain("candidate c1");
        expect(request.messages[1]!.text).not.toContain("dropped[0]");
        expect(request.messages[1]!.text).toContain("Previous answer:");
      }
    }
    return answer;
  }, ["a.txt"]);
  f.scan.candidates.push(scanner("a.txt"));
  const r = await runStagedReview(f.args);
  expect(corrected).toBe(true);
  expect(r.missing).toEqual([]);
  expect(new Set(r.usage.calls.map((call) => call.callId)).size).toBe(r.usage.calls.length);
  expect(f.closed.size).toBe(f.opened.length);
});
it("drops only the offending scanner when its assembly corrections are exhausted", async () => {
  const f = setup((answer) => {
    if (answer.version === "verify-2") {
      const scanner = answer.verdicts.find((v) => v.id === "c1")!;
      scanner.verdict = "refuted";
      scanner.file_path = "missing.txt";
    }
    return answer;
  }, ["a.txt"]);
  f.scan.candidates.push(scanner("a.txt"));
  const r = await runStagedReview(f.args);
  expect(r.report.findings).toHaveLength(1);
  expect(r.report.not_reviewed.map((c) => c.id)).toEqual(["c1"]);
  expect(r.missing).toEqual([]);
  expect(r.isolatedUnchecked).toBe(1);
  expect(r.verdicts.find((v) => v.id === "c1")?.reason).toContain("correction rounds");
});
it("keeps candidate ids and session records stable when finders finish in reverse order", async () => {
  const run = async (reverse: boolean) => {
    const f = setup(async (answer, _request, brief) => {
      if (brief.unit) await new Promise((resolve) => setTimeout(resolve, reverse ? 6 - Number(brief.unit.id.slice(1)) : Number(brief.unit.id.slice(1))));
      return answer;
    }, ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"]);
    const r = await runStagedReview(f.args);
    return { roles: r.sessions.map((s) => s.role), candidates: f.requests.filter((r) => r.purpose === "verify" && !r.callId.startsWith("verifier:reconcile")).flatMap((r) => (JSON.parse(r.messages[1]!.text).batch as VerifyBatch).candidates.map((c) => [c.id, c.kind === "finder" ? c.candidate.file_path : c.candidate.filePath])) };
  };
  expect(await run(true)).toEqual(await run(false));
});

it.each(["a missing file", "an inverted line range"])("drops a finder candidate with %s and completes with the good candidate", async (fault) => {
  const f = setup((answer) => {
    if (answer.version === "find-3" && answer.candidates.length) {
      const bad = candidate("a.txt", "Invalid candidate");
      if (fault === "a missing file") bad.file_path = "missing.txt";
      else { bad.line_number = 2; bad.line_end = 1; }
      answer.candidates.push(bad);
    }
    return answer;
  }, ["a.txt"]);
  const r = await runStagedReview(f.args);
  expect(r.report.findings.map((finding) => finding.title)).toEqual(["Unsafe operation"]);
  expect(r.sessions[0]!.dropped).toContainEqual(expect.objectContaining({ title: "Invalid candidate" }));
  expect(r.rounds.filter((round) => round.by === "finder:u1:all")).toHaveLength(2);
  expect(f.requests.filter((request) => request.purpose === "verify")).toHaveLength(1);
  expect(completion(r, f).status).toBe("complete");
});

it("keeps seven candidates in one batch when the sixth and seventh share a line, with the scanner first", async () => {
  const lines = [1, 5, 9, 13, 17, 21];
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3" && answer.candidates.length) answer.candidates = lines.map((line, i) => ({ ...candidate("a.txt", `Defect ${i}`), line_number: line, evidence: [{ file_path: "a.txt", line_number: line, quote: "unsafe operation" }] }));
    if (answer.version === "verify-2") for (const v of answer.verdicts) {
      const c = brief.batch!.candidates.find((c) => c.id === v.id)!;
      v.line_number = c.kind === "scanner" ? c.candidate.lineStart : c.candidate.line_number;
    }
    return answer;
  }, ["a.txt"]);
  writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(21));
  f.change.coverage.set("a.txt", makeLineSet(lines));
  f.scan.candidates.push({ ...scanner("a.txt"), lineStart: 21, lineEnd: 21 });
  const r = await runStagedReview(f.args);
  const briefs = f.requests.filter((request) => request.purpose === "verify").map((request) => JSON.parse(request.messages[1]!.text).batch as VerifyBatch);
  expect(briefs).toHaveLength(1);
  expect(briefs[0]!.candidates.map((c) => c.id)).toEqual(["k1", "k2", "k3", "k4", "k5", "c1", "k6"]);
  expect(completion(r, f).status).toBe("complete");
});

it("splits twelve scanner candidates on one line into two batches", async () => {
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = [];
    if (answer.version === "verify-2") for (const v of answer.verdicts) {
      const c = brief.batch!.candidates.find((c) => c.id === v.id)!;
      v.line_number = c.kind === "scanner" ? c.candidate.lineStart : c.candidate.line_number;
    }
    return answer;
  }, ["a.txt"]);
  for (let i = 0; i < 12; i++) f.scan.candidates.push({ ...scanner("a.txt"), id: `c${i + 1}`, ruleId: `rule-${i + 1}` });
  const r = await runStagedReview(f.args);
  const briefs = f.requests.filter((request) => request.purpose === "verify").map((request) => JSON.parse(request.messages[1]!.text).batch as VerifyBatch);
  expect(briefs.map((b) => b.candidates.length)).toEqual([6, 6]);
  expect(completion(r, f).status).toBe("complete");
});

it("keeps six scanners and two finders on one line in a single batch so both can name scanner duplicates", async () => {
  const f = setup((answer) => {
    if (answer.version === "find-3" && answer.candidates.length) answer.candidates.push({ ...candidate("a.txt", "Second defect"), category: "security" });
    return answer;
  }, ["a.txt"]);
  for (let i = 0; i < 6; i++) f.scan.candidates.push({ ...scanner("a.txt", `c${i + 1}`), ruleId: `rule-${i + 1}` });
  await runStagedReview(f.args);
  const batches = f.requests.filter((request) => request.purpose === "verify").map((request) => JSON.parse(request.messages[1]!.text).batch as VerifyBatch);
  expect(batches.map((b) => b.candidates.map((c) => c.id))).toEqual([["c1", "c2", "c3", "c4", "c5", "c6", "k1", "k2"]]);
});

it("corrects a scanner refutation with an em dash in its existing verifier session", async () => {
  const f = setup((answer, request) => {
    if (answer.version === "find-3") answer.candidates = [];
    else for (const v of answer.verdicts) {
      v.verdict = "refuted";
      v.reason = request.purpose === "verify" ? `The input is checked ${String.fromCharCode(0x2014)} the operation is safe.` : "The input is checked before this operation.";
    }
    return answer;
  }, ["a.txt"]);
  f.scan.candidates.push(scanner("a.txt"));
  const r = await runStagedReview(f.args);
  expect(r.sessions.filter((s) => s.role.startsWith("verifier:")).map((s) => s.role)).toEqual(["verifier:1"]);
  expect(r.rounds[0]!.errors).toContain("candidate c1.reason: has an em dash; use a comma, a colon or a full stop");
  expect(r.submission.dropped).toHaveLength(1);
  expect(completion(r, f).status).toBe("complete");
});

// Failure cases: a sentence over the length the brief asks for sends a
// finder or a verifier back by itself, so a verifier that runs out of rounds
// drops a real bug; or the length rule, kept as a note, stops riding along on
// a round another error forces.
const LONG = "The handler reads the user id from the request and passes it straight into the query builder without any check, so a caller can read another account.";
const correctionTexts = (f: ReturnType<typeof setup>) => f.requests.map((request) => request.messages.at(-1)!.text).filter((text) => text.includes("Your answer failed these checks"));
it("accepts a finder claim and a verifier problem with one long sentence, with no correction round", async () => {
  const f = setup((answer) => {
    if (answer.version === "find-3") for (const c of answer.candidates) c.claim = LONG;
    else for (const v of answer.verdicts) v.problem = LONG;
    return answer;
  }, ["a.txt"]);
  const r = await runStagedReview(f.args);
  expect(r.rounds).toEqual([]);
  expect(r.sessions.map((s) => s.rounds)).toEqual(r.sessions.map(() => 1));
  expect(f.requests.filter((request) => request.purpose === "verify").some((request) => request.messages[1]!.text.includes(LONG))).toBe(true);
  expect(r.submission.findings.map((x) => x.problem)).toEqual([LONG]);
  expect(completion(r, f).status).toBe("complete");
});
it("sends one correction round for an em dash beside a long sentence, and lists the long sentence as a note", async () => {
  const f = setup((answer, request) => {
    if (answer.version === "verify-2") for (const v of answer.verdicts) {
      v.problem = LONG;
      if (!request.messages.some((m) => m.text.includes("Your answer failed these checks"))) v.fix = `Validate the input ${String.fromCharCode(0x2014)} always.`;
    }
    return answer;
  }, ["a.txt"]);
  const r = await runStagedReview(f.args);
  expect(r.rounds.map((round) => [round.by, round.errors])).toEqual([["verifier:1", ["candidate k1.fix: has an em dash; use a comma, a colon or a full stop"]]]);
  expect(correctionTexts(f)).toHaveLength(1);
  expect(correctionTexts(f)[0]).toContain("candidate k1.problem: sentence 1 has 27 words; the limit is 20");
  expect(r.submission.findings.map((x) => x.problem)).toEqual([LONG]);
  expect(completion(r, f).status).toBe("complete");
});

// Failure cases: duplicate chains show twice, or possible observations become defects.
it.each([false, true])("drops possible items linked to counted findings in either direction: %s", async (reverse) => {
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = [candidate(brief.unit!.files[0]!, "Counted"), { ...candidate(brief.unit!.files[0]!, "Possible"), category: "security" }];
    if (answer.version === "verify-2") {
      const [counted, possible] = answer.verdicts;
      possible!.confidence = 0.6;
      if (reverse) counted!.duplicate_of = possible!.id;
      else possible!.duplicate_of = counted!.id;
    }
    return answer;
  }, ["a.txt"]);
  const r = await runStagedReview(f.args);
  expect(r.report.findings).toHaveLength(1);
  expect(r.report.possible).toEqual([]);
});
it("puts an observation-tier item at 0.6 under the floor with its reason", async () => {
  const f = setup((answer) => {
    if (answer.version === "verify-2") answer.verdicts.forEach((v) => { asNote(v).confidence = 0.6; });
    return answer;
  }, ["a.txt"]);
  const r = await runStagedReview(f.args);
  expect(r.report.possible).toEqual([]);
  expect(r.report.observations).toEqual([]);
  expect(r.report.low_confidence).toEqual([expect.objectContaining({ confidence: 0.6, reason: "observation under the floor" })]);
});
it("does not block on a critical possible item", async () => {
  const f = setup((answer) => {
    if (answer.version === "verify-2") answer.verdicts.forEach((v) => { v.confidence = 0.6; v.severity = "critical"; });
    return answer;
  }, ["a.txt"]);
  f.config.blockOnSeverity = "major";
  const r = await runStagedReview(f.args);
  expect(r.report.possible).toHaveLength(1);
  expect(r.report.verdict).toBe("passed");
});
it.each([false, true])("drops a possible item linked to a shown observation in either direction: %s", async (reverse) => {
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = [{ ...candidate(brief.unit!.files[0]!, "Observation"), category: "style" }, candidate(brief.unit!.files[0]!, "Possible")];
    if (answer.version === "verify-2") {
      const [observation, possible] = answer.verdicts;
      asNote(observation!);
      possible!.confidence = 0.6;
      if (reverse) observation!.duplicate_of = possible!.id;
      else possible!.duplicate_of = observation!.id;
    }
    return answer;
  }, ["a.txt"]);
  const r = await runStagedReview(f.args);
  expect(r.report.observations).toHaveLength(1);
  expect(r.report.possible).toEqual([]);
});

// Failure cases: the severity filter loses under-floor observations or the
// visible check restores possible defects that the primary filter hid.
it("keeps an observation under the confidence and severity floors in low_confidence", async () => {
  const f = setup((answer) => {
    if (answer.version === "verify-2") answer.verdicts.forEach((v) => { asNote(v); v.confidence = 0.6; v.severity = "nitpick"; });
    return answer;
  }, ["a.txt"]);
  f.config.severityThreshold = "major";
  const r = await runStagedReview(f.args);
  expect(r.report.possible).toEqual([]);
  expect(r.report.low_confidence).toEqual([expect.objectContaining({ confidence: 0.6, reason: "observation under the floor" })]);
});
it("retains a low-confidence trace when severity hides a possible defect", async () => {
  const f = setup((answer) => {
    if (answer.version === "verify-2") answer.verdicts.forEach((v) => { v.confidence = 0.6; v.severity = "minor"; });
    return answer;
  }, ["a.txt"]);
  f.config.severityThreshold = "major";
  const r = await runStagedReview(f.args);
  expect(r.report.possible).toEqual([]);
  expect(r.report.low_confidence).toEqual([expect.objectContaining({ confidence: 0.6, floor: 0.7 })]);
  expect(r.report.below_threshold).toBe(0);
});

// Duplicate ownership must cover possible components and capped observations.
it.each([false, true])("folds linked possible items by severity then confidence, reversed: %s", async (reverse) => {
  const cats = ["bug", "security", "performance", "maintainability"] as const;
  const f = setup((answer) => {
    if (answer.version === "find-3" && answer.candidates.length) answer.candidates = ["Minor", "Major", "Best", "Separate"].map((title, i) => ({ ...candidate("a.txt", title), category: cats[i]! }));
    if (answer.version === "verify-2") {
      const [minor, major, best, separate] = answer.verdicts;
      minor!.severity = "minor"; minor!.confidence = 0.65;
      major!.severity = "major"; major!.confidence = 0.55;
      best!.severity = "major"; best!.confidence = 0.6;
      separate!.confidence = 0.6;
      if (reverse) { best!.duplicate_of = major!.id; major!.duplicate_of = minor!.id; }
      else { minor!.duplicate_of = major!.id; major!.duplicate_of = best!.id; }
    }
    return answer;
  }, ["a.txt"]);
  const r = await runStagedReview(f.args);
  expect(r.missing).toEqual([]);
  expect(r.report.possible.map((f) => f.title).sort()).toEqual(["Best", "Separate"]);
});
it("drops a possible duplicate of the thirteenth observation omitted by the cap", async () => {
  const lines = Array.from({ length: 14 }, (_, i) => i * 4 + 1);
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3" && answer.candidates.length) answer.candidates = [
      ...Array.from({ length: 13 }, (_, i) => ({ ...candidate("a.txt", `Observation ${i}`), line_number: lines[i]!, evidence: [{ file_path: "a.txt", line_number: lines[i]!, quote: "unsafe operation" }] })),
      { ...candidate("a.txt", "Possible"), line_number: lines[13]!, evidence: [{ file_path: "a.txt", line_number: lines[13]!, quote: "unsafe operation" }] },
    ];
    if (answer.version === "verify-2") {
      const omitted = answer.verdicts.find((v) => v.title === "Observation 12");
      for (const v of answer.verdicts) {
        const c = brief.batch!.candidates.find((x) => x.id === v.id)!;
        v.line_number = c.kind === "finder" ? c.candidate.line_number : 1;
        if (v.title === "Possible" && omitted) { v.confidence = 0.6; v.duplicate_of = omitted.id; }
        else asNote(v).confidence = v === omitted ? 0.8 : 0.9;
      }
    }
    return answer;
  }, ["a.txt"]);
  writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(lines.at(-1)!));
  f.change.coverage.set("a.txt", makeLineSet(lines));
  const r = await runStagedReview(f.args);
  expect(r.missing).toEqual([]);
  expect(r.report.observations).toHaveLength(12);
  expect(r.report.observations_omitted).toBe(1);
  expect(r.report.possible).toEqual([]);
});
it.each([[false, 0.6], [true, 0.6], [false, 0.45], [true, 0.45]] as const)("does not list a folded under-floor observation as low confidence, reversed: %s, confidence: %s", async (reverse, confidence) => {
  const f = setup((answer) => {
    if (answer.version === "find-3") answer.candidates = [candidate("a.txt", "Counted"), { ...candidate("a.txt", "Low observation"), category: "style" }];
    if (answer.version === "verify-2") {
      const [counted, observation] = answer.verdicts;
      asNote(observation!).confidence = confidence;
      if (reverse) counted!.duplicate_of = observation!.id;
      else observation!.duplicate_of = counted!.id;
    }
    return answer;
  }, ["a.txt"]);
  const r = await runStagedReview(f.args);
  expect(r.report.findings).toHaveLength(1);
  expect(r.report.possible).toEqual([]);
  expect(r.report.low_confidence).toEqual([]);
});

// Hidden possible traces remain only when no displayed item owns their chain.
it.each([false, true])("removes a hidden possible trace only when folded into a counted finding, duplicate: %s", async (duplicate) => {
  const f = setup((answer) => {
    if (answer.version === "find-3") answer.candidates = [candidate("a.txt", "Counted"), { ...candidate("a.txt", "Hidden possible"), category: "security" }];
    if (answer.version === "verify-2") {
      const [counted, possible] = answer.verdicts;
      possible!.confidence = 0.6;
      possible!.severity = "nitpick";
      if (duplicate) possible!.duplicate_of = counted!.id;
    }
    return answer;
  }, ["a.txt"]);
  f.config.severityThreshold = "major";
  const r = await runStagedReview(f.args);
  expect(r.missing).toEqual([]);
  expect(r.report.findings.map((f) => f.title)).toEqual(["Counted"]);
  expect(r.report.possible).toEqual([]);
  expect(r.report.low_confidence).toEqual(duplicate ? [] : [{ title: "Hidden possible", file_path: "a.txt", confidence: 0.6, floor: 0.7 }]);
});

// Trace fields omit line numbers, so matching must preserve unrelated twins.
it.each(["finding", "observation"] as const)("keeps the twin hidden item's trace when one item folds, tier: %s", async (tier) => {
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3" && answer.candidates.length) answer.candidates = [1, 5, 9].map((line) => ({ ...candidate("a.txt", line === 1 ? "Counted" : "Twin"), line_number: line, evidence: [{ file_path: "a.txt", line_number: line, quote: "unsafe operation" }] }));
    if (answer.version === "verify-2") {
      const counted = answer.verdicts.find((v) => v.title === "Counted")!;
      for (const v of answer.verdicts) {
        const c = brief.batch!.candidates.find((c) => c.id === v.id)!;
        v.line_number = c.kind === "finder" ? c.candidate.line_number : 1;
        if (v.line_number > 1) { v.confidence = 0.6; v.severity = "nitpick"; }
        if (v.line_number === 5) { v.duplicate_of = counted.id; v.tier = tier; }
      }
    }
    return answer;
  }, ["a.txt"]);
  writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(9));
  f.change.coverage.set("a.txt", makeLineSet([1, 5, 9]));
  f.config.severityThreshold = "major";
  const r = await runStagedReview(f.args);
  expect(r.missing).toEqual([]);
  expect(r.report.findings.map((f) => f.title)).toEqual(["Counted"]);
  expect(r.report.possible).toEqual([]);
  expect(r.report.low_confidence).toEqual([{ title: "Twin", file_path: "a.txt", confidence: 0.6, floor: 0.7 }]);
});
it.each([false, true])("a shown possible item leaves a same-looking hidden item's trace, folded: %s", async (folded) => {
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3" && answer.candidates.length) answer.candidates = [1, 5, 9].map((line) => ({ ...candidate("a.txt", line === 9 ? "Counted" : "Twin"), line_number: line, evidence: [{ file_path: "a.txt", line_number: line, quote: "unsafe operation" }] }));
    if (answer.version === "verify-2") {
      const counted = answer.verdicts.find((v) => v.title === "Counted")!;
      for (const v of answer.verdicts) {
        const c = brief.batch!.candidates.find((c) => c.id === v.id)!;
        v.line_number = c.kind === "finder" ? c.candidate.line_number : 1;
        if (v.line_number < 9) v.confidence = 0.6;
        if (v.line_number === 5) v.severity = "nitpick";
        if (v.line_number === 1 && folded) Object.assign(v, { duplicate_of: counted.id, same_fix: "Check the input once before line 1." });
      }
    }
    return answer;
  }, ["a.txt"]);
  writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(9));
  f.change.coverage.set("a.txt", makeLineSet([1, 5, 9]));
  f.config.severityThreshold = "major";
  const r = await runStagedReview(f.args);
  expect(r.missing).toEqual([]);
  expect(r.report.findings.map((f) => f.title)).toEqual(["Counted"]);
  expect(r.report.possible.map((f) => f.line_number)).toEqual(folded ? [] : [1]);
  expect(r.report.low_confidence).toEqual([{ title: "Twin", file_path: "a.txt", confidence: 0.6, floor: 0.7 }]);
});

it("clips a snapshot-only file's delivery to its own measured part", async () => {
  const f = setup((answer) => { if (answer.version === "find-3") answer.candidates = []; return answer; }, ["a.txt"]);
  const text = Array.from({ length: 9000 }, (_, i) => `distinct_${i + 1}`).join("\n") + "\n";
  writeFileSync(join(f.dir, "a.txt"), text);
  f.change.coverage.set("a.txt", makeLineSet(Array.from({ length: 9000 }, (_, i) => i + 1)));
  f.change.diffs = [];
  f.args.findBrief = (unit, pass) => ({ text: JSON.stringify({ unit, pass }), diffFiles: new Set(), carried: [] });
  const r = await runStagedReview(f.args);
  const refs = obligations(f.change, () => text);
  expect(refs.length).toBeGreaterThanOrEqual(3);
  const second = r.rounds.filter((round) => round.by === "finder:u2:all");
  expect(second).toHaveLength(1);
  expect(second[0]!.delivered).toHaveLength(1);
  expect(second[0]!.delivered[0]).toMatchObject({ start: refs[1]!.start, end: refs[1]!.end });
  const coverage = readCoverage({ change: f.change, obligations: refs, briefCarried: r.briefCarried, delivered: r.delivered, trace: [] });
  expect(coverage.unread).toEqual([]);
  expect(coverage.given).toHaveLength(refs.length);
  expect(coverage.given!.every((g) => g.by === "page")).toBe(true);
});
it("carries only nearby parts in a verifier brief for part three", async () => {
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = brief.unit!.hunks.some((h) => h.start <= 8500 && h.end >= 8500)
      ? [{ ...candidate("a.txt"), line_number: 8500, evidence: [{ file_path: "a.txt", line_number: 8500, quote: "unsafe operation" }] }] : [];
    if (answer.version === "verify-2") answer.verdicts.forEach((v) => { v.line_number = 8500; });
    return answer;
  }, ["a.txt"]);
  const row = "unsafe operation".padEnd(28);
  const text = `${row}\n`.repeat(18000);
  writeFileSync(join(f.dir, "a.txt"), text);
  f.change.coverage.set("a.txt", makeLineSet(Array.from({ length: 18000 }, (_, i) => i + 1)));
  f.change.diffs = [{ path: "a.txt", text: "@@ -0,0 +1,18000 @@\n" + `+${row}\n`.repeat(18000) }];
  // Only one of the five parts fits after these fixed convention blocks.
  const shared = { change: f.change, scan: f.scan, config: f.config, lenses: [], secrets: [], instructions: "Repository convention.\n".repeat(4600) };
  f.args.verifyBrief = (batch) => { const b = buildVerifyBrief(shared, batch); f.realBriefs.set(b.text, { batch }); return b; };
  const r = await runStagedReview(f.args);
  expect(r.report.findings).toHaveLength(1);
  const briefs = f.requests.filter((request) => request.purpose === "verify").map((request) => request.messages[1]!.text);
  expect(briefs).toHaveLength(1);
  expect(briefs[0]!.match(/not shown; read with your tools/g)).toHaveLength(4);
  expect(briefs[0]!.match(/^\+unsafe operation *$/gm)).toHaveLength(3999);
  expect(briefs[0]).toContain("(part 3 of 5)\n\n```diff");
  for (const n of [1, 2, 4, 5]) expect(briefs[0]).toMatch(new RegExp(`part ${n}, lines \\d+ to \\d+, not shown; read with your tools`));
  expect(Buffer.byteLength(briefs[0]!)).toBeLessThanOrEqual(MAX_BRIEF_BYTES);
});

it("does not credit a built page when the deadline prevents sending it", async () => {
  const f = setup((answer) => {
    if (answer.version === "find-3") { answer.candidates = []; f.advance(31_000); }
    return answer;
  }, ["a.txt"]);
  f.change.diffs = [];
  f.args.findBrief = (unit, pass) => ({ text: JSON.stringify({ unit, pass }), diffFiles: new Set(), carried: [] });
  const r = await runStagedReview(f.args);
  expect(r.rounds.some((round) => round.delivered.length > 0)).toBe(true);
  expect(r.delivered).toEqual([]);
  const coverage = readCoverage({ change: f.change, obligations: r.obligations, briefCarried: r.briefCarried, delivered: r.delivered, trace: [] });
  expect(coverage.given).toEqual([]);
  expect(coverage.unread).toHaveLength(1);
});

function wideVerifier(lines: number[], instructions = "") {
  const rows = Array.from({ length: 121 }, (_, i) => `wide_${i + 1}_`.padEnd(6200, "x"));
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = lines.filter((line) => (brief.pass === "all" || brief.pass === "local") && brief.unit!.hunks.some((h) => h.start <= line && h.end >= line)).map((line) => ({
      ...candidate("a.txt", `Defect at ${line}`), line_number: line,
      evidence: [{ file_path: "a.txt", line_number: line, quote: rows[line - 1]! }],
    }));
    return answer;
  }, ["a.txt"]);
  const text = rows.join("\n") + "\n";
  writeFileSync(join(f.dir, "a.txt"), text);
  f.change.coverage.set("a.txt", makeLineSet(rows.map((_, i) => i + 1)));
  f.change.diffs = [{ path: "a.txt", text: "@@ -0,0 +1,121 @@\n" + rows.map((row) => `+${row}`).join("\n") + "\n" }];
  const shared = { change: f.change, scan: f.scan, config: f.config, lenses: [], secrets: [], instructions };
  f.args.verifyBrief = (batch) => { const b = buildVerifyBrief(shared, batch); f.realBriefs.set(b.text, { batch }); return b; };
  return { ...f, rows };
}

// Reconstruct only labelled added bytes, independently of the renderer.
function addedBytes(brief: string, line: number): string {
  return brief.split("\n").filter((row) => row.startsWith(`+a.txt: line ${line}, bytes `)).map((row) => row.slice(row.indexOf("\t") + 1)).join("");
}

it("bounds wide verifier neighbours and names every part it cannot carry", async () => {
  const f = wideVerifier([61]);
  const r = await runStagedReview(f.args);
  const refs = r.obligations;
  expect(refs).toHaveLength(7);
  expect(r.missing).toEqual([]);
  const briefs = f.requests.filter((request) => request.purpose === "verify").map((request) => request.messages[1]!.text);
  expect(briefs).toHaveLength(1);
  const brief = briefs[0]!;
  expect(Buffer.byteLength(brief)).toBeLessThanOrEqual(MAX_BRIEF_BYTES);
  // Each wide part is ~118 KB (> VERIFY_EXTRA_HUNK_BYTES), so only the
  // candidate's own part 4 is carried; every neighbour is listed as omitted.
  const shown = refs.filter((h) => addedBytes(brief, h.start) === f.rows[h.start - 1]);
  expect(shown.map((h) => h.part!.n)).toEqual([4]);
  for (const h of refs.filter((h) => !shown.includes(h))) {
    expect(brief).toContain(`part ${h.part!.n}, lines ${h.start} to ${h.end}, not shown; read with your tools`);
    expect(addedBytes(brief, h.start)).toBe("");
  }
});

it("splits wide verifier candidates when their distance-zero parts cannot share a brief", async () => {
  // Leave room for either candidate's part, but not both, after fixed brief blocks.
  const f = wideVerifier([5, 115], "Repository convention.\n".repeat(4600));
  const r = await runStagedReview(f.args);
  expect(r.obligations).toHaveLength(7);
  expect(r.missing).toEqual([]);
  const briefs = f.requests.filter((request) => request.purpose === "verify").map((request) => request.messages[1]!.text);
  expect(briefs).toHaveLength(2);
  expect(briefs.map((brief) => [...f.realBriefs.get(brief)!.batch!.candidates].map((c) => c.kind === "finder" ? c.candidate.line_number : 0))).toEqual([[5], [115]]);
  for (const [i, brief] of briefs.entries()) {
    expect(Buffer.byteLength(brief)).toBeLessThanOrEqual(MAX_BRIEF_BYTES);
    const own = r.obligations.find((h) => h.start <= [5, 115][i]! && h.end >= [5, 115][i]!)!;
    expect(addedBytes(brief, own.start)).toBe(f.rows[own.start - 1]);
    for (const h of r.obligations) if (addedBytes(brief, h.start) !== f.rows[h.start - 1]) expect(brief).toContain(`part ${h.part!.n}, lines ${h.start} to ${h.end}, not shown; read with your tools`);
  }
});

it("records examined as distinct hunk ids", async () => {
  const f = setup(undefined, ["a.txt"]);
  const r = await runStagedReview(f.args);
  expect(r.sessions.filter((s) => s.role.startsWith("finder:")).map((s) => s.examined)).toEqual([["h1"]]);
});

it("abandons a candidate whose own part plus cited 120 KB removal fragments exceed MAX_BRIEF_BYTES", async () => {
  const old = ["old_a", "old_b"].map((s) => s.padEnd(119 * 1024, "x"));
  const next = "unsafe operation".padEnd(119 * 1024, "y");
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = (brief.pass === "all" || brief.pass === "local") && brief.unit!.hunks.some((h) => !h.deletion && (h.fragment?.from ?? 1) === 1)
      ? [{ ...candidate("a.txt"), evidence: old.map((quote, i) => ({ file_path: "a.txt", line_number: i + 1, quote: quote.slice(0, 5), removed: true as const })) }] : [];
    return answer;
  }, ["a.txt"]);
  writeFileSync(join(f.dir, "a.txt"), next + "\n");
  f.change.diffs = [{ path: "a.txt", text: "@@ -1,2 +1 @@\n" + old.map((s) => "-" + s).join("\n") + "\n+" + next + "\n" }];
  const shared = { change: f.change, scan: f.scan, config: f.config, lenses: [], secrets: [] };
  f.args.verifyBrief = (batch) => { const b = buildVerifyBrief(shared, batch); f.realBriefs.set(b.text, { batch }); return b; };
  const r = await runStagedReview(f.args);
  // Both removal fragments have distance -1 and count as mandatory own parts;
  // together with the candidate's own part they exceed MAX_BRIEF_BYTES, so the
  // batch is abandoned as brief_too_big instead of silently dropping cited evidence.
  expect(r.causes.some((c) => c.cause === "brief_too_big")).toBe(true);
  expect(r.missing.join(" ")).toContain("MAX_BRIEF_BYTES");
  expect(completion(r, f).status).toBe("incomplete");
});

it("abandons one candidate when its own part and fixed verifier blocks exceed the bound", async () => {
  const f = wideVerifier([61], "convention\n".repeat(14000));
  const r = await runStagedReview(f.args);
  expect(completion(r, f).status).toBe("incomplete");
  expect(r.missing.join(" ")).toContain("MAX_BRIEF_BYTES");
  expect(f.requests.filter((r) => r.purpose === "verify")).toEqual([]);
});

it("renders a 300-part verifier batch a constant number of times", async () => {
  const f = setup((answer) => answer, ["a.txt"]);
  const refs = Array.from({ length: 300 }, (_, i) => ({ id: `h${i + 1}`, path: "a.txt", start: i * 2 + 1, end: i * 2 + 1, deletion: false, old: null, part: { n: 1, of: 1, whole: `a.txt:${i * 2 + 1}` } }));
  f.args.inventory = refs;
  f.args.units = [{ id: "u1", files: ["a.txt"], hunks: refs, diffBytes: 0 }];
  writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(600));
  f.change.coverage.set("a.txt", makeLineSet(refs.map((h) => h.start)));
  f.change.diffs = [{ path: "a.txt", text: "diff --git a/a.txt b/a.txt\n" + refs.map((h) => `@@ -0,0 +${h.start} @@\n+unsafe operation\n`).join("") }];
  let renders = 0;
  f.args.verifyBrief = (batch) => {
    renders++;
    const b = buildVerifyBrief({ change: f.change, scan: f.scan, config: f.config, lenses: [], secrets: [] }, batch);
    f.realBriefs.set(b.text, { batch });
    return b;
  };
  const r = await runStagedReview(f.args);
  expect(r.missing).toEqual([]);
  expect(renders).toBeLessThanOrEqual(3);
  const brief = f.requests.find((r) => r.purpose === "verify")!.messages[1]!.text;
  expect(brief.match(/^diff --git /gm)).toHaveLength(1);
});

it("verifies one candidate among 3000 single-part hunks without abandoning its batch", async () => {
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3" && brief.unit?.id !== "u1") answer.candidates = [];
    return answer;
  }, ["a.txt"]);
  const lines = Array.from({ length: 3000 }, (_, i) => i * 2 + 1);
  const refs = lines.map((n, i) => ({ id: `h${i + 1}`, path: "a.txt", start: n, end: n, deletion: false, old: null, part: { n: 1, of: 1, whole: `a.txt:${n}` } }));
  f.args.inventory = refs;
  f.args.units = Array.from({ length: 30 }, (_, i) => ({ id: `u${i + 1}`, files: ["a.txt"], hunks: refs.slice(i * 100, (i + 1) * 100), diffBytes: 0 }));
  writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(6000));
  f.change.coverage.set("a.txt", makeLineSet([...lines]));
  f.change.diffs = [{ path: "a.txt", text: lines.map((n) => `@@ -${n} +${n} @@\n-old\n+unsafe operation\n`).join("") }];
  f.args.verifyBrief = (batch) => { const b = buildVerifyBrief({ ...f, lenses: [], secrets: [] }, batch); f.realBriefs.set(b.text, { batch }); return b; };
  const r = await runStagedReview(f.args);
  expect(r.missing).toEqual([]);
  expect(r.report.findings).toHaveLength(1);
  const briefs = f.requests.filter((r) => r.purpose === "verify");
  expect(briefs).toHaveLength(1);
  expect(Buffer.byteLength(briefs[0]!.messages[1]!.text)).toBeLessThanOrEqual(MAX_BRIEF_BYTES);
});

it("7n. delivers the removed rows in the last file of a 6 MB change", async () => {
  const f = setup((answer) => { if (answer.version === "find-3") answer.candidates = []; return answer; }, ["zz-last.txt"]);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: f.dir });
  git("init", "-q");
  writeFileSync(join(f.dir, "zz-last.txt"), "before\nremoved tail\nafter\n");
  git("add", "zz-last.txt");
  git("commit", "-qm", "Base");
  const content = `${"x".repeat(1049)}\n`.repeat(3000);
  writeFileSync(join(f.dir, "b-large.txt"), content);
  writeFileSync(join(f.dir, "zz-last.txt"), "before\nafter\n" + content);
  Object.assign(f.change, await getChange({ repoRoot: f.dir, scope: {}, exclude: [], tempRoot: join(f.dir, ".openqodex/tmp") }));
  const deletion = { path: "zz-last.txt", start: 1, end: 2, deletion: true };
  const page = deliverRanges({ change: f.change, snapshotDir: f.dir, unread: [deletion], secrets: [] });
  expect(page.delivered).toEqual([deletion]);
  expect(page.text).toContain("-\tremoved tail");
  expect(f.change.diffs!.at(-1)!.file).toBeDefined();
  expect(f.change.notReviewed).toEqual([]);
  const refs = obligations(f.change, (path) => readFileSync(join(f.dir, path), "utf8"));
  f.args.inventory = refs;
  f.args.units = unitsOf(f.change, refs);
  // Omit this deletion from the brief to exercise the correction's removedBlock.
  f.args.findBrief = (unit, pass) => ({ text: JSON.stringify({ unit, pass }), diffFiles: new Set(), carried: unit.hunks.filter((h) => !h.deletion) });
  const result = await runStagedReview(f.args);
  expect(result.delivered).toContainEqual(expect.objectContaining({ path: "zz-last.txt", deletion: expect.any(Object) }));
  expect(f.requests.some((r) => r.messages.some((m) => m.text.includes("-\tremoved tail")))).toBe(true);
  expect(result.missing).toEqual([]);
});

// 7j. A stored or unsent digest must never credit a changed range.
it.each([false, true])("credits digest ranges only after a brief was sent, refused: %s", async (refused) => {
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") {
      answer.examined = ["d1"];
      answer.summary = "Records changed.";
      answer.candidates = [];
      expect(brief.unit!.digest?.kind).toBe("json");
    }
    return answer;
  }, ["a.txt"]);
  const hunks = hunkRefs(f.change);
  f.args.inventory = hunks;
  f.args.units = [{ id: "u1", files: ["a.txt"], hunks, diffBytes: 0, digest: { id: "d1", kind: "json", text: "array length 300", processed: hunks.map((h) => h.id), omitted: [] } }];
  f.args.findBrief = (unit, pass) => ({ text: JSON.stringify({ unit, pass }), diffFiles: new Set(), carried: [] });
  if (refused) f.refuse();
  const r = await runStagedReview(f.args);
  const coverage = readCoverage({ change: f.change, obligations: hunks, trace: [], digestCarried: r.digestCarried, briefCarried: r.briefCarried, delivered: r.delivered });
  expect(coverage.given).toEqual(refused ? [] : [expect.objectContaining({ path: "a.txt", by: "digest" })]);
  expect(coverage.unread).toHaveLength(refused ? 1 : 0);
  expect(r.rounds.flatMap((round) => round.delivered)).toEqual([]);
  if (!refused) expect(r.missing).toEqual([]);
});


it("R2.3 completes a fragmented one MB replacement in staged sessions", async () => {
  const f = setup((answer) => { if (answer.version === "find-3") answer.candidates = []; return answer; }, ["a.txt"]);
  const text = "n".repeat(1024 * 1024);
  writeFileSync(join(f.dir, "a.txt"), text + "\n");
  f.change.diffs = [{ path: "a.txt", text: `@@ -1 +1 @@\n-${"o".repeat(text.length)}\n+${text}\n` }];
  const shared = { ...f, lenses: [], secrets: [] };
  f.args.findBrief = (unit, pass) => { const b = buildFindBrief(shared, unit, pass); f.realBriefs.set(b.text, { unit, pass }); return b; };
  const result = await runStagedReview(f.args);
  expect(result.missing).toEqual([]);
  expect(result.obligations.filter((h) => h.deletion).every((h) => h.fragment)).toBe(true);
  const coverage = readCoverage({ change: f.change, obligations: result.obligations, briefCarried: result.briefCarried, delivered: result.delivered, trace: [] });
  expect(coverage.unread).toEqual([]);
});


it("R2.12 credits staged pages when briefs leave a long line for delivery", async () => {
  const f = setup((answer) => { if (answer.version === "find-3") answer.candidates = []; return answer; }, ["a.txt"]);
  const text = "x".repeat(600000);
  writeFileSync(join(f.dir, "a.txt"), text + "\n");
  f.change.diffs = [{ path: "a.txt", text: `@@ -0,0 +1 @@\n+${text}\n` }];
  f.args.findBrief = (unit, pass) => ({ text: JSON.stringify({ unit, pass }), diffFiles: new Set(), carried: [] });
  const result = await runStagedReview(f.args);
  const coverage = readCoverage({ change: f.change, obligations: result.obligations, briefCarried: result.briefCarried, delivered: result.delivered, trace: [] });
  expect(coverage.unread).toEqual([]);
  expect(coverage.given).toEqual([expect.objectContaining({ by: "page", fragment: expect.objectContaining({ from: 1, to: text.length }) })]);
});

it("gives the shown scanner finding the relied-on lines of a finder duplicate folded into it", async () => {
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") for (const c of answer.candidates) if (c.file_path === "a.txt") c.evidence.push({ file_path: "b.txt", line_number: 1, quote: "unsafe operation" });
    if (answer.version === "verify-2") for (const v of answer.verdicts) {
      const c = brief.batch!.candidates.find((x) => x.id === v.id)!;
      if (c.kind === "finder" && c.candidate.file_path === "a.txt") { v.duplicate_of = "c1"; v.relied_on = [{ file_path: "b.txt", line_number: 1 }]; }
    }
    return answer;
  }, ["a.txt", "b.txt"]);
  f.scan.candidates.push(scanner("a.txt"));
  const r = await runStagedReview(f.args);
  expect(r.missing).toEqual([]);
  expect(r.report.findings.filter((x) => x.file_path === "a.txt")).toEqual([expect.objectContaining({ candidate: "c1", evidence: [{ file_path: "b.txt", line_number: 1 }] })]);
});

it("runs one merged finder session per unit (finder:u1:all), checks unread coverage on it, and marks the unit finished (Trap T7)", async () => {
  const f = setup(undefined, ["a.txt"]);
  // Leave a.txt out of brief.carried to prove the single all pass still runs unread coverage delivery.
  f.args.findBrief = (unit, pass) => ({ text: JSON.stringify({ unit, pass }), diffFiles: new Set(), carried: [] });
  const r = await runStagedReview(f.args);
  const finders = r.sessions.filter((s) => s.role.startsWith("finder:"));
  expect(finders.map((s) => s.role)).toEqual(["finder:u1:all"]);
  expect(r.rounds.some((round) => round.by === "finder:u1:all" && round.delivered.some((h) => h.path === "a.txt"))).toBe(true);
  expect(r.finishedUnits).toEqual(["u1"]);
  expect(r.missing).toEqual([]);
  expect(r.report.findings).toHaveLength(1);
});

describe("Piece 4: shared unit pipeline, checked refutations, and unresolved -> possible", () => {
  it.each([3, 4])("never exceeds live session concurrency %i across finders and verifiers", async (limit) => {
    let live = 0;
    let peak = 0;
    const f = setup(async (answer) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return answer;
    }, ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt", "f.txt"]);
    f.args.sessionConcurrency = limit;
    const baseOpen = f.args.openSession;
    f.args.openSession = (role) => {
      live++;
      if (live > peak) peak = live;
      const s = baseOpen(role);
      return { ...s, close: async () => { try { await s.close(); } finally { live--; } } };
    };
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.report.findings).toHaveLength(6);
    expect(peak).toBeLessThanOrEqual(limit);
    expect(peak).toBe(limit);
  });

  it("produces identical saved verdicts and candidate ordering when finder finish order is shuffled (Trap T6 & T10)", async () => {
    const runWithDelays = async (delays: Record<string, number>) => {
      const f = setup(async (answer, _request, brief) => {
        if (brief.unit) await new Promise((resolve) => setTimeout(resolve, delays[brief.unit.id] ?? 0));
        return answer;
      }, ["a.txt", "b.txt", "c.txt", "d.txt"]);
      const r = await runStagedReview(f.args);
      expect(r.missing).toEqual([]);
      return {
        verdicts: r.verdicts,
        sessions: r.sessions.map((s) => s.role),
        findings: r.report.findings.map((x) => [x.file_path, x.title]),
      };
    };
    const forward = await runWithDelays({ u1: 1, u2: 5, u3: 10, u4: 15 });
    const reverse = await runWithDelays({ u1: 15, u2: 10, u3: 5, u4: 1 });
    const mixed = await runWithDelays({ u1: 12, u2: 2, u3: 18, u4: 6 });
    expect(reverse).toEqual(forward);
    expect(mixed).toEqual(forward);
    expect(forward.verdicts.map((v) => v.id)).toEqual(["k1", "k1001", "k2001", "k3001"]);
    expect(forward.sessions).toEqual(["finder:u1:all", "finder:u2:all", "finder:u3:all", "finder:u4:all", "verifier:1", "verifier:reconcile"]);
  });

  it("keeps deterministic session and finding order at 12 units plus out-of-unit scanner suspects under shuffled completion (Trap T6)", async () => {
    const files = Array.from({ length: 12 }, (_, i) => `f${String(i + 1).padStart(2, "0")}.txt`);
    const runWithDelays = async (finderDelays: Record<string, number>, verifierDelays: Record<string, number>) => {
      const f = setup(async (answer, request, brief) => {
        if (brief.unit) {
          await new Promise((resolve) => setTimeout(resolve, finderDelays[brief.unit!.id] ?? 0));
        } else {
          const role = request.callId.replace(/-\d+$/, "");
          await new Promise((resolve) => setTimeout(resolve, verifierDelays[role] ?? 0));
        }
        return answer;
      }, [...files]);
      perFile(f.args);
      writeFileSync(join(f.dir, "lock.txt"), "unsafe lock\n");
      f.change.files.push({ path: "lock.txt", status: "modified", oldPath: null, binary: false });
      f.change.changedPaths.push("lock.txt");
      f.change.coverage.set("lock.txt", makeLineSet([1]));
      f.scan.candidates.push(scanner("lock.txt", "c1"));
      const r = await runStagedReview(f.args);
      expect(r.missing).toEqual([]);
      return {
        verdicts: r.verdicts,
        sessions: r.sessions.map((s) => s.role),
        findings: r.report.findings.map((x) => [x.file_path, x.title]),
        submissionFindings: r.submission.findings.map((x) => [x.file_path, x.title]),
      };
    };
    const scanFast = await runWithDelays(
      { u1: 1, u2: 2, u3: 3, u4: 4, u11: 20, u12: 5 },
      { "verifier:1": 0, "verifier:2": 30, "verifier:3": 10 },
    );
    const unit11Fast = await runWithDelays(
      { u1: 15, u2: 14, u3: 13, u4: 12, u11: 0, u12: 1 },
      { "verifier:1": 40, "verifier:2": 0, "verifier:3": 0 },
    );
    expect(unit11Fast).toEqual(scanFast);
    expect(scanFast.sessions).toEqual([
      ...Array.from({ length: 12 }, (_, i) => `finder:u${i + 1}:all`),
      "verifier:1",
      "verifier:2",
      "verifier:3",
      "verifier:reconcile",
    ]);
  });

  it("converts uncited finder refutations to unresolved, surfaces unresolved >= 0.6 in report.possible (non-blocking), and keeps < 0.6 in low_confidence", async () => {
    const f = setup((answer) => {
      if (answer.version === "find-3") {
        answer.candidates = [
          { ...candidate("a.txt", "Validly refuted"), category: "security", confidence: 0.9, severity: "critical" },
          { ...candidate("a.txt", "Uncited refutation high"), category: "bug", confidence: 0.75, severity: "critical" },
          { ...candidate("a.txt", "Unresolved low"), category: "performance", confidence: 0.55, severity: "major" },
        ];
      }
      if (answer.version === "verify-2") {
        for (const v of answer.verdicts) {
          if (v.title === "Validly refuted") {
            v.verdict = "refuted";
            v.reason = "a.txt:2 guards the input before this call.";
          } else if (v.title === "Uncited refutation high") {
            v.verdict = "refuted";
            v.reason = "This probably does not happen in practice.";
          } else if (v.title === "Unresolved low") {
            v.verdict = "unresolved";
            v.reason = "Cannot confirm without caller context.";
          }
        }
      }
      return answer;
    }, ["a.txt"]);
    f.config.blockOnSeverity = "major";
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.report.findings).toEqual([]);
    // Critical possible item never blocks a push.
    expect(r.report.verdict).toBe("passed");
    expect(r.report.possible).toHaveLength(1);
    expect(r.report.possible[0]).toMatchObject({
      title: "Uncited refutation high",
      confidence: 0.75,
      notes: ["verifier could not disprove or confirm: This probably does not happen in practice."],
    });
    expect(r.report.low_confidence).toEqual([
      expect.objectContaining({ title: "Unresolved low", confidence: 0.55, reason: "unresolved by the verifier" }),
    ]);
    expect(r.verdicts.map((v) => [v.title, v.verdict, v.outcome])).toEqual([
      ["Validly refuted", "refuted", "refuted"],
      ["Uncited refutation high", "unresolved", "possible"],
      ["Unresolved low", "unresolved", "unresolved"],
    ]);
  });

  it("starts all 30 finders within findDeadline at 4 slots without starving behind verifiers (Trap T11)", async () => {
    const files = Array.from({ length: 30 }, (_, i) => `f${String(i + 1).padStart(2, "0")}.txt`);
    const startedAt = 1_000_000;
    let clock = startedAt;
    // Total deadline = 100s -> findDeadline = 50s.
    // 30 finders add 1.25s each (37.5s total <= 50s findDeadline).
    // 30 verifiers add 1.5s each (45s total; 37.5 + 45 = 82.5s <= 100s deadline).
    // If verifiers ran before late finders, units 19-30 would cross findDeadline (50s) and starve.
    const finderStartTimes: number[] = [];
    const f = setup(async (answer) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (answer.version === "find-3") {
        finderStartTimes.push(clock);
        clock += 1_250;
      } else {
        clock += 1_500;
      }
      return answer;
    }, files);
    f.args.now = () => clock;
    f.args.deadline = startedAt + 100_000;
    f.args.sessionConcurrency = 4;
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.sessions.filter((s) => s.role.startsWith("finder:"))).toHaveLength(30);
    expect(finderStartTimes).toHaveLength(30);
    expect(finderStartTimes.every((t) => t < startedAt + 50_000)).toBe(true);
    expect(r.finishedUnits).toHaveLength(30);
    expect(r.report.findings).toHaveLength(30);
  });

  it("verifies a multi-file unit in one verifier batch showing both files and preserving same-line grouping (Trap T9)", async () => {
    const f = setup((answer, _request, brief) => {
      if (answer.version === "find-3") {
        answer.candidates = [candidate("a.txt", "Bug in a"), candidate("b.txt", "Bug in b")];
      }
      if (answer.version === "verify-2") {
        for (const v of answer.verdicts) {
          const c = brief.batch!.candidates.find((x) => x.id === v.id)!;
          if (c.kind === "finder" && c.candidate.file_path === "a.txt") v.duplicate_of = "c1";
        }
      }
      return answer;
    }, ["a.txt", "b.txt"]);
    // Both files in a single unit, as the plan puts them.
    f.args.inventory = obligations(f.change, () => "unsafe operation\nsafe operation\n");
    f.args.units = unitsOf(f.change, f.args.inventory);
    f.scan.candidates.push(scanner("a.txt", "c1"));
    const shared = { change: f.change, scan: f.scan, config: f.config, lenses: [], secrets: [] };
    f.args.verifyBrief = (batch) => {
      const b = buildVerifyBrief(shared, batch);
      f.realBriefs.set(b.text, { batch });
      return b;
    };
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    const sentVerify = f.requests.filter((req) => req.purpose === "verify").map((req) => req.messages[1]!.text);
    expect(sentVerify).toHaveLength(1);
    expect(sentVerify[0]).toContain("## The files\n\n- a.txt\n- b.txt");
    expect(r.sessions.map((s) => s.role)).toEqual(["finder:u1:all", "verifier:1", "verifier:reconcile"]);
    expect(r.report.findings).toHaveLength(2);
  });
});

describe("one verifier pool for every unit", () => {
  // A review of files of 60 changed lines, a unit each, that raise the
  // candidates `raises` names: a file and a line each.
  function pooled(files: string[], raises: (unit: ReviewUnit) => [file: string, line: number][], answerer?: Answerer) {
    const text = "unsafe operation\n".repeat(60);
    const f = setup(async (answer, request, brief) => {
      if (answer.version === "find-3") answer.candidates = raises(brief.unit!).map(([file, line]) => ({ ...candidate(file, `Bug at ${file}:${line}`), line_number: line, evidence: [{ file_path: file, line_number: line, quote: "unsafe operation" }] }));
      else for (const v of answer.verdicts) {
        const c = brief.batch!.candidates.find((c) => c.id === v.id)!;
        v.line_number = c.kind === "finder" ? c.candidate.line_number : c.candidate.lineStart;
      }
      return answerer ? answerer(answer, request, brief) : answer;
    }, files);
    for (const file of files) writeFileSync(join(f.dir, file), text);
    f.change.coverage = new Map(files.map((file) => [file, makeLineSet(Array.from({ length: 60 }, (_, i) => i + 1))]));
    f.change.diffs = files.map((path) => ({ path, text: `@@ -0,0 +1,60 @@\n${"+unsafe operation\n".repeat(60)}` }));
    return f;
  }
  // A file no unit holds, with scanner suspects ten lines apart.
  function outside(f: ReturnType<typeof setup>, ids: string[]) {
    writeFileSync(join(f.dir, "lock.txt"), "unsafe operation\n".repeat(60));
    f.args.inventory = obligations(f.change, () => "unsafe operation\n".repeat(60));
    f.args.units = perFile({ ...f.args }).units;
    f.change.files.push({ path: "lock.txt", status: "modified", oldPath: null, binary: false });
    f.change.changedPaths.push("lock.txt");
    f.change.coverage.set("lock.txt", makeLineSet(Array.from({ length: 60 }, (_, i) => i + 1)));
    f.scan.candidates.push(...ids.map((id, i) => ({ ...scanner("lock.txt", id), lineStart: 1 + 10 * i, lineEnd: 1 + 10 * i })));
  }
  const roleOf = (request: ModelRequest) => request.callId.replace(/-\d+$/, "");
  const batchOf = (request: ModelRequest) => (JSON.parse(request.messages.find((m) => m.role === "user")!.text) as { batch: VerifyBatch }).batch;
  // The candidates each verifier session was given.
  const batches = (f: ReturnType<typeof setup>) => Object.fromEntries(f.requests.filter((r) => r.purpose === "verify" && roleOf(r) !== "verifier:reconcile").map((r) => [roleOf(r), batchOf(r).candidates.map((c) => c.id)]));
  const each = (n: number) => (unit: ReviewUnit): [string, number][] => Array.from({ length: n }, (_, i) => [unit.files[0]!, 1 + 10 * i]);
  const names = (n: number) => Array.from({ length: n }, (_, i) => `f${i + 1}.txt`);

  it("P1. gives six units with one candidate each one verifier session", async () => {
    const f = pooled(names(6), each(1));
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(batches(f)).toEqual({ "verifier:1": ["k1", "k1001", "k2001", "k3001", "k4001", "k5001"] });
    expect(r.sessions.map((s) => s.role)).toEqual([...names(6).map((_, i) => `finder:u${i + 1}:all`), "verifier:1", "verifier:reconcile"]);
    expect(r.report.findings).toHaveLength(6);
  });

  it("P2, P8. starts a full batch while a finder still runs, each batch in a session of its own", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const f = pooled(names(4), each(3), async (answer, request, brief) => {
      if (brief.unit?.id === "u4") await held;
      // Six candidates of u1 and u2 are enough for the first batch.
      if (roleOf(request) === "verifier:1") release();
      return answer;
    });
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(batches(f)).toEqual({ "verifier:1": ["k1", "k2", "k3", "k1001", "k1002", "k1003"], "verifier:2": ["k2001", "k2002", "k2003", "k3001", "k3002", "k3003"] });
    const verify = f.requests.filter((q) => q.purpose === "verify" && roleOf(q) !== "verifier:reconcile");
    expect(verify).toHaveLength(2);
    // The second session opens with the system text and its own brief alone.
    for (const request of verify) expect(request.messages.filter((m) => m.role !== "system")).toHaveLength(1);
    expect(r.sessions.filter((s) => s.role.startsWith("verifier:") && s.role !== "verifier:reconcile").map((s) => s.rounds)).toEqual([1, 1]);
  }, 10_000);

  it("P3. writes the same review whichever finder ends first", async () => {
    const raised = [2, 0, 3, 1, 4, 1, 0, 2];
    const run = async (delay: (unit: number) => number) => {
      const f = pooled(names(8), (unit) => each(raised[Number(unit.id.slice(1)) - 1]!)(unit), async (answer, _request, brief) => {
        if (brief.unit) await new Promise((resolve) => setTimeout(resolve, delay(Number(brief.unit.id.slice(1)))));
        return answer;
      });
      outside(f, ["c1", "c2"]);
      f.scan.candidates.push({ ...scanner("f2.txt", "c3"), lineStart: 40, lineEnd: 40 });
      const r = await runStagedReview(f.args);
      expect(r.missing).toEqual([]);
      const { generated_at: _at, ...report } = r.report as typeof r.report & { generated_at?: string };
      return { batches: batches(f), sessions: r.sessions.map((s) => s.role), verdicts: r.verdicts, ledger: r.ledger, report };
    };
    const forward = await run((u) => 3 * u);
    expect(await run((u) => 30 - 3 * u)).toEqual(forward);
    expect(await run((u) => (u * 7) % 11)).toEqual(forward);
    // 13 from the finders and three from the scanners fill three batches.
    expect(Object.values(forward.batches).map((ids) => ids.length)).toEqual([6, 6, 4]);
    expect(Object.values(forward.batches).flat().sort()).toEqual(forward.verdicts.map((v) => v.id).sort());
  });

  it("P4. never waits for a finder that failed, and still reads its unit's scanner suspects", async () => {
    const f = pooled(names(3), each(1), (answer, _request, brief) => {
      if (brief.unit?.id === "u1") throw new Error("finder crashed");
      return answer;
    });
    f.scan.candidates.push(scanner("f1.txt", "c1"));
    const r = await runStagedReview(f.args);
    expect(batches(f)).toEqual({ "verifier:1": ["c1", "k1001", "k2001"] });
    expect(r.finishedUnits).toEqual(["u2", "u3"]);
    expect(r.disposed).toBe(1);
    expect(r.report.findings).toHaveLength(3);
  });

  it("P5. adds suspects no unit holds to the pool, after the planned files", async () => {
    const f = pooled(names(2), each(2));
    outside(f, ["c1", "c2", "c3"]);
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(batches(f)).toEqual({ "verifier:1": ["k1", "k2", "k1001", "k1002", "c1", "c2"], "verifier:2": ["c3"] });
  });

  it("P5. reads suspects no unit holds at once when they fill a batch, before any finder ends", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const f = pooled(names(1), each(1), async (answer, request, brief) => {
      if (brief.unit) await held;
      if (roleOf(request) === "verifier:1") release();
      return answer;
    });
    outside(f, ["c1", "c2", "c3", "c4", "c5", "c6"]);
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(batches(f)).toEqual({ "verifier:1": ["c1", "c2", "c3", "c4", "c5", "c6"], "verifier:2": ["k1"] });
  }, 10_000);

  it("P5. reads the suspects of a change without a unit to review", async () => {
    const f = pooled(names(1), each(1));
    outside(f, ["c1", "c2"]);
    f.args.units = [];
    const r = await runStagedReview(f.args);
    expect(r.sessions.map((s) => s.role)).toEqual(["verifier:1"]);
    expect(batches(f)).toEqual({ "verifier:1": ["c1", "c2"] });
    expect(r.disposed).toBe(2);
  });

  it("P6. keeps the candidates of a digest apart from those of source files", async () => {
    const f = pooled(["a.txt", "big.json", "c.txt"], (unit) => [[unit.files[0]!, 1]], (answer, _request, brief) => {
      if (answer.version === "find-3" && brief.unit!.digest) {
        answer.examined = [brief.unit!.digest.id];
        answer.candidates[0]!.evidence = [{ file_path: "big.json", line_number: 1, quote: "[" }];
      }
      return answer;
    });
    const rows = JSON.stringify(Array.from({ length: 3000 }, (_, i) => ({ id: i, name: `row ${i}`.padEnd(40, "x") })), null, 1);
    writeFileSync(join(f.dir, "big.json"), rows);
    f.change.files[1]!.status = "added";
    f.change.coverage.set("big.json", makeLineSet(Array.from({ length: rows.split("\n").length }, (_, i) => i + 1)));
    f.change.diffs = f.change.diffs!.filter((d) => d.path !== "big.json");
    const r = await runStagedReview(f.args);
    const given = f.requests.filter((q) => q.purpose === "verify" && roleOf(q) !== "verifier:reconcile").map(batchOf);
    expect(given.map((b) => ({ files: b.files ?? [b.file], digest: b.digest !== undefined })).sort((a, b) => Number(a.digest) - Number(b.digest))).toEqual([
      { files: ["a.txt", "c.txt"], digest: false },
      { files: ["big.json"], digest: true },
    ]);
    expect(r.report.findings).toHaveLength(3);
  });

  it("P7. reads the candidates on one file together when two units raised them", async () => {
    // u1 also raises one on f3.txt, which u3 holds.
    const f = pooled(names(3), (unit) => (unit.id === "u1" ? [["f1.txt", 1], ["f1.txt", 11], ["f3.txt", 1]] : unit.id === "u2" ? each(4)(unit) : [["f3.txt", 11]]));
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(batches(f)).toEqual({ "verifier:1": ["k1", "k2", "k1001", "k1002", "k1003", "k1004"], "verifier:2": ["k3", "k2001"] });
  });

  it("P9. lists the findings in the change's own order, though source is read first", async () => {
    const files = ["b.md", "c.py", "d.test.py", "e.py"];
    const f = pooled(files, (unit) => unit.files.flatMap((file): [string, number][] => [[file, 1], [file, 11]]));
    const read: string[][] = [];
    const r = await review({ ...f.args, onUnits: (units) => read.push(...units.map((u) => u.files)) });
    expect(read).toEqual([["c.py", "e.py"], ["d.test.py"], ["b.md"]]);
    expect(r.report.findings.map((x) => `${x.file_path}:${x.line_number}`)).toEqual(files.flatMap((file) => [`${file}:1`, `${file}:11`]));
  });
});

describe("Issue #612: exact-location finder folding and nearby co-location", () => {
  it("folds only exact same file, exact line/range, same category, and equivalent title or claim", () => {
    const first = {
      candidate: {
        ...candidate("a.txt", "Missing null check"),
        line_number: 10,
        confidence: 0.6,
        severity: "minor" as const,
        claim: "User is dereferenced without a null check.",
        evidence: [
          { file_path: "a.txt", line_number: 10, quote: "line 10" },
          { file_path: "a.txt", line_number: 11, quote: "shared line" },
        ],
      },
      foundBy: ["finder:u1:all"],
    };
    const exactHigher = {
      candidate: {
        ...candidate("a.txt", "missing null check!"),
        line_number: 10,
        confidence: 0.9,
        severity: "major" as const,
        claim: "User object can be null here.",
        evidence: [
          { file_path: "a.txt", line_number: 11, quote: "shared line" },
          { file_path: "a.txt", line_number: 12, quote: "line 12" },
        ],
      },
      foundBy: ["finder:u1:all", "finder:u1:contracts"],
    };
    const distinctSameLine = {
      candidate: {
        ...candidate("a.txt", "Integer overflow"),
        line_number: 10,
        confidence: 0.8,
        claim: "Multiplication overflows 32-bit integer.",
      },
      foundBy: ["finder:u1:all"],
    };
    const distinctThreeLinesAway = {
      candidate: {
        ...candidate("a.txt", "Off-by-one loop bound"),
        line_number: 13,
        confidence: 0.85,
        claim: "Loop uses <= instead of <.",
      },
      foundBy: ["finder:u1:all"],
    };
    const diffRange = {
      candidate: {
        ...candidate("a.txt", "Missing null check"),
        line_number: 10,
        line_end: 12,
        confidence: 0.8,
        claim: "User is dereferenced without a null check.",
      },
      foundBy: ["finder:u1:all"],
    };
    const diffFile = {
      candidate: { ...candidate("b.txt", "Missing null check"), line_number: 10, confidence: 0.8 },
      foundBy: ["finder:u2:all"],
    };

    const folded = foldNearDuplicateCandidates([first, exactHigher, distinctSameLine, distinctThreeLinesAway, diffRange, diffFile]);
    expect(folded).toHaveLength(5);
    expect(folded[0]!.candidate.title).toBe("missing null check!");
    expect(folded[0]!.candidate.confidence).toBe(0.9);
    expect(folded[0]!.candidate.evidence).toEqual([
      { file_path: "a.txt", line_number: 11, quote: "shared line" },
      { file_path: "a.txt", line_number: 12, quote: "line 12" },
      { file_path: "a.txt", line_number: 10, quote: "line 10" },
    ]);
    expect(folded[0]!.foundBy).toEqual(["finder:u1:all", "finder:u1:contracts"]);
    expect(folded[0]!.folded).toHaveLength(1);
    expect(folded.slice(1).map((x) => x.candidate.title)).toEqual([
      "Integer overflow",
      "Off-by-one loop bound",
      "Missing null check",
      "Missing null check",
    ]);
  });

  it("produces 2 findings for two distinct bugs 3 lines apart instead of blindly folding them", async () => {
    const f = setup((answer, _request, brief) => {
      if (answer.version === "find-3") {
        answer.candidates = [
          {
            ...candidate("a.txt", "Off-by-one loop bound"),
            line_number: 10,
            category: "bug",
            confidence: 0.75,
            claim: "Loop uses <= instead of < and reads past the array end.",
            evidence: [{ file_path: "a.txt", line_number: 10, quote: "unsafe operation" }],
          },
          {
            ...candidate("a.txt", "Missing null check"),
            line_number: 13,
            category: "bug",
            confidence: 0.9,
            claim: "User object is dereferenced without checking for null.",
            evidence: [{ file_path: "a.txt", line_number: 13, quote: "unsafe operation" }],
          },
        ];
      }
      if (answer.version === "verify-2") {
        for (const v of answer.verdicts) {
          const c = brief.batch!.candidates.find((item) => item.id === v.id)!;
          v.line_number = c.kind === "finder" ? c.candidate.line_number : 1;
          v.title = c.kind === "finder" ? c.candidate.title : v.title;
        }
      }
      return answer;
    }, ["a.txt"]);
    writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(15));
    f.change.coverage.set("a.txt", makeLineSet([10, 13]));
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    const batches = f.requests.filter((req) => req.purpose === "verify").map((req) => JSON.parse(req.messages[1]!.text).batch as VerifyBatch);
    expect(batches).toHaveLength(1);
    expect(batches[0]!.candidates).toHaveLength(2);
    expect(r.report.findings.map((item) => [item.title, item.line_number])).toEqual([
      ["Off-by-one loop bound", 10],
      ["Missing null check", 13],
    ]);
  });

  it("folds an exact duplicate raised twice into 1 finding and records the folded entry", async () => {
    const f = setup((answer) => {
      if (answer.version === "find-3") {
        answer.candidates = [
          {
            ...candidate("a.txt", "Missing null check"),
            line_number: 10,
            category: "bug",
            confidence: 0.7,
            claim: "User object is dereferenced without checking for null.",
            evidence: [{ file_path: "a.txt", line_number: 10, quote: "unsafe operation" }],
          },
          {
            ...candidate("a.txt", "missing null check!"),
            line_number: 10,
            category: "bug",
            confidence: 0.92,
            claim: "User dereference crashes when null.",
            evidence: [{ file_path: "a.txt", line_number: 10, quote: "unsafe operation" }],
          },
        ];
      }
      if (answer.version === "verify-2") {
        for (const v of answer.verdicts) v.line_number = 10;
      }
      return answer;
    }, ["a.txt"]);
    writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(12));
    f.change.coverage.set("a.txt", makeLineSet([10]));
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.report.findings).toHaveLength(1);
    expect(r.verdicts).toContainEqual(expect.objectContaining({
      id: "k1:folded1",
      kind: "finder",
      folded_into: "k1",
      outcome: "duplicate",
    }));
  });

  it("co-locates distinct nearby finder candidates in the same verifier batch across a batch boundary", async () => {
    const lines = [1, 5, 9, 13, 17, 21, 23];
    const f = setup((answer, _request, brief) => {
      if (answer.version === "find-3") {
        answer.candidates = lines.map((line, i) => ({
          ...candidate("a.txt", `Defect ${i + 1}`),
          line_number: line,
          claim: `Distinct claim ${i + 1}.`,
          evidence: [{ file_path: "a.txt", line_number: line, quote: "unsafe operation" }],
        }));
      }
      if (answer.version === "verify-2") {
        for (const v of answer.verdicts) {
          const c = brief.batch!.candidates.find((item) => item.id === v.id)!;
          v.line_number = c.kind === "finder" ? c.candidate.line_number : 1;
          v.title = c.kind === "finder" ? c.candidate.title : v.title;
        }
      }
      return answer;
    }, ["a.txt"]);
    writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(25));
    f.change.coverage.set("a.txt", makeLineSet(lines));
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    const batches = f.requests.filter((req) => req.purpose === "verify").map((req) => JSON.parse(req.messages[1]!.text).batch as VerifyBatch);
    // Lines 21 and 23 (2 lines apart across the 6-item boundary) must land in the same batch.
    const batchWith21 = batches.find((b) => b.candidates.some((c) => c.kind === "finder" && c.candidate.line_number === 21));
    expect(batchWith21?.candidates.some((c) => c.kind === "finder" && c.candidate.line_number === 23)).toBe(true);
    expect(r.report.findings).toHaveLength(7);
  });

  it("keeps two distinct uncited lens findings at the same line range apart instead of colliding on findingKey", async () => {
    const f = setup((answer, _request, brief) => {
      if (answer.version === "find-3") {
        answer.candidates = [
          {
            ...candidate("a.txt", "Missing null guard"),
            line_number: 5,
            category: "bug",
            lens: "correctness",
            claim: "Value may be null before dereference.",
            evidence: [{ file_path: "a.txt", line_number: 5, quote: "unsafe operation" }],
          },
          {
            ...candidate("a.txt", "Off-by-one slice end"),
            line_number: 5,
            category: "bug",
            lens: "correctness",
            claim: "Slice drops the final element.",
            evidence: [{ file_path: "a.txt", line_number: 5, quote: "unsafe operation" }],
          },
        ];
      }
      if (answer.version === "verify-2") {
        for (const v of answer.verdicts) {
          const c = brief.batch!.candidates.find((item) => item.id === v.id)!;
          v.line_number = 5;
          v.title = c.kind === "finder" ? c.candidate.title : v.title;
        }
      }
      return answer;
    }, ["a.txt"]);
    writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(6));
    f.change.coverage.set("a.txt", makeLineSet([5]));
    f.manifest.lenses.push({ name: "correctness", confidenceFloor: 0.7 });
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.report.findings.map((item) => item.title)).toEqual(["Missing null guard", "Off-by-one slice end"]);
  });

  it("hides scanner-origin observations below severityThreshold into below_threshold while preserving scanner >= threshold, finder observations, and repo-rule findings", async () => {
    const styleFile = { path: "STYLE.md", text: "Require explicit query parameters in all search functions." };
    const f = setup((answer, _request, brief) => {
      if (answer.version === "find-3") {
        answer.candidates = [
          {
            ...candidate("a.txt", "Finder info note"),
            line_number: 1,
            severity: "info",
            category: "style",
            claim: "Variable name could be clearer.",
            evidence: [{ file_path: "a.txt", line_number: 1, quote: "unsafe operation" }],
          },
          {
            ...candidate("a.txt", "Repo rule break"),
            line_number: 5,
            severity: "major",
            category: "maintainability",
            claim: "Query omits explicit parameters.",
            evidence: [{ file_path: "a.txt", line_number: 5, quote: "unsafe operation" }],
          },
        ];
      }
      if (answer.version === "verify-2") {
        for (const v of answer.verdicts) {
          const c = brief.batch!.candidates.find((item) => item.id === v.id)!;
          if (c.id === "c1") {
            v.line_number = 2;
            v.severity = "info";
            v.category = "maintainability";
            v.tier = "observation";
            v.title = "Scanner info lint";
          } else if (c.id === "c2") {
            v.line_number = 3;
            v.severity = "minor";
            v.category = "maintainability";
            v.tier = "observation";
            v.title = "Scanner minor lint";
          } else if (c.id === "c3") {
            v.line_number = 4;
            v.severity = "major";
            v.category = "maintainability";
            v.tier = "observation";
            v.title = "Scanner major observation";
          } else if (c.kind === "finder" && c.candidate.title === "Finder info note") {
            asNote(v);
            v.line_number = 1;
            v.severity = "info";
            v.category = "style";
            v.title = "Finder info note";
          } else if (c.kind === "finder" && c.candidate.title === "Repo rule break") {
            v.line_number = 5;
            v.severity = "major";
            v.category = "maintainability";
            v.tier = "finding";
            v.title = "Repo rule break";
            v.rule = { file: "STYLE.md", heading: null, quote: "Require explicit query parameters in all search functions" };
          }
        }
      }
      return answer;
    }, ["a.txt"]);
    writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(6));
    f.change.coverage.set("a.txt", makeLineSet([1, 2, 3, 4, 5]));
    f.scan.candidates.push(
      { ...scanner("a.txt", "c1"), source: "ruff", ruleId: "F401", token: "ruff:F401", reviewSeverity: "info", lineStart: 2, lineEnd: 2 },
      { ...scanner("a.txt", "c2"), source: "ruff", ruleId: "F841", token: "ruff:F841", reviewSeverity: "minor", lineStart: 3, lineEnd: 3 },
      { ...scanner("a.txt", "c3"), source: "ruff", ruleId: "E711", token: "ruff:E711", reviewSeverity: "major", lineStart: 4, lineEnd: 4 },
    );
    f.config.severityThreshold = "major";
    f.config.blockOnSeverity = "major";
    f.args.instructionFiles = [styleFile];
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.report.findings.map((item) => item.title)).toEqual(["Repo rule break"]);
    expect(r.report.observations?.map((item) => item.title)).toEqual(["Scanner major observation", "Finder info note"]);
    expect(r.report.below_threshold).toBe(2);
    expect(r.hidden.map((f) => f.title).sort()).toEqual(["Scanner info lint", "Scanner minor lint"]);
    expect(r.verdicts.find((v) => v.id === "c1")?.outcome).toBe("below_threshold");
    expect(r.verdicts.find((v) => v.id === "c2")?.outcome).toBe("below_threshold");
    expect(r.verdicts.find((v) => v.id === "c3")?.outcome).toBe("observation");
  });
});

it("does not credit briefCarried for a finder that started and timed out, so unreadRangeCount counts both timed-out and unstarted ranges", async () => {
  const f = setup((answer) => {
    if (answer.version === "find-3") answer.candidates = [];
    return answer;
  }, ["a.txt", "b.txt", "c.txt"]);
  f.args.sessionConcurrency = 1;
  const cap = "the reviewer timed out and was stopped at the 1 second cap; pass --timeout <seconds> to allow more";
  f.args.timedOut = cap;
  const open = f.args.openSession;
  let seen = 0;
  f.args.openSession = (role) => {
    seen++;
    if (seen === 1) return open(role);
    // Second unit's finder starts (sentRounds === 1) and times out before answering;
    // advancing past the deadline leaves the third unit never started.
    return {
      send: async () => {
        f.advance(60_000);
        return { finalText: "", calls: [], usage: { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null }, sessionId: null, failure: cap };
      },
      sentRounds: 1,
      kill: () => {},
      close: async () => {},
    };
  };
  const r = await runStagedReview(f.args);
  const coverage = readCoverage({ change: f.change, obligations: r.obligations, briefCarried: r.briefCarried, digestCarried: r.digestCarried, delivered: r.delivered, trace: [] });
  expect(coverage.hunks).toBe(3);
  expect(coverage.covered).toBe(1);
  expect(coverage.unread.map((h) => h.path).sort()).toEqual(["b.txt", "c.txt"]);
  expect(r.missing).toContain("hunk h2 of b.txt:1-1 was not examined by the all pass");
  expect(r.missing).toContain("hunk h3 of c.txt:1-1 was not examined by the all pass");
  const record = completionRecord({ change: f.change, reviewer: { driver: "codex", version: "test", pid: null, started_at: "now", ended_at: "now", duration_ms: 1000, rounds: 2, usage: { turns: 1, input_tokens: null, output_tokens: null, cost_usd: null }, sessions: r.sessions }, snapshot: { tree: null, before: "same", after: "same" }, candidates: { total: 0, disposed: 0 }, coverage, trace: [], submissionErrors: [], wholeRepo: false, missing: r.missing });
  const receipt = renderReceipt({ ...r.report, completion: record }, { html: "/r/report.html", md: "/r/report.md", color: false });
  expect(receipt).toContain("Not examined: 2 of 3 changed ranges, in 2 files.");
});

it("throwing findBrief fails only that unit instead of aborting the whole review", async () => {
  const f = setup((answer) => {
    if (answer.version === "find-3") answer.candidates = [];
    return answer;
  }, ["a.txt", "b.txt"]);
  const origFindBrief = f.args.findBrief;
  let unitsReady = false;
  f.args.onUnits = () => { unitsReady = true; };
  f.args.findBrief = (unit, pass) => {
    if (unitsReady && unit.files.includes("a.txt")) throw new Error("brief generation failed for a.txt");
    return origFindBrief(unit, pass);
  };
  const r = await runStagedReview(f.args);
  expect(r.finishedUnits).toHaveLength(1);
  expect(r.missing.some((m) => m.includes("a.txt"))).toBe(true);
  expect(r.missing.some((m) => m.includes("b.txt"))).toBe(false);
});

it("long chain of nearby finder candidates does not exceed the verifier batch size cap", async () => {
  const lines = Array.from({ length: 50 }, (_, i) => `const value${i + 1} = computeUnsafe(${i + 1});`).join("\n") + "\n";
  const f = setup((answer) => {
    if (answer.version === "find-3") {
      answer.candidates = Array.from({ length: 14 }, (_, idx) => {
        const line = 10 + idx * 2;
        return {
          ...candidate("a.txt", `Distinct defect ${idx + 1}`),
          line_number: line,
          line_end: line,
          category: "bug",
          severity: "major",
          claim: `Concrete failure path ${idx + 1} on line ${line}.`,
          evidence: [{ file_path: "a.txt", line_number: line, quote: `const value${line} = computeUnsafe(${line});` }],
        };
      });
    }
    return answer;
  }, ["a.txt"]);
  writeFileSync(join(f.dir, "a.txt"), lines);
  f.change.coverage.set("a.txt", makeLineSet(Array.from({ length: 50 }, (_, i) => i + 1)));
  const batchSizes = new Map<string, number>();
  const origVerifyBrief = f.args.verifyBrief;
  f.args.verifyBrief = (batch) => {
    const key = batch.candidates.map((c) => c.id).join(",");
    batchSizes.set(key, batch.candidates.length);
    return origVerifyBrief(batch);
  };
  await runStagedReview(f.args);
  const sizes = [...batchSizes.values()];
  expect(sizes.length).toBeGreaterThanOrEqual(2);
  expect(sizes.reduce((a, b) => a + b, 0)).toBe(14);
  for (const size of sizes) expect(size).toBeLessThanOrEqual(8);
});

it("completes cleanly when 1 isolated minor or below-threshold scanner lint item exhausts correction rounds", async () => {
  const em = String.fromCharCode(0x2014);
  const fMinor = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = [];
    if (answer.version === "verify-2" && brief.batch?.file === "a.txt") {
      for (const v of answer.verdicts) {
        if (v.id === "c1") v.problem = `Lint ${em} still stuck.`;
      }
    }
    return answer;
  }, ["a.txt"]);
  fMinor.config.blockOnSeverity = "major";
  fMinor.config.severityThreshold = "minor";
  fMinor.scan.candidates.push({ ...scanner("a.txt", "c1"), reviewSeverity: "minor" });
  const rMinor = await runStagedReview(fMinor.args);
  expect(rMinor.missing).toEqual([]);
  expect(rMinor.isolatedUnchecked).toBe(1);
  expect(rMinor.report.verdict).toBe("passed");
  expect(rMinor.report.not_reviewed.map((c) => c.id)).toEqual(["c1"]);
  const compMinor = completionRecord({
    change: fMinor.change,
    reviewer: null as never,
    snapshot: { tree: null, before: "same", after: "same" },
    candidates: { total: rMinor.required, disposed: rMinor.disposed },
    isolatedUnchecked: rMinor.isolatedUnchecked,
    coverage: { hunks: 1, covered: 1, unread: [], files_read: [], files_not_read: [] },
    trace: [],
    submissionErrors: [],
    wholeRepo: false,
    missing: rMinor.missing,
  });
  expect(compMinor.missing.filter((m) => m.includes("disposition"))).toEqual([]);

  // Below config.severityThreshold (nitpick < minor): hidden into below_threshold, not not_reviewed.
  const fNit = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = [];
    if (answer.version === "verify-2" && brief.batch?.file === "a.txt") {
      for (const v of answer.verdicts) {
        if (v.id === "c1") v.problem = `Nitpick ${em} still stuck.`;
      }
    }
    return answer;
  }, ["a.txt"]);
  fNit.config.blockOnSeverity = "major";
  fNit.config.severityThreshold = "minor";
  fNit.scan.candidates.push({ ...scanner("a.txt", "c1"), reviewSeverity: "nitpick" });
  const rNit = await runStagedReview(fNit.args);
  expect(rNit.missing).toEqual([]);
  expect(rNit.isolatedUnchecked).toBe(1);
  expect(rNit.report.verdict).toBe("passed");
  expect(rNit.report.not_reviewed).toEqual([]);
  expect(rNit.report.below_threshold).toBe(1);
  expect(rNit.hidden.map((f) => [f.origin, f.candidate])).toEqual([["scanner", "c1"]]);
  expect(rNit.verdicts.find((v) => v.id === "c1")?.outcome).toBe("below_threshold");
});

it("blocks when 1 isolated critical scanner item exhausts correction rounds", async () => {
  const em = String.fromCharCode(0x2014);
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = [];
    if (answer.version === "verify-2" && brief.batch?.file === "a.txt") {
      for (const v of answer.verdicts) {
        if (v.id === "c1") v.problem = `Critical ${em} still stuck.`;
      }
    }
    return answer;
  }, ["a.txt"]);
  f.config.blockOnSeverity = "major";
  f.scan.candidates.push({ ...scanner("a.txt", "c1"), reviewSeverity: "critical" });
  const r = await runStagedReview(f.args);
  expect(r.missing).toEqual([]);
  expect(r.isolatedUnchecked).toBe(1);
  expect(r.report.not_reviewed.map((c) => c.id)).toEqual(["c1"]);
  expect(r.report.verdict).toBe("blocked");
});

it("blocks (never incomplete) when a confirmed critical finding sits beside 1 stuck minor scanner item", async () => {
  const em = String.fromCharCode(0x2014);
  const f = setup((answer) => {
    if (answer.version === "verify-2") {
      for (const v of answer.verdicts) {
        if (v.id === "c1") v.problem = `Minor lint ${em} stuck.`;
        if (v.id.startsWith("k")) v.severity = "critical";
      }
    }
    return answer;
  }, ["a.txt", "b.txt"]);
  f.config.blockOnSeverity = "major";
  f.scan.candidates.push({ ...scanner("a.txt", "c1"), reviewSeverity: "minor" });
  const r = await runStagedReview(f.args);
  expect(r.missing).toEqual([]);
  expect(r.isolatedUnchecked).toBe(1);
  expect(r.report.findings.some((x) => x.severity === "critical")).toBe(true);
  expect(r.report.verdict).toBe("blocked");
  const comp = completionRecord({
    change: f.change,
    reviewer: { driver: "claude", version: "test", pid: null, started_at: "now", ended_at: "now", duration_ms: 0, rounds: 1, usage: { turns: 1, input_tokens: null, output_tokens: null, cost_usd: null } },
    snapshot: { tree: null, before: "same", after: "same" },
    candidates: { total: r.required, disposed: r.disposed },
    isolatedUnchecked: r.isolatedUnchecked,
    coverage: { hunks: 2, covered: 2, unread: [], files_read: [], files_not_read: [] },
    trace: [],
    submissionErrors: [],
    wholeRepo: false,
    missing: r.missing,
  });
  expect(comp.status).toBe("complete");
  const receipt = gateReceipt({ ...r.report, completion: comp }, "complete", ".openqodex/reviews/x", "/r/report.html", f.config);
  const decision = checkPush({ currentChangeId: f.change.id, receipt, config: f.config });
  expect(decision.decision).toBe("deny");
  expect(decision.reason).toBe("blocked_findings");
});

it("marks the review incomplete when more than 2 scanner candidates get stuck", async () => {
  const em = String.fromCharCode(0x2014);
  // The first scanner is stuck in one batch, the other two in the next.
  const f = setup((answer, _request, brief) => {
    if (answer.version === "find-3") answer.candidates = brief.unit!.id === "u1" ? sixOn("a.txt") : [];
    if (answer.version === "verify-2") {
      for (const v of answer.verdicts) {
        if (v.id.startsWith("c")) v.problem = `Stuck ${em} scanner.`;
      }
    }
    return answer;
  }, ["a.txt", "b.txt", "c.txt"]);
  f.config.blockOnSeverity = "major";
  f.scan.candidates.push(
    { ...scanner("a.txt", "c1"), reviewSeverity: "minor" },
    { ...scanner("b.txt", "c2"), reviewSeverity: "minor" },
    { ...scanner("c.txt", "c3"), reviewSeverity: "minor" },
  );
  const r = await runStagedReview(f.args);
  expect(r.isolatedUnchecked).toBe(0);
  expect(r.missing.filter((line) => line.includes("the verifier exhausted its correction rounds")).map((line) => line.split(" were not verified")[0]).sort()).toEqual(["candidates c1", "candidates c2, c3"]);
  expect(r.report.verdict).toBe("incomplete");
  expect(r.report.not_reviewed.map((c) => c.id).sort()).toEqual(["c1", "c2", "c3"]);
});

it("accepts a scanner refutation quoting a backticked em dash or escaped control-char regex without correction rounds", async () => {
  const f = setup((answer) => {
    if (answer.version === "find-3") answer.candidates = [];
    if (answer.version === "verify-2") {
      for (const v of answer.verdicts) {
        if (v.id === "c1") {
          v.verdict = "refuted";
          v.reason = "Line 1 intentionally strips `/[\\x00-\\x1f]/` and replaces `\u2014` in source text.";
        }
      }
    }
    return answer;
  }, ["a.txt"]);
  f.scan.candidates.push({ ...scanner("a.txt", "c1"), reviewSeverity: "minor" });
  const r = await runStagedReview(f.args);
  expect(r.missing).toEqual([]);
  expect(r.rounds).toEqual([]);
  expect(r.report.not_reviewed).toEqual([]);
  expect(r.report.dropped.map((d) => d.candidate.id)).toEqual(["c1"]);
  expect(r.report.verdict).toBe("passed");
});

describe("same-key deduplication in verdicts.json (issue 529)", () => {
  it("marks the second same-key confirmed finding as duplicate with folded_into naming the kept candidate", async () => {
    const f = setup((answer) => {
      if (answer.version === "find-3" && answer.candidates.length) {
        answer.candidates = [
          { ...candidate("a.txt", "Repeated defect"), lens: "correctness", line_number: 1, evidence: [{ file_path: "a.txt", line_number: 1, quote: "unsafe operation" }] },
          { ...candidate("a.txt", "repeated defect."), lens: "correctness", line_number: 10, evidence: [{ file_path: "a.txt", line_number: 10, quote: "unsafe operation" }] },
        ];
      }
      if (answer.version === "verify-2") {
        for (const v of answer.verdicts) v.line_number = 1;
      }
      return answer;
    }, ["a.txt"]);
    writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(12));
    f.manifest.lenses.push({ name: "correctness", confidenceFloor: 0.7 });
    f.change.coverage.set("a.txt", makeLineSet([1, 10]));
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.report.findings).toHaveLength(1);
    expect(r.verdicts.map((v) => [v.id, v.outcome, v.folded_into])).toEqual([
      ["k1", "finding", null],
      ["k2", "duplicate", "k1"],
    ]);
  });

  it("keeps the higher-severity candidate when same-key confirmed findings differ in severity", async () => {
    const f = setup((answer) => {
      if (answer.version === "find-3" && answer.candidates.length) {
        answer.candidates = [
          { ...candidate("a.txt", "Unsafe input"), lens: "correctness", line_number: 1, evidence: [{ file_path: "a.txt", line_number: 1, quote: "unsafe operation" }] },
          { ...candidate("a.txt", "unsafe input."), lens: "correctness", line_number: 10, evidence: [{ file_path: "a.txt", line_number: 10, quote: "unsafe operation" }] },
          { ...candidate("a.txt", "Linked duplicate"), lens: "correctness", category: "security", line_number: 12, evidence: [{ file_path: "a.txt", line_number: 12, quote: "unsafe operation" }] },
        ];
      }
      if (answer.version === "verify-2") {
        const byTitle = new Map(answer.verdicts.map((v) => [v.title, v]));
        const first = byTitle.get("Unsafe input");
        const second = byTitle.get("unsafe input.");
        const third = byTitle.get("Linked duplicate");
        if (first) { first.line_number = 1; first.severity = "minor"; }
        if (second) { second.line_number = 1; second.severity = "major"; }
        if (third) Object.assign(third, { line_number: 12, severity: "minor", duplicate_of: "k1", same_fix: "Check the input once before line 1." });
      }
      return answer;
    }, ["a.txt"]);
    writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(14));
    f.manifest.lenses.push({ name: "correctness", confidenceFloor: 0.7 });
    f.change.coverage.set("a.txt", makeLineSet([1, 10, 12]));
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.report.findings).toHaveLength(1);
    expect(r.report.findings[0]!.severity).toBe("major");
    expect(r.verdicts.map((v) => [v.id, v.outcome, v.folded_into])).toEqual([
      ["k1", "duplicate", "k2"],
      ["k2", "finding", null],
      ["k3", "duplicate", "k2"],
    ]);
  });

  it("marks a lower-tier observation sharing a key with a finding as duplicate with folded_into", async () => {
    const f = setup((answer) => {
      if (answer.version === "find-3" && answer.candidates.length) {
        answer.candidates = [
          { ...candidate("a.txt", "Shared defect"), lens: "correctness", line_number: 1, evidence: [{ file_path: "a.txt", line_number: 1, quote: "unsafe operation" }] },
          { ...candidate("a.txt", "shared defect."), lens: "correctness", line_number: 10, evidence: [{ file_path: "a.txt", line_number: 10, quote: "unsafe operation" }] },
        ];
      }
      if (answer.version === "verify-2") {
        const byTitle = new Map(answer.verdicts.map((v) => [v.title, v]));
        const obs = byTitle.get("Shared defect")!;
        const finding = byTitle.get("shared defect.")!;
        asNote(obs); obs.line_number = 1; obs.severity = "critical";
        finding.line_number = 1; finding.tier = "finding"; finding.severity = "major";
      }
      return answer;
    }, ["a.txt"]);
    writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(12));
    f.manifest.lenses.push({ name: "correctness", confidenceFloor: 0.7 });
    f.change.coverage.set("a.txt", makeLineSet([1, 10]));
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.report.findings).toHaveLength(1);
    expect(r.report.observations).toEqual([]);
    expect(r.verdicts.map((v) => [v.id, v.outcome, v.folded_into])).toEqual([
      ["k1", "duplicate", "k2"],
      ["k2", "finding", null],
    ]);
  });

  it("marks same-key deduplicated observations and possible issues as duplicate with folded_into", async () => {
    const f = setup((answer) => {
      if (answer.version === "find-3" && answer.candidates.length) {
        answer.candidates = [
          { ...candidate("a.txt", "Obs defect"), lens: "correctness", category: "style", line_number: 1, evidence: [{ file_path: "a.txt", line_number: 1, quote: "unsafe operation" }] },
          { ...candidate("a.txt", "obs defect."), lens: "correctness", category: "style", line_number: 6, evidence: [{ file_path: "a.txt", line_number: 6, quote: "unsafe operation" }] },
          { ...candidate("a.txt", "Poss defect"), lens: "correctness", category: "bug", line_number: 2, evidence: [{ file_path: "a.txt", line_number: 2, quote: "unsafe operation" }] },
          { ...candidate("a.txt", "poss defect."), lens: "correctness", category: "bug", line_number: 9, evidence: [{ file_path: "a.txt", line_number: 9, quote: "unsafe operation" }] },
        ];
      }
      if (answer.version === "verify-2") {
        const byTitle = new Map(answer.verdicts.map((v) => [v.title, v]));
        const o1 = byTitle.get("Obs defect")!;
        const o2 = byTitle.get("obs defect.")!;
        const p1 = byTitle.get("Poss defect")!;
        const p2 = byTitle.get("poss defect.")!;
        asNote(o1).line_number = 1;
        asNote(o2).line_number = 1;
        p1.line_number = 2; p1.confidence = 0.6;
        p2.line_number = 2; p2.confidence = 0.6;
      }
      return answer;
    }, ["a.txt"]);
    writeFileSync(join(f.dir, "a.txt"), "unsafe operation\n".repeat(12));
    f.manifest.lenses.push({ name: "correctness", confidenceFloor: 0.7 });
    f.change.coverage.set("a.txt", makeLineSet([1, 2, 6, 9]));
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.report.observations).toHaveLength(1);
    expect(r.report.possible).toHaveLength(1);
    expect(r.verdicts.map((v) => [v.id, v.outcome, v.folded_into])).toEqual([
      ["k1", "observation", null],
      ["k2", "duplicate", "k1"],
      ["k3", "possible", null],
      ["k4", "duplicate", "k3"],
    ]);
  });
});

describe("a candidate that fails its checks keeps the unit's valid findings (issue 528)", () => {
  const twoHunkText = "unsafe operation\n" + "safe line\n".repeat(8) + "real code here\n";
  const twoHunkDiff = "@@ -0,0 +1,1 @@\n+unsafe operation\n@@ -0,0 +10,1 @@\n+real code here\n";
  const goodCandidate = () => ({ ...candidate("a.txt", "Good defect"), line_number: 1, evidence: [{ file_path: "a.txt", line_number: 1, quote: "unsafe operation" }] });
  const badCandidate = () => ({ ...candidate("a.txt", "Bad quote"), line_number: 10, evidence: [{ file_path: "a.txt", line_number: 10, quote: "text not in file" }] });
  const fixedSecondCandidate = () => ({ ...candidate("a.txt", "Fixed second defect"), line_number: 10, evidence: [{ file_path: "a.txt", line_number: 10, quote: "real code here" }] });

  function setupTwoHunks(answerer: Answerer) {
    const f = setup(answerer, ["a.txt"]);
    writeFileSync(join(f.dir, "a.txt"), twoHunkText);
    f.change.coverage.set("a.txt", makeLineSet([1, 10]));
    f.change.diffs = [{ path: "a.txt", text: twoHunkDiff }];
    return f;
  }

  it("keeps valid findings and marks only the unsupported hunk missing when a required pass fails twice", async () => {
    const f = setupTwoHunks((answer, _request, brief) => {
      if (answer.version === "find-3" && brief.pass !== "deep") {
        answer.candidates = [goodCandidate(), badCandidate()];
      }
      return answer;
    });
    const r = await runStagedReview(f.args);
    expect(r.report.findings.map((x) => x.title)).toEqual(["Good defect"]);
    expect(r.report.low_confidence).toContainEqual(expect.objectContaining({ title: "Bad quote" }));
    expect(r.report.verdict).toBe("incomplete");
    expect(r.causes).toContainEqual({ cause: "answer_rejected", unit: "u1" });
    expect(r.missing.some((line) => line.includes("hunk h2 of a.txt:10-10"))).toBe(true);
    expect(r.missing.some((line) => line.includes("hunk h1 of a.txt:1-1"))).toBe(false);
    expect(r.finishedUnits).toEqual([]);
    expect(completion(r, f).status).toBe("incomplete");
  });

  it("completes cleanly when the retry finder fixes the bad quote", async () => {
    let finderSessions = 0;
    const f = setupTwoHunks((answer, request, brief) => {
      if (answer.version === "find-3" && brief.pass !== "deep") {
        if (request.messages.length === 2) finderSessions++;
        answer.candidates = finderSessions === 1 ? [goodCandidate(), badCandidate()] : [goodCandidate(), fixedSecondCandidate()];
      }
      if (answer.version === "verify-2") {
        for (const v of answer.verdicts) {
          const item = brief.batch!.candidates.find((c) => c.id === v.id)!;
          if (item.kind === "finder") v.line_number = item.candidate.line_number;
        }
      }
      return answer;
    });
    const r = await runStagedReview(f.args);
    expect(finderSessions).toBe(2);
    expect(r.report.findings.map((x) => x.title).sort()).toEqual(["Fixed second defect", "Good defect"]);
    expect(r.missing).toEqual([]);
    expect(r.report.verdict).not.toBe("incomplete");
    expect(completion(r, f).status).toBe("complete");
  });

  it("keeps the fallback's valid finding when time runs out before the retry session", async () => {
    let rounds = 0;
    const f = setupTwoHunks((answer, _request, brief) => {
      if (answer.version === "find-3" && brief.pass !== "deep") {
        rounds++;
        answer.candidates = [goodCandidate(), badCandidate()];
        // Advance past the finders' half-cap after the correction round finishes.
        if (rounds >= 3) f.advance(31_000);
      }
      return answer;
    });
    const r = await runStagedReview(f.args);
    expect(r.sessions.filter((s) => s.role.startsWith("finder:u1:all"))).toHaveLength(1);
    expect(r.report.findings.map((x) => x.title)).toEqual(["Good defect"]);
    expect(r.report.low_confidence).toContainEqual(expect.objectContaining({ title: "Bad quote" }));
    expect(r.report.verdict).toBe("incomplete");
    expect(r.missing.some((line) => line.includes("hunk h2 of a.txt:10-10"))).toBe(true);
    expect(r.missing.some((line) => line.includes("hunk h1 of a.txt:1-1"))).toBe(false);
  });

  it("keeps a rejected deep-pass candidate in low_confidence even when no valid candidate remains", async () => {
    const f = setup((answer, _request, brief) => {
      if (answer.version === "find-3" && brief.pass !== "deep") {
        answer.candidates = [];
      }
      if (answer.version === "find-3" && brief.pass === "deep") {
        answer.candidates = [{ ...candidate("a.ts", "Deep bad quote"), line_number: 1, evidence: [{ file_path: "a.ts", line_number: 1, quote: "missing text" }] }];
      }
      return answer;
    }, ["a.ts"]);
    f.config.deep = true;
    f.args.deadline = f.args.now() + 300_000;
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    expect(r.report.verdict).toBe("passed");
    expect(r.report.low_confidence).toContainEqual(expect.objectContaining({ title: "Deep bad quote" }));
  });
});

describe("finder timeout wording (issue 507)", () => {
  it("uses generic TIMED_OUT for a timed-out deep finder instead of the full cap", async () => {
    const f = setup((answer, _request, brief) => {
      if (answer.version === "find-3" && brief.pass !== "deep") answer.candidates = [];
      return answer;
    }, ["a.ts"]);
    f.config.deep = true;
    f.args.deadline = f.args.now() + 600_000;
    f.args.timedOut = "the reviewer timed out and was stopped at the 10 minute cap; pass --timeout <seconds> to allow more";
    f.args.findTimedOut = "the reviewer timed out and was stopped at the finders' half of the 10 minute cap; pass --timeout <seconds> to allow more";
    const open = f.args.openSession;
    f.args.openSession = (role) => {
      if (!role.endsWith(":deep")) return open(role);
      return { send: async () => ({ finalText: "", calls: [], usage: { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null }, sessionId: null, failure: TIMED_OUT }), kill: () => {}, close: async () => {} };
    };
    const r = await runStagedReview(f.args);
    expect(r.missing).toEqual([]);
    const deep = r.sessions.find((s) => s.role.endsWith(":deep"));
    expect(deep?.failure).toBe(TIMED_OUT);
    expect(deep?.failure).not.toContain("10 minute cap");
  });

  it("puts the full-cap timeout first and once when both a finder and a verifier time out", async () => {
    const f = setup(undefined, ["a.txt", "b.txt"]);
    f.args.deadline = f.args.now() + 60_000;
    f.args.timedOut = "the reviewer timed out and was stopped at the 1 minute cap; pass --timeout <seconds> to allow more";
    f.args.findTimedOut = "the reviewer timed out and was stopped at the finders' half of the 1 minute cap; pass --timeout <seconds> to allow more";
    const open = f.args.openSession;
    f.args.openSession = (role) => {
      if (role.startsWith("finder:u2:") || role.startsWith("verifier:")) {
        return { send: async () => ({ finalText: "", calls: [], usage: { turns: 0, input_tokens: null, output_tokens: null, cost_usd: null }, sessionId: null, failure: TIMED_OUT }), kill: () => {}, close: async () => {} };
      }
      return open(role);
    };
    const r = await runStagedReview(f.args);
    expect(r.missing[0]).toBe(f.args.timedOut);
    expect(r.missing.filter((line) => line === f.args.timedOut)).toHaveLength(1);
  });
});
