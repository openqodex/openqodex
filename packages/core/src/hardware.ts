// Hardware-aware concurrency limits for local laptop runs.
//
// Scanners each spawn multi-core work of their own, so starting all of them at
// once can freeze an 8 GB or 16 GB laptop. Reviewer sessions hold memory per
// live agent process. Both helpers take injectable hardware figures so unit
// tests stay deterministic across machines.

import { availableParallelism, totalmem } from "node:os";

const GIB = 1024 ** 3;
// Allow a small rounding margin above 8 GiB and 16 GiB (some kernels report
// slightly above or below the nominal size).
const LOW_MEMORY_BYTES = 8.5 * GIB;
const MID_MEMORY_BYTES = 16.5 * GIB;

// Maximum scanner processes to run at once:
//   base from cores: min(4, max(2, floor(cores / 2)))
//   memory cap: 2 on <= 8.5 GiB, 3 on <= 16.5 GiB, 4 above 16.5 GiB.
export function scannerConcurrency(
  cores: number = availableParallelism(),
  totalMemoryBytes: number = totalmem(),
): number {
  const safeCores = Number.isFinite(cores) && cores > 0 ? cores : 1;
  const byCores = Math.min(4, Math.max(2, Math.floor(safeCores / 2)));
  const byMemory =
    !Number.isFinite(totalMemoryBytes) || totalMemoryBytes <= LOW_MEMORY_BYTES
      ? 2
      : totalMemoryBytes <= MID_MEMORY_BYTES
        ? 3
        : 4;
  return Math.min(byCores, byMemory);
}

// Maximum worker jobs a multi-threaded scanner (such as Semgrep `-j`) should
// spawn while `scannerConcurrency()` scanners run in parallel.
export function scannerJobs(
  cores: number = availableParallelism(),
  totalMemoryBytes: number = totalmem(),
): number {
  const safeCores = Number.isFinite(cores) && cores > 0 ? Math.floor(cores) : 1;
  const slots = scannerConcurrency(safeCores, totalMemoryBytes);
  return Math.max(1, Math.floor(safeCores / slots));
}

// Maximum concurrent AI reviewer sessions on a developer laptop:
// 3 on <= 8.5 GiB machines, 4 above 8.5 GiB.
export function reviewSessionConcurrency(
  totalMemoryBytes: number = totalmem(),
): number {
  return !Number.isFinite(totalMemoryBytes) || totalMemoryBytes <= LOW_MEMORY_BYTES ? 3 : 4;
}
