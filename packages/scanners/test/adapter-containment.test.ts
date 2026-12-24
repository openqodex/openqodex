// Repository-containment unit tests for gitleaks and shellcheck adapters.
// Uses fake binaries so these run in the fast unit suite without downloading tools.
import { chmodSync, existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readSafeGitleaksConfig, runGitleaks, stageChangedFiles } from "../src/adapters/gitleaks.js";
import { runShellcheck } from "../src/adapters/shellcheck.js";
import { repoFacts } from "../src/detect.js";
import { scratchAt } from "../src/scratch.js";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

describe("gitleaks repository containment", () => {
  it("ignores symlinked, oversized, or [extend] path root configs without falling through", async () => {
    const outside = tempDir("oq-gl-outside-");
    const outsideFile = join(outside, "outside.toml");
    writeFileSync(outsideFile, "[extend]\nuseDefault = true\n");

    const linkRepo = tempDir("oq-gl-link-");
    symlinkSync(outsideFile, join(linkRepo, ".gitleaks.toml"));
    writeFileSync(join(linkRepo, "gitleaks.toml"), "[extend]\nuseDefault = true\n");
    const linkRes = await readSafeGitleaksConfig(linkRepo);
    expect(linkRes.config).toBeNull();
    expect(linkRes.note).toMatch(/\.gitleaks\.toml ignored/);

    const bigRepo = tempDir("oq-gl-big-");
    writeFileSync(join(bigRepo, ".gitleaks.toml"), "# " + "a".repeat(1024 * 1024 + 16));
    const bigRes = await readSafeGitleaksConfig(bigRepo);
    expect(bigRes.config).toBeNull();
    expect(bigRes.note).toMatch(/\.gitleaks\.toml ignored/);

    const extendRepo = tempDir("oq-gl-extend-");
    writeFileSync(join(extendRepo, ".gitleaks.toml"), `[extend]\npath = "${outsideFile}"\n`);
    const extendRes = await readSafeGitleaksConfig(extendRepo);
    expect(extendRes.config).toBeNull();
    expect(extendRes.note).toMatch(/uses \[extend\] path/);

    const dottedExtendRepo = tempDir("oq-gl-dotted-extend-");
    writeFileSync(join(dottedExtendRepo, ".gitleaks.toml"), `"extend.path" = "${outsideFile}"\n`);
    const dottedRes = await readSafeGitleaksConfig(dottedExtendRepo);
    expect(dottedRes.config).toBeNull();
    expect(dottedRes.note).toMatch(/uses \[extend\] path/);

    const validRepo = tempDir("oq-gl-valid-");
    const validToml = "[extend]\nuseDefault = true\n";
    writeFileSync(join(validRepo, ".gitleaks.toml"), validToml);
    expect(await readSafeGitleaksConfig(validRepo)).toEqual({ config: validToml, note: null });
  });

  it("never stages a symlinked or oversized .gitleaksignore and copies regular ones safely", async () => {
    const outside = tempDir("oq-gl-ign-out-");
    const outsideFile = join(outside, "outside-ignore");
    writeFileSync(outsideFile, "a.py:rule:1\n");

    const linkRepo = tempDir("oq-gl-ign-link-");
    writeFileSync(join(linkRepo, "app.py"), "x = 1\n");
    symlinkSync(outsideFile, join(linkRepo, ".gitleaksignore"));
    const stagedLink = await stageChangedFiles(linkRepo, ["app.py", ".gitleaksignore"], tempDir("oq-gl-tmp-"));
    expect(existsSync(join(stagedLink.dir, ".gitleaksignore"))).toBe(false);

    const bigRepo = tempDir("oq-gl-ign-big-");
    writeFileSync(join(bigRepo, "app.py"), "x = 1\n");
    writeFileSync(join(bigRepo, ".gitleaksignore"), "x".repeat(1024 * 1024 + 16));
    const stagedBig = await stageChangedFiles(bigRepo, ["app.py", ".gitleaksignore"], tempDir("oq-gl-tmp-"));
    expect(existsSync(join(stagedBig.dir, ".gitleaksignore"))).toBe(false);

    const okRepo = tempDir("oq-gl-ign-ok-");
    writeFileSync(join(okRepo, "app.py"), "x = 1\n");
    writeFileSync(join(okRepo, ".gitleaksignore"), "app.py:rule:1\n");
    const stagedOk = await stageChangedFiles(okRepo, ["app.py", ".gitleaksignore"], tempDir("oq-gl-tmp-"));
    expect(readFileSync(join(stagedOk.dir, ".gitleaksignore"), "utf8")).toBe("app.py:rule:1\n");
    expect(readFileSync(join(okRepo, ".gitleaksignore"), "utf8")).toBe("app.py:rule:1\n");
  });

  it("always passes an explicit temp --config snapshot and falls back to default config on untrusted root config", async () => {
    const outside = tempDir("oq-gl-run-out-");
    const outsideToml = join(outside, "outside.toml");
    writeFileSync(outsideToml, "outside-secret-content\n");

    const repo = tempDir("oq-gl-run-repo-");
    writeFileSync(join(repo, "app.py"), "x = 1\n");
    symlinkSync(outsideToml, join(repo, ".gitleaks.toml"));

    const capture = join(tempDir("oq-gl-capture-"), "config.txt");
    const bin = join(tempDir("oq-gl-bin-"), "gitleaks");
    writeFileSync(
      bin,
      `#!/bin/sh
cfg=""
report=""
while [ $# -gt 0 ]; do
  [ "$1" = "--config" ] && cfg="$2"
  [ "$1" = "--report-path" ] && report="$2"
  shift
done
cat "$cfg" > '${capture}'
printf '[]' > "$report"
exit 0
`,
    );
    chmodSync(bin, 0o755);

    const res = await runGitleaks({
      repoDir: repo,
      changedPaths: ["app.py"],
      tool: { path: bin, version: "8.21.2", env: {} },
      scratch: scratchAt(tempDir("oq-gl-scratch-")),
    });
    expect(res.error).toBeNull();
    expect(res.note).toMatch(/\.gitleaks\.toml ignored/);
    expect(readFileSync(capture, "utf8")).toBe("[extend]\nuseDefault = true\n");
  });
});

describe("shellcheck repository containment", () => {
  it("passes --norc so repository .shellcheckrc files cannot enable external-sources", async () => {
    const repo = tempDir("oq-sc-norc-");
    writeFileSync(join(repo, "deploy.sh"), "#!/bin/sh\necho ok\n");
    const argsFile = join(tempDir("oq-sc-args-"), "args.txt");
    const bin = join(tempDir("oq-sc-bin-"), "shellcheck");
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nprintf '[]'\nexit 0\n`);
    chmodSync(bin, 0o755);

    const facts = repoFacts(repo);
    const res = await runShellcheck({
      repoDir: repo,
      changedPaths: ["deploy.sh"],
      tool: { path: bin, version: "0.10.0", env: {} },
      facts,
    });
    expect(res.error).toBeNull();
    expect(readFileSync(argsFile, "utf8").trim().split("\n")).toEqual([
      "--norc",
      "-f",
      "json",
      "--severity=style",
      "--",
      "deploy.sh",
    ]);
  });
});
