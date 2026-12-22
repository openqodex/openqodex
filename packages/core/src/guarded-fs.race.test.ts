// Failure cases for Guard.write concurrent non-exclusive replacement (#641):
// 1. Multiple processes writing the same non-exclusive file (e.g. .openqodex/.gitignore
//    or latest.json) concurrently must not fail with "is not where openqodex wrote it".
// 2. Exclusive writes still refuse a concurrent winner without false success.
// 3. Writing through a symlinked final path inside the repository is still refused.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { Guard } from "./guarded-fs.js";

const dirs: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("Guard.write concurrent replacement (#641)", () => {
  it("allows concurrent non-exclusive writers to the same file without false tamper errors", async () => {
    const root = tempDir("oq-guard-race-");
    const target = join(root, "shared.txt");
    const coreEntry = pathToFileURL(join(process.cwd(), "packages/core/dist/index.js")).href;
    const script = [
      `import { Guard } from ${JSON.stringify(coreEntry)};`,
      `const g = new Guard({ repoRoot: null, gitFolders: [], roots: [${JSON.stringify(root)}] });`,
      `for (let i = 0; i < 120; i++) g.write(${JSON.stringify(target)}, process.pid + ":" + i + "\\n");`,
    ].join("\n");
    const runWorker = () =>
      new Promise<{ code: number | null; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (d) => { stderr += String(d); });
        child.on("close", (code) => resolve({ code, stderr }));
      });
    const results = await Promise.all([runWorker(), runWorker(), runWorker()]);
    for (const r of results) {
      expect(r.code, r.stderr).toBe(0);
    }
    expect(readFileSync(target, "utf8")).toMatch(/^\d+:\d+\n$/);
  }, 30_000);

  it("still refuses symlinked files inside a repository and preserves exclusive semantics", () => {
    const repo = tempDir("oq-guard-repo-");
    const outside = tempDir("oq-guard-out-");
    writeFileSync(join(outside, "victim.txt"), "keep\n");
    mkdirSync(join(repo, ".openqodex"), { recursive: true });
    symlinkSync(join(outside, "victim.txt"), join(repo, ".openqodex", "link.txt"));
    const guard = new Guard({ repoRoot: repo, gitFolders: [], roots: [] });
    expect(() => guard.write(join(repo, ".openqodex", "link.txt"), "bad\n")).toThrow(/symbolic link/);
    expect(readFileSync(join(outside, "victim.txt"), "utf8")).toBe("keep\n");

    const excl = join(repo, ".openqodex", "once.txt");
    expect(guard.write(excl, "first\n", { exclusive: true })).toBe(true);
    expect(guard.write(excl, "second\n", { exclusive: true })).toBe(false);
    expect(readFileSync(excl, "utf8")).toBe("first\n");
  });
});
