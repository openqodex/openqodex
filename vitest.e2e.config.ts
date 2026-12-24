import { defineConfig } from "vitest/config";

// End-to-end tests run the built CLI as a real subprocess. Build first.
export default defineConfig({
  test: {
    // Every temp folder a test makes is removed by its file; the run fails
    // when one is left (tests/temp-guard.ts). global-setup runs once before
    // any worker starts to verify the CLI build and install scanners.
    globalSetup: ["tests/temp-guard.ts", "tests/e2e/global-setup.ts"],
    testTimeout: 300_000,
    hookTimeout: 300_000,
    fileParallelism: true,
    maxWorkers: 2,
    // No usage data from any test: every child that spreads process.env inherits this.
    env: { OPENQODEX_TELEMETRY: "0" },
    projects: [
      {
        extends: true,
        test: {
          name: "e2e",
          include: ["tests/e2e/**/*.test.ts", "packages/scanners/test/*.subprocess.test.ts"],
          exclude: [
            "packages/scanners/test/preinstall.subprocess.test.ts",
            "tests/e2e/server-offthread-prep.test.ts",
          ],
          sequence: { groupOrder: 0 },
        },
      },
      {
        extends: true,
        test: {
          // Measures main-thread event-loop latency under 3 concurrent 20k-file
          // workers; run alone after the parallel group so another e2e worker
          // cannot starve its CPU budget on 3-core macOS or 4-core Linux runners.
          name: "e2e-isolated",
          include: ["tests/e2e/server-offthread-prep.test.ts"],
          sequence: { groupOrder: 1 },
        },
      },
    ],
  },
});
