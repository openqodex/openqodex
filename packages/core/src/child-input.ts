import type { Writable } from "node:stream";

export type ChildInput = {
  closed: Promise<void>;
  error: () => Error | null;
};

// Write a child's whole input to its stdin and close it.
//
// A child can exit before it has read all of its input: git stops at the
// first path it cannot open, or exits 0 without reading stdin. The write then
// fails on the pipe (EPIPE on Linux and macOS, EOF on Windows), and a pipe
// with no error listener turns that into an uncaught exception that ends the
// whole process. The error is captured here and `closed` settles once the
// input pipe closes, so the caller can return git's own failure on a non-zero
// exit or fail the call if git exited 0 without reading all of its input.
export function endInput(stdin: Writable | null | undefined, input: string): ChildInput {
  if (!stdin) return { closed: Promise.resolve(), error: () => null };
  let inputError: Error | null = null;
  const closed = stdin.closed
    ? Promise.resolve()
    : new Promise<void>((done) => stdin.once("close", () => done()));
  stdin.on("error", (error) => {
    inputError = error;
  });
  stdin.end(input);
  return { closed, error: () => inputError };
}
