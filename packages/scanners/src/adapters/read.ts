// Reading a file of the change inside the OpenQodex process. The working tree
// can hold anything a branch brought in: a symlink to /dev/zero or to a FIFO
// would hang or exhaust memory, and a symlink out of the repo would pull a
// file from elsewhere on the machine into a finding. So only a regular file
// that is inside the repo and under a size cap is read.

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

// The path of a regular file inside `repoDir`, or a reason it is refused.
export async function repoFileOrReason(
  repoDir: string,
  rel: string,
  maxBytes: number,
): Promise<{ path: string; size: number } | { reason: string }> {
  const normalized = path.normalize(rel);
  if (path.isAbsolute(normalized) || normalized === ".." || normalized.startsWith(`..${path.sep}`)) {
    return { reason: "outside the repo" };
  }
  const abs = path.join(repoDir, normalized);
  const stat = await fs.lstat(abs);
  if (!stat.isFile()) return { reason: "not a regular file" };
  // A directory on the way can still be a symlink out of the repo.
  const [realRepo, realFile] = await Promise.all([fs.realpath(repoDir), fs.realpath(abs)]);
  if (!realFile.startsWith(realRepo + path.sep)) return { reason: "outside the repo" };
  if (stat.size > maxBytes) return { reason: `larger than ${Math.round(maxBytes / (1024 * 1024))} MB` };
  return { path: abs, size: stat.size };
}

// Reads a regular file inside the repo as UTF-8. Throws with a plain reason
// for anything else.
export async function readRepoFile(repoDir: string, rel: string, maxBytes: number): Promise<string> {
  const checked = await repoFileOrReason(repoDir, rel, maxBytes);
  if ("reason" in checked) throw new Error(checked.reason);
  // O_NOFOLLOW and O_NONBLOCK: if the path was swapped for a symlink or a
  // FIFO after the check, the open fails or returns at once instead of hanging.
  const handle = await fs.open(checked.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error("not a regular file");
    const buffer = Buffer.alloc(Math.min(stat.size, maxBytes));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

// True when every folder from the repo root down to `rel`'s own is a real
// folder, never a link, even one that stays inside the repo.
export function noLinkOnTheWay(repoDir: string, rel: string): boolean {
  const parts = path.normalize(rel).split(path.sep).slice(0, -1);
  let at = repoDir;
  for (const part of parts) {
    at = path.join(at, part);
    try {
      const stat = lstatSync(at);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// A file of the change a built-in scanner may be handed: a regular file
// named by a relative path with no `..`, with no link anywhere on the way to
// it (not the file itself, not a folder above it, even one that stays inside
// the repo), whose real path is inside the repo. A scanner handed a link
// opens whatever it points at, anywhere on the machine, and puts it in a
// finding or an error. A FIFO or a device is not one either. `reason` is
// null for a path that is not there (a deleted file): nothing to say about
// it. `realRepo` is the repo's real path, computed once by the caller.
export function scannerInput(realRepo: string, repoDir: string, rel: string): { ok: true } | { ok: false; reason: string | null } {
  const normalized = path.normalize(rel);
  if (path.isAbsolute(normalized) || normalized === ".." || normalized.startsWith(`..${path.sep}`)) return { ok: false, reason: "outside the repo" };
  const abs = path.join(repoDir, normalized);
  let stat;
  try {
    stat = lstatSync(abs);
  } catch {
    return { ok: false, reason: null };
  }
  const real = (() => {
    try {
      return realpathSync(abs);
    } catch {
      return null;
    }
  })();
  const inside = real !== null && real.startsWith(realRepo + path.sep);
  if (!noLinkOnTheWay(repoDir, normalized)) return { ok: false, reason: inside ? "reached through a link" : "outside the repo" };
  if (!stat.isFile()) return { ok: false, reason: "not a regular file" };
  if (!inside) return { ok: false, reason: "outside the repo" };
  return { ok: true };
}

// The paths of `paths` a built-in scanner may be handed (scannerInput), and
// each refused one that is there, with why.
export function scannerInputs(repoDir: string, paths: readonly string[]): { inputs: string[]; refused: Map<string, string> } {
  const refused = new Map<string, string>();
  let realRepo: string;
  try {
    realRepo = realpathSync(repoDir);
  } catch {
    return { inputs: [], refused };
  }
  const inputs: string[] = [];
  for (const p of paths) {
    const verdict = scannerInput(realRepo, repoDir, p);
    if (verdict.ok) inputs.push(p);
    else if (verdict.reason !== null) refused.set(p, verdict.reason);
  }
  return { inputs, refused };
}

// The same checks, synchronous, for at most the first `maxBytes` of a file,
// and stricter: no link anywhere on the way, not even one that stays inside
// the repo. `whole`: the file must fit in `maxBytes`, or nothing is read.
// Null for anything that is not a regular file inside the repo, or that
// cannot be read. `realRepo` is the repo's real path, computed once by the
// caller.
export function readRepoPrefixSync(realRepo: string, repoDir: string, rel: string, maxBytes: number, whole = false): Buffer | null {
  const normalized = path.normalize(rel);
  if (path.isAbsolute(normalized) || normalized === ".." || normalized.startsWith(`..${path.sep}`)) return null;
  if (!noLinkOnTheWay(repoDir, normalized)) return null;
  const abs = path.join(repoDir, normalized);
  let fd: number | null = null;
  try {
    if (!lstatSync(abs).isFile()) return null;
    if (!realpathSync(abs).startsWith(realRepo + path.sep)) return null;
    fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || (whole && stat.size > maxBytes)) return null;
    const buffer = Buffer.alloc(Math.min(stat.size, maxBytes));
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read);
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

async function noLinkOnTheWayAsync(repoDir: string, rel: string): Promise<boolean> {
  const parts = path.normalize(rel).split(path.sep).slice(0, -1);
  let at = repoDir;
  for (const part of parts) {
    at = path.join(at, part);
    try {
      const stat = await fs.lstat(at);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// Asynchronously streams up to `maxBytes` of a regular file inside `repoDir`
// (with no link anywhere on the way) in fixed-size raw byte chunks. Returning
// `false` from `onChunk` stops reading immediately. Returns `null` if the file
// cannot be opened safely, exceeds `maxBytes`, shrinks before `stat.size`
// bytes are read, or `deadlineAt` is reached.
export async function scanRepoFileChunks(
  realRepo: string,
  repoDir: string,
  rel: string,
  maxBytes: number,
  chunkSize: number,
  onChunk: (chunk: Buffer) => boolean | void,
  deadlineAt?: number,
): Promise<{ read: number; size: number; stopped: boolean } | null> {
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) return null;
  const normalized = path.normalize(rel);
  if (path.isAbsolute(normalized) || normalized === ".." || normalized.startsWith(`..${path.sep}`)) return null;
  if (!(await noLinkOnTheWayAsync(repoDir, normalized))) return null;
  const abs = path.join(repoDir, normalized);
  let handle: fs.FileHandle | null = null;
  try {
    if (!(await fs.lstat(abs)).isFile()) return null;
    if (!(await fs.realpath(abs)).startsWith(realRepo + path.sep)) return null;
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) return null;
    handle = await fs.open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buf = Buffer.allocUnsafe(Math.min(stat.size, chunkSize));
    let offset = 0;
    let stopped = false;
    while (offset < stat.size) {
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) return null;
      const want = Math.min(buf.length, stat.size - offset);
      const { bytesRead } = await handle.read(buf, 0, want, offset);
      if (bytesRead <= 0) return null;
      offset += bytesRead;
      if (onChunk(buf.subarray(0, bytesRead)) === false) {
        stopped = true;
        break;
      }
    }
    return { read: offset, size: stat.size, stopped };
  } catch {
    return null;
  } finally {
    if (handle !== null) await handle.close().catch(() => undefined);
  }
}
