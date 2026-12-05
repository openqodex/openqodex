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
import { afterAll, expect, it } from "vitest";
import type { FindAnswer, ReviewUnit, VerifyAnswer, VerifyBatch } from "@openqodex/core";
import { runStagedReview } from "../src/stages.js";
import type { StagedArgs } from "../src/stages.js";
import type { Turn } from "../src/agents/driver.js";
import { candidate, cleanupFixtures, fixture, verdict } from "./staged-fixture.js";

afterAll(cleanupFixtures);

const usage = { turns: 1, input_tokens: 10, output_tokens: 5, cost_usd: null };
const answerTurn = (value: unknown): Turn => ({ finalText: JSON.stringify(value), calls: [], usage, sessionId: null, failure: null });
const failTurn = (failure: string, boundary = true): Turn => ({ finalText: "", calls: [], usage, sessionId: null, failure, ...(boundary ? { boundary: true as const } : {}) });

type Brief = { unit?: ReviewUnit; batch?: VerifyBatch; pass?: string };
// `first`: what a session's first turn does, by role; undefined answers well.
// A session that waits (`hold`) answers once released or killed.
function harness(first: (role: string) => Turn | "hold" | undefined, opts: { traced?: boolean; files?: string[] } = {}) {
  const f = fixture(opts.files);
  const started: string[] = [];
  const killed: string[] = [];
  const releases: (() => void)[] = [];
  const good = (brief: Brief): Turn => {
    if (brief.unit) {
      const answer: FindAnswer = { version: "find-1", change_id: f.change.id, unit: brief.unit.id, examined: brief.unit.hunks.map((h) => h.id), analysis: brief.unit.hunks.map((h) => ({ hunk: h.id, changed: "The operation changed.", could_break: "Inputs can be unsafe." })), candidates: brief.pass === "local" ? [candidate(brief.unit.files[0]!)] : [] };
      return answerTurn(answer);
    }
    const answer: VerifyAnswer = { version: "verify-1", change_id: f.change.id, verdicts: brief.batch!.candidates.map((c) => verdict(c)) };
    return answerTurn(answer);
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
          return good(brief);
        },
        kill() { alive = false; killed.push(role); release(); },
        async close() { release(); },
      };
    },
  };
  return { f, args, started, killed };
}

const SEARCH = "the reviewer used a tool it was not given (search_web)";

it("T18. a finder's first attempt breaches: no retry, siblings killed, no verifier, the breach is missing work", async () => {
  const h = harness((role) => role === "finder:u1:local" ? failTurn(SEARCH) : role.startsWith("finder:") ? "hold" : undefined);
  const r = await runStagedReview(h.args);
  expect(h.started).not.toContain("finder:u1:local:retry1");
  expect(h.started.some((role) => role.startsWith("verifier:"))).toBe(false);
  // The three other finders were live when the breach came back.
  expect(h.killed).toEqual(expect.arrayContaining(["finder:u1:contracts", "finder:u2:contracts", "finder:u2:local"]));
  expect(r.missing[0]).toBe(SEARCH);
  expect(r.causes[0]).toEqual({ cause: "boundary_breach" });
  expect(r.report.verdict).toBe("incomplete");
  expect(r.submission.findings).toEqual([]);
});

it("T19. a verifier's first attempt breaches: no retry, live verifiers killed, no later verifier starts", async () => {
  // Four files: four verifier batches, three of them at once.
  const h = harness((role) => role === "verifier:1" ? failTurn("the reviewer read outside the snapshot (/etc/passwd, outside the review copy)") : role.startsWith("verifier:") ? "hold" : undefined, { files: ["a.txt", "b.txt", "c.txt", "d.txt"] });
  const r = await runStagedReview(h.args);
  expect(h.started).not.toContain("verifier:1:retry1");
  expect(h.started.filter((role) => role.startsWith("verifier:")).sort()).toEqual(["verifier:1", "verifier:2", "verifier:3"]);
  expect(h.killed).toEqual(expect.arrayContaining(["verifier:2", "verifier:3"]));
  expect(r.missing[0]).toBe("the reviewer read outside the snapshot (/etc/passwd, outside the review copy)");
  expect(r.report.verdict).toBe("incomplete");
});

it("T19. a review copy that changed under a finder is not retried either", async () => {
  const changed = "the snapshot changed while the reviewer read it (review copy)";
  const h = harness((role) => role === "finder:u1:local" ? failTurn(changed) : undefined, { files: ["a.txt"] });
  const r = await runStagedReview(h.args);
  expect(h.started).not.toContain("finder:u1:local:retry1");
  expect(r.missing[0]).toBe(changed);
  expect(r.causes[0]).toEqual({ cause: "boundary_breach" });
});

it("T22. a Claude Code turn that read outside the snapshot, then a good retry: the review is still incomplete", async () => {
  // Claude Code's driver flags nothing: its failure line alone says breach.
  const h = harness((role) => role === "finder:u1:local" ? failTurn("the reviewer read outside the snapshot: /Users/x/.ssh/id_ed25519", false) : undefined, { traced: true, files: ["a.txt"] });
  const r = await runStagedReview(h.args);
  expect(h.started).not.toContain("finder:u1:local:retry1");
  expect(r.missing[0]).toBe("the reviewer read outside the snapshot: /Users/x/.ssh/id_ed25519");
  expect(r.report.verdict).toBe("incomplete");
});

it("a failure that is not a breach is still retried once", async () => {
  const h = harness((role) => role === "finder:u1:local" ? failTurn("claude exited with code 1", false) : undefined, { files: ["a.txt"] });
  const r = await runStagedReview(h.args);
  expect(h.started).toContain("finder:u1:local:retry1");
  expect(r.missing).toEqual([]);
});
