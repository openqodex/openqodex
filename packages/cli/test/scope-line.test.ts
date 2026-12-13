// Failure cases guarded:
// 1. The scope line before a review omits new untracked files or tracked files
//    that match .gitignore, or omits the --tracked-only hint.
// 2. review --tracked-only still includes untracked files in the brief or drops
//    tracked ignored files.
// 3. --tracked-only leaks onto scan instead of staying a review-only flag.
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";
import { cli, git, sandbox } from "./init-helpers.js";

afterAll(removeTempDirs);

const DEMO_REPO = fileURLToPath(new URL("../../../examples/demo-repo", import.meta.url));

function demoSandbox() {
  const s = sandbox();
  cpSync(DEMO_REPO, s.repo, { recursive: true });
  writeFileSync(join(s.repo, ".gitignore"), "local.env\n");
  writeFileSync(join(s.repo, "local.env"), "APP_MODE=dev\n");
  git(s.repo, "add", "-A");
  git(s.repo, "add", "-f", "local.env");
  git(s.repo, "commit", "-q", "-m", "seed demo repo with tracked ignored file");
  // Edit the tracked ignored file and add one new untracked file.
  writeFileSync(join(s.repo, "local.env"), "APP_MODE=staging\n");
  writeFileSync(join(s.repo, "scratch.ts"), "export const scratchNote = 1;\n");
  return s;
}

describe("review scope line and --tracked-only", () => {
  it("names new untracked files and tracked ignored files before review, and --tracked-only omits new files from the brief", () => {
    const s = demoSandbox();
    const withNew = cli(s, ["review", "--agent", "--offline", "--no-install", "--no-graph", "--only", "sqllint"]);
    expect(withNew.status, withNew.stderr).toBe(0);
    expect(withNew.stderr).toContain("1 new file: scratch.ts.");
    expect(withNew.stderr).toContain("1 file git tracks though .gitignore matches it: local.env.");
    expect(withNew.stderr).toContain("Leave new files out: --tracked-only.");
    const latestWith = JSON.parse(readFileSync(join(s.repo, ".openqodex/latest.json"), "utf8")) as { dir: string };
    const briefWith = readFileSync(join(s.repo, latestWith.dir, "brief.md"), "utf8");
    expect(briefWith).toContain("scratch.ts");
    expect(briefWith).toContain("local.env");

    const trackedOnly = cli(s, ["review", "--agent", "--tracked-only", "--offline", "--no-install", "--no-graph", "--only", "sqllint"]);
    expect(trackedOnly.status, trackedOnly.stderr).toBe(0);
    expect(trackedOnly.stderr).not.toContain("scratch.ts");
    expect(trackedOnly.stderr).not.toContain("--tracked-only");
    expect(trackedOnly.stderr).toContain("1 file git tracks though .gitignore matches it: local.env.");
    const latestTracked = JSON.parse(readFileSync(join(s.repo, ".openqodex/latest.json"), "utf8")) as { dir: string };
    const briefTracked = readFileSync(join(s.repo, latestTracked.dir, "brief.md"), "utf8");
    expect(briefTracked).not.toContain("scratch.ts");
    expect(briefTracked).toContain("local.env");
  });

  it("refuses --tracked-only on scan", () => {
    const s = demoSandbox();
    const r = cli(s, ["scan", "--tracked-only", "--no-install"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown flag: --tracked-only");
  });
});
