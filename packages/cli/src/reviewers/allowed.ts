// The machine's switch for any reviewer marked switched in REVIEWER_SPECS,
// off by default: `allow_reviewers: [<name>]` in the developer's own
// ~/.openqodex/config.yaml. It is read only from a home no repository can
// write (trustedProviderHome), and through FolderReader, so no link can be
// put in place between the trust check and the read. A repository's own
// config may never carry the key (core's refuseProviderKeys).
//
// Every command hands the review its drivers through machineDrivers(): a
// reviewer the switch leaves off says so from detect(), so a list passes it
// over with that line, --reviewer stops with it, and doctor and init never
// call it ready.
import { parseDocument } from "yaml";
import { FolderReader, REVIEWER_SPECS, writableByMeAlone } from "@openqodex/core";
import { DRIVERS } from "@openqodex/review";
import type { ReviewerDriver } from "@openqodex/review";
import { machineHomes, trustedProviderHome } from "../providers.js";
import type { HomeTrust, MachineHomes } from "../providers.js";

const CONFIG_MAX_BYTES = 256 * 1024;

// The reviewers that run only when the machine switches them on.
export const SWITCHED: readonly string[] = REVIEWER_SPECS.filter((s) => s.switched).map((s) => s.name);

// The line a switched-off reviewer is passed over with, as detect()'s
// missing and fix.
export function offLine(name: string): { missing: string; fix: string } {
  return { missing: `${name} is off on this machine`, fix: `turn it on with allow_reviewers: [${name}] in ~/.openqodex/config.yaml` };
}

// The names `allow_reviewers` switches on, read from the trusted home only.
// Any value but a list of names, a home that is not trusted, or a file that
// cannot be read safely: none. `trust` is the home's check, made before the
// read; a test passes its own to put a link in place between the two.
export function allowedReviewers(homes: MachineHomes = machineHomes(), trust: HomeTrust = trustedProviderHome(homes)): { on: Set<string>; trust: HomeTrust } {
  const none = { on: new Set<string>(), trust };
  if (!trust.ok || trust.rootId === undefined) return none;
  let read;
  try {
    read = new FolderReader(trust.home, (st) => writableByMeAlone(st), trust.rootId).read(["config.yaml"], CONFIG_MAX_BYTES);
  } catch {
    return none;
  }
  if (!read.ok) return none;
  let data: unknown;
  try {
    const doc = parseDocument(read.data.toString("utf8"));
    if (doc.errors.length > 0) return none;
    data = doc.toJS();
  } catch {
    return none;
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return none;
  const value = (data as Record<string, unknown>).allow_reviewers;
  if (!Array.isArray(value)) return none;
  return { on: new Set(value.filter((v): v is string => typeof v === "string")), trust };
}

// `drivers` as this machine allows them: a reviewer that needs the switch
// and does not have it is off, with its line. `switched` defaults to
// SWITCHED; tests pass a custom list to exercise the switch directly.
export function machineDrivers(drivers: readonly ReviewerDriver[] = DRIVERS, allowed: Set<string> = allowedReviewers().on, switched: readonly string[] = SWITCHED): ReviewerDriver[] {
  return drivers.map((d) => (!switched.includes(d.name) || allowed.has(d.name) ? d : { ...d, detect: async () => ({ ok: false as const, ...offLine(d.name) }) }));
}
