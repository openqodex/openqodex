// A keyed provider's model, over the OpenAI-compatible chat format that
// OpenRouter, a LiteLLM proxy, DeepSeek and most other providers serve:
// one POST to <base_url>/chat/completions per `complete`, no streaming.
//
// The client stays dumb, as the reviewer contract asks (reviewer.ts): it
// makes one request and never retries; it follows no redirect; it throws a
// ProviderError whose `kind` says what the retry and the fallback need to
// know (model-loop.ts decides). Every message it throws has the key removed.
// Tool call arguments reach the brain as the text the model wrote; the
// brain reads a JSON object from it or refuses the call.
import type { ModelRequest, ModelResponse, ModelReviewer } from "../reviewer.js";

// What went wrong, for the retry (rate-limit, overloaded, network), the
// resend (limit-field), and the fallback (every kind but limit-field,
// truncated, redirect, stopped and other).
export type ProviderErrorKind = "rate-limit" | "overloaded" | "network" | "limit-field" | "plan-limit" | "key-refused" | "model-unavailable" | "too-large" | "unreachable" | "truncated" | "redirect" | "stopped" | "other";

export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
    // The provider's own words, on one line, cut, the key removed.
    readonly said: string,
    // The wait the provider asked for, when it sent Retry-After.
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

// How long one request may take before it is given up: Node's own wait for
// the response headers.
export const CALL_TIMEOUT_MS = 300_000;
// The longest reply read: far past any answer max_output_tokens allows, and
// small enough that a gateway's runaway body never fills the memory.
export const MAX_REPLY_BYTES = 8 * 1024 * 1024;

// The failure statuses classified by status alone, read body or not.
const BY_STATUS = new Set([401, 402, 403, 404, 413, 429, 502, 503, 504, 529]);

// The body as text, or null once it passes `max` bytes, when the rest is
// not read.
async function readCapped(response: Response, max: number): Promise<string | null> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export type ChatOptions = {
  // The provider's name as the developer wrote it, for messages.
  name: string;
  baseUrl: string;
  // The variable the key came from, for messages; null when no key is sent.
  keyEnv: string | null;
  key: string | null;
  model: string;
  maxOutputTokens: number;
  callTimeoutMs?: number;
};

const MODEL_MISSING = /model[^.]{0,80}(not found|does not exist|not exist|unknown|invalid|not available|not supported)|no such model|unknown model|invalid model|model_not_found/i;
const CONTEXT = /context length|context window|maximum context|context_length_exceeded|too many tokens|prompt is too long|input is too long/i;
const LIMIT_FIELD = /max_completion_tokens/i;

function retryAfter(value: string | null): number | null {
  if (value === null) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

export function openaiChatReviewer(o: ChatOptions): ModelReviewer {
  const url = `${o.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const shownBase = o.baseUrl.replace(/\/+$/, "");
  const clean = (text: string): string => (o.key !== null && o.key !== "" ? text.split(o.key).join("[key removed]") : text);
  const cleanArgs = (value: unknown): unknown => {
    if (typeof value === "string") return clean(value);
    if (Array.isArray(value)) return value.map(cleanArgs);
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanArgs(v)]));
    }
    return value;
  };
  const oneLine = (text: string): string => clean(text).replace(/\s+/g, " ").trim().slice(0, 200);
  const fail = (kind: ProviderErrorKind, message: string, said = "", wait: number | null = null): never => {
    throw new ProviderError(kind, clean(message), oneLine(said), wait);
  };
  const limitMs = o.callTimeoutMs ?? CALL_TIMEOUT_MS;
  let limitField: "max_tokens" | "max_completion_tokens" = "max_tokens";

  return {
    kind: "model",
    model: o.model,
    maxOutputTokens: o.maxOutputTokens,
    async complete(request: ModelRequest): Promise<ModelResponse> {
      const sentLimitField = limitField;
      const body = JSON.stringify({
        model: o.model,
        stream: false,
        [sentLimitField]: request.maxOutputTokens,
        messages: request.messages.map((m) => {
          if (m.role === "assistant") return { role: "assistant", content: m.text === "" && m.toolCalls.length > 0 ? null : m.text, ...(m.toolCalls.length > 0 ? { tool_calls: m.toolCalls.map((t) => ({ id: t.id, type: "function", function: { name: t.name, arguments: typeof t.args === "string" ? t.args : JSON.stringify(t.args ?? {}) } })) } : {}) };
          if (m.role === "tool") return { role: "tool", tool_call_id: m.toolCallId, content: m.text };
          return { role: m.role, content: m.text };
        }),
        tools: request.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })),
        ...(request.toolChoice !== undefined ? { tool_choice: request.toolChoice } : {}),
      });
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (o.key !== null) headers.authorization = `Bearer ${o.key}`;
      const timeout = AbortSignal.timeout(limitMs);
      const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
      let response: Response;
      let text: string | null = null;
      // Why a failure status's body was not read: its status still says
      // what failed (a 429 whose body stalls is still a rate limit).
      let unread: string | null = null;
      try {
        response = await fetch(url, { method: "POST", headers, body, redirect: "manual", signal });
        const failed = response.status !== 200;
        if (response.status >= 300 && response.status < 400) await response.body?.cancel().catch(() => undefined);
        else if (!failed) text = await readCapped(response, MAX_REPLY_BYTES);
        else {
          try {
            text = await readCapped(response, MAX_REPLY_BYTES);
          } catch (error) {
            // A status the rules below classify without its body keeps that
            // meaning; any other is the network failure it was.
            if (!BY_STATUS.has(response.status)) throw error;
            if (request.signal?.aborted) return fail("stopped", "the call was stopped");
            unread = `${o.name} answered ${response.status} and the rest of its answer did not arrive.`;
          }
        }
      } catch (error) {
        if (request.signal?.aborted) return fail("stopped", "the call was stopped");
        if (timeout.aborted) return fail("other", `${o.name} did not answer within ${limitMs / 1000} seconds.`);
        const code = String((error as { cause?: { code?: unknown } }).cause?.code ?? "");
        const said = String((error as { cause?: { message?: unknown } }).cause?.message ?? (error as Error).message);
        if (["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH"].includes(code)) return fail("unreachable", `${o.name} did not answer at ${shownBase}. Start it, or fix base_url.`, said);
        return fail("network", `the connection to ${o.name} failed (${code || "no answer"})`, said);
      }
      const status = response.status;
      if (status >= 300 && status < 400) {
        let host = "another address";
        try {
          const location = response.headers.get("location");
          if (location !== null) host = new URL(location, url).host;
        } catch {
          // An address that cannot be read is named as another address.
        }
        return fail("redirect", `${o.name} answered with a redirect to ${host}. OpenQodex does not follow redirects, so your key and code went nowhere else. Set base_url to the final address.`);
      }
      const tooLong = `${o.name} answered with more than ${MAX_REPLY_BYTES / 1024 / 1024} MB, so the answer was not read.`;
      if (status !== 200) {
        // A status says what failed even when its body was too long to read.
        let said = text ?? unread ?? tooLong;
        try {
          const parsed = JSON.parse(said) as { error?: { message?: unknown } | string; message?: unknown };
          const m = typeof parsed.error === "string" ? parsed.error : (parsed.error?.message ?? parsed.message);
          if (typeof m === "string") said = m;
        } catch {
          // The body is not JSON: its text is what the provider said.
        }
        const told = `${o.name} answered ${status}: ${oneLine(said)}`;
        if (status === 429) return fail("rate-limit", `${o.name} hit a rate limit (${oneLine(said)})`, said, retryAfter(response.headers.get("retry-after")));
        if ([502, 503, 504, 529].includes(status)) return fail("overloaded", `${o.name} is overloaded (${oneLine(said)})`, said, retryAfter(response.headers.get("retry-after")));
        if (status === 402) return fail("plan-limit", `${o.name} hit its usage or plan limit (${oneLine(said)})`, said);
        if (status === 401 || status === 403) return fail("key-refused", o.keyEnv === null ? `${o.name} refused the request without a key.` : `${o.name} refused the key in ${o.keyEnv}.`, said);
        if (status === 400 && sentLimitField === "max_tokens" && /\bmax_tokens\b/.test(said) && LIMIT_FIELD.test(said)) {
          limitField = "max_completion_tokens";
          return fail("limit-field", `${o.name} refused max_tokens for ${o.model}; the next request sends max_completion_tokens.`, said);
        }
        if (status === 404 || (status === 400 && MODEL_MISSING.test(said))) return fail("model-unavailable", `${o.name} has no model ${o.model} (${oneLine(said)})`, said);
        if (status === 413 || (status === 400 && CONTEXT.test(said))) return fail("too-large", `the review is larger than ${o.model}'s context on ${o.name} (${oneLine(said)})`, said);
        return fail("other", told, said);
      }
      if (text === null) return fail("other", tooLong);
      let parsed: { model?: unknown; choices?: { finish_reason?: unknown; message?: { content?: unknown; tool_calls?: { id?: unknown; function?: { name?: unknown; arguments?: unknown } }[] } }[]; usage?: Record<string, unknown> };
      try {
        parsed = JSON.parse(text);
      } catch {
        return fail("other", `${o.name} answered with something that is not JSON`, text);
      }
      // A reply of another shape is the provider's failure, never a crash.
      const choice = Array.isArray(parsed?.choices) ? parsed.choices[0] : undefined;
      if (typeof choice?.message !== "object" || choice.message === null) return fail("other", `${o.name} answered with no message`, text);
      if (choice.message.tool_calls != null && (!Array.isArray(choice.message.tool_calls) || choice.message.tool_calls.some((t) => typeof t !== "object" || t === null))) return fail("other", `${o.name} answered with tool calls that cannot be read`, text);
      if (choice.finish_reason === "length") return fail("truncated", `The model's answer was cut at ${request.maxOutputTokens} output tokens. Raise max_output_tokens under providers.${o.name} in ~/.openqodex/config.yaml.`);
      const u = parsed.usage ?? {};
      const wholeOrUndef = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined);
      const whole = (v: unknown): number => wholeOrUndef(v) ?? 0;
      const details = u.prompt_tokens_details !== null && typeof u.prompt_tokens_details === "object" ? (u.prompt_tokens_details as Record<string, unknown>) : undefined;
      const promptTokens = whole(u.prompt_tokens);
      const hasPromptDetails = wholeOrUndef(details?.cached_tokens) !== undefined || wholeOrUndef(details?.cache_write_tokens) !== undefined;
      const cacheRead = wholeOrUndef(details?.cached_tokens) ?? wholeOrUndef(u.cache_read_input_tokens);
      const cacheWrite = wholeOrUndef(details?.cache_write_tokens) ?? wholeOrUndef(u.cache_creation_input_tokens);
      const hasAnthropicCacheKeys = wholeOrUndef(u.cache_read_input_tokens) !== undefined || wholeOrUndef(u.cache_creation_input_tokens) !== undefined;
      const inputTokensIncludesCache = (hasAnthropicCacheKeys && !hasPromptDetails) || (cacheRead ?? 0) + (cacheWrite ?? 0) > promptTokens ? false : undefined;
      return {
        message: {
          text: typeof choice.message.content === "string" ? clean(choice.message.content) : "",
          toolCalls: (choice.message.tool_calls ?? []).map((t, i) => ({
            id: typeof t.id === "string" && t.id !== "" ? clean(t.id) : `call_${i + 1}`,
            name: clean(String(t.function?.name ?? "")),
            args: cleanArgs(t.function?.arguments ?? ""),
          })),
        },
        usage: {
          model: o.model,
          ...(typeof parsed.model === "string" && parsed.model !== "" ? { servedModel: clean(parsed.model) } : {}),
          inputTokens: promptTokens,
          outputTokens: whole(u.completion_tokens),
          ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
          ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
          ...(inputTokensIncludesCache !== undefined ? { inputTokensIncludesCache } : {}),
          ...(typeof u.cost === "number" && Number.isFinite(u.cost) && u.cost >= 0 ? { costUsd: u.cost } : {}),
        },
      };
    },
  };
}
