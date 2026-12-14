// A JSON-RPC client over one child process's standard input and output, one
// message per line: the Agent Client Protocol (ACP) as agy speaks it. The
// client sends requests with ids and waits for their answers; the agent
// sends notifications (session/update) and requests of its own
// (session/request_permission, fs/read_text_file), which `handlers` answer.
// Nothing an agent sends is trusted. Every line is a request, a
// notification or the answer to a waiting request, or it is dropped and
// reported (`dropped`): a line that does not parse, any other object, and a
// partial line left when the output ends. A line over the bound, or an
// error on the output, fails the client.
import type { ChildProcess } from "node:child_process";

// One event line at most, as the other drivers bound theirs.
export const MAX_ACP_LINE_CHARS = 16 * 1024 * 1024;
// Answers the agent has not read yet, at most: past it the client fails,
// so an agent that asks for file after file and never reads cannot grow
// the queue without end.
export const MAX_QUEUED_BYTES = 32 * 1024 * 1024;

// An error answer, from the agent's reply or the client's own end.
export class AcpError extends Error {
  constructor(message: string, readonly code: number | null = null) {
    super(message);
  }
}

export type AcpHandlers = {
  // An agent's request: its result, or an AcpError to answer with an error.
  request(method: string, params: unknown): unknown;
  notify(method: string, params: unknown): void;
  // The client cannot go on (a line over the bound, the process gone); every
  // waiting request ends with `why` too.
  failed(why: string): void;
  // A line that is no message the client takes was dropped; the client
  // goes on. Called for a partial line at the output's end too, before the
  // process's 'close'. The driver decides whether output it never checked
  // matters at that point.
  dropped?(): void;
  // Called on every non-empty stdout chunk received from the child process.
  data?(): void;
};

export type AcpClient = {
  // `read` runs as a result's line is read, before any later line of the
  // same chunk; the promise settles only after them. An error answer does
  // not call it.
  request(method: string, params: unknown, read?: () => void): Promise<unknown>;
  // Ends every waiting request with `why`; later requests end at once.
  close(why: string): void;
};

type Message = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function acpClient(child: ChildProcess, handlers: AcpHandlers): AcpClient {
  let next = 0;
  let ended: string | null = null;
  const waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; read?: () => void }>();
  const write = (msg: unknown): void => {
    if (ended !== null) return;
    child.stdin?.write(`${JSON.stringify(msg)}\n`);
    if ((child.stdin?.writableLength ?? 0) > MAX_QUEUED_BYTES) fail(`the reviewer stopped: over ${MAX_QUEUED_BYTES / 1024 / 1024} MB of answers it did not read`);
  };
  const end = (why: string): void => {
    if (ended !== null) return;
    ended = why;
    for (const w of waiting.values()) w.reject(new AcpError(why));
    waiting.clear();
  };
  const fail = (why: string): void => {
    if (ended !== null) return;
    end(why);
    handlers.failed(why);
  };
  const answer = (id: unknown, method: string, params: unknown): void => {
    try {
      write({ jsonrpc: "2.0", id, result: handlers.request(method, params) });
    } catch (error) {
      const e = error instanceof AcpError ? error : new AcpError((error as Error).message);
      write({ jsonrpc: "2.0", id, error: { code: e.code ?? -32000, message: e.message } });
    }
  };
  const onLine = (line: string): void => {
    if (line.trim() === "") return;
    let msg: Message;
    try {
      msg = JSON.parse(line) as Message;
    } catch {
      return handlers.dropped?.();
    }
    if (!isRecord(msg)) return handlers.dropped?.();
    if (typeof msg.method === "string") {
      if (msg.id !== undefined && msg.id !== null) answer(msg.id, msg.method, msg.params);
      else {
        // A handler that throws (an event nested too deep to measure) ends
        // this client, never the process.
        try {
          handlers.notify(msg.method, msg.params);
        } catch (error) {
          fail(`the reviewer stopped: an event could not be read (${String((error as Error).message).split("\n")[0]!.slice(0, 100)})`);
        }
      }
      return;
    }
    // An answer holds exactly one of result and error; anything else leaves
    // its request waiting.
    const w = typeof msg.id === "number" ? waiting.get(msg.id) : undefined;
    if (w === undefined || ("result" in msg) === ("error" in msg)) return handlers.dropped?.();
    waiting.delete(msg.id as number);
    if ("error" in msg) {
      const e = isRecord(msg.error) ? msg.error : {};
      w.reject(new AcpError(typeof e.message === "string" ? e.message : "the agent answered with an error", typeof e.code === "number" ? e.code : null));
    } else {
      w.read?.();
      w.resolve(msg.result);
    }
  };
  let buf = "";
  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    if (chunk.length > 0) handlers.data?.();
    if (ended !== null) return;
    buf += chunk;
    for (let nl = buf.indexOf("\n"); nl !== -1 && ended === null; nl = buf.indexOf("\n")) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (line.length > MAX_ACP_LINE_CHARS) return fail(`the reviewer stopped: an event line over ${MAX_ACP_LINE_CHARS / 1024 / 1024} MB`);
      onLine(line);
    }
    if (buf.length > MAX_ACP_LINE_CHARS) fail(`the reviewer stopped: an event line over ${MAX_ACP_LINE_CHARS / 1024 / 1024} MB`);
  });
  // A stream's 'end' comes before its process's 'close', so the driver
  // hears of a partial line before it counts the output as read.
  child.stdout?.on("end", () => {
    if (ended === null && buf.trim() !== "") handlers.dropped?.();
  });
  child.stdout?.on("error", () => fail("the reviewer stopped: its output could not be read"));
  child.stdin?.on("error", () => {
    // The process is gone; its exit says why.
  });
  return {
    request(method, params, read) {
      if (ended !== null) return Promise.reject(new AcpError(ended));
      const id = ++next;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject, read });
        write({ jsonrpc: "2.0", id, method, params });
      });
    },
    close: end,
  };
}
