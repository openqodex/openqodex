// The self-update check that runs after every publish: it runs published
// packages, so it must hold nothing they could misuse.
//
// Ways it could fail, written before the code:
//  1. The check runs in the job that holds the npm token, the OIDC id-token
//     permission or a GITHUB_TOKEN that can write, so a package it runs could
//     publish, tag or push; or it runs before the publish, or can stop it.
//  2. An action in the release workflow is named by a tag its owner can move,
//     not by a commit; or the workflow it calls for the full gate (ci.yml,
//     since 2026-11-19), or a local action that one uses, names one so.
//  6. The full gate the release calls gets a secret (secrets: inherit or a
//     named one), or a token that can write.
//  3. The check job checks out anything but this repository's tag of the new
//     version, or keeps the checkout's credentials in .git/config.
//  4. A secret of the job (NPM_TOKEN, NODE_AUTH_TOKEN, GITHUB_TOKEN, the
//     Actions OIDC request token, a cloud key) reaches a package the check
//     runs, because the environment it spawns with is the job's, not one
//     built from an allowlist.
//  5. Code of a release runs before its provenance verified as this
//     repository's release workflow on main (tests/e2e/release-check.test.ts,
//     which needs the registry).
//  7. Right after publish, npm's tarball or attestation server returns 404
//     after the packument already lists the new version, failing the check
//     instead of waiting; or the wait retries a non-404 error, missing
//     provenance, or <from> instead of failing at once.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { UpdateFetchError } from "../src/update/fetch.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
type Step = { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, unknown> };
// A job runs steps, or calls a reusable workflow (uses, with, secrets) and
// has none.
type Job = { needs?: string | string[]; if?: string; permissions?: Record<string, string>; steps?: Step[]; outputs?: Record<string, string>; uses?: string; with?: Record<string, unknown>; secrets?: unknown };
type Workflow = { permissions?: Record<string, string>; jobs: Record<string, Job> };
const readYaml = (rel: string) => parse(readFileSync(join(root, rel), "utf8")) as Workflow & { runs?: { steps?: Step[] } };
const workflow = readYaml(".github/workflows/release.yml");
const checkJob = Object.entries(workflow.jobs).find(([, job]) => (job.steps ?? []).some((s) => s.run?.includes("check-self-update.mjs")));
const PINNED = /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/;

describe("the self-update check in the release workflow", () => {
  it("runs in a job of its own after the publish, with a read-only token and no secret (failure 1)", () => {
    expect(checkJob, "a job runs scripts/check-self-update.mjs").toBeDefined();
    const [name, job] = checkJob!;
    expect(name).not.toBe("release");
    expect(job.needs).toBe("release");
    expect(job.permissions).toEqual({ contents: "read" });
    const text = JSON.stringify(job);
    expect(text).not.toMatch(/secrets\./);
    expect(text).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN|id-token|registry-url/);
    // The publishing job never waits on it.
    expect([workflow.jobs.release!.needs ?? []].flat()).not.toContain(name);
    expect((workflow.jobs.release!.steps ?? []).some((s) => s.run?.includes("check-self-update.mjs"))).toBe(false);
  });

  it("names every action by a full commit sha (failure 2)", () => {
    for (const [name, job] of Object.entries(workflow.jobs)) {
      for (const s of (job.steps ?? []).filter((x) => x.uses !== undefined)) expect(s.uses, name).toMatch(PINNED);
    }
  });

  it("calls only this repository's ci.yml, whose actions and local actions are pinned too (failure 2)", () => {
    const called = Object.entries(workflow.jobs).filter(([, job]) => job.uses !== undefined);
    expect(called.map(([name, job]) => [name, job.uses])).toEqual([["full-gate", "./.github/workflows/ci.yml"]]);
    // Every action ci.yml names, and every action its local actions name,
    // is a local action of this repository or pinned by a full commit sha.
    const seen = new Set<string>();
    const check = (where: string, steps: Step[]) => {
      for (const s of steps.filter((x) => x.uses !== undefined)) {
        if (s.uses!.startsWith("./")) {
          if (seen.has(s.uses!)) continue;
          seen.add(s.uses!);
          check(s.uses!, readYaml(join(s.uses!, "action.yml")).runs?.steps ?? []);
        } else expect(s.uses, where).toMatch(PINNED);
      }
    };
    for (const [name, job] of Object.entries(readYaml(".github/workflows/ci.yml").jobs)) check(`ci.yml ${name}`, job.steps ?? []);
    expect([...seen].sort()).toEqual(["./.github/actions/bench-setup", "./.github/actions/gate"]);
  });

  it("gives the full gate no secret and a token that can only read (failure 6)", () => {
    const gate = workflow.jobs["full-gate"]!;
    expect(gate.secrets).toBeUndefined();
    expect(gate.with).toEqual({ full: true });
    expect(Object.values(gate.permissions ?? {}).every((p) => p === "read")).toBe(true);
    expect(JSON.stringify(gate)).not.toMatch(/secrets\./);
  });

  it("checks out only this repository's tag of the new version, without credentials (failure 3)", () => {
    const [, job] = checkJob!;
    const checkouts = job.steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkouts).toHaveLength(1);
    expect(checkouts[0]!.with).toEqual({ ref: "refs/tags/v${{ needs.release.outputs.version }}", "persist-credentials": false });
  });
});

describe("the environment of what the check runs", () => {
  it("is built from an allowlist: no token, key or Actions variable of the job passes (failure 4)", async () => {
    const { cleanEnv } = (await import(join(root, "scripts/self-update-check-lib.mjs"))) as { cleanEnv: (base: NodeJS.ProcessEnv, set: Record<string, string>) => NodeJS.ProcessEnv };
    const job = {
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      HOME: "/home/runner",
      NPM_TOKEN: "npm_x",
      NODE_AUTH_TOKEN: "npm_x",
      GITHUB_TOKEN: "ghs_x",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "x",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://x",
      ACTIONS_RUNTIME_TOKEN: "x",
      AWS_SECRET_ACCESS_KEY: "x",
      NPM_CONFIG_PROVENANCE: "true",
      CI: "true",
    };
    expect(cleanEnv(job, { HOME: "/tmp/box/home" })).toEqual({ PATH: "/usr/bin:/bin", LANG: "C.UTF-8", LC_ALL: "C.UTF-8", HOME: "/tmp/box/home" });
  });

  it("switches usage data off: the published package it runs must send nothing (telemetry T11)", async () => {
    const { boxEnv, cleanEnv } = (await import(join(root, "scripts/self-update-check-lib.mjs"))) as { boxEnv: (home: string, oqHome: string) => Record<string, string>; cleanEnv: (base: NodeJS.ProcessEnv, set: Record<string, string>) => NodeJS.ProcessEnv };
    expect(cleanEnv({ PATH: "/usr/bin:/bin", OPENQODEX_TELEMETRY: "1" }, boxEnv("/tmp/box/home", "/tmp/box/home/.openqodex"))).toEqual({ PATH: "/usr/bin:/bin", HOME: "/tmp/box/home", OPENQODEX_HOME: "/tmp/box/home/.openqodex", OPENQODEX_TELEMETRY: "0" });
    const script = readFileSync(join(root, "scripts/check-self-update.mjs"), "utf8");
    expect(script).toContain("b.set = boxEnv(b.home, b.oqHome);");
    // The script fails when a run of it created the install id.
    expect(script).toMatch(/existsSync\(join\(box\.oqHome, "telemetry"\)\)\) fail\(/);
  });

  it("is the one every process the script starts gets: the script never passes its own environment on (failure 4)", () => {
    const script = readFileSync(join(root, "scripts/check-self-update.mjs"), "utf8");
    expect(script).not.toMatch(/\.\.\.process\.env/);
    // One place starts processes, and it passes the allowlisted environment.
    expect(script.match(/\bspawnSync\(/g)).toHaveLength(1);
    expect(script).toMatch(/spawnSync\([^;]*env: cleanEnv\(process\.env, /);
    expect(script).not.toMatch(/\b(spawn|exec|execFile|execSync|execFileSync|fork)\(/);
  });
});

describe("waiting for a newly published release on npm", () => {
  type RetryInfo = { version: string; what: "tarball" | "attestations"; attempt: number; elapsedMs: number; error: unknown };
  type Verifier = {
    fetchTarball: (url: string) => Promise<Buffer>;
    fetchAttestations: (url: string) => Promise<unknown>;
    verifyRelease: (args: unknown) => { ok: boolean; reason?: string };
    extractArchive: (archive: string, kind: string, dir: string) => Promise<void>;
  };
  type ReleaseCheckLib = {
    waitForReleaseAssets: (
      version: string,
      metadata: unknown,
      verifier: Pick<Verifier, "fetchTarball" | "fetchAttestations">,
      opts?: { timeoutMs?: number; intervalMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void>; onRetry?: (info: RetryInfo) => void },
    ) => Promise<void>;
    verifiedRelease: (version: string, metadata: unknown, dir: string, verifier: Verifier) => Promise<string>;
  };

  const loadLib = async (): Promise<ReleaseCheckLib> => (await import(join(root, "scripts/self-update-check-lib.mjs"))) as ReleaseCheckLib;

  const metadataFor = (version: string, overrides?: { tarball?: unknown; integrity?: unknown; attestationsUrl?: unknown }) => ({
    versions: {
      [version]: {
        dist: {
          tarball: overrides && "tarball" in overrides ? overrides.tarball : `https://registry.npmjs.org/openqodex/-/openqodex-${version}.tgz`,
          integrity: overrides && "integrity" in overrides ? overrides.integrity : "sha512-abc",
          attestations: overrides && "attestationsUrl" in overrides ? { url: overrides.attestationsUrl } : { url: `https://registry.npmjs.org/-/npm/v1/attestations/openqodex@${version}` },
        },
      },
    },
  });

  const httpError = (status: number, path = "/openqodex/-/openqodex-0.25.0.tgz"): UpdateFetchError =>
    new UpdateFetchError(`HTTP ${status} from ${path}`, status);

  it("retries tarball 404 until it succeeds and records status on UpdateFetchError (failure 7)", async () => {
    const { waitForReleaseAssets } = await loadLib();
    const err404 = httpError(404);
    expect(err404.status).toBe(404);

    let tarballCalls = 0;
    let attestationCalls = 0;
    const retries: RetryInfo[] = [];
    await waitForReleaseAssets(
      "0.25.0",
      metadataFor("0.25.0"),
      {
        fetchTarball: async () => {
          tarballCalls += 1;
          if (tarballCalls <= 2) throw httpError(404);
          return Buffer.from("ok");
        },
        fetchAttestations: async () => {
          attestationCalls += 1;
          return { attestations: [] };
        },
      },
      {
        intervalMs: 1,
        timeoutMs: 50,
        onRetry: (info) => retries.push(info),
      },
    );

    expect(tarballCalls).toBe(3);
    expect(attestationCalls).toBe(1);
    expect(retries.map((r) => [r.what, r.attempt])).toEqual([
      ["tarball", 1],
      ["tarball", 2],
    ]);
  });

  it("retries attestations 404 without re-fetching a tarball that already succeeded (failure 7)", async () => {
    const { waitForReleaseAssets } = await loadLib();
    let tarballCalls = 0;
    let attestationCalls = 0;
    const retries: RetryInfo[] = [];

    await waitForReleaseAssets(
      "0.25.0",
      metadataFor("0.25.0"),
      {
        fetchTarball: async () => {
          tarballCalls += 1;
          return Buffer.from("ok");
        },
        fetchAttestations: async () => {
          attestationCalls += 1;
          if (attestationCalls === 1) throw httpError(404, "/-/npm/v1/attestations/openqodex@0.25.0");
          return { attestations: [] };
        },
      },
      {
        intervalMs: 1,
        timeoutMs: 50,
        onRetry: (info) => retries.push(info),
      },
    );

    expect(tarballCalls).toBe(1);
    expect(attestationCalls).toBe(2);
    expect(retries.map((r) => [r.what, r.attempt])).toEqual([["attestations", 1]]);
  });

  it("fails after the deadline on persistent 404 with attempt count and elapsed time (failure 7)", async () => {
    const { waitForReleaseAssets } = await loadLib();
    let tarballCalls = 0;
    let clock = 10_000;

    await expect(
      waitForReleaseAssets(
        "0.25.0",
        metadataFor("0.25.0"),
        {
          fetchTarball: async () => {
            tarballCalls += 1;
            throw httpError(404);
          },
          fetchAttestations: async () => ({ attestations: [] }),
        },
        {
          intervalMs: 15_000,
          timeoutMs: 30_000,
          now: () => clock,
          sleep: async (ms) => {
            clock += ms;
          },
        },
      ),
    ).rejects.toThrow(/HTTP 404 from \/openqodex\/-\/openqodex-0\.25\.0\.tgz \(still 404 after 3 attempts, 30s\)/);

    expect(tarballCalls).toBe(3);
  });

  it("fails on attempt 1 with zero retries on non-404 HTTP errors, missing provenance or network errors (failure 7)", async () => {
    const { waitForReleaseAssets } = await loadLib();

    // Non-404 HTTP status (403)
    let calls403 = 0;
    let retries = 0;
    await expect(
      waitForReleaseAssets(
        "0.25.0",
        metadataFor("0.25.0"),
        {
          fetchTarball: async () => {
            calls403 += 1;
            throw httpError(403);
          },
          fetchAttestations: async () => ({}),
        },
        { intervalMs: 1, timeoutMs: 50, onRetry: () => { retries += 1; } },
      ),
    ).rejects.toThrow(/HTTP 403/);
    expect(calls403).toBe(1);
    expect(retries).toBe(0);

    // Missing dist.attestations.url (published without provenance)
    let callsMissing = 0;
    await expect(
      waitForReleaseAssets(
        "0.25.0",
        metadataFor("0.25.0", { attestationsUrl: undefined }),
        {
          fetchTarball: async () => {
            callsMissing += 1;
            return Buffer.from("ok");
          },
          fetchAttestations: async () => ({}),
        },
        { intervalMs: 1, timeoutMs: 50, onRetry: () => { retries += 1; } },
      ),
    ).rejects.toThrow(/no tarball, integrity or attestations/);
    expect(callsMissing).toBe(0);
    expect(retries).toBe(0);

    // Non-HTTP network error (status undefined)
    let callsNet = 0;
    await expect(
      waitForReleaseAssets(
        "0.25.0",
        metadataFor("0.25.0"),
        {
          fetchTarball: async () => {
            callsNet += 1;
            throw new UpdateFetchError("registry request failed: ECONNRESET");
          },
          fetchAttestations: async () => ({}),
        },
        { intervalMs: 1, timeoutMs: 50, onRetry: () => { retries += 1; } },
      ),
    ).rejects.toThrow(/ECONNRESET/);
    expect(callsNet).toBe(1);
    expect(retries).toBe(0);
  });

  it("keeps verifiedRelease single-shot so a 404 on <from> fails on attempt 1 with zero retries (failure 7)", async () => {
    const { verifiedRelease } = await loadLib();
    let tarballCalls = 0;

    await expect(
      verifiedRelease("0.24.0", metadataFor("0.24.0"), "/nonexistent", {
        fetchTarball: async () => {
          tarballCalls += 1;
          throw httpError(404, "/openqodex/-/openqodex-0.24.0.tgz");
        },
        fetchAttestations: async () => ({}),
        verifyRelease: () => ({ ok: true }),
        extractArchive: async () => {},
      }),
    ).rejects.toThrow(/HTTP 404/);

    expect(tarballCalls).toBe(1);
  });
});
