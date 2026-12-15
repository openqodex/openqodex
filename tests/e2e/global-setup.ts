import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cacheFolder } from "../temp-dirs.mjs";
import { bundleHash, provenanceProblems } from "../../benchmark/lib/runner.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const cliDir = join(root, "packages/cli");
const bin = join(cliDir, "dist/bin.js");
const provenancePath = join(root, "benchmark/.build/provenance.json");

function rustHome(): NodeJS.ProcessEnv {
  const rust: NodeJS.ProcessEnv = {};
  for (const [key, folder] of [["CARGO_HOME", ".cargo"], ["RUSTUP_HOME", ".rustup"]] as const) {
    const real = join(userInfo().homedir, folder);
    if (!process.env[key] && existsSync(real)) rust[key] = real;
  }
  return rust;
}

function ensureCliBuild(): void {
  if (existsSync(bin) && existsSync(provenancePath)) {
    try {
      const prov = JSON.parse(readFileSync(provenancePath, "utf8")) as {
        commit?: string;
        tree?: string;
        bundleHash?: string;
      };
      if (provenanceProblems(prov, bundleHash(cliDir)).length === 0) {
        return;
      }
    } catch {
      // Rebuild below when provenance cannot be read or validated.
    }
  }
  const build = spawnSync(process.execPath, [join(root, "benchmark/build-cli.mjs")], {
    cwd: root,
    encoding: "utf8",
    timeout: 600_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, OPENQODEX_TELEMETRY: "0" },
  });
  if (build.status !== 0) {
    throw new Error(`benchmark/build-cli.mjs exited ${build.status ?? "signal"}:\n${build.stdout}\n${build.stderr}`);
  }
}

export default function setup(): () => void {
  process.env.OPENQODEX_TELEMETRY = "0";
  if (!process.env.OPENQODEX_E2E_RUN_ID) {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15).replace("T", "-");
    process.env.OPENQODEX_E2E_RUN_ID = `${stamp}-${process.pid}-${randomBytes(4).toString("hex")}`;
  }
  const receipt = join(root, "tests/e2e/runs", process.env.OPENQODEX_E2E_RUN_ID);
  mkdirSync(receipt, { recursive: true });

  const toolsHome = process.env.OPENQODEX_E2E_HOME ?? cacheFolder("openqodex-e2e-home");
  // The shared home keeps the scanners between runs, and also the runtime copy
  // an earlier build installed under the same version. A runtime copy is never
  // replaced, so a rebuilt CLI would be refused: each run starts without one.
  rmSync(join(toolsHome, "runtime"), { recursive: true, force: true });

  // Ensure one verified CLI build and benchmark provenance exist before any
  // test worker starts, so no test overwrites packages/cli/dist mid-suite.
  ensureCliBuild();

  const marker = join(receipt, "doctor-install", "exit-code.txt");
  if (process.env.OPENQODEX_E2E_OFFLINE !== "1" && !existsSync(marker)) {
    mkdirSync(toolsHome, { recursive: true });
    const home = mkdtempSync(join(tmpdir(), "oq-e2e-setup-home-"));
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        OPENQODEX_HOME: toolsHome,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
        OPENQODEX_AUTO_UPDATE: "0",
        OPENQODEX_TELEMETRY: "0",
        ...rustHome(),
      };
      delete env.CLAUDE_CONFIG_DIR;
      delete env.CODEX_HOME;
      const argv = [bin, "doctor", "--install", "--all-scanners"];
      const started = Date.now();
      const result = spawnSync(process.execPath, argv, {
        cwd: root,
        env,
        encoding: "utf8",
        timeout: 1_200_000,
        maxBuffer: 16 * 1024 * 1024,
      });
      const out = {
        status: result.status,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? String(result.error ?? ""),
        ms: Date.now() - started,
      };
      const dir = join(receipt, "doctor-install");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "command.txt"), `${process.execPath} ${argv.join(" ")}\n`);
      writeFileSync(join(dir, "exit-code.txt"), `${out.status ?? "signal"}\n`);
      writeFileSync(join(dir, "duration-ms.txt"), `${out.ms}\n`);
      writeFileSync(join(dir, "stdout.txt"), out.stdout);
      writeFileSync(join(dir, "stderr.txt"), out.stderr);
      if (out.status !== 0) {
        throw new Error(`doctor --install exited ${out.status}: ${out.stderr}`);
      }
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    }
  }

  return () => {
    process.stdout.write(`Receipt: ${receipt}\n`);
  };
}
