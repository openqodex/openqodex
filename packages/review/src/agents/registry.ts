// The drivers, one per row of the reviewer table (REVIEWER_SPECS in
// @openqodex/core), in its order: the order `auto` tries them in, after the
// agent running the command, passing by a row with auto: false. A new
// reviewer adds its row there and its driver here.
import { claudeDriver } from "./claude.js";
import { antigravityDriver } from "./antigravity.js";
import { codexDriver } from "./codex.js";
import { cursorDriver } from "./cursor.js";
import type { ReviewerDriver } from "./driver.js";

export const DRIVERS: readonly ReviewerDriver[] = [claudeDriver, codexDriver, antigravityDriver, cursorDriver];

// The driver of `name`, if any.
export function driverFor(name: string): ReviewerDriver | undefined {
  return DRIVERS.find((d) => d.name === name);
}
