// A model provider stand-in that speaks the OpenAI-compatible chat format on
// 127.0.0.1, for the keyed provider tests. It is the one fake the repo's
// rules allow: a model provider. No test reaches a real provider.
//
// In a test process: startChatStub(reply) serves until close(); `reply`
// gets each request (its method, path, headers and parsed body) and its
// number from 1, and returns what to answer:
//   { status, headers, body }   body: an object (sent as JSON) or text
//   { hang: true }              never answers
//   { stall: true, status }     sends the status and part of a body, never the rest
//   { cut: true, status }       sends the status and part of a body, then drops the connection
//   { drop: true }              closes the connection without an answer
// Every request is kept in `requests`, in order.
//
// As a program, for a test that runs the built CLI with spawnSync (which
// blocks the test's own event loop): `node tests/chat-stub.mjs <config.json>`
// prints "PORT <n>" and serves until killed, appending each request to the
// config's `log` file as one JSON line. The config's `fail` list answers the
// first requests with those statuses (429 with Retry-After: 1), then
// `always` (a status) answers every later one, else the review answers
// below. The review answers read the brief the way a reviewer would and
// raise the config's `plant` ({ file, line, title, severity }, or a list of them)
// when a finder's unit holds that line, quoting it from the config's `repo`
// folder.
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export function startChatStub(reply) {
  const requests = [];
  const sockets = new Set();
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
      const request = { method: req.method, path: req.url, headers: req.headers, body };
      requests.push(request);
      // A reply that throws or rejects answers 500 with why, never an
      // unhandled failure that ends the stub without an answer.
      Promise.resolve()
        .then(() => reply(request, requests.length))
        .then((out) => {
          if (out.hang) return;
          if (out.stall || out.cut) {
            res.writeHead(out.status ?? 200, { "content-type": "application/json", ...out.headers });
            res.write("{");
            if (out.cut) setTimeout(() => req.socket.destroy(), 20);
            return;
          }
          if (out.drop) {
            req.socket.destroy();
            return;
          }
          const text = typeof out.body === "string" ? out.body : JSON.stringify(out.body ?? {});
          res.writeHead(out.status ?? 200, { "content-type": "application/json", ...out.headers });
          res.end(text);
        })
        .catch((error) => {
          if (res.headersSent) return;
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: `the stub failed: ${error instanceof Error ? error.message : String(error)}` } }));
        });
    });
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        port,
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () =>
          new Promise((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

// A chat completion holding `text`, or one tool call.
export function chatReply({ text = "", toolCall = null, finish = "stop", model = "stub-model", usage = { prompt_tokens: 10, completion_tokens: 5 } } = {}) {
  return {
    id: "chatcmpl-stub",
    model,
    choices: [{ index: 0, finish_reason: toolCall ? "tool_calls" : finish, message: { role: "assistant", content: toolCall ? null : text, ...(toolCall ? { tool_calls: [{ id: toolCall.id, type: "function", function: { name: toolCall.name, arguments: toolCall.arguments } }] } : {}) } }],
    usage,
  };
}

// The answer a careful reviewer gives to an OpenQodex find, verify or
// reconcile brief: every hunk of the unit examined, and each planted line
// raised (finder), confirmed (verifier) or left a finding of its own
// (reconciler). Anything else gets a reply that fails the checks.
// `plant` is one plant, a list of them, or null.
export function reviewAnswer(brief, plant, read) {
  const plants = Array.isArray(plant) ? plant : plant ? [plant] : [];
  const changeId = /change[_ ]id[`":\s]+([0-9a-f]{12,})/i.exec(brief)?.[1] ?? "";
  if (brief.startsWith("# OpenQodex review brief: find")) {
    const hunks = [...brief.matchAll(/^### (h\d+) (.+) (\d+)-(\d+)(?: \([^\n]*\))*$/gm)].map((m) => ({ id: m[1], file: m[2], start: Number(m[3]), end: Number(m[4]) }));
    const raised = plants.filter((p) => hunks.some((h) => h.file === p.file && p.line >= h.start && p.line <= h.end));
    return JSON.stringify({
      version: "find-3",
      change_id: changeId,
      unit: /^Unit: (u\d+)$/m.exec(brief)?.[1],
      examined: hunks.map((h) => h.id),
      summary: "The operation changed.",
      candidates: raised.map((p) => ({ file_path: p.file, line_number: p.line, title: p.title, severity: p.severity ?? "major", category: "bug", confidence: 0.9, problem: "The planted operation accepts an invalid value.", consequence: "A caller gets incorrect output.", fix: "Validate the value before using it.", suggested_change: null, source: null, claim: "The planted operation accepts an invalid value.", lens: null, evidence: [{ file_path: p.file, line_number: p.line, quote: read(p.file, p.line) }] })),
    });
  }
  if (brief.startsWith("# OpenQodex review brief: verify")) {
    const candidates = [...brief.matchAll(/^### ([ck]\d+) \((finder|scanner)\)\n([\s\S]*?)(?=^### |^## |$(?![\s\S]))/gm)].map((m) => {
      const location = /^- Location: (.+):(\d+)(?:-\d+)?$/m.exec(m[3]);
      return { id: m[1], kind: m[2], file: location?.[1] ?? "", line: Number(location?.[2]), title: /^- Title: (.*)$/m.exec(m[3])?.[1] };
    });
    return JSON.stringify({
      version: "verify-2",
      change_id: changeId,
      verdicts: candidates.map((c) => {
        const ours = c.kind === "finder" ? plants.find((p) => c.file === p.file && c.line === p.line) : undefined;
        return { id: c.id, verdict: ours ? "confirmed" : "refuted", reason: ours ? "The cited operation confirms the claim." : "The cited line does not show this.", duplicate_of: null, severity: ours?.severity ?? "major", category: "bug", confidence: 0.9, file_path: c.file, line_number: c.line, title: ours ? ours.title : "Refuted claim", problem: ours ? "The planted operation accepts an invalid value." : "", consequence: ours ? "A caller gets incorrect output." : "", fix: ours ? "Validate the value before using it." : "", suggested_change: null, tier: "finding", effect: ours ? "wrong_result" : undefined };
      }),
    });
  }
  if (brief.startsWith("# OpenQodex post-verification reconciliation")) return JSON.stringify({ version: "reconcile-2", change_id: changeId, groups: [] });
  return "{}";
}

async function main(configPath) {
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const read = (file, line) => readFileSync(join(config.repo, file), "utf8").split("\n")[line - 1] ?? "";
  const fail = config.fail ?? [];
  const stub = await startChatStub((request, n) => {
    appendFileSync(config.log, `${JSON.stringify({ n, method: request.method, path: request.path, authorization: request.headers.authorization ?? null, model: request.body?.model ?? null, brief: (request.body?.messages ?? []).find((m) => m.role === "user")?.content?.slice(0, 60) ?? null })}\n`);
    const status = n <= fail.length ? fail[n - 1] : config.always;
    if (status !== undefined && status !== null) {
      const headers = config.retryAfter !== undefined && [429, 502, 503, 504, 529].includes(status)
        ? { "retry-after": String(config.retryAfter) }
        : status === 429
          ? { "retry-after": "1" }
          : {};
      return { status, headers, body: { error: { message: `stub status ${status}` } } };
    }
    const brief = (request.body?.messages ?? []).find((m) => m.role === "user")?.content ?? "";
    return { body: chatReply({ text: reviewAnswer(brief, config.plant ?? null, read), model: request.body?.model ?? "stub-model" }) };
  });
  process.stdout.write(`PORT ${stub.port}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main(process.argv[2]);
