// Antigravity (agy) stand-in: the reviewer stand-in the repo's rules allow.
// It speaks ACP (JSON-RPC, one message per line) from a script, never runs a
// model, and writes down how it was started. A test copies it beside a file
// named agy-case.json and starts it as `agy` with a `#!<node>` line; the
// driver's environment carries no test variable, so the case file is how a
// test speaks to it. Every key is optional:
//
//   version     what `agy --version` prints (1.5.22); `agy --version`
//               leaves the folder it ran in, in a file named version-cwd
//   signedIn    false: `agy models` exits 1 with "Please sign in"; any
//               `agy models` leaves a file named models-ran beside it
//   models      the model ids session/new offers
//   hang        true: initialize is never answered
//   auth        false: session/new fails as a signed-out agy 1.5.22 does,
//               "Authentication required" (code -32000); a text: that
//               message instead, with the same code
//   crash       { stderr, code, late }: at initialize, writes stderr and
//               exits; `late` is written to the same stderr by a child of
//               its own a moment after it exits
//   lateWrite   a file name a process that got a verify brief writes into
//               its folder when its stdin ends, after its last answer
//   holdOutput  milliseconds: when its stdin ends, it starts a process in
//               a group of its own that keeps its output open that long,
//               and writes that process's pid to holder-pid beside itself
//   lateLine    { ms, line }: when it sends its first answer, it starts a
//               process in a group of its own that inherits its output,
//               writes `line` after `ms`, and exits
//   hugeLine    "turn": its first turn sends one event line over the
//               client's 16 MB bound before it answers; "after": it sends
//               that line when its stdin ends, after its last answer
//   rawAfter    a line of text it writes as it is, not JSON-RPC, when its
//               stdin ends, after its last answer
//   partialAfter  the same, with no newline after it, so its output ends
//               inside a line
//   plant       { file, line, title } a finder raises and a verifier confirms
//   chatStub    the absolute path of tests/chat-stub.mjs, whose
//               reviewAnswer() answers a staged brief
//   turns       one entry per session/prompt of a process, in order; past
//               the end, `every`, else { answer: "auto" }
//   first       the first turn of the first process to claim it, once
//
// A turn: `events` (session/update payloads sent before the answer, with
// $COPY standing for the folder agy runs in), `permission` (a toolCall it
// asks permission for, with the options allow_once and reject_once, or
// `options` given), `deepPermission` (a depth: a permission request whose
// toolCall's args nest that deep, written by hand), `deepUpdate` (a depth:
// a tool_call update whose args nest that deep, written by hand), `fsRead` (params of an fs/read_text_file request; the
// reply goes into its wire file as { fsReply }), `write` (a file name written into its folder), `hang`
// (never answers), `error` (a JSON-RPC error message), `stopReason`,
// `usage`, `answer`: "auto" (reviewAnswer), "echo" (the prompt back),
// "single" (an empty single pass answer for the brief's change) or the text
// itself, `raw` (a line of text written as it is before the answer),
// `trailing` (a line of text written as it is in the same write as the
// turn's response or error, though the client can read them in separate
// chunks), and
// `after` (session/update payloads sent once its stdin ends,
// after its last answer, as $COPY is in `events`).
//
// It writes runs/<pid>.json (argv, folder, environment, the settings folder
// as it found it) and wire-<pid>.jsonl (every message it got) beside itself.
const { spawn } = require("node:child_process");
const { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } = require("node:fs");
const { dirname, join } = require("node:path");
const { pathToFileURL } = require("node:url");
const folder = dirname(realpathSync(__filename));
const kase = existsSync(join(folder, "agy-case.json")) ? JSON.parse(readFileSync(join(folder, "agy-case.json"), "utf8")) : {};
const args = process.argv.slice(2);
if (args[0] === "--version") {
  writeFileSync(join(folder, "version-cwd"), process.cwd());
  console.log(kase.version ?? "1.5.22");
  process.exit(0);
}
if (args[0] === "models") {
  writeFileSync(join(folder, "models-ran"), String(process.pid));
  if (kase.signedIn === false) { console.error("Please sign in"); process.exit(1); }
  console.log("gemini-4-neon-medium");
  process.exit(0);
}
if (args[0] !== "acp") { console.error(`unknown command ${args[0]}`); process.exit(2); }
const cwd = realpathSync(process.cwd());
const home = args[args.indexOf("--gemini-dir") + 1];
const listing = (dir) => readdirSync(dir, { recursive: true }).map(String).sort();
mkdirSync(join(folder, "runs"), { recursive: true });
writeFileSync(join(folder, "runs", `${process.pid}.json`), JSON.stringify({ argv: args, cwd, env: process.env, home: listing(home), profile: readFileSync(join(home, "config", "agents", `${args[args.indexOf("--agent") + 1]}.md`), "utf8") }));
const wire = join(folder, `wire-${process.pid}.jsonl`);
const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
const update = (u) => send({ method: "session/update", params: { sessionId: "s1", update: u } });
const fill = (value) => JSON.parse(JSON.stringify(value).split("$COPY").join(cwd));
let next = 1000;
const waiting = new Map();
const ask = (method, params) => new Promise((resolve) => { const id = next++; waiting.set(id, resolve); send({ id, method, params }); });
let prompts = 0;
const hugeLine = () => update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "x".repeat(16 * 1024 * 1024 + 1) } });
let verifier = false;
let after = [];
const claimFirst = () => {
  try { writeFileSync(join(folder, "first-taken"), String(process.pid), { flag: "wx" }); return true; } catch { return false; }
};
async function prompt(id, params) {
  const text = params.prompt.map((p) => p.text).join("");
  if (text.startsWith("# OpenQodex review brief: verify")) verifier = true;
  const n = prompts++;
  const turn = (n === 0 && kase.first && claimFirst() ? kase.first : null) ?? kase.turns?.[n] ?? kase.every ?? { answer: "auto" };
  for (const e of turn.events ?? []) update(fill(e));
  if (kase.hugeLine === "turn" && n === 0) hugeLine();
  if (turn.raw !== undefined) process.stdout.write(`${turn.raw}\n`);
  after = turn.after ?? [];
  if (turn.permission) {
    const reply = await ask("session/request_permission", { sessionId: "s1", toolCall: fill(turn.permission), options: turn.options ?? [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] });
    appendFileSync(wire, `${JSON.stringify({ permissionReply: reply })}\n`);
  }
  if (turn.deepPermission) {
    const deep = `${'{"a":'.repeat(turn.deepPermission)}1${"}".repeat(turn.deepPermission)}`;
    process.stdout.write(`{"jsonrpc":"2.0","id":${next++},"method":"session/request_permission","params":{"sessionId":"s1","toolCall":{"toolCallId":"deep","name":"read_file","args":${deep}},"options":[{"optionId":"deny","name":"Deny","kind":"reject_once"}]}}\n`);
  }
  if (turn.deepUpdate) {
    const deep = `${'{"a":'.repeat(turn.deepUpdate)}1${"}".repeat(turn.deepUpdate)}`;
    process.stdout.write(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s1","update":{"sessionUpdate":"tool_call","toolCallId":"deep","name":"read_file","status":"completed","args":${deep}}}}\n`);
  }
  if (turn.fsRead) {
    const reply = await ask("fs/read_text_file", { sessionId: "s1", ...fill(turn.fsRead) });
    appendFileSync(wire, `${JSON.stringify({ fsReply: reply })}\n`);
  }
  if (turn.write) writeFileSync(join(cwd, turn.write), "written by the stand-in\n");
  if (turn.hang) return;
  if (turn.error) {
    const reply = { jsonrpc: "2.0", id, error: { code: -32000, message: turn.error } };
    return turn.trailing !== undefined ? process.stdout.write(`${JSON.stringify(reply)}\n${turn.trailing}\n`) : send(reply);
  }
  let answer = turn.answer ?? "auto";
  if (answer === "echo") answer = text;
  else if (answer === "single") answer = JSON.stringify({ version: 2, change_id: /`change_id`: `([0-9a-f]{12})`/.exec(text)?.[1] ?? "", summary: "Reviewed by the stand-in.", findings: [], dropped: [] });
  else if (answer === "auto") {
    const { reviewAnswer } = await import(pathToFileURL(kase.chatStub).href);
    const read = (file, line) => readFileSync(join(cwd, file), "utf8").split("\n")[line - 1] ?? "";
    answer = reviewAnswer(text.replace(/^\n/, ""), kase.plant ?? null, read);
  }
  for (let i = 0; i < answer.length; i += 4096) update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer.slice(i, i + 4096) } });
  const result = { stopReason: turn.stopReason ?? "end_turn", usage: turn.usage ?? { inputTokens: 100, outputTokens: 20, cachedReadTokens: 5, cachedWriteTokens: 0, thoughtTokens: 10, totalTokens: 125 } };
  if (n === 0 && kase.lateLine) {
    const line = `${kase.lateLine.line}\n`;
    const late = spawn(process.execPath, ["-e", `setTimeout(() => process.stdout.write(${JSON.stringify(line)}, () => process.exit(0)), ${Number(kase.lateLine.ms)})`], { stdio: ["ignore", "inherit", "ignore"], detached: true });
    late.unref();
  }
  if (turn.trailing !== undefined) return process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n${turn.trailing}\n`);
  send({ id, result });
}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (line.trim() === "") continue;
    appendFileSync(wire, `${line}\n`);
    const msg = JSON.parse(line);
    if (msg.method === undefined) {
      const resolve = waiting.get(msg.id);
      waiting.delete(msg.id);
      resolve?.(msg.result ?? msg.error);
      continue;
    }
    if (msg.method === "initialize" && kase.crash) {
      if (kase.crash.late) spawn(process.execPath, ["-e", `setTimeout(() => process.stderr.write(${JSON.stringify(kase.crash.late)}), 400)`], { stdio: ["ignore", "ignore", "inherit"] });
      process.stderr.write(kase.crash.stderr, () => process.exit(kase.crash.code));
    }
    else if (msg.method === "initialize") { if (!kase.hang) send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, ...(kase.auth !== undefined ? { authMethods: [{ id: "oauth", name: "Sign in with Google" }] } : {}) } }); }
    else if (msg.method === "session/new" && kase.auth !== undefined) send({ id: msg.id, error: { code: -32000, message: typeof kase.auth === "string" ? kase.auth : "Authentication required" } });
    else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "s1", models: { availableModels: (kase.models ?? ["gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-low"]).map((modelId) => ({ modelId, name: modelId })) } } });
    else if (msg.method === "session/set_model") send({ id: msg.id, result: {} });
    else if (msg.method === "session/prompt") void prompt(msg.id, msg.params);
    else send({ id: msg.id, error: { code: -32601, message: `no method ${msg.method}` } });
  }
});
process.stdin.on("end", () => {
  if (kase.lateWrite && verifier) writeFileSync(join(cwd, kase.lateWrite), "written after the last answer\n");
  for (const e of after) update(fill(e));
  if (kase.hugeLine === "after") hugeLine();
  if (kase.rawAfter !== undefined) process.stdout.write(`${kase.rawAfter}\n`);
  if (kase.partialAfter !== undefined) process.stdout.write(kase.partialAfter);
  if (kase.holdOutput) {
    const holder = spawn(process.execPath, ["-e", `setTimeout(() => {}, ${kase.holdOutput})`], { stdio: ["ignore", "inherit", "ignore"], detached: true });
    writeFileSync(join(folder, "holder-pid"), String(holder.pid));
    holder.unref();
  }
  process.stdout.write("", () => process.exit(0));
});
