// Real brakeman binary check for issue #45: config/brakeman.ignore in a
// root or nested Rails app suppresses brakeman's SQL warning while
// runScanners raises brakeman:settings-file. Run by the end-to-end config.
//
// Failure list, written before the tests:
//   1. Adding config/brakeman.ignore at the repository root suppresses
//      brakeman's SQL warning without raising brakeman:settings-file.
//   2. Adding backend/config/brakeman.ignore in a nested Rails app suppresses
//      brakeman's SQL warning without raising brakeman:settings-file.
import { makeLineSet } from "../../../tests/line-set.mjs";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseConfig } from "@openqodex/core";
import { execTool, runScanners } from "@openqodex/scanners";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";
import { installedOnly } from "./subprocess-support.js";

const RAILS_FILES: Record<string, string> = {
  Gemfile: "source 'https://rubygems.org'\ngem 'rails'\n",
  "config/application.rb": "require 'rails/all'\nmodule Tiny\n  class Application < Rails::Application\n  end\nend\n",
  "app/controllers/users_controller.rb": "class UsersController < ApplicationController\n  def index\n    User.where(\"name = '#{params[:name]}'\")\n  end\nend\n",
};

let ran = 0;
let skipped = 0;
afterAll(() => {
  process.stdout.write(`brakeman-ignore: ${ran} ran, ${skipped} skipped\n`);
  if (process.env.CI) expect(skipped, "brakeman-ignore subprocess check was skipped under CI").toBe(0);
});
afterAll(removeTempDirs);

function writeFiles(repoDir: string, prefix: string, files: Record<string, string>): string[] {
  const paths: string[] = [];
  for (const [rel, body] of Object.entries(files)) {
    const full = prefix ? `${prefix}/${rel}` : rel;
    const disk = join(repoDir, full);
    mkdirSync(dirname(disk), { recursive: true });
    writeFileSync(disk, body);
    paths.push(full);
  }
  return paths;
}

function fullCoverage(repoDir: string, paths: string[]) {
  return new Map(
    paths.map((p) => [p, makeLineSet(readFileSync(join(repoDir, p), "utf8").split("\n").map((_, i) => i + 1))]),
  );
}

describe("brakeman config/brakeman.ignore suppresses SQL while raising brakeman:settings-file", () => {
  for (const [label, prefix] of [
    ["root Rails app (1)", ""],
    ["nested backend/ Rails app (2)", "backend"],
  ] as const) {
    it(`suppresses brakeman SQL and raises brakeman:settings-file in a ${label}`, async () => {
      const repoDir = tempDir("oq-brakeman-ignore-");
      const basePaths = writeFiles(repoDir, prefix, RAILS_FILES);
      const controller = prefix ? `${prefix}/app/controllers/users_controller.rb` : "app/controllers/users_controller.rb";
      const ignorePath = prefix ? `${prefix}/config/brakeman.ignore` : "config/brakeman.ignore";

      const control = await runScanners({
        repoDir,
        changedPaths: basePaths,
        coverage: fullCoverage(repoDir, basePaths),
        config: parseConfig("").config,
        resolveTool: installedOnly(),
        only: ["brakeman"],
      });
      const status = control.scan.scanners[0]!;
      if (status.status === "not_installed") {
        expect(status.reason).toMatch(/^needs Ruby/);
        skipped++;
        process.stdout.write(`brakeman: ${status.reason}\n`);
        return;
      }
      ran++;
      expect(status.status, status.reason ?? "").toBe("ran");
      expect(control.scan.candidates).toContainEqual(
        expect.objectContaining({ source: "brakeman", ruleId: "SQL", filePath: controller }),
      );

      // Ask the real brakeman binary for the exact warning fingerprint, then ignore it.
      const resolved = await installedOnly()("brakeman");
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) return;
      const appDir = prefix ? join(repoDir, prefix) : repoDir;
      const raw = await execTool(resolved.tool.path, ["-q", "-f", "json", "--no-progress"], {
        cwd: appDir,
        timeoutMs: 120_000,
        maxBytes: 16 * 1024 * 1024,
        env: resolved.tool.env,
      });
      const parsed = JSON.parse(raw.stdout) as { warnings?: { check_name?: string; fingerprint?: string }[] };
      const sqlWarnings = (parsed.warnings ?? []).filter((w) => w.check_name === "SQL");
      expect(sqlWarnings.length).toBeGreaterThan(0);

      writeFiles(repoDir, prefix, {
        "config/brakeman.ignore": JSON.stringify({ ignored_warnings: sqlWarnings }, null, 2) + "\n",
      });
      const withIgnorePaths = [...basePaths, ignorePath];
      const suppressed = await runScanners({
        repoDir,
        changedPaths: withIgnorePaths,
        coverage: fullCoverage(repoDir, withIgnorePaths),
        config: parseConfig("").config,
        resolveTool: installedOnly(),
        only: ["brakeman"],
      });
      expect(suppressed.scan.scanners[0]?.status).toBe("ran");
      expect(suppressed.scan.candidates.filter((c) => c.source === "brakeman" && c.ruleId === "SQL")).toEqual([]);
      expect(suppressed.scan.candidates).toContainEqual(
        expect.objectContaining({ source: "brakeman", ruleId: "settings-file", filePath: ignorePath, lineStart: 1 }),
      );
    }, 300_000);
  }
});
