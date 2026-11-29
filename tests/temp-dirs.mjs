// Temp folders for tests, removed by the test file that made them:
//
//   import { afterAll } from "vitest";
//   import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";
//   afterAll(removeTempDirs);
//   const dir = tempDir("oq-thing-");
//
// Each test file loads its own copy of this module, so the list holds the
// folders of that file only. A file that makes folders and never removes them
// fails the run's global check (tests/temp-guard.ts).
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** @type {string[]} */
const made = [];

// Every process a test of this file starts inherits this variable, and so
// does every process those start with the environment they were given, such
// as the CLI's background scanner installs and updates. It is how the
// cleanup knows which processes this file owns.
const OWNER_VARIABLE = "OPENQODEX_TEST_OWNER";
const owner = `${process.pid}-${randomBytes(8).toString("hex")}`;
process.env[OWNER_VARIABLE] = owner;

/**
 * A new empty folder under the temp folder, named `prefix` and six random
 * characters; removed by removeTempDirs().
 * @param {string} prefix
 * @returns {string}
 */
export function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

/**
 * A folder a test caused to exist without tempDir(), such as one the CLI
 * makes under another spelling of a temp folder's name; removeTempDirs()
 * removes it with the others.
 * @param {string} dir
 */
export function adoptTempDir(dir) {
  made.push(dir);
}

/**
 * Removes every folder tempDir() made so far in this test file. A scanner
 * install or update the CLI started in the background outlives the command
 * that started it, and would write into its home after the home is gone, so
 * every process this file still owns is stopped first. One folder that
 * cannot be removed does not keep the others.
 */
export function removeTempDirs() {
  const dirs = made.splice(0);
  if (dirs.length > 0) stopOwnedProcesses();
  const failed = [];
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch (error) {
      failed.push(`${dir}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failed.length > 0) throw new Error(`could not remove ${failed.length} temp folders:\n${failed.join("\n")}`);
}

/**
 * A cache kept between runs on purpose (the scanner tools, cloned repos): in
 * the system temp folder the run started with, never in the run's own temp
 * folder, which the global check empties at the end.
 * @param {string} name
 * @returns {string}
 */
export function cacheFolder(name) {
  return join(process.env.OPENQODEX_TEST_CACHE_DIR ?? tmpdir(), name);
}

/**
 * @param {number} pid
 * @returns {boolean}
 */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && typeof error === "object" && "code" in error && error.code === "EPERM");
  }
}

/**
 * Signals a live process (or its process group when it leads its own group,
 * never this process's own group). Returns "group" when the whole process
 * group was signaled, "pid" when only the process was signaled, or null when
 * no signal was sent.
 * @param {{ pid: number, ppid: number, pgid: number, owner: boolean }} p
 * @param {NodeJS.Signals} sig
 * @param {number | undefined} myPgid
 * @returns {"group" | "pid" | null}
 */
function signal(p, sig, myPgid) {
  if (!isAlive(p.pid)) return null;
  const isGroup = myPgid !== undefined && p.pgid > 1 && p.pgid === p.pid && p.pgid !== myPgid;
  const target = isGroup ? -p.pid : p.pid;
  try {
    process.kill(target, sig);
    return isGroup ? "group" : "pid";
  } catch {
    if (!isGroup || !isAlive(p.pid)) return null;
    try {
      process.kill(p.pid, sig);
      return "pid";
    } catch {
      return null;
    }
  }
}

/**
 * @param {{ pid: number, ppid: number, pgid: number, owner: boolean }[]} table
 * @param {Set<number>} seeds
 * @param {Set<number>} stoppedGroups
 * @returns {Set<number>}
 */
function collectOwned(table, seeds, stoppedGroups) {
  const owned = new Set(
    table
      .filter((p) => p.pid !== process.pid && (seeds.has(p.pid) || stoppedGroups.has(p.pgid) || p.owner || p.ppid === process.pid))
      .map((p) => p.pid),
  );
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of table) {
      if (p.pid !== process.pid && !owned.has(p.pid) && owned.has(p.ppid)) {
        owned.add(p.pid);
        grew = true;
      }
    }
  }
  return owned;
}

/**
 * Stops every process this file owns: the ones a test started (children of
 * this process), the ones that inherited this file's owner variable (the
 * CLI's background work, which outlives the command that started it), and
 * every descendant of those (the installers a background install runs with
 * a small environment). A process that only names a test folder in its
 * command line, such as someone's `tail -f` on a log, is never touched.
 * Freezes owned processes with SIGSTOP first and rescans until no new
 * descendant or stopped-group member appears, then sends SIGKILL to every
 * stopped process group and every frozen live process, so a detached
 * stripped-env child spawned right before the stop cannot be reparented to
 * PID 1 unseen or left stopped when its group leader exits.
 */
function stopOwnedProcesses() {
  for (let round = 0; round < 3; round += 1) {
    let table = processTable();
    let owned = collectOwned(table, new Set(), new Set());
    if (owned.size === 0) return;
    const myPgid = table.find((p) => p.pid === process.pid)?.pgid;
    const frozen = new Map();
    const stoppedGroups = new Set();
    let killed = false;
    try {
      for (let pass = 0; pass < 10; pass += 1) {
        let added = 0;
        for (const p of table) {
          if (!owned.has(p.pid) || frozen.has(p.pid)) continue;
          const sent = signal(p, "SIGSTOP", myPgid);
          if (sent) {
            frozen.set(p.pid, p);
            if (sent === "group" && p.pgid > 1 && p.pgid !== myPgid) stoppedGroups.add(p.pgid);
            added += 1;
          }
        }
        if (added === 0) break;
        table = processTable();
        const livePids = new Set(table.map((p) => p.pid));
        for (const pid of frozen.keys()) {
          if (!livePids.has(pid)) frozen.delete(pid);
        }
        owned = collectOwned(table, new Set(frozen.keys()), stoppedGroups);
        if ([...owned].every((pid) => frozen.has(pid))) break;
      }
    } finally {
      for (const pgid of stoppedGroups) {
        if (pgid <= 1 || pgid === myPgid) continue;
        try {
          process.kill(-pgid, "SIGKILL");
          killed = true;
        } catch {
          // Group already gone (ESRCH).
        }
      }
      const live = new Map(table.map((p) => [p.pid, p]));
      for (const pid of frozen.keys()) {
        const p = live.get(pid);
        if (!p || !owned.has(pid)) continue;
        if (signal(p, "SIGKILL", myPgid)) killed = true;
      }
    }
    if (killed) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
}

/**
 * This user's live processes with their parent and group, and whether their
 * environment holds this file's owner variable. Linux keeps them in
 * /proc/<pid>/stat and /proc/<pid>/environ; macOS prints the environment
 * after the command with `ps -E`. Drops zombies, already-dead processes and
 * its own `ps` process.
 * @returns {{ pid: number, ppid: number, pgid: number, owner: boolean }[]}
 */
function processTable() {
  const mark = `${OWNER_VARIABLE}=${owner}`;
  const found = [];
  if (process.platform === "linux") {
    for (const name of readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
      try {
        // The fields after the command name, which may itself hold spaces
        // or parentheses: state, ppid, pgrp.
        const stat = readFileSync(`/proc/${name}/stat`, "utf8");
        const [state, ppid, pgid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        if (state === "Z" || state === "X") continue;
        const pid = Number(name);
        if (!isAlive(pid)) continue;
        const env = readFileSync(`/proc/${name}/environ`, "utf8").split("\0");
        found.push({ pid, ppid: Number(ppid), pgid: Number(pgid), owner: env.includes(mark) });
      } catch {
        // Ended, or not this user's.
      }
    }
    return found;
  }
  const ps = spawnSync("ps", ["-A", "-E", "-ww", "-o", "pid=,ppid=,pgid=,state=,command="], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (ps.error) throw ps.error;
  if (ps.status !== 0) throw new Error(`ps exited ${ps.status}: ${ps.stderr}`);
  for (const line of ps.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === ps.pid || m[4].startsWith("Z") || m[4].startsWith("X") || !isAlive(pid)) continue;
    found.push({ pid, ppid: Number(m[2]), pgid: Number(m[3]), owner: ` ${m[5]} `.includes(` ${mark} `) });
  }
  return found;
}
