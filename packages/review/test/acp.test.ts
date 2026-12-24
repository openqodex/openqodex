// The ACP client against a stand-in child: its standard output a stream the
// test writes, its standard input a stream that keeps what it is given.
//
// Ways it could fail, written before the code:
//  1. An agent that never reads its input, while it asks for file after
//     file, makes the client queue answers without end (Codex review
//     finding 4).
//  2. A notification handler that throws escapes the output callback and
//     ends the whole process, not the one session (finding 5).
//  3. A line that does not parse, or parses to no object, is dropped
//     without a word, so the driver cannot tell output it never checked
//     after the last answer (Codex review of issue 543).
//  4. An object that is neither a request, a notification nor the answer
//     to a waiting request, or a partial line left when the output ends,
//     is set aside without a word (second Codex review of issue 543).
//  5. An error on the output stream escapes, or leaves the client waiting.
//  6. The answer to a request is taken after a later line of the same
//     chunk is read, so that line looks like part of the turn (findings 1
//     and 5 of the Codex reviews of issue 543).
//  7. An error answer marks its request read, so a bad line after it
//     reads as after an answer and hides the error (a sign-in line).
//  8. A record with a waiting request's id but neither result nor error,
//     or both, settles the request (third Codex review of issue 543).
import type { ChildProcess } from "node:child_process";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { MAX_QUEUED_BYTES, acpClient } from "../src/agents/acp.js";

// `reads`: false keeps every write queued, as an agent that never reads.
function child(reads: boolean) {
  const stdout = new PassThrough();
  const stdin = new Writable({ highWaterMark: 1024, write: (_chunk, _enc, done) => { if (reads) done(); } });
  return { child: { stdout, stdin } as unknown as ChildProcess, stdout };
}

const line = (msg: unknown) => `${JSON.stringify({ jsonrpc: "2.0", ...(msg as object) })}\n`;

describe("the ACP client", () => {
  it("1. answers that the agent leaves unread fail the client once over the bound", async () => {
    const { child: c, stdout } = child(false);
    const failures: string[] = [];
    const big = "x".repeat(1024 * 1024);
    acpClient(c, { request: () => ({ content: big }), notify: () => {}, failed: (why) => failures.push(why) });
    const n = Math.ceil(MAX_QUEUED_BYTES / big.length) + 2;
    for (let i = 0; i < n; i++) stdout.write(line({ id: i, method: "fs/read_text_file", params: { path: "a" } }));
    await new Promise((r) => setImmediate(r));
    expect(failures).toEqual([`the reviewer stopped: over ${MAX_QUEUED_BYTES / 1024 / 1024} MB of answers it did not read`]);
  });

  it("1. an agent that reads its answers is never stopped by the bound", async () => {
    const { child: c, stdout } = child(true);
    const failures: string[] = [];
    const big = "x".repeat(1024 * 1024);
    acpClient(c, { request: () => ({ content: big }), notify: () => {}, failed: (why) => failures.push(why) });
    for (let i = 0; i < Math.ceil(MAX_QUEUED_BYTES / big.length) + 2; i++) {
      stdout.write(line({ id: i, method: "fs/read_text_file", params: { path: "a" } }));
      await new Promise((r) => setImmediate(r));
    }
    expect(failures).toEqual([]);
  });

  it("2. a notification handler that throws fails the client, and nothing escapes", async () => {
    const { child: c, stdout } = child(true);
    const failures: string[] = [];
    acpClient(c, { request: () => null, notify: () => { throw new RangeError("Maximum call stack size exceeded"); }, failed: (why) => failures.push(why) });
    stdout.write(line({ method: "session/update", params: {} }));
    await new Promise((r) => setImmediate(r));
    expect(failures).toEqual(["the reviewer stopped: an event could not be read (Maximum call stack size exceeded)"]);
  });

  it("3. a line that does not parse, or is no object, is reported dropped, and the client goes on", async () => {
    const { child: c, stdout } = child(true);
    const failures: string[] = [];
    let dropped = 0;
    let notified = 0;
    acpClient(c, { request: () => null, notify: () => { notified++; }, failed: (why) => failures.push(why), dropped: () => { dropped++; } });
    stdout.write("not json\n[1]\n");
    stdout.write(line({ method: "session/update", params: {} }));
    await new Promise((r) => setImmediate(r));
    expect([dropped, notified, failures]).toEqual([2, 1, []]);
  });

  it("4. an object that is no message, an answer no request waits for, and a partial line at the end are reported dropped", async () => {
    const { child: c, stdout } = child(true);
    const failures: string[] = [];
    let dropped = 0;
    acpClient(c, { request: () => null, notify: () => {}, failed: (why) => failures.push(why), dropped: () => { dropped++; } });
    stdout.write(`${line({ result: 1 })}${line({ id: "x", result: 1 })}${line({ id: 99, result: 1 })}`);
    await new Promise((r) => setImmediate(r));
    expect(dropped).toBe(3);
    stdout.end('{"jsonrpc":"2.0","method":"session/update"');
    await new Promise((r) => stdout.once("end", r));
    expect([dropped, failures]).toEqual([4, []]);
  });

  it("4. output that ends on a newline, or with only blanks left, reports nothing", async () => {
    const { child: c, stdout } = child(true);
    let dropped = 0;
    acpClient(c, { request: () => null, notify: () => {}, failed: () => {}, dropped: () => { dropped++; } });
    stdout.end(`${line({ method: "session/update", params: {} })}  `);
    await new Promise((r) => stdout.once("end", r));
    expect(dropped).toBe(0);
  });

  it("5. an error on the output stream fails the client, and nothing escapes", async () => {
    const { child: c, stdout } = child(true);
    const failures: string[] = [];
    const client = acpClient(c, { request: () => null, notify: () => {}, failed: (why) => failures.push(why) });
    const pending = client.request("session/prompt", {});
    stdout.emit("error", new Error("EIO"));
    await expect(pending).rejects.toThrow("the reviewer stopped: its output could not be read");
    expect(failures).toEqual(["the reviewer stopped: its output could not be read"]);
  });

  it("6. a request's answer and a bad line in one chunk: the answer is marked read before the line is dropped", async () => {
    const { child: c, stdout } = child(true);
    const order: string[] = [];
    const client = acpClient(c, { request: () => null, notify: () => {}, failed: () => {}, dropped: () => order.push("dropped") });
    const pending = client.request("session/prompt", {}, () => order.push("read"));
    stdout.write(`${line({ id: 1, result: { stopReason: "end_turn" } })}not json\n`);
    await pending;
    expect(order).toEqual(["read", "dropped"]);
  });

  it("7. an error answer settles its request without marking it read", async () => {
    const { child: c, stdout } = child(true);
    const order: string[] = [];
    const client = acpClient(c, { request: () => null, notify: () => {}, failed: () => {}, dropped: () => order.push("dropped") });
    const pending = client.request("session/prompt", {}, () => order.push("read"));
    stdout.write(`${line({ id: 1, error: { code: -32000, message: "Authentication required" } })}not json\n`);
    await expect(pending).rejects.toThrow("Authentication required");
    expect(order).toEqual(["dropped"]);
  });

  it("8. a record with a waiting id but neither result nor error, or both, is dropped and the request still waits", async () => {
    const { child: c, stdout } = child(true);
    let dropped = 0;
    const client = acpClient(c, { request: () => null, notify: () => {}, failed: () => {}, dropped: () => { dropped++; } });
    let settled = false;
    const pending = client.request("session/prompt", {}).then((r) => { settled = true; return r; });
    stdout.write(`${line({ id: 1 })}${line({ id: 1, result: {}, error: { message: "x" } })}`);
    await new Promise((r) => setImmediate(r));
    expect([dropped, settled]).toEqual([2, false]);
    stdout.write(line({ id: 1, result: { stopReason: "end_turn" } }));
    expect(await pending).toEqual({ stopReason: "end_turn" });
  });
});
