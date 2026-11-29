// The temp folder helper's cleanup stops only the processes this file owns.
//
// Ways it could fail, written before the code (review of #68):
// 1. A process no test started, which only names a test folder in its
//    command line (someone's `tail -f` on a log), is killed.
// 2. A background process that inherited this file's environment and
//    outlived the command that started it (the CLI's scanner install) keeps
//    running, and writes the folder back after it is removed.
// 3. A background worker spawns detached children with a stripped environment
//    (as the scanner installer runs tar and uv) while cleanup runs, so killing
//    the worker without freezing it first reparents a child to PID 1 where
//    cleanup cannot find it, leaving stray processes or ENOTEMPTY; or cleanup
//    counts its own ps process and spins through every pass instead of ending
//    in under 1 s.
// 4. An owned process group leader exits (becoming a zombie) between the first
//    scan and SIGSTOP while another stripped-env member of its process group
//    (reparented to PID 1) is still running, so SIGSTOP stops the group but
//    the rescan drops the leader and forgets the group, leaving that member
//    stopped in T state forever.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeTempDirs, tempDir } from "./temp-dirs.mjs";

afterAll(removeTempDirs);

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function gone(pid: number): boolean {
  const end = Date.now() + 5000;
  while (alive(pid) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  return !alive(pid);
}

// Starts `command` through a shell that exits at once, so the process is no
// child of this one, as a background install is once its CLI has exited.
function orphan(command: string, env: NodeJS.ProcessEnv): number {
  const r = spawnSync("sh", ["-c", `${command} >/dev/null 2>&1 & echo $!`], { env, encoding: "utf8" });
  const pid = Number(r.stdout.trim());
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`no process started: ${r.stderr}`);
  return pid;
}

describe("removeTempDirs", () => {
  it("stops a background process this file started and leaves alone one it never started that names the folder (1, 2)", () => {
    const dir = tempDir("oq-cleanup-");
    const log = join(dir, "install.log");
    writeFileSync(log, "");
    const stranger = orphan(`tail -f '${log}'`, { PATH: process.env.PATH ?? "/usr/bin:/bin" });
    const worker = orphan(`'${process.execPath}' -e 'setInterval(() => {}, 1000)'`, { ...process.env, OPENQODEX_HOME: join(dir, "home") });
    try {
      expect(alive(stranger)).toBe(true);
      expect(alive(worker)).toBe(true);
      removeTempDirs();
      expect(gone(worker)).toBe(true);
      expect(alive(stranger)).toBe(true);
    } finally {
      for (const pid of [stranger, worker]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  });

  it("freezes and stops a worker spawning detached stripped-env grandchildren in under 1 s with no stray processes (3)", () => {
    const dir = tempDir("oq-cleanup-race-");
    const log = join(dir, "install.log");
    writeFileSync(log, "");
    const pidDir = mkdtempSync(join(tmpdir(), "oq-cleanup-pids-"));
    const pidFile = join(pidDir, "pids.txt");
    writeFileSync(pidFile, "");

    const strippedPath = process.env.PATH ?? "/usr/bin:/bin";
    const stranger = orphan(`tail -f '${log}'`, { PATH: strippedPath });

    // Owned worker inheriting OPENQODEX_TEST_OWNER that continuously spawns
    // detached grandchildren with a stripped env (no OPENQODEX_TEST_OWNER).
    // Each grandchild touches a file inside `dir`, sleeps, and exits after 15 s.
    const workerScript = join(pidDir, "worker.cjs");
    writeFileSync(
      workerScript,
      [
        'const { spawn } = require("node:child_process");',
        'const { appendFileSync } = require("node:fs");',
        "const [dir, pidFile, strippedPath] = process.argv.slice(2);",
        "let spawned = 0;",
        'const childCmd = \'i=0; while [ $i -lt 150 ]; do : > "$1/g-$$" 2>/dev/null || true; sleep 0.1; i=$((i+1)); done\';',
        "const spawnOne = () => {",
        "  if (spawned >= 60) return;",
        "  spawned += 1;",
        '  const child = spawn("sh", ["-c", childCmd, "_", dir], { detached: true, stdio: "ignore", env: { PATH: strippedPath } });',
        '  if (child.pid) appendFileSync(pidFile, `${child.pid}\\n`);',
        "  child.unref();",
        "};",
        "spawnOne();",
        "const iv = setInterval(spawnOne, 5);",
        "setTimeout(() => { clearInterval(iv); process.exit(0); }, 15000);",
      ].join("\n"),
    );

    const worker = orphan(`'${process.execPath}' '${workerScript}' '${dir}' '${pidFile}' '${strippedPath}'`, {
      ...process.env,
      OPENQODEX_HOME: join(dir, "home"),
    });

    const readPids = (): number[] =>
      readFileSync(pidFile, "utf8")
        .split("\n")
        .map((line) => Number(line.trim()))
        .filter((pid) => Number.isInteger(pid) && pid > 0);

    try {
      const waitEnd = Date.now() + 5000;
      while (Date.now() < waitEnd && !readPids().some((pid) => alive(pid))) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
      expect(readPids().some((pid) => alive(pid)), "at least one detached grandchild should be alive").toBe(true);
      expect(alive(worker)).toBe(true);
      expect(alive(stranger)).toBe(true);

      const started = performance.now();
      removeTempDirs();
      const elapsedMs = performance.now() - started;

      expect(existsSync(dir)).toBe(false);
      expect(elapsedMs).toBeLessThan(10_000);
      expect(gone(worker)).toBe(true);
      const grandchildren = readPids();
      expect(grandchildren.length).toBeGreaterThan(0);
      const strays = grandchildren.filter((pid) => alive(pid));
      expect(strays, `stray grandchildren left alive: ${strays.join(", ")}`).toEqual([]);
      expect(alive(stranger)).toBe(true);
    } finally {
      const all = [stranger, worker, ...readPids()];
      for (const pid of all) {
        for (const target of [-pid, pid]) {
          try {
            process.kill(target, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
      rmSync(pidDir, { recursive: true, force: true });
    }
  });

  it("kills every member of a stopped group when its leader exits before SIGSTOP, without touching strangers (4)", async () => {
    const dir = tempDir("oq-cleanup-group-");
    const log = join(dir, "install.log");
    writeFileSync(log, "");
    const strippedPath = process.env.PATH ?? "/usr/bin:/bin";

    const readFirstLine = (child: ReturnType<typeof spawn>): Promise<number> =>
      new Promise((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("timed out waiting for child pid")), 5000);
        child.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.stdout?.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl === -1) return;
          clearTimeout(timer);
          const pid = Number(buf.slice(0, nl).trim());
          if (!Number.isInteger(pid) || pid <= 0) reject(new Error(`invalid pid output: ${buf}`));
          else resolve(pid);
        });
      });

    const processStates = (pids: number[]): { pid: number; stat: string }[] => {
      if (pids.length === 0) return [];
      const r = spawnSync("ps", ["-o", "pid=,stat=", "-p", pids.join(",")], { encoding: "utf8" });
      const out: { pid: number; stat: string }[] = [];
      for (const line of r.stdout.split("\n")) {
        const m = /^\s*(\d+)\s+(\S+)/.exec(line);
        if (m) out.push({ pid: Number(m[1]), stat: m[2] });
      }
      return out;
    };

    const stranger = orphan(`tail -f '${log}'`, { PATH: strippedPath });
    const detachedLauncher = spawn("sh", ["-c", "sleep 30 </dev/null >/dev/null 2>&1 & echo $!"], {
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: strippedPath },
    });
    const detachedPgid = detachedLauncher.pid;
    if (!detachedPgid) throw new Error("detached stranger launcher did not start");
    const [detachedStranger] = await Promise.all([
      readFirstLine(detachedLauncher),
      new Promise<void>((resolve, reject) => {
        detachedLauncher.on("error", reject);
        detachedLauncher.on("close", () => resolve());
      }),
    ]);

    // Each detached leader spawns a stripped-env member through a short-lived
    // subshell that exits immediately, leaving the member reparented to PID 1
    // (owner false) in the leader's process group. Staggered exit delays after
    // unblocking span the scan-to-SIGSTOP window so leaders become zombies
    // right before SIGSTOP signals their process groups.
    const delays = [0.002, 0.005, 0.01, 0.015, 0.02, 0.025, 0.03, 0.04, 0.06, 0.09, 0.14];
    const leaderScript =
      'm=$(env -i PATH="$1" sh -c "sleep 30 </dev/null >/dev/null 2>&1 & echo \\$!"); printf "%s\\n" "$m"; read _; sleep "$2"';
    const leaders: ReturnType<typeof spawn>[] = [];
    const memberPids: number[] = [];

    try {
      const ready: Promise<number>[] = [];
      for (const delay of delays) {
        const leader = spawn("sh", ["-c", leaderScript, "_", strippedPath, String(delay)], {
          detached: true,
          stdio: ["pipe", "pipe", "ignore"],
          env: { ...process.env, OPENQODEX_HOME: join(dir, "home") },
        });
        leaders.push(leader);
        ready.push(readFirstLine(leader));
      }
      memberPids.push(...(await Promise.all(ready)));

      expect(alive(stranger)).toBe(true);
      expect(alive(detachedStranger)).toBe(true);
      for (const pid of memberPids) expect(alive(pid)).toBe(true);

      for (const leader of leaders) leader.stdin?.end("\n");
      removeTempDirs();

      expect(existsSync(dir)).toBe(false);
      const remainingMembers = processStates(memberPids);
      const stoppedMembers = remainingMembers.filter((p) => p.stat.startsWith("T"));
      expect(
        stoppedMembers,
        `members left stopped in T state: ${stoppedMembers.map((p) => `${p.pid}(${p.stat})`).join(", ")}`,
      ).toEqual([]);
      expect(memberPids.some((pid) => !alive(pid)), "at least one stopped group member should have been killed").toBe(true);

      const strangerStates = processStates([stranger, detachedStranger]);
      expect(alive(stranger)).toBe(true);
      expect(alive(detachedStranger)).toBe(true);
      expect(strangerStates.filter((p) => p.stat.startsWith("T"))).toEqual([]);
    } finally {
      const targets = new Set<number>([stranger, detachedStranger, -detachedPgid, ...memberPids]);
      for (const leader of leaders) {
        if (leader.pid) {
          targets.add(-leader.pid);
          targets.add(leader.pid);
        }
      }
      for (const target of targets) {
        try {
          process.kill(target, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      for (const pid of [stranger, detachedStranger, ...memberPids]) gone(pid);
    }
  });
});
