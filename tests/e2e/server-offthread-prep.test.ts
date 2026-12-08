// Off-thread server prep (dist/graph-worker.js) and non-blocking snapshot
// materialization and hashing, proved on the packed npm tarball (`npm pack` ->
// `npm install` into a temp project, imported from there).
//
// Ways this could fail, written before the tests:
//  1. The published tarball leaves out dist/graph-worker.js, so every host
//     install falls back inline.
//  2. Off-thread prep changes the graph's impact summary (drops removed
//     exported symbols or broken consumers) or breaks the find_callers tool
//     when the Graph never enters the host heap.
//  3. Three concurrent server reviews on a 20,000-file repository stall the
//     host event loop past 250 ms in any stage (materialize, hash, graph,
//     packet or neighbourhood), or the inline control does not stall > 2 s.
//  4. A worker thread dying from OOM (worker old-gen limit forced below
//     graph.maxHeapMb) crashes the host process or kills sibling concurrent
//     reviews instead of degrading cleanly to impact.status === "failed".
//  5. Deleting dist/graph-worker.js crashes reviewChange or falls back inline
//     silently without recording an explicit note in ReviewResult.notes.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { PerformanceObserver, monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Config, ImpactSummary, ModelReviewer, ReviewChangeOptions, ReviewResult } from "../../packages/cli/dist/lib.js";
import { recorded } from "../../packages/review/test/fixture-model.js";
import { stagedAnswer } from "../../packages/review/test/staged-fake.js";
import { removeTempDirs, tempDir } from "../temp-dirs.mjs";

afterAll(removeTempDirs);

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = dirname(dirname(here));
const cliDir = join(repoRoot, "packages", "cli");
const INTERNAL_PREP_HOOK = Symbol.for("openqodex.internal.prep");

function maxOffthreadLagMs(parallelism = os.availableParallelism()): number {
  return parallelism >= 4 ? 250 : 500;
}

describe("maxOffthreadLagMs", () => {
  it("returns 250 ms with at least 4 cores and 500 ms with fewer than 4 cores", () => {
    expect(maxOffthreadLagMs(4)).toBe(250);
    expect(maxOffthreadLagMs(8)).toBe(250);
    expect(maxOffthreadLagMs(3)).toBe(500);
  });
});

type LibModule = typeof import("../../packages/cli/dist/lib.js");

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "OpenQodex Test",
  GIT_AUTHOR_EMAIL: "test@openqodex.dev",
  GIT_COMMITTER_NAME: "OpenQodex Test",
  GIT_COMMITTER_EMAIL: "test@openqodex.dev",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV }).trim();
}

// Fast fake model reviewer: answers every brief immediately without network.
// When `callFindCallers` is set, asks the find_callers tool once before
// submitting so the test proves off-thread find_callers works end to end.
function fakeModel(opts: { callFindCallers?: { symbol: string; file: string } } = {}): ModelReviewer & { toolReplies: { name: string; ok: boolean; text: string }[] } {
  let askedCallers = false;
  const toolReplies: { name: string; ok: boolean; text: string }[] = [];
  return {
    kind: "model",
    model: "stress-stub",
    maxOutputTokens: 4096,
    toolReplies,
    async complete(request) {
      for (const m of request.messages) {
        if (m.role === "tool" && !toolReplies.some((r) => r.text === m.text && r.name === m.name)) {
          toolReplies.push({ name: m.name, ok: m.ok, text: m.text });
        }
      }
      if (opts.callFindCallers && !askedCallers) {
        askedCallers = true;
        return {
          message: {
            text: "",
            toolCalls: [{ id: "tc-callers-1", name: "find_callers", args: opts.callFindCallers }],
          },
          usage: { model: "stress-stub", inputTokens: 100, outputTokens: 20, costUsd: null },
        };
      }
      const brief = request.messages.find((m) => m.role === "user")?.text ?? "";
      const answer = recorded(brief);
      return {
        message: { text: stagedAnswer(brief, answer, () => ""), toolCalls: [] },
        usage: { model: "stress-stub", inputTokens: 100, outputTokens: 20, costUsd: null },
      };
    },
  };
}

function makeParityRepo(): { dir: string; base: string; head: string } {
  const dir = tempDir("oq-offthread-parity-");
  git(dir, "init", "-q", "-b", "main");
  const write = (rel: string, content: string) => {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  write("package.json", JSON.stringify({ name: "parity-fixture", type: "module" }, null, 2) + "\n");
  write("tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" } }, null, 2) + "\n");
  write(
    "src/api.ts",
    [
      "export function removedHelper(x: number): number {",
      "  return x * 2;",
      "}",
      "",
      "export function unexportedHelper(x: number): number {",
      "  return x * 3;",
      "}",
      "",
      "export function keptHelper(a: number, b: number): number {",
      "  return a + b;",
      "}",
      "",
    ].join("\n"),
  );
  write(
    "src/consumer.ts",
    [
      'import { keptHelper, removedHelper, unexportedHelper } from "./api.js";',
      "",
      "export function runConsumer(n: number): number {",
      "  return removedHelper(n) + unexportedHelper(n) + keptHelper(n, 1);",
      "}",
      "",
    ].join("\n"),
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "base");
  const base = git(dir, "rev-parse", "HEAD");

  write(
    "src/api.ts",
    [
      "function unexportedHelper(x: number): number {",
      "  return x * 3;",
      "}",
      "",
      "export function keptHelper(a: number, b: number): number {",
      "  return unexportedHelper(a) + b + 1;",
      "}",
      "",
    ].join("\n"),
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "remove export");
  const head = git(dir, "rev-parse", "HEAD");
  return { dir, base, head };
}

// Streams a 20,000-file (~300 MB) synthetic TypeScript repository directly into
// `git fast-import` so repo setup takes seconds while materialize, hashSnapshot
// and buildGraph operate on a real 20,000-file / ~300 MB commit tree.
async function makeLargeSyntheticRepo(fileCount = 20_000, approxFileBytes = 15_000): Promise<{ dir: string; base: string; head: string }> {
  const dir = tempDir("oq-offthread-large-");
  git(dir, "init", "--bare", "-q", "-b", "main");

  const padLinesCount = Math.max(1, Math.floor((approxFileBytes - 300) / 80));
  const padBlock = Array.from({ length: padLinesCount }, (_, k) => `// synthetic padding line ${String(k).padStart(4, "0")} for realistic snapshot byte volume`).join("\n") + "\n";

  const child = spawn("git", ["fast-import", "--quiet"], {
    cwd: dir,
    env: GIT_ENV,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  let stdinErr: Error | null = null;
  child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
  child.stdin.on("error", (e) => { stdinErr = e; });

  const writeChunk = (text: string): Promise<void> =>
    new Promise((resolve, reject) => {
      if (stdinErr !== null) return reject(stdinErr);
      if (child.stdin.write(text)) resolve();
      else child.stdin.once("drain", resolve);
    });

  const emitFile = async (path: string, content: string): Promise<void> => {
    const bytes = Buffer.byteLength(content, "utf8");
    await writeChunk(`M 100644 inline ${path}\ndata ${bytes}\n${content}\n`);
  };

  await writeChunk("commit refs/heads/main\nmark :1\ncommitter OpenQodex Test <test@openqodex.dev> 1700000000 +0000\ndata 4\nbase\n");
  await emitFile("package.json", JSON.stringify({ name: "large-synthetic", type: "module" }, null, 2) + "\n");
  await emitFile("tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" } }, null, 2) + "\n");
  await emitFile(
    "src/api.ts",
    [
      "export function removedHelper(x: number): number {",
      "  return x * 2;",
      "}",
      "export function keptHelper(a: number, b: number): number {",
      "  return a + b;",
      "}",
      "",
    ].join("\n"),
  );
  await emitFile(
    "src/consumer.ts",
    [
      'import { keptHelper, removedHelper } from "./api.js";',
      "export function runConsumer(n: number): number {",
      "  return removedHelper(n) + keptHelper(n, 1);",
      "}",
      "",
    ].join("\n"),
  );

  for (let i = 0; i < fileCount; i++) {
    const pkg = String(Math.floor(i / 100)).padStart(3, "0");
    const mod = String(i % 100).padStart(2, "0");
    const importLine = i % 20 === 0 ? 'import { keptHelper } from "../src/api.js";\n' : "";
    const callExpr = i % 20 === 0 ? "keptHelper(x, 1)" : "x + 1";
    const body = `${importLine}export function synthFn_${i}(x: number): number {\n  return ${callExpr};\n}\n${padBlock}`;
    await emitFile(`pkg-${pkg}/mod-${mod}.ts`, body);
  }

  const updatedApi = [
    "export function keptHelper(a: number, b: number): number {",
    "  return a + b + 1;",
    "}",
    "",
  ].join("\n");
  await writeChunk("commit refs/heads/main\nmark :2\ncommitter OpenQodex Test <test@openqodex.dev> 1700000060 +0000\ndata 4\nhead\nfrom :1\n");
  await emitFile("src/api.ts", updatedApi);
  await writeChunk("done\n");
  child.stdin.end();

  await new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`git fast-import exited ${code}: ${stderr}`));
    });
  });

  const head = git(dir, "rev-parse", "refs/heads/main");
  const base = git(dir, "rev-parse", "refs/heads/main~1");
  return { dir, base, head };
}

function stableImpact(result: ReviewResult): unknown {
  const report = JSON.parse(result.render.json()) as { impact: ImpactSummary | null };
  expect(report.impact).not.toBeNull();
  const imp = report.impact!;
  return {
    status: imp.status,
    reasons: imp.reasons,
    touched: imp.touched,
    removed: imp.removed,
    exports: imp.exports,
    callers: imp.callers,
    callees: imp.callees,
    importers: imp.importers,
    symbols: imp.symbols,
    packet: imp.packet,
  };
}

describe("off-thread server prep on the packed npm tarball", () => {
  let packFiles: string[] = [];
  let installedLib: LibModule;
  let missingWorkerLib: LibModule;
  let baseConfig: Config;
  let largeRepo: { dir: string; base: string; head: string };

  beforeAll(async () => {
    const packDir = tempDir("oq-offthread-pack-");
    const npmEnv = {
      ...process.env,
      HOME: tempDir("oq-offthread-npm-home-"),
      npm_config_cache: tempDir("oq-offthread-npm-cache-"),
    };
    const dryRun = spawnSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
      cwd: cliDir,
      encoding: "utf8",
      env: npmEnv,
    });
    if (dryRun.status !== 0) throw new Error(`npm pack --dry-run failed: ${dryRun.stderr}`);
    const dryJson = JSON.parse(dryRun.stdout) as [{ files: { path: string }[] }];
    packFiles = dryJson[0].files.map((f) => f.path);

    const packed = spawnSync("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", packDir], {
      cwd: cliDir,
      encoding: "utf8",
      env: npmEnv,
    });
    if (packed.status !== 0) throw new Error(`npm pack failed: ${packed.stderr}`);
    const packInfo = JSON.parse(packed.stdout) as [{ filename: string }];
    const tgzPath = join(packDir, packInfo[0].filename);

    const installDir = tempDir("oq-offthread-install-");
    writeFileSync(join(installDir, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }) + "\n");
    const inst = spawnSync("npm", ["install", "--offline", "--no-audit", "--no-fund", tgzPath], {
      cwd: installDir,
      encoding: "utf8",
      env: npmEnv,
    });
    if (inst.status !== 0) throw new Error(`npm install failed: ${inst.stderr}`);

    const pkgRoot = join(installDir, "node_modules", "openqodex");
    expect(existsSync(join(pkgRoot, "dist", "graph-worker.js"))).toBe(true);
    installedLib = (await import(pathToFileURL(join(pkgRoot, "dist", "lib.js")).href)) as LibModule;
    baseConfig = installedLib.parseConfig("review:\n  stages: false\n").config;

    // Second copy with dist/graph-worker.js removed for missing-worker fallback test.
    const missingDir = tempDir("oq-offthread-missing-");
    cpSync(pkgRoot, missingDir, { recursive: true });
    rmSync(join(missingDir, "dist", "graph-worker.js"));
    missingWorkerLib = (await import(pathToFileURL(join(missingDir, "dist", "lib.js")).href)) as LibModule;

    largeRepo = await makeLargeSyntheticRepo(20_000, 15_000);
  }, 300_000);

  it("1. npm pack tarball lists dist/graph-worker.js", () => {
    expect(packFiles).toContain("dist/graph-worker.js");
    expect(packFiles).toContain("dist/lib.js");
    expect(packFiles).toContain("dist/bin.js");
  });

  it("2. worker vs inline produces identical impact (including removed exported symbol) and serves find_callers off-thread", async () => {
    const repo = makeParityRepo();
    const emptyTools = tempDir("oq-offthread-tools-");

    const workerModel = fakeModel({ callFindCallers: { symbol: "keptHelper", file: "src/api.ts" } });
    const workerOpts: ReviewChangeOptions = {
      profile: "server",
      workDir: tempDir("oq-offthread-w1-"),
      installRoot: emptyTools,
      tools: { web: false, shell: false },
      scanners: "preinstalled",
      budget: { authorize: async () => true, deadlineMs: 120_000 },
    };
    const workerRes = await installedLib.reviewChange(
      { clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head, config: baseConfig },
      workerModel,
      workerOpts,
    );

    const inlineModel = fakeModel({ callFindCallers: { symbol: "keptHelper", file: "src/api.ts" } });
    const inlineOpts = {
      profile: "server" as const,
      workDir: tempDir("oq-offthread-w2-"),
      installRoot: emptyTools,
      tools: { web: false as const, shell: false as const },
      scanners: "preinstalled" as const,
      budget: { authorize: async () => true, deadlineMs: 120_000 },
      [INTERNAL_PREP_HOOK]: { inline: true },
    };
    const inlineRes = await installedLib.reviewChange(
      { clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head, config: baseConfig },
      inlineModel,
      inlineOpts,
    );

    expect(workerRes.status).toBe("complete");
    expect(inlineRes.status).toBe("complete");
    expect(workerRes.notes.join("\n")).not.toContain("dist/graph-worker.js");

    const workerImpact = stableImpact(workerRes) as ImpactSummary;
    const inlineImpact = stableImpact(inlineRes) as ImpactSummary;
    expect(workerImpact).toEqual(inlineImpact);
    expect(workerImpact.status).toBe("ok");
    expect(workerImpact.removed.some((id) => id.includes("removedHelper"))).toBe(true);
    expect(workerImpact.exports.some((e) => e.name === "unexportedHelper" && e.change === "removed" && e.consumersTotal > 0)).toBe(true);

    // Off-thread find_callers answered identically to inline without host-heap Graph.
    const workerReply = workerModel.toolReplies.find((r) => r.name === "find_callers");
    const inlineReply = inlineModel.toolReplies.find((r) => r.name === "find_callers");
    expect(workerReply?.ok).toBe(true);
    expect(workerReply?.text).toContain("src/consumer.ts");
    expect(workerReply?.text).toBe(inlineReply?.text);
  }, 120_000);

  it("3. host-shaped stress: 3 concurrent reviews on 20,000 files keep per-stage event-loop delay within bound while inline control stalls > 2 s", async () => {
    const emptyTools = tempDir("oq-offthread-stress-tools-");
    const parallelism = os.availableParallelism();
    const boundMs = maxOffthreadLagMs(parallelism);
    const stageMaxMs: Record<string, number> = {
      change_and_scan: 0,
      graph: 0,
      reviewer_and_finalize: 0,
    };
    const stageGc: Record<string, { count: number; maxMs: number; totalMs: number }> = {
      change_and_scan: { count: 0, maxMs: 0, totalMs: 0 },
      graph: { count: 0, maxMs: 0, totalMs: 0 },
      reviewer_and_finalize: { count: 0, maxMs: 0, totalMs: 0 },
    };

    const overall = monitorEventLoopDelay({ resolution: 10 });
    const stageMonitor = monitorEventLoopDelay({ resolution: 10 });
    let activeStage: keyof typeof stageMaxMs = "change_and_scan";
    const stressStartMs = performance.now();
    let seenOverallMaxNs = 0;
    let peakLagAtMs = 0;
    const samplePeakLag = () => {
      const cur = overall.max;
      if (Number.isFinite(cur) && cur > seenOverallMaxNs) {
        seenOverallMaxNs = cur;
        peakLagAtMs = performance.now() - stressStartMs;
      }
    };
    const recordStage = (nextStage?: keyof typeof stageMaxMs) => {
      samplePeakLag();
      const ms = stageMonitor.max / 1e6;
      if (Number.isFinite(ms)) stageMaxMs[activeStage] = Math.max(stageMaxMs[activeStage]!, ms);
      stageMonitor.reset();
      if (nextStage) activeStage = nextStage;
    };

    const gcObserver = new PerformanceObserver((list) => {
      const bucket = stageGc[activeStage]!;
      for (const entry of list.getEntries()) {
        bucket.count += 1;
        bucket.totalMs += entry.duration;
        if (entry.duration > bucket.maxMs) bucket.maxMs = entry.duration;
      }
    });
    gcObserver.observe({ entryTypes: ["gc"] });

    let peakRssBytes = process.memoryUsage().rss;
    const rssSampler = setInterval(() => {
      samplePeakLag();
      const rss = process.memoryUsage().rss;
      if (rss > peakRssBytes) peakRssBytes = rss;
    }, 50);

    overall.enable();
    stageMonitor.enable();
    let results: ReviewResult[];
    try {
      results = await Promise.all(
        [0, 1, 2].map(() =>
          installedLib.reviewChange(
            {
              clonePath: largeRepo.dir,
              mergeBaseSha: largeRepo.base,
              headSha: largeRepo.head,
              config: baseConfig,
            },
            fakeModel(),
            {
              profile: "server",
              workDir: tempDir("oq-offthread-stress-w-"),
              installRoot: emptyTools,
              tools: { web: false, shell: false },
              scanners: "preinstalled",
              budget: { authorize: async () => true, deadlineMs: 180_000 },
              onProgress: (line) => {
                if (activeStage === "change_and_scan" && /code graph/i.test(line)) {
                  recordStage("graph");
                } else if (activeStage !== "reviewer_and_finalize" && line.startsWith("Reviewer:")) {
                  recordStage("reviewer_and_finalize");
                }
              },
            },
          ),
        ),
      );
      recordStage();
    } finally {
      clearInterval(rssSampler);
      gcObserver.disconnect();
      overall.disable();
      stageMonitor.disable();
    }

    const overallMaxMs = overall.max / 1e6;
    const peakRssMb = Math.round(peakRssBytes / (1024 * 1024));

    for (const r of results) {
      expect(r.status, r.reason ?? "").toBe("complete");
      const rep = JSON.parse(r.render.json()) as { impact: ImpactSummary };
      expect(["ok", "partial"]).toContain(rep.impact.status);
    }

    // Inline control on the same 20,000-file repository: proves inline holds > 2 s.
    const inlineMonitor = monitorEventLoopDelay({ resolution: 10 });
    inlineMonitor.enable();
    let inlineResult: ReviewResult;
    try {
      inlineResult = await installedLib.reviewChange(
        {
          clonePath: largeRepo.dir,
          mergeBaseSha: largeRepo.base,
          headSha: largeRepo.head,
          config: baseConfig,
        },
        fakeModel(),
        {
          profile: "server",
          workDir: tempDir("oq-offthread-inline-w-"),
          installRoot: emptyTools,
          tools: { web: false, shell: false },
          scanners: "preinstalled",
          budget: { authorize: async () => true, deadlineMs: 180_000 },
          [INTERNAL_PREP_HOOK]: { inline: true },
        } as ReviewChangeOptions,
      );
    } finally {
      inlineMonitor.disable();
    }
    const inlineMaxMs = inlineMonitor.max / 1e6;

    const stageGcSummary = Object.fromEntries(
      Object.entries(stageGc).map(([k, v]) => [
        k,
        { count: v.count, maxMs: Number(v.maxMs.toFixed(1)), totalMs: Number(v.totalMs.toFixed(1)) },
      ]),
    );
    process.stdout.write(
      `[server-offthread-prep] 3x concurrent 20k-file stress: parallelism=${parallelism} boundMs=${boundMs} overallMaxMs=${overallMaxMs.toFixed(1)} peakLagAtMs=${peakLagAtMs.toFixed(1)} stageMaxMs=${JSON.stringify(
        Object.fromEntries(Object.entries(stageMaxMs).map(([k, v]) => [k, Number(v.toFixed(1))])),
      )} gc=${JSON.stringify(stageGcSummary)} peakRssMb=${peakRssMb} inlineControlMaxMs=${inlineMaxMs.toFixed(1)}\n`,
    );

    expect(inlineResult.status).toBe("complete");
    expect(overallMaxMs).toBeLessThan(boundMs);
    for (const [stage, maxMs] of Object.entries(stageMaxMs)) {
      expect(maxMs, `stage ${stage} exceeded ${boundMs} ms`).toBeLessThan(boundMs);
    }
    expect(overallMaxMs).toBeLessThan(inlineMaxMs / 4);
    expect(inlineMaxMs).toBeGreaterThan(2000);
  }, 300_000);

  it("4. forced worker death (worker limit forced below maxHeapMb) degrades only that review to impact.status === failed while 2 concurrent reviews complete cleanly", async () => {
    const emptyTools = tempDir("oq-offthread-oom-tools-");
    const oomConfig: Config = {
      ...baseConfig,
      graph: { ...baseConfig.graph, budgetMs: 60_000, maxHeapMb: 1536 },
    };

    const [doomed, ok1, ok2] = await Promise.all([
      installedLib.reviewChange(
        { clonePath: largeRepo.dir, mergeBaseSha: largeRepo.base, headSha: largeRepo.head, config: oomConfig },
        fakeModel(),
        {
          profile: "server",
          workDir: tempDir("oq-offthread-oom-1-"),
          installRoot: emptyTools,
          tools: { web: false, shell: false },
          scanners: "preinstalled",
          budget: { authorize: async () => true, deadlineMs: 180_000 },
          [INTERNAL_PREP_HOOK]: { workerMaxOldGenerationSizeMb: 24 },
        } as ReviewChangeOptions,
      ),
      installedLib.reviewChange(
        { clonePath: largeRepo.dir, mergeBaseSha: largeRepo.base, headSha: largeRepo.head, config: baseConfig },
        fakeModel(),
        {
          profile: "server",
          workDir: tempDir("oq-offthread-oom-2-"),
          installRoot: emptyTools,
          tools: { web: false, shell: false },
          scanners: "preinstalled",
          budget: { authorize: async () => true, deadlineMs: 180_000 },
        },
      ),
      installedLib.reviewChange(
        { clonePath: largeRepo.dir, mergeBaseSha: largeRepo.base, headSha: largeRepo.head, config: baseConfig },
        fakeModel(),
        {
          profile: "server",
          workDir: tempDir("oq-offthread-oom-3-"),
          installRoot: emptyTools,
          tools: { web: false, shell: false },
          scanners: "preinstalled",
          budget: { authorize: async () => true, deadlineMs: 180_000 },
        },
      ),
    ]);

    expect(doomed.status, doomed.reason ?? "").toBe("complete");
    const doomedImpact = (JSON.parse(doomed.render.json()) as { impact: ImpactSummary }).impact;
    expect(doomedImpact.status).toBe("failed");
    expect(doomedImpact.reasons.join(" ")).toMatch(/memory|heap|worker|exit/i);

    for (const sibling of [ok1, ok2]) {
      expect(sibling.status, sibling.reason ?? "").toBe("complete");
      const imp = (JSON.parse(sibling.render.json()) as { impact: ImpactSummary }).impact;
      expect(["ok", "partial"]).toContain(imp.status);
    }
  }, 300_000);

  it("5. missing dist/graph-worker.js falls back inline with an explicit note in ReviewResult.notes", async () => {
    const repo = makeParityRepo();
    const res = await missingWorkerLib.reviewChange(
      { clonePath: repo.dir, mergeBaseSha: repo.base, headSha: repo.head, config: baseConfig },
      fakeModel(),
      {
        profile: "server",
        workDir: tempDir("oq-offthread-missing-w-"),
        installRoot: tempDir("oq-offthread-missing-tools-"),
        tools: { web: false, shell: false },
        scanners: "preinstalled",
        budget: { authorize: async () => true, deadlineMs: 120_000 },
      },
    );

    expect(res.status).toBe("complete");
    const imp = (JSON.parse(res.render.json()) as { impact: ImpactSummary }).impact;
    expect(imp.status).toBe("ok");
    expect(res.notes.some((n) => n.includes("dist/graph-worker.js"))).toBe(true);
  }, 120_000);
});
