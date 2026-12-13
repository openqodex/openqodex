// The installation record, <openqodex home>/install.json: what `init` and
// `hook install` wrote, so a later run changes or removes only what is still
// exactly as we wrote it. A developer's edit makes a thing theirs.
import { join } from "node:path";
import { readText } from "./files.js";
import { homeGuard, type Guard } from "./guarded-fs.js";

export type InstallRecord = {
  version: 1;
  // Whole files we created or replaced: skills, rules, the launcher, git hooks.
  files: { path: string; sha256: string; usesLauncher: boolean }[];
  // Hook groups merged into a JSON settings file, exactly as inserted.
  hooks: { path: string; entry: unknown; createdFile: boolean; usesLauncher: boolean }[];
  // Markdown sections between the openqodex markers, exactly as written.
  sections: { path: string; text: string; createdFile: boolean }[];
  // Lines we added to an exclude file; `repo` is the work tree that needs it.
  excludes: { file: string; line: string; repo: string }[];
  // Copies of files as they were before we changed them.
  backups: { path: string; of: string }[];
  // Runtime folders, as versions before 0.3 recorded them. Nothing reads
  // them now; uninstall clears them.
  runtimes: string[];
  // The answer to init's pre-push hook question, per repo work tree, so a
  // second init does not ask again.
  hookChoices: { repo: string; hook: "pre-push" | "none" }[];
  // The same choice keyed by canonical git common dir, so linked work trees of
  // a repository share `--hook none` even if the first work tree is gone.
  hookCommonDirs?: { commonDir: string; hook: "pre-push" | "none" }[];
  // Global Git 2.54.0+ config hook (`hook.openqodex.*`), recorded when
  // OpenQodex wrote it so uninstall and rollback remove it only while ours.
  gitConfigHook?: { path: string; command: string; createdFile?: string };
  // Marked blocks (# openqodex:start ... # openqodex:end) added to an existing
  // pre-push hook or .husky/pre-push on Git older than 2.54.0.
  hookBlocks?: { path: string; block: string; createdFile: boolean; usesLauncher: boolean }[];
  // One-time post-upgrade migration ids already completed on this home.
  postUpgradeDone?: string[];
  // Files we rewrote in place (the Day 0 .gitignore holding "*"): the
  // original bytes, and the sha256 of what we wrote, so uninstall restores them.
  migrations: { path: string; original: string; sha256: string }[];
  // The launcher's record files, as versions before 0.3 recorded them.
  // Nothing reads them now; uninstall clears them.
  pointers: string[];
  // The answer to init's team section question, per repo work tree.
  teamChoices: { repo: string; write: boolean }[];
  // Claude Code permission rules we added to a settings file's
  // permissions.allow; a rule that was there before is not listed.
  allowRules: { path: string; rule: string }[];
  // The code graph's MCP server registrations init added (src/agents/mcp.ts).
  mcp: McpRecord[];
  // Where the developer said --no-mcp: `repo` null for user scope (this
  // machine), else the repository of a project-scope init. --mcp, or an
  // uninstall there, takes the entry out; no entry means the default, on.
  mcpOff: { repo: string | null }[];
  // The agentContract (src/contract.ts) of the init that last wrote files;
  // absent in a record from before contracts. A version that reads it keeps
  // it, and so does an older one, since every field is kept on load.
  agentContract?: number;
};

// One MCP server registration. In a JSON file (`json`): the entry under
// mcpServers.openqodex exactly as written, and whether init created the file
// and the mcpServers object. In Codex's config.toml (`toml`): the marked
// block exactly as appended, whether init created the file, and whether it
// added the newline the file lacked before the block.
export type McpRecord =
  | { kind: "json"; path: string; entry: unknown; createdFile: boolean; createdKey: boolean; usesLauncher: boolean }
  | { kind: "toml"; path: string; block: string; createdFile: boolean; newline: boolean; usesLauncher: boolean };

export function emptyRecord(): InstallRecord {
  return {
    version: 1,
    files: [],
    hooks: [],
    sections: [],
    excludes: [],
    backups: [],
    runtimes: [],
    hookChoices: [],
    migrations: [],
    pointers: [],
    teamChoices: [],
    allowRules: [],
    mcp: [],
    mcpOff: [],
  };
}

export function recordPath(home: string): string {
  return join(home, "install.json");
}

export function loadRecord(home: string): InstallRecord {
  const text = readText(recordPath(home));
  if (text === null) return emptyRecord();
  let parsed: Partial<InstallRecord>;
  try {
    parsed = JSON.parse(text) as Partial<InstallRecord>;
  } catch {
    throw new Error(`${recordPath(home)} does not parse; move it aside and run again`);
  }
  return { ...emptyRecord(), ...parsed, version: 1 };
}

export function isEmpty(record: InstallRecord): boolean {
  return (
    record.files.length +
      record.hooks.length +
      record.sections.length +
      record.excludes.length +
      record.backups.length +
      record.runtimes.length +
      record.hookChoices.length +
      (record.hookCommonDirs?.length ?? 0) +
      (record.gitConfigHook !== undefined ? 1 : 0) +
      (record.hookBlocks?.length ?? 0) +
      record.migrations.length +
      record.pointers.length +
      record.teamChoices.length +
      record.allowRules.length +
      record.mcp.length +
      record.mcpOff.length ===
    0
  );
}

// Writes the record when it changed; removes it when nothing is recorded.
export function saveRecord(home: string, record: InstallRecord, before: string, guard: Guard = homeGuard(home)): void {
  const next = `${JSON.stringify(record, null, 2)}\n`;
  if (next === before) return;
  if (isEmpty(record)) guard.remove(recordPath(home));
  else guard.write(recordPath(home), next, { mode: 0o600 });
}

export function serialize(record: InstallRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

// Whether `actual` is `expected` with every openqodex@<version> pin naming
// the version the first pin in `actual` names, as sameSection does for a
// section: a project file a teammate's older or newer init wrote.
export function samePinned(expected: string, actual: string): boolean {
  const pin = /openqodex@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/;
  const at = pin.exec(actual)?.[0];
  return at === undefined ? expected === actual : expected.replace(new RegExp(pin.source, "g"), () => at) === actual;
}

// JSON with object keys sorted, so equal values compare equal.
export function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  );
}
