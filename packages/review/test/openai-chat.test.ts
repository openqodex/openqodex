// The chat client a keyed provider reviews through: one request to
// <base_url>/chat/completions per call, against a local stand-in provider.
//
// Ways it could fail, written before the code:
//  1. A hidden retry inside the client: the provider bills two requests and
//     the brain records one.
//  2. A followed redirect: the key and the code go to an address the
//     developer never wrote.
//  3. The key in an error message or reply (content, tool call fields, or
//     served model), which reaches the terminal and the run folder.
//  4. An answer cut at the output limit is parsed as an answer.
//  5. A request that outlives its signal keeps the code travelling and the
//     call billed after the review stopped.
//  6. Tool arguments that are not JSON throw, where the brain must refuse
//     the call and tell the model.
//  7. A failure is not sorted into the kind the retry and the fallback
//     read: a limit, an overload, a refused key, a missing model, a context
//     too long, nothing at the address.
//  8. The transcript is mapped wrongly: a tool result loses its call id, a
//     tool call loses its arguments, or the key header is sent when no key
//     is set.
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { MAX_REPLY_BYTES, ProviderError, openaiChatReviewer } from "../src/providers/openai-chat.js";
import type { ModelRequest } from "../src/reviewer.js";
// @ts-expect-error a JavaScript helper shared with the end-to-end tests
import { chatReply, startChatStub } from "../../../tests/chat-stub.mjs";

type Stub = { url: string; port: number; requests: { method: string; path: string; headers: Record<string, string>; body: any }[]; close(): Promise<void> };
let stub: Stub | null = null;
// Every other stub a test starts, closed even when an assertion fails.
const started: Stub[] = [];
const track = async (s: Promise<Stub>): Promise<Stub> => {
  const one = await s;
  started.push(one);
  return one;
};
afterEach(async () => {
  await stub?.close();
  stub = null;
  await Promise.all(started.splice(0).map((s) => s.close()));
});
afterAll(async () => {
  await stub?.close();
});

const KEY = "sk-test-0123456789abcdef";
const request = (over: Partial<ModelRequest> = {}): ModelRequest => ({
  callId: "primary-1",
  attempt: 1,
  purpose: "brief",
  messages: [
    { role: "system", text: "sys" },
    { role: "user", text: "the brief" },
    { role: "assistant", text: "", toolCalls: [{ id: "call_1", name: "read_file", args: { path: "a.ts" } }] },
    { role: "tool", toolCallId: "call_1", name: "read_file", text: "1: x", ok: true },
  ],
  tools: [{ name: "read_file", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string", description: "p" } }, required: ["path"], additionalProperties: false } }],
  maxOutputTokens: 8192,
  ...over,
});
const client = (url: string, key: string | null = KEY) => openaiChatReviewer({ name: "stub", baseUrl: `${url}/v1/`, keyEnv: key === null ? null : "STUB_KEY", key, model: "m-1", maxOutputTokens: 8192 });
const thrown = async (p: Promise<unknown>): Promise<ProviderError> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ProviderError);
    return e as ProviderError;
  }
  throw new Error("expected a failure");
};

describe("the chat client", () => {
  it("8. sends one request to /chat/completions with the transcript, the tools and the key", async () => {
    stub = await startChatStub(() => ({ body: chatReply({ text: '{"ok":true}', model: "m-1-served", usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 100 }, cost: 0.0042 } }) }));
    const out = await client(stub!.url).complete(request());
    expect(stub!.requests).toHaveLength(1);
    const r = stub!.requests[0]!;
    expect([r.method, r.path, r.headers.authorization]).toEqual(["POST", "/v1/chat/completions", `Bearer ${KEY}`]);
    expect(r.body).toEqual({
      model: "m-1",
      stream: false,
      max_tokens: 8192,
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "the brief" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } }] },
        { role: "tool", tool_call_id: "call_1", content: "1: x" },
      ],
      tools: [{ type: "function", function: { name: "read_file", description: "Read a file", parameters: request().tools[0]!.parameters } }],
    });
    expect(out).toEqual({ message: { text: '{"ok":true}', toolCalls: [] }, usage: { model: "m-1", servedModel: "m-1-served", inputTokens: 120, outputTokens: 30, cacheReadTokens: 100, costUsd: 0.0042 } });
  });

  it("8. sends no key header when no key is set", async () => {
    stub = await startChatStub(() => ({ body: chatReply({ text: "x" }) }));
    await client(stub!.url, null).complete(request());
    expect(stub!.requests[0]!.headers.authorization).toBeUndefined();
  });

  it("6. passes tool arguments that are not JSON through as text, for the brain to refuse", async () => {
    stub = await startChatStub(() => ({ body: chatReply({ toolCall: { id: "call_9", name: "read_file", arguments: "{not json" } }) }));
    const out = await client(stub!.url).complete(request());
    expect(out.message.toolCalls).toEqual([{ id: "call_9", name: "read_file", args: "{not json" }]);
  });

  it("1, 7. one request per call, whatever the failure, each sorted into its kind", async () => {
    const cases: [number, string, Record<string, string>, string][] = [
      [429, "rate-limit", { "retry-after": "7" }, "slow down"],
      [503, "overloaded", {}, "busy"],
      [529, "overloaded", {}, "overloaded"],
      [402, "plan-limit", {}, "no credits"],
      [401, "key-refused", {}, "bad key"],
      [403, "key-refused", {}, "forbidden"],
      [404, "model-unavailable", {}, "no such model"],
      [400, "model-unavailable", {}, "The model `m-1` does not exist"],
      [400, "too-large", {}, "This model's maximum context length is 65536 tokens"],
      // A gateway's plain size refusal, whatever its text (review finding 15).
      [413, "too-large", {}, "Request Entity Too Large"],
      [400, "other", {}, "bad request"],
      [500, "other", {}, "oops"],
    ];
    for (const [status, kind, headers, message] of cases) {
      const s: Stub = await track(startChatStub(() => ({ status, headers, body: { error: { message } } })));
      const e = await thrown(client(s.url).complete(request()));
      expect([status, e.kind], message).toEqual([status, kind]);
      expect(s.requests, `${status} was sent more than once`).toHaveLength(1);
      if (status === 429) expect(e.retryAfterMs).toBe(7000);
      if (status === 401) expect(e.message).toBe("stub refused the key in STUB_KEY.");
      await s.close();
    }
  });

  it("7. nothing at the address is unreachable, named with the address", async () => {
    const s: Stub = await track(startChatStub(() => ({ body: {} })));
    const url = s.url;
    await s.close();
    const e = await thrown(client(url).complete(request()));
    expect(e.kind).toBe("unreachable");
    expect(e.message).toBe(`stub did not answer at ${url}/v1. Start it, or fix base_url.`);
  });

  it("7. a dropped connection is a network failure", async () => {
    stub = await startChatStub(() => ({ drop: true }));
    expect((await thrown(client(stub!.url).complete(request()))).kind).toBe("network");
  });

  it("2. never follows a redirect, and names only the host it pointed at", async () => {
    for (const status of [301, 302, 307, 308]) {
      const target: Stub = await track(startChatStub(() => ({ body: chatReply({ text: "x" }) })));
      // The redirect points at a live server, so a followed one would reach it.
      const s: Stub = await track(startChatStub(() => ({ status, headers: { location: `${target.url}/v1/chat/completions?token=abc` }, body: "" })));
      const sent = client(s.url).complete(request());
      await sent.catch(() => undefined);
      expect(target.requests).toHaveLength(0);
      const e = await thrown(sent);
      expect(e.kind).toBe("redirect");
      expect(e.message).toBe(`stub answered with a redirect to ${new URL(target.url).host}. OpenQodex does not follow redirects, so your key and code went nowhere else. Set base_url to the final address.`);
      await Promise.all([s.close(), target.close()]);
    }
  });

  it("3. removes the key from every message, the provider's own text included", async () => {
    stub = await startChatStub(() => ({ status: 400, body: { error: { message: `invalid header Bearer ${KEY}` } } }));
    const e = await thrown(client(stub!.url).complete(request()));
    expect(e.message).not.toContain(KEY);
    expect(e.said).not.toContain(KEY);
    expect(JSON.stringify(e)).not.toContain(KEY);
  });

  it("3b. removes the key from successful reply text, tool call fields, and servedModel", async () => {
    stub = await startChatStub(() => ({ body: { ...chatReply({ text: `note with ${KEY}` }), model: `model-${KEY}` } }));
    const textOut = await client(stub!.url).complete(request());
    expect(textOut.message.text).toBe("note with [key removed]");
    expect(textOut.usage.servedModel).toBe("model-[key removed]");
    expect(JSON.stringify(textOut)).not.toContain(KEY);

    const callStub = await track(startChatStub(() => ({ body: chatReply({ toolCall: { id: `call_${KEY}`, name: `tool_${KEY}`, arguments: JSON.stringify({ path: `dir/${KEY}.txt` }) } }) })));
    const callOut = await client(callStub.url).complete(request());
    expect(callOut.message.toolCalls).toEqual([{ id: "call_[key removed]", name: "tool_[key removed]", args: '{"path":"dir/[key removed].txt"}' }]);
    expect(JSON.stringify(callOut)).not.toContain(KEY);

    const objStub = await track(startChatStub(() => ({ body: chatReply({ toolCall: { id: "call_o", name: "read_file", arguments: { nested: [`x-${KEY}`] } } }) })));
    const objOut = await client(objStub.url).complete(request());
    expect(objOut.message.toolCalls).toEqual([{ id: "call_o", name: "read_file", args: { nested: ["x-[key removed]"] } }]);
    expect(JSON.stringify(objOut)).not.toContain(KEY);
  });

  it("4. an answer cut at the output limit is a failure with the plain line, never an answer", async () => {
    stub = await startChatStub(() => ({ body: chatReply({ text: '{"version":', finish: "length" }) }));
    const e = await thrown(client(stub!.url).complete(request()));
    expect(e.kind).toBe("truncated");
    expect(e.message).toBe("The model's answer was cut at 8192 output tokens. Raise max_output_tokens under providers.stub in ~/.openqodex/config.yaml.");
  });

  it("7. a reply past the size cap is not read whole, and fails plainly (review finding 14)", async () => {
    stub = await startChatStub(() => ({ body: "x".repeat(MAX_REPLY_BYTES + 1) }));
    const e = await thrown(client(stub!.url).complete(request()));
    expect(e.kind).toBe("other");
    expect(e.message).toBe("stub answered with more than 8 MB, so the answer was not read.");
  });

  it("7. a failure status past the size cap is still classified by its status (second review finding 12)", async () => {
    stub = await startChatStub(() => ({ status: 503, body: "x".repeat(MAX_REPLY_BYTES + 1) }));
    const e = await thrown(client(stub!.url).complete(request()));
    expect(e.kind).toBe("overloaded");
    expect(e.message).toBe("stub is overloaded (stub answered with more than 8 MB, so the answer was not read.)");
  });

  it("7. a failure status whose body stalls is still classified by its status; a redirect is never read (third review finding 12)", async () => {
    const quick = (url: string) => openaiChatReviewer({ name: "stub", baseUrl: `${url}/v1/`, keyEnv: "STUB_KEY", key: KEY, model: "m-1", maxOutputTokens: 8192, callTimeoutMs: 300 });
    stub = await startChatStub(() => ({ stall: true, status: 429, headers: { "retry-after": "2" } }));
    const e = await thrown(quick(stub!.url).complete(request()));
    expect(e.kind).toBe("rate-limit");
    expect(e.message).toBe("stub hit a rate limit (stub answered 429 and the rest of its answer did not arrive.)");
    const moved: Stub = await track(startChatStub(() => ({ stall: true, status: 307, headers: { location: "https://elsewhere.example/v1" } })));
    expect((await thrown(quick(moved.url).complete(request()))).kind).toBe("redirect");
    await moved.close();
  });

  it("7. a status no rule classifies, whose connection drops mid-body, is a network failure, which is retried (fourth review finding 2)", async () => {
    stub = await startChatStub(() => ({ cut: true, status: 500 }));
    const e = await thrown(client(stub!.url).complete(request()));
    expect(e.kind).toBe("network");
    const limited: Stub = await track(startChatStub(() => ({ cut: true, status: 429 })));
    expect((await thrown(client(limited.url).complete(request()))).kind).toBe("rate-limit");
    await limited.close();
  });

  it("7. a reply of another shape is the provider's failure, never a crash (review finding 41)", async () => {
    for (const body of ["null", { choices: [{ message: null }] }, { choices: { 0: { message: { content: "x" } } } }, { choices: [{ message: { content: "x", tool_calls: {} } }] }, { choices: [{ message: { content: "x", tool_calls: [null] } }] }]) {
      const s: Stub = await track(startChatStub(() => ({ body })));
      const e = await thrown(client(s.url).complete(request()));
      expect(e.kind, JSON.stringify(body)).toBe("other");
      await s.close();
    }
  });

  it("5. a stopped call ends its request at once", async () => {
    stub = await startChatStub(() => ({ hang: true }));
    const stop = new AbortController();
    const call = client(stub!.url).complete(request({ signal: stop.signal }));
    // Handled from the start: an early failure is checked below, never unhandled.
    call.catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
    const started = Date.now();
    stop.abort();
    const e = await thrown(call);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(e.kind).toBe("stopped");
  });

  it("5. a call that passes its own time limit ends", async () => {
    stub = await startChatStub(() => ({ hang: true }));
    const c = openaiChatReviewer({ name: "stub", baseUrl: stub!.url, keyEnv: null, key: null, model: "m", maxOutputTokens: 1000, callTimeoutMs: 200 });
    const e = await thrown(c.complete(request()));
    expect(e.kind).toBe("other");
    expect(e.message).toBe("stub did not answer within 0.2 seconds.");
  });
});
