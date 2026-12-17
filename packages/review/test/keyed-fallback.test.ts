// A keyed provider as a seat of the project's reviewer list, in the review
// core: when it reviews, when it is passed over, and what it says before
// any code leaves. The keyed model is a scripted model provider and the
// login tool a scripted driver, the two stand-ins the repo's rules allow;
// git, the snapshot, the brief and the checks are real.
//
// Ways it could fail, written before the code:
//  1. A keyed provider the list reaches only after another entry could not
//     start or could not serve reviews without the developer's fallback
//     switch, so the code goes to a company nobody chose for that case.
//  2. The keyed provider is passed over without its reason, or the reason
//     does not say how to allow it.
//  3. No line names the provider and its address before the first request,
//     or the line goes out as progress, which --quiet hides.
//  4. A keyed provider that cannot serve (a limit after its retries) ends
//     the review instead of handing it to the next entry; or a keyed entry
//     after it is started without its switch.
//  5. A keyed attempt that changed the snapshot is dropped for the next
//     entry, which hides the breach.
//  6. --all starts a keyed provider, which cannot review the whole
//     repository yet.
//  7. A keyed seat is resolved before the list reaches it, or when the host
//     gave no way to resolve one (the library).
//  8. The library's own model (deps.model) changes: it still reviews with
//     one attempt per call and no line.
//  9. A keyed seat whose first call gets limit-field moves to the next list
//     entry instead of finishing the review on that seat.
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { ReviewerEntry } from "@openqodex/core";
import { renderReceipt } from "@openqodex/core";
import { createToolResolver, openqodexHome, toolsDir } from "@openqodex/scanners";
import { makeConfig } from "../../core/src/test-fixtures.js";
import { runReviewCore } from "../src/review-change.js";
import type { ReviewCoreResult, ReviewDeps, ReviewEvent } from "../src/review-change.js";
import { serverScope } from "../src/scoped.js";
import { decideIncremental } from "../src/incremental.js";
import { reviewerError } from "../src/agents/driver.js";
import type { ReviewerDriver, ReviewerSession, Turn } from "../src/agents/driver.js";
import { ProviderError } from "../src/providers/openai-chat.js";
import type { ModelReviewer } from "../src/reviewer.js";
import { fixtureModel } from "./fixture-model.js";
import { cacheFolder, tempDir, removeTempDirs } from "../../../tests/temp-dirs.mjs";

const gitleaksRoot = [process.env.OPENQODEX_E2E_HOME ?? cacheFolder("openqodex-e2e-home"), openqodexHome()]
  .map(toolsDir).find((root) => existsSync(join(root, "gitleaks"))) ?? null;

afterAll(removeTempDirs);

const LIMIT = reviewerError("You've hit your usage limit. Upgrade to Pro or try again later.");

// A login tool: `cannot` says it cannot start; `limit` fails its first turn
// with a usage limit; else it answers with no finding.
type Tool = ReviewerDriver & { starts: number };
function tool(name: string, how: { cannot?: boolean; limit?: boolean } = {}): Tool {
  const driver: Tool = {
    name,
    traced: false,
    starts: 0,
    async detect() {
      return how.cannot ? { ok: false as const, missing: `${name} is not logged in`, fix: `run ${name} login` } : { ok: true as const, version: "9.9.9", bin: `/fake/${name}` };
    },
    start(): ReviewerSession {
      driver.starts++;
      return {
        pid: null,
        async send(text: string): Promise<Turn> {
          const usage = { turns: 1, input_tokens: 1, output_tokens: 1, cost_usd: null };
          if (how.limit) return { finalText: "", calls: [], usage, sessionId: null, failure: LIMIT };
          const id = /`change_id`: `([0-9a-f]{12})`/.exec(text)?.[1] ?? "missing";
          return { finalText: JSON.stringify({ version: 2, change_id: id, summary: `Reviewed by ${name}.`, findings: [], dropped: [] }), calls: [], usage, sessionId: null, failure: null };
        },
        async close() {},
      };
    },
  };
  return driver;
}

// A keyed model that answers every request with a rate limit.
function limited(name: string): ModelReviewer & { sent: number } {
  const m = {
    kind: "model" as const,
    model: name,
    maxOutputTokens: 4096,
    sent: 0,
    async complete(): Promise<never> {
      m.sent++;
      throw new ProviderError("rate-limit", `${name} hit a rate limit (slow down)`, "slow down", 0);
    },
  };
  return m;
}

// `keyEnv` null: an address that takes no key.
type Keyed = { reviewer: ModelReviewer & { requests?: unknown[]; sent?: number }; fallback: boolean; keyEnv?: null };

async function review(list: ReviewerEntry[], drivers: ReviewerDriver[], keyed: Record<string, Keyed>, more: { all?: boolean; noModels?: boolean; model?: ReviewDeps["model"]; onWork?: (work: string) => void; now?: () => number; timeoutMs?: number } = {}) {
  const dir = tempDir("oq-keyed-repo-");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "readme.txt"), "before\n");
  git("add", ".");
  git("commit", "-qm", "Base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "readme.txt"), "after\n");
  git("add", ".");
  git("commit", "-qm", "Edit");
  const head = git("rev-parse", "HEAD");
  const decision = await decideIncremental({ clonePath: dir, mergeBaseSha: base, headSha: head });
  if (!decision.ok) throw new Error(decision.reason);
  const work = tempDir("oq-keyed-work-");
  more.onWork?.(work);
  const server = serverScope({ clonePath: dir, workDir: work, exclude: [], decision });
  const events: ReviewEvent[] = [];
  // The order of what happened: each line and each request to a keyed model.
  const order: string[] = [];
  const resolved: string[] = [];
  const models: ReviewDeps["models"] = more.noModels
    ? undefined
    : (entry) => {
        resolved.push(entry.provider);
        const k = keyed[entry.provider];
        if (k === undefined) return { ok: false, reason: `${entry.provider} is not set up on this machine` };
        const inner = k.reviewer;
        const reviewer: ModelReviewer = { ...inner, complete: (request) => { order.push(`request ${entry.provider}`); return inner.complete.call(inner, request); } };
        return { ok: true, reviewer, host: `${entry.provider}.example`, baseUrl: `https://${entry.provider}.example/v1`, keyEnv: k.keyEnv === null ? null : `${entry.provider.toUpperCase()}_KEY`, fallback: k.fallback };
      };
  const result: ReviewCoreResult = await runReviewCore(
    { repoRoot: dir, config: makeConfig({ stages: false }), scope: {}, target: head, only: ["osv-scanner"], noGraph: true, reviewer: list, web: false, timeoutMs: more.timeoutMs ?? 30_000, runtimeVersion: "0.0.0-test", ...(more.all ? { all: true } : {}) },
    {
      drivers,
      snapshots: server.snapshots,
      scoped: server.scoped,
      resolveTool: async () => { throw new Error("no matching scanner"); },
      resolveTarget: async () => ({ headSha: head, baseRef: "main", baseSource: "the host", baseSha: base, mergeBase: base, notes: [], release: async () => {} }),
      instructions: () => ({ text: "", hash: null }),
      onEvent: (e) => {
        events.push(e);
        if (e.type === "warning" || e.type === "progress" || e.type === "reviewer-restarted") order.push(`${e.type} ${e.line}`);
      },
      now: more.now ?? Date.now,
      ...(models ? { models } : {}),
      // Short waits, so a rate limit is retried within the test's time.
      retry: { delaysMs: [5, 5, 5], perSeat: 16, maxRetryAfterMs: 60_000, staggerMs: 0, jitter: () => 0 },
      ...(more.model ? { model: more.model } : {}),
    },
  );
  return { result, events, order, resolved, work };
}

const SENDS = "openqodex: this review sends the change to stub at https://stub.example/v1. It uses the key in STUB_KEY.";
const NOT_ALLOWED = "stub did not take over: it is a keyed provider and this machine has not allowed that. To allow it, add fallback: true under providers.stub in ~/.openqodex/config.yaml.";
const warnings = (events: ReviewEvent[]) => events.flatMap((e) => (e.type === "warning" ? [e.line] : []));
const reasons = (r: ReviewCoreResult) => (r.ended === "unavailable" ? r.reasons : []);

describe("the fallback table", () => {
  it("1, 3. keyed first, nothing above, fallback off: it reviews, and the line comes before its first request", async () => {
    const stub = fixtureModel({ model: "stub-model" });
    const { result, order } = await review([{ provider: "stub", model: "stub-model" }], [], { stub: { reviewer: stub, fallback: false } });
    expect(result.ended).toBe("model-reviewed");
    if (result.ended !== "model-reviewed") return;
    expect(result.keyed).toEqual({ provider: "stub", host: "stub.example", baseUrl: "https://stub.example/v1", keyEnv: "STUB_KEY" });
    expect(result.report.findings).toEqual([]);
    expect(stub.requests.length).toBeGreaterThan(0);
    const line = order.indexOf(`warning ${SENDS}`);
    expect(line).toBeGreaterThanOrEqual(0);
    expect(line).toBeLessThan(order.indexOf("request stub"));
  });

  it("3. a provider that takes no key says so, never naming a key, before its first request", async () => {
    const stub = fixtureModel({ model: "stub-model" });
    const { order } = await review([{ provider: "stub", model: "stub-model" }], [], { stub: { reviewer: stub, fallback: false, keyEnv: null } });
    const line = order.indexOf("warning openqodex: this review sends the change to stub at https://stub.example/v1. It sends no key.");
    expect(line).toBeGreaterThanOrEqual(0);
    expect(line).toBeLessThan(order.indexOf("request stub"));
  });

  it("1, 2. login tool cannot start, keyed below, fallback off: keyed passed over with the reason; unavailable", async () => {
    const stub = fixtureModel({ model: "stub-model" });
    const { result, events } = await review([{ tool: "codex" }, { provider: "stub", model: "stub-model" }], [tool("codex", { cannot: true })], { stub: { reviewer: stub, fallback: false } });
    expect(result.ended).toBe("unavailable");
    expect(stub.requests).toHaveLength(0);
    expect(reasons(result)).toEqual(["codex skipped: codex is not logged in; run codex login", `stub, model stub-model skipped: ${NOT_ALLOWED}`]);
    expect(warnings(events).some((w) => w.includes("sends the change"))).toBe(false);
  });

  it("1. login tool hits its limit, keyed below, fallback off: the same", async () => {
    const stub = fixtureModel({ model: "stub-model" });
    const codex = tool("codex", { limit: true });
    const { result } = await review([{ tool: "codex" }, { provider: "stub", model: "stub-model" }], [codex], { stub: { reviewer: stub, fallback: false } });
    expect(codex.starts).toBe(1);
    expect(result.ended).toBe("unavailable");
    expect(stub.requests).toHaveLength(0);
    expect(reasons(result).at(-1)).toBe(`stub, model stub-model skipped: ${NOT_ALLOWED}`);
  });

  it("1, 3. login tool hits its limit, keyed below, fallback on: keyed reviews, the line is printed, the takeover is named", async () => {
    const stub = fixtureModel({ model: "stub-model" });
    const { result, events } = await review([{ tool: "codex" }, { provider: "stub", model: "stub-model" }], [tool("codex", { limit: true })], { stub: { reviewer: stub, fallback: true } });
    expect(result.ended).toBe("model-reviewed");
    if (result.ended !== "model-reviewed") return;
    expect(warnings(events)).toContain(SENDS);
    expect(result.passed?.map((p) => [p.tool, p.outcome])).toEqual([["codex", "failed"]]);
    expect(result.passed?.[0]?.reason).toMatch(/^the reviewer hit its usage or plan limit/);
    expect(events.find((e) => e.type === "reviewer-restarted")).toMatchObject({ line: expect.stringMatching(/the review starts again with stub, model stub-model$/) });
  });

  it("4. keyed A rate limited past its retries, keyed B fallback off: B passed over", async () => {
    const a = limited("a-model");
    const b = fixtureModel({ model: "b-model" });
    const { result, events } = await review([{ provider: "a", model: "a-model" }, { provider: "b", model: "b-model" }], [], { a: { reviewer: a, fallback: false }, b: { reviewer: b, fallback: false } });
    // One call: the first request and its three retries.
    expect(a.sent).toBe(4);
    expect(b.requests).toHaveLength(0);
    expect(result.ended).toBe("unavailable");
    expect(reasons(result)[0]).toMatch(/^a, model a-model failed: the reviewer hit a rate limit/);
    expect(reasons(result)[1]).toMatch(/^b, model b-model skipped: b did not take over: it is a keyed provider/);
    expect(warnings(events)).toContain("openqodex: this review sends the change to a at https://a.example/v1. It uses the key in A_KEY.");
  });

  it("4. keyed cannot serve, login tool below: the tool reviews, with no switch", async () => {
    const codex = tool("codex");
    const { result } = await review([{ provider: "a", model: "a-model" }, { tool: "codex" }], [codex], { a: { reviewer: limited("a-model"), fallback: false } });
    expect(result.ended).toBe("reviewed");
    if (result.ended !== "reviewed") return;
    expect(codex.starts).toBe(1);
    expect(result.completion.reviewer?.driver).toBe("codex");
    expect(result.completion.reviewer?.passed?.[0]).toMatchObject({ provider: "a", model: "a-model", outcome: "failed" });
    expect(result.report.sent_to).toEqual(["a.example"]);
    expect(result.report.keyless).toBeUndefined();
    const receipt = renderReceipt(result.report, { html: "r.html", md: "r.md" });
    expect(receipt).toContain("The change was also sent by key to a.example.");
    expect(receipt).toContain("It took over from a, model a-model:");
    // The keyed attempt's calls were made, and are counted.
    expect(result.usage.calls.filter((c) => c.failureKind === "rate-limit")).toHaveLength(4);
  });

  it("1. login tool fails, keyed off, login tool: keyed passed over, the second tool reviews", async () => {
    const stub = fixtureModel({ model: "stub-model" });
    const claude = tool("claude");
    const { result } = await review([{ tool: "codex" }, { provider: "stub", model: "stub-model" }, { tool: "claude" }], [tool("codex", { limit: true }), claude], { stub: { reviewer: stub, fallback: false } });
    expect(result.ended).toBe("reviewed");
    if (result.ended !== "reviewed") return;
    expect(claude.starts).toBe(1);
    expect(stub.requests).toHaveLength(0);
    expect(result.completion.reviewer?.passed?.map((p) => [p.tool ?? p.provider, p.outcome])).toEqual([["codex", "failed"], ["stub", "skipped"]]);
  });

  it.skipIf(gitleaksRoot === null)("10. model single-pass report redacts sent_to and keyless before report.json is written", async () => {
    const token = "ghp_" + "R7tK2mQ9vX4bN8cL1pZ6wY3sD5fH0jA2eG7u";
    const dir = tempDir("oq-keyed-redact-");
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "readme.txt"), "before\n");
    git("add", ".");
    git("commit", "-qm", "Base");
    const base = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "readme.txt"), `GITHUB_TOKEN=${token}\n`);
    git("add", ".");
    git("commit", "-qm", "Edit");
    const head = git("rev-parse", "HEAD");
    const decision = await decideIncremental({ clonePath: dir, mergeBaseSha: base, headSha: head });
    if (!decision.ok) throw new Error(decision.reason);
    const work = tempDir("oq-keyed-redact-work-");
    const server = serverScope({ clonePath: dir, workDir: work, exclude: [], decision });
    const stub = fixtureModel({ model: "stub-model" });
    const host = `api.${token}.example`;
    const result = await runReviewCore(
      { repoRoot: dir, config: makeConfig({ stages: false }), scope: {}, target: head, only: ["gitleaks"], noGraph: true, reviewer: [{ provider: "stub", model: "stub-model" }], web: false, timeoutMs: 30_000, runtimeVersion: "0.0.0-test" },
      {
        drivers: [],
        snapshots: server.snapshots,
        scoped: server.scoped,
        resolveTool: createToolResolver({ allowInstall: false, installBudgetMs: null, installRoot: gitleaksRoot! }),
        resolveTarget: async () => ({ headSha: head, baseRef: "main", baseSource: "the host", baseSha: base, mergeBase: base, notes: [], release: async () => {} }),
        instructions: () => ({ text: "", hash: null }),
        onEvent: () => {},
        now: Date.now,
        models: () => ({ ok: true, reviewer: stub, host, baseUrl: `https://${host}/v1`, keyEnv: null, fallback: false }),
      },
    );
    expect(result.ended).toBe("model-reviewed");
    if (result.ended !== "model-reviewed") return;
    expect(result.report.sent_to).toEqual(["api.[redacted].example"]);
    expect(result.report.keyless).toEqual(["api.[redacted].example"]);
  });
});

describe("the edges of a keyed seat", () => {
  it("5. a keyed attempt that changed the snapshot ends the review; the next entry does not start", async () => {
    let work = "";
    const writes: ModelReviewer = {
      kind: "model",
      model: "a-model",
      maxOutputTokens: 4096,
      async complete() {
        // The snapshot is the folder under the work folder holding readme.txt.
        const walk = (d: string): void => {
          for (const name of readdirSync(d)) {
            const p = join(d, name);
            if (name === "readme.txt") writeFileSync(join(d, "planted.txt"), "x\n");
            else if (statSync(p).isDirectory() && name !== ".git") walk(p);
          }
        };
        walk(work);
        throw new ProviderError("plan-limit", "a hit its usage or plan limit (no credits)", "no credits");
      },
    };
    const codex = tool("codex");
    const { result } = await review([{ provider: "a", model: "a-model" }, { tool: "codex" }], [codex], { a: { reviewer: writes, fallback: false } }, { onWork: (w) => (work = w) });
    expect(codex.starts).toBe(0);
    expect(result.ended).toBe("model-reviewed");
    if (result.ended !== "model-reviewed") return;
    expect(result.report.verdict).toBe("incomplete");
  });

  it("6. --all passes a keyed entry over with the reason", async () => {
    const stub = fixtureModel({ model: "stub-model" });
    const { result } = await review([{ provider: "stub", model: "stub-model" }], [], { stub: { reviewer: stub, fallback: true } }, { all: true });
    expect(stub.requests).toHaveLength(0);
    expect(reasons(result)).toEqual(["stub, model stub-model skipped: A keyed provider cannot review the whole repository yet. Use a login tool for --all."]);
  });

  it("7. a keyed entry is resolved only when the list reaches it, and not at all without a resolver", async () => {
    const codex = tool("codex");
    const reached = await review([{ tool: "codex" }, { provider: "stub", model: "stub-model" }], [codex], { stub: { reviewer: fixtureModel(), fallback: true } });
    expect(reached.result.ended).toBe("reviewed");
    expect(reached.resolved).toEqual([]);
    const none = await review([{ provider: "stub", model: "stub-model" }], [], {}, { noModels: true });
    expect(reasons(none.result)).toEqual(["stub, model stub-model skipped: stub is not set up on this machine. This repository names it. Your machine decides its address. Add it under providers in ~/.openqodex/config.yaml, with base_url and key_env."]);
  });

  it("8. the library's own model reviews as before: one attempt per call, no line", async () => {
    const lib = limited("lib-model");
    const { result, events } = await review([], [], {}, { model: { reviewer: lib } });
    expect(lib.sent).toBe(1);
    expect(result.ended).toBe("model-reviewed");
    expect(warnings(events).some((w) => w.includes("sends the change"))).toBe(false);
  });

  it("9. a keyed seat that gets limit-field on its first call finishes on that seat with no fallback", async () => {
    const inner = fixtureModel({ model: "a-model" });
    let first = true;
    const seat: ModelReviewer = {
      kind: "model",
      model: "a-model",
      maxOutputTokens: 4096,
      async complete(req) {
        if (first) {
          first = false;
          throw new ProviderError("limit-field", "a refused max_tokens for a-model; the next request sends max_completion_tokens.", "max_tokens");
        }
        return inner.complete(req);
      },
    };
    const codex = tool("codex");
    const { result, events } = await review([{ provider: "a", model: "a-model" }, { tool: "codex" }], [codex], { a: { reviewer: seat, fallback: false } });
    expect(result.ended).toBe("model-reviewed");
    if (result.ended !== "model-reviewed") return;
    expect(codex.starts).toBe(0);
    expect(result.passed ?? []).toEqual([]);
    expect(events.some((e) => e.type === "reviewer-restarted")).toBe(false);
    expect(result.usage.calls.filter((c) => c.failureKind === "limit-field")).toHaveLength(1);
    expect(result.usage.calls.some((c) => c.outcome === "ok" && c.retryOf !== undefined)).toBe(true);
  });

  it("10. Issue #608: CLI failover shares one absolute deadline instead of resetting timeoutMs", async () => {
    let clock = 1_000_000;
    const seenDeadlines: { driver: string; deadline: number }[] = [];
    const mkDriver = (name: string, failWithLimit: boolean, advanceMs: number): ReviewerDriver => ({
      name,
      traced: false,
      async detect() { return { ok: true as const, version: "1.0.0", bin: `/fake/${name}` }; },
      start(opts) {
        seenDeadlines.push({ driver: name, deadline: opts.deadline });
        return {
          pid: null,
          async send(text: string) {
            clock += advanceMs;
            if (failWithLimit) {
              return { finalText: "", calls: [], usage: { turns: 1, input_tokens: 1, output_tokens: 1, cost_usd: null }, sessionId: null, failure: LIMIT };
            }
            const id = /`change_id`: `([0-9a-f]{12})`/.exec(text)?.[1] ?? "missing";
            return { finalText: JSON.stringify({ version: 2, change_id: id, summary: "Ok.", findings: [], dropped: [] }), calls: [], usage: { turns: 1, input_tokens: 1, output_tokens: 1, cost_usd: null }, sessionId: null, failure: null };
          },
          kill() {},
          async close() {},
        };
      },
    });

    // Reviewer 1 advances clock by 15s of a 30s timeout and hits usage limit -> Reviewer 2 must receive the exact same deadline.
    const d1 = mkDriver("claude", true, 15_000);
    const d2 = mkDriver("codex", false, 1_000);
    const res1 = await review([{ tool: "claude" }, { tool: "codex" }], [d1, d2], {}, { now: () => clock, timeoutMs: 30_000 });
    expect(res1.result.ended).toBe("reviewed");
    expect(seenDeadlines).toHaveLength(2);
    expect(seenDeadlines[0]).toEqual({ driver: "claude", deadline: 1_030_000 });
    expect(seenDeadlines[1]).toEqual({ driver: "codex", deadline: 1_030_000 });

    // Reviewer 1 advances clock past the 30s deadline and fails -> failover stops instead of spawning Reviewer 2 past deadline.
    seenDeadlines.length = 0;
    clock = 2_000_000;
    const late1 = mkDriver("claude", true, 35_000);
    const late2 = mkDriver("codex", false, 1_000);
    const res2 = await review([{ tool: "claude" }, { tool: "codex" }], [late1, late2], {}, { now: () => clock, timeoutMs: 30_000 });
    expect(res2.result.ended).toBe("unavailable");
    expect(seenDeadlines).toEqual([{ driver: "claude", deadline: 2_030_000 }]);
    expect(reasons(res2.result).join(" ")).toContain("timed out");
  });
});
