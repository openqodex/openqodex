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
});
