// Failure cases guarded:
// 1. `openqodex config` fails instead of printing both project and machine config paths and sources.
// 2. Machine settings show source "(config.yaml)" instead of "(machine config)", or project settings omit "(project config)".
// 3. `openqodex config` or `openqodex doctor` nests brackets in a setting source like "0 (environment (OPENQODEX_TELEMETRY))".
// 4. `openqodex doctor` omits `providers` or `openqodex_telemetry` under "Your settings".
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";
import { cli, sandbox } from "./init-helpers.js";

afterAll(removeTempDirs);

describe("openqodex config and doctor Your settings", () => {
  it("prints both config paths with machine config and project config sources and no nested brackets", () => {
    const s = sandbox({
      ".openqodex/config.yaml": "version: 1\nreview:\n  severity_threshold: major\n",
    });
    mkdirSync(s.oqHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(s.oqHome, "config.yaml"), "update: off\nreviewer_web: off\nproviders:\n  openrouter:\n", { mode: 0o600 });

    const r = cli(s, ["config"], { env: { OPENQODEX_TELEMETRY: "0", OPENQODEX_AUTO_UPDATE: "" } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`Project config  ${join(s.repo, ".openqodex/config.yaml")}`);
    expect(r.stdout).toContain(`Machine config  ${join(s.oqHome, "config.yaml")}`);
    expect(r.stdout).toMatch(/review\.severity_threshold +major \(project config\)/);
    expect(r.stdout).toMatch(/review\.reviewer_web +off \(machine config: retired reviewer_web\)/);
    expect(r.stdout).toMatch(/review\.stages +true \(default\)/);
    expect(r.stdout).toMatch(/update +off \(machine config\)/);
    expect(r.stdout).toMatch(/providers +openrouter \(machine config\)/);
    expect(r.stdout).toMatch(/openqodex_telemetry +0 \(environment: OPENQODEX_TELEMETRY\)/);
    expect(r.stdout).not.toContain("(config.yaml)");
    expect(r.stdout).not.toMatch(/\([^)]*\([^)]*\)\)/);
  });

  it("doctor lists providers and openqodex_telemetry under Your settings with machine config source and one pair of brackets", () => {
    const s = sandbox({
      ".openqodex/config.yaml": "version: 1\n",
    });
    mkdirSync(s.oqHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(s.oqHome, "config.yaml"), "providers:\n  openrouter:\n", { mode: 0o600 });

    const r = cli(s, ["doctor"], { env: { OPENQODEX_TELEMETRY: "0" } });
    expect(r.status, r.stderr).toBe(0);
    const yourSettings = r.stdout.slice(r.stdout.indexOf("Your settings"), r.stdout.indexOf("\nUpdates"));
    expect(yourSettings).toMatch(/providers +openrouter \(machine config\)/);
    expect(yourSettings).toMatch(/openqodex_telemetry +0 \(environment: OPENQODEX_TELEMETRY\)/);
    expect(yourSettings).not.toContain("(config.yaml)");
    expect(yourSettings).not.toMatch(/\([^)]*\([^)]*\)\)/);
  });

  it("prints machine config even outside a git repository", () => {
    const s = sandbox();
    const r = cli(s, ["config"], { cwd: s.home, env: { OPENQODEX_TELEMETRY: "0", OPENQODEX_PROVIDERS: "0" } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("Project config  not in a git repository");
    expect(r.stdout).toContain(`Machine config  ${join(s.oqHome, "config.yaml")}`);
    expect(r.stdout).toMatch(/openqodex_telemetry +0 \(environment: OPENQODEX_TELEMETRY\)/);
    expect(r.stdout).toMatch(/providers +off \(environment: OPENQODEX_PROVIDERS=0\)/);
    expect(r.stdout).not.toMatch(/\([^)]*\([^)]*\)\)/);
  });
});
