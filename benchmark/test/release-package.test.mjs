// Failure list, written before implementation:
// 1. A release run is refused at its argument check because it names the published npm package, although the docs
//    and the converter's release gate say a release run reviews that package. It must reach the later gates.
// 2. The argument check is loosened too far: a packed file or a smoke run is admitted under --release.
// 3. An npm release run reads held-out cases on a package record the registry does not confirm: a record whose
//    integrity was changed, an answer from the registry that differs, or no answer at all. Case selection must
//    refuse each before the held-out access log gains a line.
// 4. An npm release run reads golden comments before its access is logged: selection logs the release, the
//    package and its integrity first, and the truth is read only after.
// 5. An npm release run runs the cached package's code (its CLI's --version) before its record is checked
//    against the release and the registry, so a tampered cache runs before it is refused.
// 6. An npm release run of the Greptile suite spends its reviews, then the Greptile judge refuses it: that judge
//    checks the run's build against the comparison's local build, which an npm package has none of.
// 7. A future package run's manifest omits build.harness (HEAD) or build.harnessDirty.
// 8. A stopped npm release run cannot be resumed: its own access line, or its wave's journal, makes the checkout
//    look dirty (issue 478).
// 9. The clean check is loosened too far: an edit to the harness, or an access line someone changed or removed,
//    passes for the run's own record.
// 10. A run is resumed on another harness commit, so the manifest names a harness that ran only part of it.
// 11. A refused release run appends a conflicting line to the held-out access log for the same runId (different
//     suite, commit/harness, caseIds, or missing field), or a corrupt log line breaks a clean resume (issue 658).
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { benchRoot, checkoutDirty, git } from "../lib/cases.mjs";
import { resolvePackageHarness } from "../lib/index.mjs";
import { preparePackage } from "../lib/package.mjs";
import { selectCases, truthOf } from "../lib/suites.mjs";
import { packageBuild } from "../run.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";

afterEach(() => vi.unstubAllEnvs());
afterAll(removeTempDirs);

const AT_ARGS = "--release requires a comparison's local build";
// A cache that already holds a small openqodex 9.9.9 tarball and the registry's answer for it, so the run never
// touches the real bench cache or the network to fetch it. Its CLI writes `ran` into `marker` when it runs.
const cacheWithPackage = (marker = join(tempDir("oq-release-package-marker-"), "ran")) => {
  const cache = tempDir("oq-release-package-run-cache-");
  const src = tempDir("oq-release-package-src-");
  mkdirSync(join(src, "package", "dist"), { recursive: true });
  writeFileSync(join(src, "package", "package.json"), JSON.stringify({ name: "openqodex", version: "9.9.9" }));
  writeFileSync(join(src, "package", "dist", "bin.js"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
  writeFileSync(join(src, "package", "dist", "lib.js"), "export const x = 1;\n");
  const dir = join(cache, "packages", "npm");
  mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-czf", join(dir, "openqodex-9.9.9.tgz"), "-C", src, "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const integrity = `sha512-${createHash("sha512").update(readFileSync(join(dir, "openqodex-9.9.9.tgz"))).digest("base64")}`;
  writeFileSync(join(dir, "openqodex-9.9.9.json"), JSON.stringify({ name: "openqodex", version: "9.9.9", tarball: "https://registry.npmjs.org/openqodex/-/openqodex-9.9.9.tgz", integrity, fetchedAt: "2026-11-01T00:00:00.000Z" }));
  return cache;
};
const run = (cache, release, ...extra) => {
  const r = spawnSync(process.execPath, [join(benchRoot, "run.mjs"), "--release", release, "--suite", "martian", "--split", "test", "--purpose", "diagnostic", "--reviewers", "claude", "--graph", "on", "--web", "off", "--repeat", "3", "--max-usd", "1", "--max-minutes", "60", "--dry-run", ...extra], { encoding: "utf8", env: { ...process.env, OPENQODEX_BENCH_CACHE: cache } });
  return `${r.stdout}${r.stderr}`;
};

it("a release run with --package npm:<version> passes the argument check, and a file or smoke package does not", () => {
  const marker = join(tempDir("oq-release-package-marker-"), "ran");
  const cache = cacheWithPackage(marker);
  // The package is unpacked from the temp cache, then its record is checked against the release: a record of
  // another version is the next refusal, before the registry is asked, so the test needs no network.
  expect(run(cache, "9.9.8", "--package", "npm:9.9.9"), "npm:<version> did not reach the package record check").toContain("refused: the run names the release 9.9.8, but it reviewed npm:9.9.9 (openqodex@9.9.9)");
  expect(existsSync(join(cache, "packages", "openqodex-" + createHash("sha256").update(readFileSync(join(cache, "packages", "npm", "openqodex-9.9.9.tgz"))).digest("hex").slice(0, 16), "record.json")), "the run did not use the temp cache").toBe(true);
  expect(existsSync(marker), "the package's CLI ran before its record was checked").toBe(false);
  expect(run(cache, "9.9.9", "--package", "file:/nowhere/openqodex-9.9.9.tgz"), "a packed file was admitted under --release").toContain(AT_ARGS);
  expect(run(cache, "9.9.9", "--package", "npm:9.9.9", "--smoke"), "a smoke run was admitted under --release").toContain("--smoke runs development cases only");
});

it("an npm release run of the Greptile suite is refused at the argument check, before anything is spent", () => {
  const marker = join(tempDir("oq-release-package-marker-"), "ran");
  const cache = cacheWithPackage(marker);
  expect(run(cache, "9.9.9", "--package", "npm:9.9.9", "--suite", "greptile"), "an npm Greptile release run passed the argument check").toContain("--release with an npm package runs only where its judge reads an npm build");
  expect(existsSync(marker), "the package's CLI ran").toBe(false);
});

// The package record run.mjs makes of npm:0.23.0 (lib/package.mjs preparePackage), and the registry's answer for it.
const INTEGRITY = `sha512-${"A".repeat(86)}==`;
const record = (patch = {}) => ({ spec: "npm:0.23.0", name: "openqodex", version: "0.23.0", sha256: "a".repeat(64), integrity: INTEGRITY, bytes: 1, registryIntegrity: INTEGRITY, fileCount: 1, ...patch });
const answer = (integrity = INTEGRITY) => ({ name: "openqodex", version: "0.23.0", dist: { integrity } });
// A clean git checkout holding the martian suite files, so the selection tests do not depend on the state of this working tree.
const cleanBenchmark = () => {
  const repo = tempDir("oq-release-package-repo-");
  for (const file of ["suites/martian", "splits/martian-v1.json", "suites/aacr", "splits/aacr-v1.json"]) {
    mkdirSync(join(repo, "benchmark", file, ".."), { recursive: true });
    cpSync(join(benchRoot, file), join(repo, "benchmark", file), { recursive: true });
  }
  mkdirSync(join(repo, "benchmark/index"));
  writeFileSync(join(repo, "benchmark/index/heldout-access.jsonl"), `${JSON.stringify({ runId: "an-earlier-run" })}\n`);
  git(repo, "init", "-q");
  git(repo, "add", "-A");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "Fixture");
  return { repo, root: join(repo, "benchmark"), log: join(repo, "benchmark/index/heldout-access.jsonl") };
};
const selection = (packageRecord, registryAnswer, { tracked = false } = {}) => {
  vi.stubEnv("OPENQODEX_BENCH_CACHE", tempDir("oq-release-package-cache-"));
  const accessLog = join(tempDir("oq-release-package-index-"), "heldout-access.jsonl");
  const checkout = cleanBenchmark();
  const options = { suite: "martian", split: "test", release: "0.23.0", packageRecord, registryAnswer, runId: "test-run", by: "tester", purpose: "score", accessLog: tracked ? checkout.log : accessLog, root: checkout.root };
  return { accessLog, checkout, select: () => selectCases(options) };
};

it("an npm release run whose registry integrity differs is refused before any case is read", () => {
  const other = `sha512-${"B".repeat(86)}==`;
  const tries = [
    ["the registry gives another integrity", record(), answer(other), /did not review the published build/],
    ["the record's integrity was changed after the registry gave its own", record({ integrity: other }), answer(), /integrity that equals the one the registry gave/],
    ["the record was changed to match a tampered answer", record({ integrity: other, registryIntegrity: other }), answer(), /did not review the published build/],
    ["the registry was never asked", record(), null, /did not review the published build/],
    ["the record names another version", record({ spec: "npm:0.22.0", version: "0.22.0" }), answer(), /not openqodex@0\.23\.0 from npm/],
  ];
  for (const [why, packageRecord, registryAnswer, refusal] of tries) {
    const s = selection(packageRecord, registryAnswer);
    expect(s.select, `${why}: the selection was admitted`).toThrow(refusal);
    expect(existsSync(s.accessLog), `${why}: the access log gained a line`).toBe(false);
  }
});

it("an npm release run logs held-out access before reading golden comments", () => {
  const s = selection(record(), answer());
  const cases = s.select();
  expect(cases.length).toBeGreaterThan(0);
  const lines = readFileSync(s.accessLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(lines, "the access line does not name the release, the package and its integrity").toEqual([expect.objectContaining({ suite: "martian", purpose: "release-run", runPurpose: "score", release: "0.23.0", runId: "test-run", caseCount: cases.length, caseIds: cases.map((c) => c.id), build: "npm openqodex@0.23.0", integrity: INTEGRITY, harness: git(s.checkout.repo, "rev-parse", "HEAD").trim() })]);
  expect(lines[0], "an npm release run claims a comparison record").not.toHaveProperty("comparisonHash");
  // The cache holds no golden file: selection read none, and a read after it fails.
  expect(() => truthOf(cases[0], { cache: tempDir("oq-release-package-empty-") })).toThrow(/not in the cache/);
});

it("an npm release run on a dirty checkout is refused before any held-out case is selected", () => {
  const s = selection(record(), answer());
  writeFileSync(join(s.checkout.repo, "scratch.txt"), "dirty\n");
  expect(s.select, "an npm release run was admitted on a dirty checkout").toThrow(/npm release requires a clean checkout; the tree is dirty/);
  expect(existsSync(s.accessLog), "the access log gained a line").toBe(false);
});

it("a stopped npm release run is admitted again on the same harness, after its own access line and wave journal", () => {
  const s = selection(record(), answer(), { tracked: true });
  const first = s.select();
  mkdirSync(join(s.checkout.root, "index/waves"));
  writeFileSync(join(s.checkout.root, "index/waves/w1.jsonl"), `${JSON.stringify({ kind: "wave" })}\n`);
  expect(s.select()).toEqual(first);
  const lines = readFileSync(s.checkout.log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(lines.map((l) => l.runId), "a start left no line in the repository's access log").toEqual(["an-earlier-run", "test-run", "test-run"]);
  expect(new Set(lines.slice(1).map((l) => l.harness))).toEqual(new Set([git(s.checkout.repo, "rev-parse", "HEAD").trim()]));
});

it("an edit to the harness, or to a committed access line, is still a dirty checkout on a resume", () => {
  for (const [why, edit] of [
    ["a harness file changed", ({ root }) => writeFileSync(join(root, "splits/martian-v1.json"), "{}\n")],
    ["a new file beside the access log", ({ root }) => writeFileSync(join(root, "index/scratch.json"), "{}\n")],
    ["a file in the wave folder that is no journal", ({ root }) => { mkdirSync(join(root, "index/waves")); writeFileSync(join(root, "index/waves/patch.mjs"), "\n"); }],
    ["a committed access line changed", ({ log }) => writeFileSync(log, readFileSync(log, "utf8").replace("an-earlier-run", "another-run"))],
    ["a line put before a committed access line", ({ log }) => writeFileSync(log, `{"runId":"put-in"}\n${readFileSync(log, "utf8")}`)],
    ["the access log emptied", ({ log }) => writeFileSync(log, "")],
    ["the access log removed", ({ log }) => rmSync(log)],
  ]) {
    const { repo, root, log } = cleanBenchmark();
    expect(checkoutDirty(repo), "the untouched checkout reads as dirty").toBe(false);
    edit({ root, log });
    expect(checkoutDirty(repo), `${why}, and the checkout passed as clean`).toBe(true);
  }
});

it("a run is resumed only on the harness commit and the package its manifest names, and a folder that holds a run takes no new one", () => {
  const cache = cacheWithPackage();
  const head = git(benchRoot, "rev-parse", "HEAD").trim();
  const start = (build, ...flags) => startFrom({ build }, ...flags);
  const startFrom = (manifest, ...flags) => {
    const out = tempDir("oq-release-package-resume-");
    writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest));
    const r = spawnSync(process.execPath, [join(benchRoot, "run.mjs"), "--package", "npm:9.9.9", "--cases", "ts-removed-export", "--reviewers", "claude", "--max-usd", "1", "--max-minutes", "60", "--dry-run", ...flags, "--out", out], { encoding: "utf8", env: { ...process.env, OPENQODEX_BENCH_CACHE: cache } });
    return { status: r.status, said: `${r.stdout}${r.stderr}` };
  };
  const other = start({ harness: "0".repeat(40), package: "npm:9.9.9" }, "--resume");
  expect(other.status).toBe(2);
  expect(other.said, "a resume on another harness commit was not refused").toContain(`was started by the harness commit ${"0".repeat(40)}`);
  const release = start({ harness: head, package: "npm:9.9.8" }, "--resume");
  expect(release.status).toBe(2);
  expect(release.said, "a resume with another package was not refused").toContain("was started with npm:9.9.8, not npm:9.9.9");
  // A local build's manifest names its package beside the build.
  const local = startFrom({ build: { commit: head }, package: { spec: "local" } }, "--resume");
  expect(local.status).toBe(2);
  expect(local.said, "a local run was resumed with a package").toContain("was started with local, not npm:9.9.9");
  const occupied = start({ harness: head, package: "npm:9.9.9" });
  expect(occupied.status).toBe(2);
  expect(occupied.said, "a new run was admitted to a folder that holds one").toContain("already holds a run");
  // Case selection, which logs the access line, prints nothing before it is refused.
  expect(occupied.said).not.toContain("Package openqodex");
  const same = start({ harness: head, package: "npm:9.9.9" }, "--resume");
  expect(same.said, "a resume on the run's own harness commit was refused").not.toMatch(/was started (by|with)|already holds a run/);
});

it("a future package run's build record carries harness (HEAD) and harnessDirty", async () => {
  const cache = cacheWithPackage();
  const pkg = await preparePackage("npm:9.9.9", { cache });
  const checkout = cleanBenchmark();
  const head = git(checkout.repo, "rev-parse", "HEAD").trim();
  const clean = packageBuild(pkg, { root: checkout.repo });
  expect(clean.problems).toEqual([]);
  expect(clean.build).toMatchObject({
    package: "npm:9.9.9",
    commit: null,
    short: "v9.9.9",
    dirty: null,
    harness: head,
    harnessDirty: false,
  });
  // The run's own access line, written before a resume reads the build again, is not an edit to the harness.
  appendFileSync(checkout.log, `${JSON.stringify({ runId: "test-run" })}\n`);
  expect(packageBuild(pkg, { root: checkout.repo }).build).toMatchObject({ harness: head, harnessDirty: false });
  writeFileSync(join(checkout.repo, "scratch.txt"), "dirty\n");
  const dirty = packageBuild(pkg, { root: checkout.repo });
  expect(dirty.build).toMatchObject({ harness: head, harnessDirty: true });
});

it("refuses conflicting release-run access lines for the same runId without appending, while admitting true resumes and skipping unparsable lines (issue 658)", () => {
  vi.stubEnv("OPENQODEX_BENCH_CACHE", tempDir("oq-issue658-cache-"));
  const commit = (repo, name, text) => {
    writeFileSync(join(repo, name), text);
    git(repo, "add", name);
    git(repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", `Add ${name}`);
    return git(repo, "rev-parse", "HEAD").trim();
  };
  const linesOf = (file) => readFileSync(file, "utf8").split("\n").filter(Boolean);

  // Case 1 (issue 658): a resume that names another suite is refused before logging.
  {
    const checkout = cleanBenchmark();
    const base = { split: "test", release: "0.23.0", packageRecord: record(), registryAnswer: answer(), runId: "2026-12-01-suite", by: "tester", root: checkout.root, accessLog: checkout.log };
    selectCases({ ...base, suite: "martian", purpose: "score" });
    const before = linesOf(checkout.log);
    let err;
    try { selectCases({ ...base, suite: "aacr" }); } catch (e) { err = e; }
    expect(err, "resuming with another suite was admitted").toBeInstanceOf(Error);
    expect(err.message).not.toContain("cannot be written");
    expect(err.message).not.toContain("\n");
    expect(err.message).toContain("suite");
    expect(err.message).toMatch(/new run id/i);
    expect(linesOf(checkout.log)).toEqual(before);
  }

  // Case 2 (issue 658): a dry run leaves an access line and no manifest, then a run with the same id from another commit is refused.
  {
    const checkout = cleanBenchmark();
    const base = { suite: "martian", split: "test", release: "0.23.0", packageRecord: record(), registryAnswer: answer(), runId: "2026-12-01-dry", by: "tester", purpose: "score", root: checkout.root, accessLog: checkout.log };
    selectCases(base);
    const before = linesOf(checkout.log);
    commit(checkout.repo, "other.txt", "second commit\n");
    expect(() => selectCases(base)).toThrow(/harness.*new run id/i);
    expect(linesOf(checkout.log)).toEqual(before);
  }

  // Case 3 (issue 658): an old run whose manifest lacks build.harness is resumed from another commit; refusal keeps resolvePackageHarness clean.
  {
    const checkout = cleanBenchmark();
    const firstCommit = git(checkout.repo, "rev-parse", "HEAD").trim();
    const runId = "2026-12-01-old";
    const base = { suite: "martian", split: "test", release: "0.23.0", packageRecord: record(), registryAnswer: answer(), runId, by: "tester", purpose: "score", root: checkout.root, accessLog: checkout.log };
    selectCases(base);
    const before = linesOf(checkout.log);
    commit(checkout.repo, "other.txt", "newer commit\n");
    expect(() => selectCases(base)).toThrow(/harness.*new run id/i);
    expect(linesOf(checkout.log)).toEqual(before);
    const oldManifest = { suite: "martian", release: "0.23.0", package: record(), build: { package: "npm:0.23.0" } };
    expect(resolvePackageHarness({ runId, manifest: oldManifest, accessLog: checkout.log })).toEqual({ harness: firstCommit, harnessDirty: false });
  }

  // Flaw 1: different caseIds with the same suite/release/build/integrity/harness is refused.
  {
    const checkout = cleanBenchmark();
    const base = { suite: "martian", split: "test", release: "0.23.0", packageRecord: record(), registryAnswer: answer(), runId: "2026-12-01-cases", by: "tester", purpose: "score", root: checkout.root, accessLog: checkout.log };
    const all = selectCases(base);
    const before = linesOf(checkout.log);
    expect(() => selectCases({ ...base, refs: [all[0].id] })).toThrow(/caseIds.*new run id/i);
    expect(linesOf(checkout.log)).toEqual(before);
  }

  // Flaw 2 & 3: a field present on one side only is refused (matching resolvePackageHarness), while non-release-run lines for the same runId are ignored.
  {
    const checkout = cleanBenchmark();
    const head = git(checkout.repo, "rev-parse", "HEAD").trim();
    const runId = "2026-12-01-fields";
    const base = { suite: "martian", split: "test", release: "0.23.0", packageRecord: record(), registryAnswer: answer(), runId, by: "tester", purpose: "score", root: checkout.root, accessLog: checkout.log };
    // Non-release-run line with the same runId and different suite must not block.
    appendFileSync(checkout.log, `${JSON.stringify({ at: "2026-12-01T00:00:00.000Z", suite: "aacr", caseCount: 1, purpose: "materialise-only", runId, release: null, by: "tester" })}\n`);
    const cases = selectCases(base);
    expect(cases.length).toBeGreaterThan(0);

    // An existing release-run line missing integrity (present only on the new line) must be refused, agreeing with resolvePackageHarness.
    const checkout2 = cleanBenchmark();
    appendFileSync(checkout2.log, `${JSON.stringify({ at: "2026-12-01T00:00:00.000Z", suite: "martian", caseCount: cases.length, caseIds: cases.map((c) => c.id), purpose: "release-run", runId, release: "0.23.0", by: "tester", build: "npm openqodex@0.23.0", harness: head })}\n`);
    const before = linesOf(checkout2.log);
    expect(() => selectCases({ ...base, root: checkout2.root, accessLog: checkout2.log })).toThrow(/integrity.*new run id/i);
    expect(linesOf(checkout2.log)).toEqual(before);

    // A converter release-run line (convert/martian.mjs: no build, caseIds or harness) must not block --resume or --add-repeats.
    const checkout3 = cleanBenchmark();
    const head3 = git(checkout3.repo, "rev-parse", "HEAD").trim();
    const base3 = { ...base, runId: "2026-12-01-converted", root: checkout3.root, accessLog: checkout3.log };
    const first3 = selectCases(base3);
    appendFileSync(checkout3.log, `${JSON.stringify({ at: "2026-12-01T15:00:00.000Z", suite: "martian", caseCount: 50, purpose: "release-run", runId: base3.runId, release: "0.23.0", by: "tester" })}\n`);
    expect(selectCases(base3)).toEqual(first3);
    const oldManifest3 = { suite: "martian", release: "0.23.0", package: record(), build: { package: "npm:0.23.0" } };
    expect(resolvePackageHarness({ runId: base3.runId, manifest: oldManifest3, accessLog: checkout3.log })).toEqual({ harness: head3, harnessDirty: false });
  }

  // True resume passes, even with an unparsable line in the log, and an unparsable line does not mask a real conflict.
  {
    const checkout = cleanBenchmark();
    const runId = "2026-12-01-corrupt";
    const base = { suite: "martian", split: "test", release: "0.23.0", packageRecord: record(), registryAnswer: answer(), runId, by: "tester", purpose: "score", root: checkout.root, accessLog: checkout.log };
    const first = selectCases(base);
    appendFileSync(checkout.log, "{not valid json\n");
    expect(selectCases(base)).toEqual(first);
    expect(() => selectCases({ ...base, refs: [first[0].id] })).toThrow(/caseIds.*new run id/i);
  }
});
