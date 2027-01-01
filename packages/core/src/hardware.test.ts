// Hardware-aware concurrency limits.
//
// Failure list, written before the tests:
//   1. An 8 GB laptop runs more than 2 scanners at once, even when it has 8+ cores.
//   2. A 16 GB laptop runs more than 3 scanners at once, even when it has 16+ cores.
//   3. A 2-core machine with 32 GB RAM runs more than 2 scanners at once.
//   4. A 16-core, 32 GB machine is capped below 4 scanners at once.
//   5. Non-finite or non-positive hardware readings produce NaN, 0, or a negative
//      concurrency limit instead of a safe conservative fallback.
//   6. An 8 GB laptop runs 4 concurrent reviewer sessions instead of 3, or a
//      16 GB+ machine is capped below 4.
//   7. scannerJobs oversubscribes cores when scannerConcurrency scanners run
//      in parallel, or drops below 1 on low-core or invalid hardware inputs.

import { describe, expect, it } from "vitest";
import { reviewSessionConcurrency, scannerConcurrency, scannerJobs } from "./hardware.js";

const GIB = 1024 ** 3;

describe("scannerConcurrency", () => {
  const table: { label: string; cores: number; memGiB: number; expected: number }[] = [
    { label: "4-core / 8 GB", cores: 4, memGiB: 8, expected: 2 },
    { label: "8-core / 8 GB", cores: 8, memGiB: 8, expected: 2 },
    { label: "8-core / 8.5 GB boundary", cores: 8, memGiB: 8.5, expected: 2 },
    { label: "8-core / 16 GB", cores: 8, memGiB: 16, expected: 3 },
    { label: "16-core / 16 GB", cores: 16, memGiB: 16, expected: 3 },
    { label: "16-core / 16.5 GB boundary", cores: 16, memGiB: 16.5, expected: 3 },
    { label: "16-core / 32 GB", cores: 16, memGiB: 32, expected: 4 },
    { label: "2-core / 32 GB", cores: 2, memGiB: 32, expected: 2 },
    { label: "1-core / 32 GB", cores: 1, memGiB: 32, expected: 2 },
    { label: "6-core / 32 GB", cores: 6, memGiB: 32, expected: 3 },
    { label: "32-core / 64 GB", cores: 32, memGiB: 64, expected: 4 },
    { label: "4-core / 4 GB", cores: 4, memGiB: 4, expected: 2 },
  ];

  for (const row of table) {
    it(`returns ${row.expected} for ${row.label} (1, 2, 3, 4)`, () => {
      expect(scannerConcurrency(row.cores, row.memGiB * GIB)).toBe(row.expected);
    });
  }

  it("falls back conservatively on invalid hardware inputs (5)", () => {
    expect(scannerConcurrency(0, 32 * GIB)).toBe(2);
    expect(scannerConcurrency(-4, 32 * GIB)).toBe(2);
    expect(scannerConcurrency(Number.NaN, 32 * GIB)).toBe(2);
    expect(scannerConcurrency(16, 0)).toBe(2);
    expect(scannerConcurrency(16, -1)).toBe(2);
    expect(scannerConcurrency(16, Number.NaN)).toBe(2);
    expect(scannerConcurrency(16, Number.POSITIVE_INFINITY)).toBe(2);
  });

  it("returns a valid bound with default host readings", () => {
    const value = scannerConcurrency();
    expect(Number.isInteger(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(2);
    expect(value).toBeLessThanOrEqual(4);
  });
});

describe("reviewSessionConcurrency", () => {
  const table: { label: string; memGiB: number; expected: number }[] = [
    { label: "4 GB", memGiB: 4, expected: 3 },
    { label: "8 GB", memGiB: 8, expected: 3 },
    { label: "8.5 GB boundary", memGiB: 8.5, expected: 3 },
    { label: "12 GB", memGiB: 12, expected: 4 },
    { label: "16 GB", memGiB: 16, expected: 4 },
    { label: "32 GB", memGiB: 32, expected: 4 },
  ];

  for (const row of table) {
    it(`returns ${row.expected} for ${row.label} (6)`, () => {
      expect(reviewSessionConcurrency(row.memGiB * GIB)).toBe(row.expected);
    });
  }

  it("falls back conservatively on invalid memory readings (5, 6)", () => {
    expect(reviewSessionConcurrency(0)).toBe(3);
    expect(reviewSessionConcurrency(-1)).toBe(3);
    expect(reviewSessionConcurrency(Number.NaN)).toBe(3);
    expect(reviewSessionConcurrency(Number.POSITIVE_INFINITY)).toBe(3);
  });

  it("returns 3 or 4 with default host memory", () => {
    const value = reviewSessionConcurrency();
    expect([3, 4]).toContain(value);
  });
});

describe("scannerJobs", () => {
  const table: { label: string; cores: number; memGiB: number; expected: number }[] = [
    { label: "1-core / 32 GB", cores: 1, memGiB: 32, expected: 1 },
    { label: "2-core / 32 GB", cores: 2, memGiB: 32, expected: 1 },
    { label: "4-core / 8 GB", cores: 4, memGiB: 8, expected: 2 },
    { label: "8-core / 8 GB", cores: 8, memGiB: 8, expected: 4 },
    { label: "8-core / 16 GB", cores: 8, memGiB: 16, expected: 2 },
    { label: "16-core / 16 GB", cores: 16, memGiB: 16, expected: 5 },
    { label: "16-core / 32 GB", cores: 16, memGiB: 32, expected: 4 },
    { label: "32-core / 64 GB", cores: 32, memGiB: 64, expected: 8 },
  ];

  for (const row of table) {
    it(`returns ${row.expected} for ${row.label} (7)`, () => {
      expect(scannerJobs(row.cores, row.memGiB * GIB)).toBe(row.expected);
    });
  }

  it("falls back conservatively to 1 on invalid hardware inputs (5, 7)", () => {
    expect(scannerJobs(0, 32 * GIB)).toBe(1);
    expect(scannerJobs(-4, 32 * GIB)).toBe(1);
    expect(scannerJobs(Number.NaN, 32 * GIB)).toBe(1);
    expect(scannerJobs(Number.POSITIVE_INFINITY, 32 * GIB)).toBe(1);
    expect(scannerJobs(4, 0)).toBe(2);
    expect(scannerJobs(4, Number.NaN)).toBe(2);
  });

  it("returns a positive integer with default host readings (7)", () => {
    const value = scannerJobs();
    expect(Number.isInteger(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(1);
  });
});
