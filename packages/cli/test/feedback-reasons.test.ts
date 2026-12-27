// The bug report draft of a failed scanner, made from the reasons OpenQodex
// itself writes (issue 356: "cargo-deny: failed for a reason not listed").
// The cargo-deny reasons a repository alone can cause come from the real
// adapter; the rest need a network, a full disk or a broken download, so they
// are the texts the adapters and the installer write.
//
// Ways it could fail, written before the code:
// 1. A reason cargo-deny's adapter writes reads "a reason not listed", so the
//    report names no cause.
// 2. A reason another scanner, a custom scanner or the installer writes does
//    the same.
// 3. The class is right and the draft still loses it: the scrubber takes a
//    word of it for a file name or a key.
// 4. The draft carries a path, a crate, a project or a repository name.
// 5. Of two projects that failed for two reasons, one reason is lost.
// 6. A fetch that ran out of time says only that it failed, so the time limit
//    is lost.
// 7. A system error (a full disk) is named with the path it hit, or with a
//    word of tool text that only looks like an error code.
// 8. The word usage data sends for a failure changes with the class.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ScanResult } from "@openqodex/core";
import { scratchAt } from "@openqodex/scanners";
import { afterAll, describe, expect, it } from "vitest";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";
import { metadataFailure, parseCargoDenyOutput, runCargoDeny } from "../../scanners/src/adapters/cargo-deny.js";
import { parseKubeconformJson } from "../../scanners/src/adapters/kubeconform.js";
import { composeIssue, failureClass, failureCode, noteScan, takePending } from "../src/feedback.js";

// The release build defines this; the source run needs it too.
(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = "0.0.0-test";

// Offline, cargo-deny skips its run.
delete process.env.OPENQODEX_OFFLINE;
afterAll(removeTempDirs);

// The draft's Diagnostic line for one failed scanner.
function diagnostic(scanner: string, reason: string): string {
  const failed = { scanner, status: "failed", version: null, rawCount: 0, keptCount: 0, durationMs: 0, reason };
  noteScan("/work/acme-billing", { scanners: [failed] } as unknown as ScanResult);
  const { body } = composeIssue(takePending()!, "review", []);
  return /^Diagnostic: (.*)$/m.exec(body)![1]!;
}

// A repository holding `files`, and cargo-deny's own reason for failing on it.
async function cargoReason(files: Record<string, string>, env: Record<string, string>): Promise<string> {
  const repoDir = tempDir("oq-reasons-");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repoDir, rel)), { recursive: true });
    writeFileSync(join(repoDir, rel), text);
  }
  const result = await runCargoDeny({
    repoDir,
    changedPaths: Object.keys(files),
    tool: { path: join(repoDir, "no-such-program"), version: "0.0.0", env },
    scratch: scratchAt(tempDir("oq-reasons-scratch-")),
  });
  expect(result.findings).toEqual([]);
  return result.error!;
}

describe("the draft names why cargo-deny failed", () => {
  const PROJECT = { "Cargo.toml": '[package]\nname = "acme"\nversion = "0.1.0"\n\n[workspace]\n', "Cargo.lock": "version = 4\n" };

  it("from the real adapter: no Cargo, no manifest, and a program that does not start (1, 3, 4)", async () => {
    expect(diagnostic("cargo-deny", await cargoReason(PROJECT, {}))).toBe("cargo-deny: Cargo was not found");
    expect(diagnostic("cargo-deny", await cargoReason({ "services/billing/Cargo.lock": "version = 4\n" }, { CARGO: "/no/cargo" }))).toBe("cargo-deny: a lockfile had no Cargo manifest beside it");
    expect(diagnostic("cargo-deny", await cargoReason(PROJECT, { CARGO: "/no/cargo" }))).toBe("cargo-deny: could not fetch the advisory database, could not start");
  });

  it("from cargo metadata's own words (1, 4)", () => {
    const missing = "error: no matching package named `acme-secret` found\nlocation searched: crates.io index\nnote: offline mode (via `--frozen`) can sometimes cause surprising resolution failures\n";
    expect(diagnostic("cargo-deny", metadataFailure(missing, "services/billing"))).toBe("cargo-deny: crates were missing from the Cargo cache");
    expect(diagnostic("cargo-deny", metadataFailure("error: the lock file /home/dev/acme/Cargo.lock needs to be updated; exit 5\n", ""))).toBe("cargo-deny: cargo metadata failed");
  });

  it("from the check's own output: an error it logged, and no result at all (1, 4)", () => {
    const failure = (stderr: string) => parseCargoDenyOutput(stderr, { lockPath: "services/billing/Cargo.lock", lockText: null }).failure!;
    const logged = JSON.stringify({ type: "log", fields: { level: "ERROR", message: "failed to validate /tmp/acme/deny.toml, exit 3" } });
    expect(diagnostic("cargo-deny", failure(logged))).toBe("cargo-deny: stopped with an error of its own");
    expect(diagnostic("cargo-deny", failure(""))).toBe("cargo-deny: printed no report");
  });

  it.each([
    ["could not fetch the RustSec advisory database: exit 1", "could not fetch the advisory database, exited with code 1"],
    ["could not fetch the RustSec advisory database: failed to fetch https://git.acme.dev/db: exit 128", "could not fetch the advisory database"],
    ["cannot make the advisory database folder: EACCES: permission denied, mkdir '/home/dev/.openqodex/cache'", "could not make the advisory database folder, system error EACCES"],
    ["cargo metadata was killed by SIGKILL: acme build timed out after 5 s", "was killed"],
    ["not installed", "was not installed"],
  ])("%s (1, 6, 7)", (reason, words) => {
    expect(diagnostic("cargo-deny", reason)).toBe(`cargo-deny: ${words}`);
  });

  it("names both reasons of two projects, and a project held back (5)", () => {
    const reason = "no Cargo.toml beside a/Cargo.lock; the crates of b/Cargo.lock are not all in your Cargo cache; run `cargo fetch` in b/ once; not run on c/Cargo.lock: c/Cargo.toml: a path dependency outside the repo";
    expect(diagnostic("cargo-deny", reason)).toBe("cargo-deny: a lockfile had no Cargo manifest beside it, crates were missing from the Cargo cache, a Cargo project was held back");
  });
});

describe("the draft names why any other scanner failed", () => {
  it.each([
    ["semgrep", "download failed: HTTP 404", "its download failed"],
    ["golangci", "download failed: larger than 300 MB", "its download failed"],
    ["trivy", "checksum mismatch", "its download did not match the checksum"],
    ["trivy", "could not unpack: tar: /home/dev/x: Cannot open", "its download could not be unpacked"],
    ["trivy", "archive member ../../acme escapes the destination", "its download could not be unpacked"],
    ["brakeman", "install failed: ERROR: exit 4 while building acme", "its install failed"],
    ["brakeman", "another install of brakeman did not finish", "its install failed"],
    ["semgrep", "could not start the install: spawn /home/dev/node EACCES", "its install failed"],
    ["gitleaks", "stage: ENOSPC: no space left on device, copyfile '/work/acme/a.ts'", "could not prepare its files, system error ENOSPC"],
    ["zizmor", "zizmor could not parse any of the files: acme.yml", "could not parse any of the files"],
    ["tflint", "the run's temporary folder is 140 bytes long, and TFLint's plugin socket needs one of 90 or fewer; give a shorter scratch root", "its temporary folder had too long a path"],
    ["tflint", "tflint reported an error: acme/main.tf: Invalid expression", "stopped with an error of its own"],
    ["osv-scanner", "Repository lockfiles: git ls-files failed in /work/acme", "could not list the repository's lockfiles"],
    ["ruff", "ENOSPC: no space left on device, mkdtemp '/home/dev/acme'", "system error ENOSPC"],
    ["kubeconform", "/home/dev/acme/cache is a symbolic link; openqodex writes no file there through a link", "a folder it writes to is a symbolic link"],
    ["ruff", "ACME: ESECRETNAME: something new", "failed for a reason not listed"],
  ])("%s: %s (2, 3, 4, 7)", (scanner, reason, words) => {
    expect(diagnostic(scanner, reason)).toBe(`${scanner}: ${words}`);
  });

  it("from the report kubeconform printed when its schemas could not be reached (2, 4)", () => {
    const report = readFileSync(new URL("../../scanners/test/fixtures/kubeconform/unreachable.json", import.meta.url), "utf8");
    expect(diagnostic("kubeconform", parseKubeconformJson(report, { text: () => null }).failed!)).toBe("kubeconform: could not read a Kubernetes schema");
  });

  it.each([
    ["acme-lint: report is not valid JSON (exit 1: boom)", "its report could not be read"],
    ["acme-lint: the report cannot be read (EACCES)", "its report could not be read"],
    ["acme-lint: json-map items path \"acme.items\" is not an array in the report", "its report could not be read"],
    ["the approved binary changed: run `openqodex trust`", "its approved binary had changed"],
  ])("a custom scanner: %s (2, 4)", (reason, words) => {
    expect(diagnostic("custom:acme-lint", reason)).toBe(`custom scanner: ${words}`);
  });
});

// Read before the scrubber: it takes out the user's name, and "s" can be one.
it.each([
  ["cargo-deny", "could not fetch the RustSec advisory database: cargo-deny timed out after 180s", "could not fetch the advisory database, timed out after 180 s"],
  ["cargo-deny", "no Cargo.toml beside a/Cargo.lock; cargo metadata timed out after 180s", "a lockfile had no Cargo manifest beside it, timed out after 180 s"],
  ["osv-scanner", "Repository lockfiles: osv-scanner timed out after 60s", "timed out after 60 s"],
])("%s: %s keeps the time limit (6)", (scanner, reason, words) => {
  expect(failureClass(reason, scanner)).toBe(words);
});

it("usage data keeps the word it sent for each failure (8)", () => {
  expect(failureCode("could not fetch the RustSec advisory database: cargo-deny timed out after 180s", "cargo-deny")).toBe("timeout");
  expect(failureCode("cargo-deny stopped on Cargo.lock: cargo-deny printed no result", "cargo-deny")).toBe("other");
  expect(failureCode("install failed: exit 1", "brakeman")).toBe("exit");
});
