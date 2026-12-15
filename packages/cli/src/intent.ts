// What the author says the change is for, for `openqodex review`: the text
// the brief quotes under "What the author says this change does". It is the
// author's claim, data for the reviewer to check, never an instruction and
// never proof (brief.ts says so under the heading).
//
//   where    the first that has text: --intent-file (a blank file is none,
//            so the next source is used); the pull request's
//            title and body, when the target is one and gh read them; the
//            commit messages of the change, merge base to head for a branch
//            or a pull request, the change's base to HEAD for your own
//            work. Nothing for --uncommitted: no commit message describes
//            uncommitted work. When your own work has uncommitted edits on
//            top of its commits, the source line says so.
//   plain    every line break becomes \n, and control, bidirectional and
//            tag characters are dropped (plainText in brief.ts).
//   secrets  the whole text is scanned by gitleaks, alone, in a folder of
//            its own, and every match is redacted, before any cut: a cut
//            could split a secret of several lines and hide it from the
//            scan. When gitleaks cannot run, or the review skips it,
//            nothing is passed and the report says why.
//   size     at most 8 KB, cut at a line end, with a last line saying so.
//            The context check refuses an item over 32 KB instead of
//            cutting it, so the cut is made here, before it.
import { execFile } from "node:child_process";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { OpenQodexError, STATE_DIR, plainText, redactSecrets, safeGitEnv } from "@openqodex/core";
import type { ContextItem, ResolveTool } from "@openqodex/core";
import { INTENT_LEFT_OUT, textSecrets } from "@openqodex/review";
import type { IntentAnswer, IntentQuery } from "@openqodex/review";

const execFileAsync = promisify(execFile);

export const INTENT_MAX_BYTES = 8 * 1024;
// The most of --intent-file that is read: a bigger file stops the run.
export const INTENT_FILE_MAX_BYTES = 1024 * 1024;
export const INTENT_CUT_LINE = "OpenQodex cut the rest of this text: it is over 8 KB.";
export { INTENT_LEFT_OUT };

// The text of --intent-file, read when the run starts.
export type IntentFile = { text: string; path: string };

// --intent-file, read before anything runs: a file that cannot be read
// stops the run with its reason. It is opened without waiting, so a named
// pipe never hangs the run, and must be a regular file by the open file's
// own metadata. At most INTENT_FILE_MAX_BYTES and one byte more are read:
// a bigger file stops the run instead of filling memory.
export function readIntentFile(path: string): IntentFile {
  const at = resolve(path);
  let fd: number;
  try {
    fd = openSync(at, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    throw new OpenQodexError(`--intent-file: could not read ${path}: ${(error as Error).message.split("\n")[0]}`);
  }
  try {
    if (!fstatSync(fd).isFile()) throw new OpenQodexError(`--intent-file: ${path} is not a regular file`);
    const buffer = Buffer.alloc(INTENT_FILE_MAX_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const n = readSync(fd, buffer, size, buffer.length - size, null);
      if (n === 0) break;
      size += n;
    }
    if (size > INTENT_FILE_MAX_BYTES) throw new OpenQodexError(`--intent-file: ${path} is over 1 MB; give a shorter file`);
    return { text: buffer.toString("utf8", 0, size), path: at };
  } catch (error) {
    if (error instanceof OpenQodexError) throw error;
    throw new OpenQodexError(`--intent-file: could not read ${path}: ${(error as Error).message.split("\n")[0]}`);
  } finally {
    closeSync(fd);
  }
}

async function git(repoRoot: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd: repoRoot, timeout: 60_000, maxBuffer: 16 << 20, env: safeGitEnv() });
    return stdout;
  } catch {
    return null;
  }
}

// Each commit's whole message, oldest first, a blank line between two.
async function commitMessages(repoRoot: string, from: string, to: string): Promise<string> {
  const out = await git(repoRoot, ["log", "--reverse", "--no-color", "--format=%B%x00", `${from}..${to}`, "--"]);
  return (out ?? "").split("\0").map((m) => m.trim()).filter((m) => m !== "").join("\n\n");
}

// At most INTENT_MAX_BYTES, cut at a line end, the cut said on its own line.
export function cutIntent(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= INTENT_MAX_BYTES) return text;
  const room = INTENT_MAX_BYTES - Buffer.byteLength(`\n${INTENT_CUT_LINE}`, "utf8");
  const kept: string[] = [];
  let bytes = 0;
  for (const line of text.split("\n")) {
    const size = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (bytes + size > room) break;
    kept.push(line);
    bytes += size;
  }
  return [...kept, INTENT_CUT_LINE].join("\n");
}

// The text and where it came from, by the order above; null for none.
async function source(q: IntentQuery, file: IntentFile | null): Promise<{ text: string; source: string } | null> {
  // A file with nothing but spaces, line breaks and hidden characters is no file.
  if (file !== null && plainText(file.text).trim() !== "") return { text: file.text, source: "The file given with --intent-file" };
  if (q.target !== null) {
    if (q.pullRequest !== null && `${q.pullRequest.title}${q.pullRequest.body}`.trim() !== "") {
      return { text: [q.pullRequest.title.trim(), q.pullRequest.body.trim()].filter(Boolean).join("\n\n"), source: `Pull request title and body${q.pullRequest.url ? `, ${q.pullRequest.url}` : ""}` };
    }
    return { text: await commitMessages(q.repoRoot, q.target.merge_base, q.target.head_sha), source: "Commit messages" };
  }
  if (q.uncommitted) return null;
  const text = await commitMessages(q.repoRoot, q.baseSha, "HEAD");
  if (text === "") return null;
  // --committed reviews base..HEAD only, so uncommitted edits and untracked
  // files are never part of the review.
  if (q.committed) return { text, source: "Commit messages" };
  // Edits or new files git does not ignore, outside .openqodex/, which the
  // change leaves out as it does here. With --tracked-only, untracked files
  // are excluded from the review so they must not trigger the uncommitted note.
  const untrackedArg = q.trackedOnly ? "--untracked-files=no" : "--untracked-files=all";
  const status = await git(q.repoRoot, ["status", "--porcelain", "-z", untrackedArg, "--", ".", `:(top,exclude)${STATE_DIR}`]);
  const more = status !== null && status !== "";
  return { text, source: more ? "Commit messages. Uncommitted changes are also in this review." : "Commit messages" };
}

// The hook the review core asks once the change is known (ReviewDeps.intent).
export function statedIntent(o: { resolveTool: ResolveTool; intentFile?: IntentFile }): (q: IntentQuery) => Promise<IntentAnswer> {
  return async (q) => {
    const found = await source(q, o.intentFile ?? null);
    if (found === null || found.text.trim() === "") return { item: null, notes: [] };
    const text = plainText(found.text).trim();
    const notes: string[] = [];
    const secrets = await textSecrets(text, { resolveTool: o.resolveTool, notes, ...(q.only !== undefined ? { only: q.only } : {}), ...(q.skip !== undefined ? { skip: q.skip } : {}) });
    if (secrets === null) return { item: null, notes: [INTENT_LEFT_OUT, ...notes] };
    const item: ContextItem = { kind: "intent", text: cutIntent(redactSecrets(text, secrets)), source: found.source };
    return { item, notes };
  };
}
