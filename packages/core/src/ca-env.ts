// Trusted certificate authority environment variables for child processes.
// Keeps only SSL_CERT_FILE, NODE_EXTRA_CA_CERTS and REQUESTS_CA_BUNDLE when
// each names an existing regular file (links followed) outside every git work
// tree, both as written and at its real path. Anything that cannot be checked
// is dropped; never throws.
import { lstatSync, realpathSync, statSync } from "node:fs";
import type { Stats } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

const CA_ENV_VARS = ["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE"] as const;

export function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

// What is at `path`: undefined when nothing is, null when a part of the
// path above it is a file.
export function entryAt(path: string): Stats | undefined | null {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw e;
  }
}

// Whether a folder from `path` up to the disk root holds a `.git` entry:
// the repository under review, a sibling clone, a worktree, a submodule and
// a review snapshot all do.
export function inGitWorkTree(path: string): boolean {
  for (const start of new Set([resolve(path), realOr(path)])) {
    for (let at = start; ; at = dirname(at)) {
      if (entryAt(join(at, ".git"))) return true;
      if (dirname(at) === at) break;
    }
  }
  return false;
}

export function caEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of CA_ENV_VARS) {
    try {
      const value = env[key];
      if (typeof value !== "string" || value === "" || !isAbsolute(value)) continue;
      const st = statSync(value);
      if (!st.isFile()) continue;
      const writtenDir = dirname(resolve(value));
      const realDir = dirname(realpathSync(value));
      if (inGitWorkTree(writtenDir) || inGitWorkTree(realDir)) continue;
      out[key] = value;
    } catch {
      // Unreadable or broken path: drop it.
    }
  }
  return out;
}
