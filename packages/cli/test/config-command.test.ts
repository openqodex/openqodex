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
    expect(r.stdout).toMatch(/review\.deep +false \(default\)/);
    expect(r.stdout).toMatch(/review\.pr_comment +on \(default\)/);
    expect(r.stdout).toMatch(/update +off \(machine config\)/);
    expect(r.stdout).toMatch(/pr_comment +on \(default\)/);
    expect(r.stdout).toMatch(/providers +openrouter \(machine config\)/);
    expect(r.stdout).toMatch(/openqodex_telemetry +0 \(environment: OPENQODEX_TELEMETRY\)/);
    expect(r.stdout).not.toContain("(config.yaml)");
    expect(r.stdout).not.toMatch(/\([^)]*\([^)]*\)\)/);
  });

  it("shows review.pr_comment and machine pr_comment with effective values and sources in config and doctor", () => {
    const s = sandbox({
      ".openqodex/config.yaml": "version: 1\nreview:\n  pr_comment: off\n",
    });
    mkdirSync(s.oqHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(s.oqHome, "config.yaml"), "pr_comment: off\n", { mode: 0o600 });

    const cfg = cli(s, ["config"], { env: { OPENQODEX_TELEMETRY: "0", OPENQODEX_AUTO_UPDATE: "" } });
    expect(cfg.status, cfg.stderr).toBe(0);
    expect(cfg.stdout).toMatch(/review\.pr_comment +off \(project config\)/);
    expect(cfg.stdout).toMatch(/pr_comment +off \(machine config\)/);

    const doc = cli(s, ["doctor"], { env: { OPENQODEX_TELEMETRY: "0" } });
    expect(doc.status, doc.stderr).toBe(0);
    const yourSettings = doc.stdout.slice(doc.stdout.indexOf("Your settings"), doc.stdout.indexOf("\nUpdates"));
    expect(yourSettings).toMatch(/pr_comment +off \(machine config\)/);

    const offlineDoc = cli(s, ["doctor"], { env: { OPENQODEX_TELEMETRY: "0", OPENQODEX_OFFLINE: "1" } });
    expect(offlineDoc.status, offlineDoc.stderr).toBe(0);
    const offlineSettings = offlineDoc.stdout.slice(offlineDoc.stdout.indexOf("Your settings"), offlineDoc.stdout.indexOf("\nUpdates"));
    expect(offlineSettings).toMatch(/pr_comment +off \(environment: OPENQODEX_OFFLINE=1\)/);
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

  it("doctor reports openqodex_telemetry 0 when a test-runner marker or machine config disables it, even with OPENQODEX_TELEMETRY=1", () => {
    const s = sandbox({ ".openqodex/config.yaml": "version: 1\n" });
    const r = cli(s, ["doctor"], { env: { VITEST: "true", JEST_WORKER_ID: undefined, OPENQODEX_TEST_OWNER: undefined, OPENQODEX_TELEMETRY: "1" } });
    expect(r.status, r.stderr).toBe(0);
    const yourSettings = r.stdout.slice(r.stdout.indexOf("Your settings"), r.stdout.indexOf("\nUpdates"));
    expect(yourSettings).toMatch(/openqodex_telemetry +0 \(environment: VITEST\)/);

    mkdirSync(s.oqHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(s.oqHome, "config.yaml"), "openqodex_telemetry: 0\n", { mode: 0o600 });
    const cfgOff = cli(s, ["doctor"], { env: { VITEST: undefined, JEST_WORKER_ID: undefined, OPENQODEX_TEST_OWNER: undefined, OPENQODEX_TELEMETRY: "1" } });
    expect(cfgOff.status, cfgOff.stderr).toBe(0);
    const cfgSettings = cfgOff.stdout.slice(cfgOff.stdout.indexOf("Your settings"), cfgOff.stdout.indexOf("\nUpdates"));
    expect(cfgSettings).toMatch(/openqodex_telemetry +0 \(machine config\)/);
  });
});
