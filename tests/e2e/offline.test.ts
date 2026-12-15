import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Report } from "@openqodex/core";
import { demo, isolatedOqHome, listing, report, run, toolsHome } from "./support.js";
import { removeTempDirs } from "../temp-dirs.mjs";

afterAll(removeTempDirs);

describe("scan --offline", () => {
  let status: number | null;
  let found: Report;
  let beforePhysical: Record<string, string>;
  let afterPhysical: Record<string, string>;
  let beforeHome: Record<string, string>;
  let afterHome: Record<string, string>;
  beforeAll(() => {
    const dir = demo("offline");
    const physicalTools = join(toolsHome, "tools");
    mkdirSync(physicalTools, { recursive: true });
    const oqHome = isolatedOqHome("oq-offline-home-");
    beforePhysical = existsSync(physicalTools) ? listing(physicalTools) : {};
    beforeHome = listing(oqHome);
    status = run("offline-scan", dir, ["scan", "--offline", "--format", "json"], { tools: oqHome }).status;
    afterPhysical = existsSync(physicalTools) ? listing(physicalTools) : {};
    afterHome = listing(oqHome);
    found = report(dir);
  }, 300_000);

  it("disables the three scanners the demo needs that need the network, and says why", () => {
    expect(status).toBe(0);
    expect(found.scanners.filter((s) => s.status === "disabled").map((s) => [s.scanner, s.reason])).toEqual([
      ["semgrep", "offline, the rule packs need the network"],
      ["osv-scanner", "offline, dependency lookups are off"],
      ["kubeconform", "offline, schema downloads are off"],
    ]);
  });
  it("downloads or writes nothing in the tools folder or the scenario home", () => {
    expect(afterPhysical).toEqual(beforePhysical);
    expect(afterHome).toEqual(beforeHome);
  });
});
