// A cheap, mechanical pass over the changed paths: did this change touch a
// source code file while touching no test file? When true, the brief adds a
// one-line hint to check whether the changed behaviour is covered. It biases
// attention only; it never becomes a finding by itself.
import { fileKind, isTestFilePath } from "./file-kinds.js";

const GENERATED_DIR_SEGMENTS = new Set([
  "node_modules",
  "dist",
  "build",
  "vendor",
  "generated",
  "__generated__",
  "__snapshots__",
]);

// Is this path a code file worth reviewing (source, and not a generated
// artifact)?
export function isReviewableCodeFile(path: string): boolean {
  if (fileKind(path) !== "source") return false;
  const lower = path.toLowerCase();
  const base = lower.slice(lower.lastIndexOf("/") + 1);
  if (
    base.endsWith(".min.js") ||
    base.endsWith(".min.css") ||
    base.endsWith(".map") ||
    base.endsWith(".d.ts") ||
    base.endsWith(".pb.go") ||
    base.endsWith("_pb2.py")
  ) {
    return false;
  }
  const segments = lower.split("/");
  for (let i = 0; i < segments.length - 1; i++) {
    if (GENERATED_DIR_SEGMENTS.has(segments[i] ?? "")) return false;
  }
  return true;
}

// The name the scanners and the evidence check know the rule by.
export { isTestFilePath as isTestFile } from "./file-kinds.js";

// True when the change touched at least one source code file and no test
// file. False for a docs-only, test-only or mixed change.
export function computeMissingTestSignal(changedPaths: string[]): boolean {
  let sourceFiles = 0;
  let testFiles = 0;
  for (const path of changedPaths) {
    if (!path) continue;
    if (isTestFilePath(path)) {
      testFiles++;
      continue;
    }
    if (isReviewableCodeFile(path)) sourceFiles++;
  }
  return sourceFiles > 0 && testFiles === 0;
}
