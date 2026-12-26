// Which files write which names: the one text search of a build. The first
// round, before the files are read, chooses or orders them by the names of
// the change (targeted.ts, build.ts). The second, after resolution, looks
// in the files left unread for the names learnt since (unread.ts). The
// answers are kept, so a file is searched for a name once.
//
// A file has an answer for a name only once its whole text was looked at.
// One that no search can read keeps its reason, and one the time ran out
// for has no answer: neither ever counts as holding no match.
//
// git, where there is one, proves most files free of every name in one run
// of its own (`git grep -L`), and this process reads the rest. git names a
// file there only when it read it to its end as text. A file it takes for
// binary, ignores or cannot open is not named, so it is read here.
import { spawnSync } from "node:child_process";
import { safeGitEnv } from "@openqodex/core";
import { SOURCE_EXTENSIONS } from "./capture/inventory.js";
import type { RepoReader } from "./safe-fs.js";
import type { UnreadSkipReason } from "./types.js";

const SEARCH_FILE_BYTES = 16 * 1024 * 1024;
// When git goes first: with more files than this, and no more words than
// these. Measured on 11,000 source files. The first read of a file takes git
// a fifth of the time it takes here. Once the files are in the disk cache,
// reading them all here takes 0.6 s for any number of words, and git with
// the files it leaves 0.4 s for 5 words, 0.7 s for 30 and 1.1 s for 120.
const GIT_FILES = 200;
const GIT_WORDS = { first: 200, again: 20 };
const GIT_OUTPUT = 64 * 1024 * 1024;

// A name to look for: its first word, and the pattern of the whole name
// when it is more than that word. `key` names the answer.
export type Spelling = { key: string; word: string; whole: { test(text: string, file: string): boolean } | null };

// Null for a name with no word to look for (an operator).
export function spelling(name: string): Spelling | null {
  // Most uses of a Ruby setter write its name without the `=`.
  const key = name.replace(/(\w)=$/, "$1");
  const word = /\w+/.exec(key)?.[0];
  if (word === undefined) return null;
  const whole = word === key ? null : new RegExp(`${/^\w/.test(key) ? "\\b" : ""}${key.replace(/\W/g, "\\$&")}${/\w$/.test(key) ? "\\b" : ""}`);
  return { key, word, whole };
}

const NONE: ReadonlySet<string> = new Set();

export class TextHits {
  // The names each file was searched for. Files searched together share one set.
  private readonly answered = new Map<string, ReadonlySet<string>>();
  private readonly holding = new Map<string, Set<string>>();
  // The files no search can read, and why.
  private readonly closed = new Map<string, UnreadSkipReason>();

  // `git`: the work tree the files are in, with its safe settings
  // (safeGitConfig); null for a folder git does not know.
  constructor(
    private readonly reader: RepoReader,
    private readonly now: () => number,
    private readonly opts: { git?: { root: string; config: readonly string[] } | null; maxBytes?: number } = {},
  ) {}

  // Looks for each of `wanted` in the text of each of `files` that has no
  // answer for it yet. False when the time ran out first (`stopAt`, on
  // `now`'s clock): what it had found by then is kept.
  search(files: readonly string[], wanted: readonly Spelling[], stopAt: number): boolean {
    const groups = new Map<ReadonlySet<string>, string[]>();
    for (const file of files) {
      if (this.closed.has(file)) continue;
      const have = this.answered.get(file) ?? NONE;
      const group = groups.get(have);
      if (group) group.push(file);
      else groups.set(have, [file]);
    }
    let whole = true;
    // The files with the fewest answers first: the ones an earlier round did not reach.
    for (const [have, group] of [...groups].sort(([a], [b]) => a.size - b.size)) {
      const missing = wanted.filter((w) => !have.has(w.key));
      if (missing.length > 0 && !this.pass(group, missing, have, stopAt)) whole = false;
    }
    return whole;
  }

  // The files found to hold the name, whatever became of them since.
  filesWith(key: string): ReadonlySet<string> {
    return this.holding.get(key) ?? NONE;
  }

  // Each of `files` with no answer for one of `wanted`, and why.
  unanswered(files: readonly string[], wanted: readonly Spelling[]): Map<string, UnreadSkipReason> {
    const enough = new Map<ReadonlySet<string>, boolean>();
    const out = new Map<string, UnreadSkipReason>();
    for (const file of files) {
      const why = this.closed.get(file);
      const have = this.answered.get(file) ?? NONE;
      if (!enough.has(have)) enough.set(have, wanted.every((w) => have.has(w.key)));
      if (why) out.set(file, why);
      else if (!enough.get(have)) out.set(file, "time");
    }
    return out;
  }

  // The names looked for in every one of `files` that can be read.
  everywhere(files: readonly string[]): ReadonlySet<string> {
    const [first = NONE, ...others] = new Set(files.flatMap((f) => (this.closed.has(f) ? [] : [this.answered.get(f) ?? NONE])));
    return new Set([...first].filter((key) => others.every((have) => have.has(key))));
  }

  // `have`: the names these files were searched for before.
  private pass(files: readonly string[], wanted: readonly Spelling[], have: ReadonlySet<string>, stopAt: number): boolean {
    const answered = new Set([...have, ...wanted.map((w) => w.key)]);
    const byWord = new Map<string, Spelling[]>();
    for (const w of wanted) {
      const list = byWord.get(w.word);
      if (list) list.push(w);
      else byWord.set(w.word, [w]);
    }
    const most = have.size === 0 ? GIT_WORDS.first : GIT_WORDS.again;
    const clean = files.length > GIT_FILES && byWord.size <= most ? this.provedClean([...byWord.keys()], stopAt) : NONE;
    let late = false;
    for (const file of files) {
      if (!clean.has(file)) {
        late ||= this.now() >= stopAt;
        if (late) continue;
        const text = this.textOf(file);
        if (text === null) continue;
        const seen = new Set<string>();
        for (const [word] of text.matchAll(/\w+/g)) {
          const names = byWord.get(word);
          if (!names || seen.has(word)) continue;
          seen.add(word);
          for (const { key, whole } of names) {
            if (whole && !whole.test(text, file)) continue;
            const found = this.holding.get(key);
            if (found) found.add(file);
            else this.holding.set(key, new Set([file]));
          }
        }
      }
      this.answered.set(file, answered);
    }
    return !late;
  }

  // The file's bytes, one character each; null for a file no search can read.
  private textOf(file: string): string | null {
    const maxBytes = this.opts.maxBytes ?? SEARCH_FILE_BYTES;
    const bytes = this.reader.readBytes(file, maxBytes);
    if (bytes !== null && !bytes.includes(0)) return bytes.toString("latin1");
    const entry = this.reader.entry(file);
    const big = entry.ok && entry.stat.isFile() && entry.stat.size > BigInt(maxBytes);
    this.closed.set(file, bytes !== null ? "encoding" : big ? "size" : "unreadable");
    return null;
  }

  // The source files git read to their end as text and found none of
  // `words` in. It gets half the time left; stopped there, it has named
  // whole paths up to that point, and those hold. Any other failure proves nothing.
  private provedClean(words: readonly string[], stopAt: number): ReadonlySet<string> {
    const { git } = this.opts;
    if (!git) return NONE;
    const limit = Math.floor((stopAt - this.now()) / 2);
    if (limit < 1) return NONE;
    const argv = [...git.config, "-c", "grep.fullName=false", "grep", "-L", "-z", "-I", "-w", "-F", "--untracked", "--no-color", "-f", "-", "--", ...SOURCE_EXTENSIONS.map((ext) => `:(icase)*${ext}`)];
    const run = spawnSync("git", argv, { cwd: git.root, env: safeGitEnv(), input: words.join("\n"), stdio: ["pipe", "pipe", "ignore"], timeout: limit, killSignal: "SIGKILL", maxBuffer: GIT_OUTPUT });
    const stopped = ["ETIMEDOUT", "ENOBUFS"].includes((run.error as NodeJS.ErrnoException | undefined)?.code ?? "");
    // 1: no file is free of them all.
    if (!stopped && run.status !== 0 && run.status !== 1) return NONE;
    return new Set(run.stdout.toString("utf8").split("\0").slice(0, -1));
  }
}
