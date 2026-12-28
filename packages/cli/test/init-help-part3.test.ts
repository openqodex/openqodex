// Part 3 init transparency, persistent telemetry opt-out, --no-repo clarity,
// and `openqodex review --help` drift guard.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { REVIEW_HELP_OPTIONS } from "../src/program.js";
import { enabled } from "../src/telemetry/config.js";
import { readUserConfig, userConfigPath } from "../src/user-config.js";
import { cli, sandbox } from "./init-helpers.js";
import { removeTempDirs } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

const CLI_SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

// Hidden/legacy/retired flags intentionally omitted from public `review --help`.
const HIDDEN_REVIEW_FLAGS = new Set([
  "--agent",
  "--finalize",
  "--run",
  "--reviewer-model",
  "--__handed-off",
]);

describe("Part 3: init transparency, persistent telemetry opt-out, --no-repo clarity, and review --help", () => {
  it("discloses the first AI review and --no-repo behavior in init --dry-run and non-TTY help", () => {
    const s = sandbox({ "app.ts": "export const x = 1;\n" });
    writeFileSync(join(s.repo, "app.ts"), "export const x = 2;\n");

    const dry = cli(s, ["init", "--dry-run", "--agent", "claude-code"], { review: true });
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain("First review:");
    expect(dry.stdout).toContain("--no-review");
    expect(dry.stdout).toContain("1 changed file against HEAD");
    expect(dry.stdout).toContain("CLAUDE.md/AGENTS.md (keeps .openqodex/ files): --no-repo.");

    // Non-TTY without --yes prints the plan (with first review disclosure) and lists --no-review in stderr help.
    const noTty = cli(s, ["init", "--agent", "claude-code"], { review: true });
    expect(noTty.status).toBe(2);
    expect(noTty.stdout).toContain("First review:");
    expect(noTty.stdout).toContain("--no-review");
    expect(noTty.stderr).toContain("--no-review");
    expect(noTty.stderr).toContain("--no-repo (no team review section in CLAUDE.md/AGENTS.md; keeps .openqodex/ files)");
  });

  it("persists openqodex_telemetry: 0 into machine config during init when OPENQODEX_TELEMETRY=0 or DO_NOT_TRACK=1 is set", () => {
    for (const [label, envVar] of [
      ["OPENQODEX_TELEMETRY=0", { OPENQODEX_TELEMETRY: "0", DO_NOT_TRACK: "" }],
      ["DO_NOT_TRACK=1", { OPENQODEX_TELEMETRY: undefined, DO_NOT_TRACK: "1" }],
    ] as const) {
      const s = sandbox();
      const dry = cli(s, ["init", "--dry-run", "--agent", "claude-code", "--hook", "none", "--no-repo"], { env: { ...envVar } });
      expect(dry.status, `${label} dry-run: ${dry.stderr}`).toBe(0);
      expect(dry.stdout, label).toContain("openqodex_telemetry: 0");
      expect(existsSync(userConfigPath(s.oqHome)), `${label} dry-run wrote config`).toBe(false);

      const applied = cli(s, ["init", "--yes", "--agent", "claude-code", "--hook", "none", "--no-repo"], { env: { ...envVar } });
      expect(applied.status, `${label} apply: ${applied.stderr}`).toBe(0);
      const user = readUserConfig(s.oqHome);
      expect(user.error, label).toBeNull();
      expect(user.values.openqodex_telemetry, label).toBe(0);

      // In a new shell without OPENQODEX_TELEMETRY or DO_NOT_TRACK, telemetry stays off via user config.
      const check = enabled({
        env: {},
        home: s.oqHome,
        context: { cwd: s.repo, offline: false },
        entry: "/usr/local/lib/node_modules/openqodex/dist/bin.js",
      });
      expect(check.on, label).toBe(false);
      expect(check.why, label).toContain("openqodex_telemetry in the user config");

      // Re-running init stays idempotent (no duplicate config write).
      const again = cli(s, ["init", "--yes", "--agent", "claude-code", "--hook", "none", "--no-repo"], { env: { ...envVar } });
      expect(again.status, `${label} second run: ${again.stderr}`).toBe(0);
      expect(again.stdout, label).toContain("Nothing to change");
    }

    // --uninstall never writes openqodex_telemetry: 0.
    const un = sandbox();
    const removed = cli(un, ["init", "--uninstall", "--yes", "--agent", "claude-code"], { env: { OPENQODEX_TELEMETRY: "0" } });
    expect(removed.status, removed.stderr).toBe(0);
    expect(existsSync(userConfigPath(un.oqHome))).toBe(false);
  });

  it("openqodex review --help lists every accepted public flag and stays in sync with flags.ts, scan.ts, and review.ts", () => {
    const s = sandbox();
    const r = cli(s, ["review", "--help"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("Usage: openqodex review");
    expect(r.stdout).toContain("Examples:");

    // Collect every flag accepted by `review` from the source files.
    const flagsSrc = readFileSync(join(CLI_SRC, "flags.ts"), "utf8");
    const scanSrc = readFileSync(join(CLI_SRC, "commands", "scan.ts"), "utf8");
    const reviewSrc = readFileSync(join(CLI_SRC, "commands", "review.ts"), "utf8");

    const extractList = (src: string, constName: string): string[] => {
      const m = new RegExp(`const ${constName}\\s*=\\s*\\[([^\\]]*)\\]`).exec(src);
      return m ? [...m[1]!.matchAll(/"(--[a-z0-9_-]+)"/gi)].map((x) => x[1]!) : [];
    };

    const accepted = new Set<string>([
      ...extractList(flagsSrc, "GLOBAL_VALUES"),
      ...extractList(flagsSrc, "GLOBAL_BOOLS"),
      "--all",
      "--no-graph",
      ...extractList(scanSrc, "SCOPE_BOOLS"),
      ...extractList(scanSrc, "SCOPE_VALUES"),
      ...extractList(reviewSrc, "OWN_REVIEW_FLAGS"),
      "--only",
      "--skip",
      "--stages",
      "--deep",
      "--reuse",
      "--fresh",
      "--tracked-only",
      "--committed",
      "--agent",
      "--finalize",
      "--run",
      "--__handed-off",
    ]);

    const publicAccepted = [...accepted].filter((f) => !HIDDEN_REVIEW_FLAGS.has(f)).sort();
    const helpFlags = REVIEW_HELP_OPTIONS.map((o) => o.flags.split(" ")[0]!).sort();

    // Exact bidirectional sync: no undocumented public flag and no phantom help flag.
    expect(helpFlags).toEqual(publicAccepted);
    for (const flag of publicAccepted) {
      expect(r.stdout, `missing ${flag} in review --help`).toContain(flag);
    }
    for (const hidden of HIDDEN_REVIEW_FLAGS) {
      expect(helpFlags).not.toContain(hidden);
    }
  });

  it("does not persist telemetry opt-out when OPENQODEX_TELEMETRY=1 overrides DO_NOT_TRACK=1", () => {
    const s = sandbox({ "app.ts": "export const x = 1;\n" });
    const r = cli(s, ["init", "--agent", "claude-code", "--no-review", "--yes"], {
      env: { OPENQODEX_TELEMETRY: "1", DO_NOT_TRACK: "1" },
    });
    expect(r.status, r.stderr).toBe(0);
    const userCfg = join(s.home, ".openqodex", "config.yaml");
    const text = existsSync(userCfg) ? readFileSync(userCfg, "utf8") : "";
    expect(text).not.toContain("openqodex_telemetry: 0");
  });
});
