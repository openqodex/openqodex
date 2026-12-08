// The model reviewer loop (model-loop.ts): the 40-call soft landing and
// cached input token accounting at the loop boundary.
//
// Ways it could fail, written before the code:
//  1. A turn answering in 31 calls or fewer sends a countdown line or a
//     toolChoice field, changing requests for normal turns.
//  2. A turn reaching calls 32..39 omits the countdown suffix on the last
//     tool result, gives the wrong remaining count, appends the suffix to
//     earlier tool results of a multi-tool reply, or counts the suffix
//     bytes inside ToolLogEntry.bytes.
//  3. Call 40 omits toolChoice: "none", drops `tools` (breaking providers
//     whose transcript holds prior tool calls), or still runs a tool when
//     the model replies with a tool call instead of failing at the cap.
//  4. A model answering cleanly on call 40 is still failed by the cap.
//  5. A finder or verifier session skips the soft landing.
//  6. readUsage folds cache tokens into CallRecord.inputTokens when
//     inputTokensIncludesCache is omitted or true (multiplying spend for
//     hosts that price them separately), or fails to fold them when
//     inputTokensIncludesCache is false.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getTreeChange } from "@openqodex/core";
import { MAX_CALLS_PER_ANSWER, callModel, modelSession } from "../src/model-loop.js";
import type { AuthorizeRequest, Message, ModelRequest, ModelResponse, ModelReviewer, ModelUsage } from "../src/reviewer.js";
import { runTool } from "../src/tools/index.js";
import type { ToolBox } from "../src/tools/index.js";
import { changeRepo } from "./repos.js";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

let box: ToolBox;
let rawReadText: string;
let rawReadBytes: number;

beforeAll(async () => {
  const repo = changeRepo();
  const change = await getTreeChange({ repoRoot: repo.dir, baseRef: repo.base, baseSha: repo.base, headSha: repo.head, exclude: [] });
  box = { snapshotDir: repo.dir, change, secrets: [], graph: null, graphNote: null };
  const sample = await runTool(box, "read_file", { path: "src/math.ts" });
  rawReadText = sample.text;
  rawReadBytes = Buffer.byteLength(rawReadText, "utf8");
});

const baseUsage = (over: Partial<ModelUsage> = {}): ModelUsage => ({
  model: "m",
  inputTokens: 100,
  outputTokens: 20,
  ...over,
});

function toolLoopModel(opts: {
  answerAt?: number;
  answerText?: string;
  multiToolAt?: number[];
}): ModelReviewer & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  const multi = new Set(opts.multiToolAt ?? []);
  return {
    kind: "model",
    model: "m",
    maxOutputTokens: 4096,
    requests,
    async complete(request) {
      requests.push(request);
      const step = requests.length;
      if (opts.answerAt === step) {
        return { message: { text: opts.answerText ?? '{"ok":true}', toolCalls: [] }, usage: baseUsage() };
      }
      const toolCalls = multi.has(step)
        ? [
            { id: `call_${step}_a`, name: "read_file", args: { path: "src/math.ts" } },
            { id: `call_${step}_b`, name: "read_file", args: { path: "src/math.ts" } },
          ]
        : [{ id: `call_${step}`, name: "read_file", args: { path: "src/math.ts" } }];
      return { message: { text: "", toolCalls }, usage: baseUsage() };
    },
  };
}

function lastToolMessage(request: ModelRequest): Extract<Message, { role: "tool" }> | undefined {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const m = request.messages[i]!;
    if (m.role === "tool") return m;
  }
  return undefined;
}

describe("40-call soft landing in the model loop", () => {
  it("2, 3. counts down after calls 32..39, sends toolChoice none on call 40 with non-empty tools, and fails without running call 40's tool", async () => {
    const reviewer = toolLoopModel({ multiToolAt: [32, 39] });
    const session = modelSession({ reviewer, role: "primary", box, now: Date.now });
    const turn = await session.send("review this change");

    expect(MAX_CALLS_PER_ANSWER).toBe(40);
    expect(reviewer.requests).toHaveLength(40);
    expect(turn.failure).toBe("the reviewer made 40 model calls without answering");
    expect(turn.finalText).toBe("");

    // Requests 1..32 carry no countdown suffix and no toolChoice.
    for (let i = 0; i < 32; i++) {
      const req = reviewer.requests[i]!;
      expect("toolChoice" in req, `request ${i + 1} must omit toolChoice`).toBe(false);
      for (const m of req.messages) {
        if (m.role === "tool") {
          expect(m.text, `request ${i + 1} tool message must be untouched`).toBe(rawReadText);
        }
      }
    }

    // Requests 33..40 carry the tool results from calls 32..39 with exact remaining counts 8..1.
    for (let call = 32; call <= 39; call++) {
      const nextReq = reviewer.requests[call]!; // 0-indexed request for call + 1
      const remaining = 40 - call;
      if (call < 39) {
        expect("toolChoice" in nextReq, `request ${call + 1} must omit toolChoice`).toBe(false);
      }
      const toolMsg = lastToolMessage(nextReq)!;
      expect(toolMsg.text.startsWith(rawReadText)).toBe(true);
      const appended = toolMsg.text.slice(rawReadText.length).trim();
      expect(appended).not.toContain("\n");
      if (remaining > 1) {
        expect(appended).toContain(`${remaining} model calls remain`);
        expect(appended).toContain("JSON");
      } else {
        expect(appended).toContain("1 model call remains");
        expect(appended).toContain("JSON");
        expect(appended).toContain("not be run");
      }
    }

    // In a multi-tool reply (calls 32 and 39), only the last tool result carries the suffix.
    const req33 = reviewer.requests[32]!;
    const toolMsgs32 = req33.messages.filter((m) => m.role === "tool" && m.toolCallId.startsWith("call_32_"));
    expect(toolMsgs32).toHaveLength(2);
    expect(toolMsgs32[0]!.text).toBe(rawReadText);
    expect(toolMsgs32[1]!.text).toContain("8 model calls remain");

    const req40 = reviewer.requests[39]!;
    const toolMsgs39 = req40.messages.filter((m) => m.role === "tool" && m.toolCallId.startsWith("call_39_"));
    expect(toolMsgs39).toHaveLength(2);
    expect(toolMsgs39[0]!.text).toBe(rawReadText);
    expect(toolMsgs39[1]!.text).toContain("1 model call remains");

    // Call 40 receives toolChoice: "none" while keeping tools non-empty.
    expect(req40.toolChoice).toBe("none");
    expect(req40.tools.length).toBeGreaterThan(0);

    // ToolLogEntry.bytes equals the tool's own output bytes (excludes the countdown suffix).
    // Call 40's tool was never run, so 39 calls logged (calls 32 and 39 had 2 tools each = 41 entries).
    expect(session.log).toHaveLength(41);
    expect(session.log.some((e) => e.toolCallId === "call_40")).toBe(false);
    expect(session.log.some((e) => e.callId === "primary-40")).toBe(false);
    for (const entry of session.log) {
      expect(entry.bytes).toBe(rawReadBytes);
    }
  });

  it("4. finishes cleanly when the model answers on call 40", async () => {
    const answer = '{"findings":[],"dropped":[]}';
    const reviewer = toolLoopModel({ answerAt: 40, answerText: answer });
    const session = modelSession({ reviewer, role: "primary", box, now: Date.now });
    const turn = await session.send("review this change");

    expect(reviewer.requests).toHaveLength(40);
    expect(reviewer.requests[39]!.toolChoice).toBe("none");
    expect(reviewer.requests[39]!.tools.length).toBeGreaterThan(0);
    expect(turn.failure).toBeNull();
    expect(turn.finalText).toBe(answer);
    expect(session.log).toHaveLength(39);
  });

  it("1. sends byte-identical requests with no toolChoice and no countdown for turns answering at call 5 and call 31", async () => {
    for (const answerAt of [5, 31]) {
      const reviewer = toolLoopModel({ answerAt });
      const session = modelSession({ reviewer, role: "primary", box, now: Date.now });
      const turn = await session.send("review this change");

      expect(turn.failure).toBeNull();
      expect(reviewer.requests).toHaveLength(answerAt);
      for (const req of reviewer.requests) {
        expect("toolChoice" in req).toBe(false);
        for (const m of req.messages) {
          if (m.role === "tool") expect(m.text).toBe(rawReadText);
        }
      }
    }
  });

  it("5. applies the same soft landing to finder and verifier turns", async () => {
    for (const role of ["finder:u1:local", "verifier:1"] as const) {
      const reviewer = toolLoopModel({ answerAt: 40, answerText: '{"ok":true}' });
      const session = modelSession({ reviewer, role, box, now: Date.now });
      const turn = await session.send("brief");

      expect(turn.failure).toBeNull();
      expect(reviewer.requests).toHaveLength(40);
      expect(reviewer.requests[39]!.toolChoice).toBe("none");
      expect(reviewer.requests[39]!.tools.length).toBeGreaterThan(0);
      expect(lastToolMessage(reviewer.requests[39]!)!.text).toContain("1 model call remains");
    }
  });
});

describe("cached input token accounting in readUsage", () => {
  async function recordFor(usage: ModelUsage): Promise<{ inputTokens: number | null; cacheReadTokens?: number; cacheWriteTokens?: number; askedSecond?: AuthorizeRequest }> {
    let calls = 0;
    const asked: AuthorizeRequest[] = [];
    const reviewer: ModelReviewer = {
      kind: "model",
      model: "m",
      maxOutputTokens: 1000,
      async complete(): Promise<ModelResponse> {
        calls++;
        return { message: { text: "{}", toolCalls: [] }, usage };
      },
    };
    const caller = callModel({
      reviewer,
      role: "primary",
      now: Date.now,
      budget: {
        deadlineMs: 60_000,
        authorize: async (call) => {
          asked.push(structuredClone(call));
          return true;
        },
      },
    });
    const first = await caller.call("brief", [{ role: "user", text: "hi" }], () => {});
    expect("response" in first).toBe(true);
    await caller.call("correction", [{ role: "user", text: "hi" }], () => {});
    expect(calls).toBe(2);
    const rec = caller.attempts[0]!;
    return {
      inputTokens: rec.inputTokens,
      cacheReadTokens: rec.cacheReadTokens,
      cacheWriteTokens: rec.cacheWriteTokens,
      askedSecond: asked[1],
    };
  }

  it("6. adds cacheReadTokens and cacheWriteTokens into CallRecord.inputTokens only when inputTokensIncludesCache is false", async () => {
    const folded = await recordFor({ model: "m", inputTokens: 1000, outputTokens: 50, cacheReadTokens: 90000, cacheWriteTokens: 5000, inputTokensIncludesCache: false });
    expect(folded.inputTokens).toBe(96000);
    expect(folded.cacheReadTokens).toBe(90000);
    expect(folded.cacheWriteTokens).toBe(5000);
    expect(folded.askedSecond?.usageSoFar.inputTokens).toBe(96000);

    const explicitTrue = await recordFor({ model: "m", inputTokens: 1000, outputTokens: 50, cacheReadTokens: 90000, cacheWriteTokens: 5000, inputTokensIncludesCache: true });
    expect(explicitTrue.inputTokens).toBe(1000);
    expect(explicitTrue.cacheReadTokens).toBe(90000);
    expect(explicitTrue.cacheWriteTokens).toBe(5000);
    expect(explicitTrue.askedSecond?.usageSoFar.inputTokens).toBe(1000);

    const omitted = await recordFor({ model: "m", inputTokens: 1000, outputTokens: 50, cacheReadTokens: 90000, cacheWriteTokens: 5000 });
    expect(omitted.inputTokens).toBe(1000);
    expect(omitted.cacheReadTokens).toBe(90000);
    expect(omitted.cacheWriteTokens).toBe(5000);
    expect(omitted.askedSecond?.usageSoFar.inputTokens).toBe(1000);
  });

  it("6. handles cacheReadTokens without cacheWriteTokens for both inputTokensIncludesCache false and omitted", async () => {
    const folded = await recordFor({ model: "m", inputTokens: 5000, outputTokens: 50, cacheReadTokens: 3000, inputTokensIncludesCache: false });
    expect(folded.inputTokens).toBe(8000);
    expect(folded.cacheReadTokens).toBe(3000);

    const omitted = await recordFor({ model: "m", inputTokens: 5000, outputTokens: 50, cacheReadTokens: 3000 });
    expect(omitted.inputTokens).toBe(5000);
    expect(omitted.cacheReadTokens).toBe(3000);
  });

  it("6. rejects a non-boolean inputTokensIncludesCache cleanly", async () => {
    const reviewer: ModelReviewer = {
      kind: "model",
      model: "m",
      maxOutputTokens: 1000,
      async complete() {
        return { message: { text: "{}", toolCalls: [] }, usage: { model: "m", inputTokens: 10, outputTokens: 5, inputTokensIncludesCache: "no" as unknown as boolean } };
      },
    };
    const caller = callModel({ reviewer, role: "primary", now: Date.now });
    const out = await caller.call("brief", [{ role: "user", text: "hi" }], () => {});
    expect("failure" in out && out.failure).toContain("usage.inputTokensIncludesCache must be true or false");
  });
});
