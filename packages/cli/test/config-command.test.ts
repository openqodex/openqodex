// Failure cases guarded:
// 1. `openqodex config` fails instead of printing both project and machine config paths and sources.
// 2. With OPENQODEX_TELEMETRY=0, `openqodex config` or `openqodex doctor` omits "environment" as the source.
// 3. `openqodex doctor` omits `providers` or `openqodex_telemetry` under "Your settings".
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";
import { cli, sandbox } from "./init-helpers.js";

afterAll(removeTempDirs);

describe("openqodex config and doctor Your settings", () => {
  it("prints both config paths with each value and its source, and names environment for OPENQODEX_TELEMETRY=0", () => {
    const s = sandbox({
      ".openqodex/config.yaml": "version: 1\nreview:\n  severity_threshold: major\n",
    });
    mkdirSync(s.oqHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(s.oqHome, "config.yaml"), "update: off\nproviders:\n  openrouter:\n", { mode: 0o600 });

    const r = cli(s, ["config"], { env: { OPENQODEX_TELEMETRY: "0" } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`Project config  ${join(s.repo, ".openqodex/config.yaml")}`);
    expect(r.stdout).toContain(`Machine config  ${join(s.oqHome, "config.yaml")}`);
    expect(r.stdout).toMatch(/review\.severity_threshold +major \(project config\)/);
    expect(r.stdout).toMatch(/review\.stages +true \(default\)/);
    expect(r.stdout).toMatch(/update +off \(/);
    expect(r.stdout).toMatch(/providers +openrouter \(/);
    expect(r.stdout).toMatch(/openqodex_telemetry +0 \(environment/);
  });

  it("doctor lists providers and openqodex_telemetry under Your settings", () => {
    const s = sandbox({
      ".openqodex/config.yaml": "version: 1\n",
    });
    mkdirSync(s.oqHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(s.oqHome, "config.yaml"), "providers:\n  openrouter:\n", { mode: 0o600 });

    const r = cli(s, ["doctor"], { env: { OPENQODEX_TELEMETRY: "0" } });
    expect(r.status, r.stderr).toBe(0);
    const yourSettings = r.stdout.slice(r.stdout.indexOf("Your settings"), r.stdout.indexOf("\nUpdates"));
    expect(yourSettings).toMatch(/providers +openrouter \(/);
    expect(yourSettings).toMatch(/openqodex_telemetry +0 \(environment/);
  });

  it("prints machine config even outside a git repository", () => {
    const s = sandbox();
    const r = cli(s, ["config"], { cwd: s.home, env: { OPENQODEX_TELEMETRY: "0" } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("Project config  not in a git repository");
    expect(r.stdout).toContain(`Machine config  ${join(s.oqHome, "config.yaml")}`);
    expect(r.stdout).toMatch(/openqodex_telemetry +0 \(environment/);
  });
});
