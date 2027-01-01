// Turns targets into actions, each saying what it will do, so `init` prints
// the full plan before it writes anything. Ownership comes from the
// installation record: a thing is changed or removed only while it is still
// exactly what we wrote. In project scope a machine with no record (a
// teammate's) counts a thing as ours only when it equals the current output.
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isShippedInstructionFile } from "@openqodex/core";
import type { AgentId } from "./detect.js";
import { readText, sha256 } from "./files.js";
import { removeEmptyRepoFolders } from "./git.js";
import type { Guard } from "./guarded-fs.js";
import { isMcpJsonSetUp, isMcpTomlSetUp, planJsonInstall, planJsonRemoval, planTomlInstall, planTomlRemoval } from "./mcp.js";
import { canonical, samePinned, type InstallRecord } from "./record.js";
import type { Scope, Target } from "./targets.js";
import { fromSkillsAdd, isShippedSkill, legacyCursorRuleShas, sameSection, SECTION_END, SECTION_START, TEAM_OPENINGS } from "./targets.js";

export type Verb = "create" | "update" | "merge" | "append" | "replace" | "remove" | "restore" | "skip" | "keep" | "refuse";

export type Action = {
  verb: Verb;
  path: string;
  note: string;
  agent?: AgentId;
  // Set when the thing could not be handled; init exits 2 after the rest.
  failed?: boolean;
  // The bytes the plan was built from; the write is refused if they changed.
  guard?: { path: string; before: string | null };
  // Absent for skip, keep and refuse.
  apply?: () => void | Promise<void>;
};

// `guard`: the one way this run writes, renames and deletes (guarded-fs.ts).
export type Ctx = { record: InstallRecord; scope: Scope; repoRoot: string | null; guard: Guard };

type Settings = {
  hooks?: { PreToolUse?: unknown[]; [k: string]: unknown };
  permissions?: { allow?: unknown[]; [k: string]: unknown };
  [k: string]: unknown;
};

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Parses a settings file and checks the parts we touch have the shape the
// agent expects. Returns the reason when the file must be left alone.
function parseSettings(text: string): Settings | string {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return "does not parse as JSON";
  }
  if (!isObject(data)) return "is not a JSON object";
  if (data.permissions !== undefined) {
    if (!isObject(data.permissions)) return '"permissions" is not an object';
    if (data.permissions.allow !== undefined && !Array.isArray(data.permissions.allow)) return '"permissions.allow" is not a list';
  }
  if (data.hooks !== undefined) {
    if (!isObject(data.hooks)) return '"hooks" is not an object';
    const pre = data.hooks.PreToolUse;
    if (pre !== undefined && !Array.isArray(pre)) return '"hooks.PreToolUse" is not a list';
  }
  return data as Settings;
}

function commandsOf(group: unknown): string[] {
  if (!isObject(group) || !Array.isArray(group.hooks)) return [];
  return group.hooks.filter(isObject).map((h) => h.command).filter((c): c is string => typeof c === "string");
}

// Removes the groups equal to any of `entries`; drops lists and objects left
// empty by it. Returns how many were removed.
function removeGroups(data: Settings, entries: unknown[]): number {
  const pre = data.hooks?.PreToolUse;
  if (!pre) return 0;
  const keys = new Set(entries.map(canonical));
  const kept = pre.filter((g) => !keys.has(canonical(g)));
  const removed = pre.length - kept.length;
  if (removed === 0) return 0;
  if (kept.length > 0) data.hooks!.PreToolUse = kept;
  else delete data.hooks!.PreToolUse;
  if (Object.keys(data.hooks!).length === 0) delete data.hooks;
  return removed;
}

// Removes one entry of each rule from permissions.allow; drops the list and
// the object when left empty.
function removeAllow(data: Settings, rules: string[]): void {
  const allow = data.permissions?.allow;
  if (!allow) return;
  const left = [...allow];
  for (const rule of rules) {
    const i = left.indexOf(rule);
    if (i !== -1) left.splice(i, 1);
  }
  if (left.length > 0) data.permissions!.allow = left;
  else delete data.permissions!.allow;
  if (Object.keys(data.permissions!).length === 0) delete data.permissions;
}

// The permission rules init added to this settings file. Only user scope
// has them, so the record always knows them.
function ourRules(ctx: Ctx, path: string): string[] {
  return ctx.record.allowRules.filter((r) => r.path === path).map((r) => r.rule);
}

// What this process wrote to each settings file. The hook and the permission
// rules share settings.json: the rules' action, applied right after the hook's,
// accepts the file as the plan saw it or as the hook's action left it, and
// refuses anything else, as every other action's guard does.
const writtenThisRun = new Map<string, string | null>();

// A file the developer owns keeps its own mode; a new one gets `mode`.
function writeSettings(g: Guard, path: string, text: string, mode?: number): void {
  g.write(path, text, { mode, keepMode: true });
  writtenThisRun.set(path, text);
}

function removeSettings(g: Guard, path: string): void {
  removeFile(g, path);
  writtenThisRun.set(path, null);
}

function unchangedSincePlan(path: string, before: string | null): string | null {
  const now = readText(path);
  if (now !== before && !(writtenThisRun.has(path) && writtenThisRun.get(path) === now)) {
    throw new Error(`changed while init was running, nothing written to ${path}`);
  }
  return now;
}

// Removes the file (a link as itself), then its folder when the folder is
// named openqodex and is left empty (the skill folder).
function removeFile(g: Guard, path: string): void {
  g.remove(path);
  if (basename(dirname(path)) === "openqodex") g.removeEmptyFolder(dirname(path));
}

function sectionBounds(text: string): { start: number; end: number } | null {
  const start = text.indexOf(SECTION_START);
  if (start === -1) return null;
  const endAt = text.indexOf(SECTION_END, start);
  if (endAt === -1) return null;
  return { start, end: endAt + SECTION_END.length };
}

function setFile(record: InstallRecord, path: string, content: string, usesLauncher = false): void {
  record.files = record.files.filter((f) => f.path !== path);
  record.files.push({ path, sha256: sha256(content), usesLauncher });
}

type FileTarget = Extract<Target, { kind: "file" }>;
type SectionTarget = Extract<Target, { kind: "md-section" }>;

// Whether a recorded file is this target's. Two scopes write one path in a
// repository (the user-scope Cursor rule calls the launcher, the
// project-scope one does not), so an in-repo file matches by that too. A
// file outside the repository matches by path: versions before 0.3.0
// recorded every file without the launcher. So did their user-scope Cursor
// rule, the project rule of that version, which either scope may remove.
function sameFile(f: InstallRecord["files"][number], t: FileTarget): boolean {
  return f.path === t.path && (!t.inRepo || Boolean(f.usesLauncher) === Boolean(t.usesLauncher) || (Boolean(t.usesLauncher) && isLegacyRule(f)));
}

function isLegacyRule(f: InstallRecord["files"][number]): boolean {
  return !f.usesLauncher && legacyCursorRuleShas().has(f.sha256);
}

function dropFile(record: InstallRecord, t: FileTarget): void {
  record.files = record.files.filter((f) => !sameFile(f, t));
}

// The team section shares the markers and a repository's CLAUDE.md and
// AGENTS.md with a project-scope agent's own section, but is the team's,
// never an agent's: a section is told apart by how it opens.
function isTeamSection(section: string): boolean {
  const at = section.indexOf(SECTION_START);
  const inside = at === -1 ? "" : section.slice(at + SECTION_START.length).replace(/^\r?\n/, "");
  return at !== -1 && TEAM_OPENINGS.some((o) => inside.startsWith(o));
}

function sameSectionEntry(s: InstallRecord["sections"][number], t: SectionTarget): boolean {
  return s.path === t.path && isTeamSection(s.text) === isTeamSection(t.section);
}

// The recorded file entry when the file on disk is still what we wrote.
export function ownedFile(record: InstallRecord, path: string, text: string | null): boolean {
  const rec = record.files.find((f) => f.path === path);
  return rec !== undefined && text !== null && sha256(text) === rec.sha256;
}

// Every target, whatever its scope, is refused when its path runs through a
// link the repository holds or lands outside every folder init writes
// (guarded-fs.ts); every write checks again when it lands.
function checkRepoPath(t: Target, ctx: Ctx): void {
  ctx.guard.check(t.path);
}

// A markdown file, in the repository or not, goes through the guard like
// every other file.
function writeMarkdown(t: Target, ctx: Ctx, content: string): void {
  ctx.guard.write(t.path, content, { keepMode: true });
}

function removeMarkdown(t: Target, ctx: Ctx): void {
  removeFile(ctx.guard, t.path);
}

export function planInstall(t: Target, ctx: Ctx): Action {
  const { record } = ctx;
  checkRepoPath(t, ctx);
  const before = readText(t.path);
  const base = { path: t.path, agent: t.agent, guard: { path: t.path, before } };
  switch (t.kind) {
    case "file": {
      const write = (): void => {
        ctx.guard.write(t.path, t.content, { keepMode: true });
        setFile(record, t.path, t.content, t.usesLauncher);
      };
      if (before === null) return { ...base, verb: "create", note: t.label, apply: write };
      if (before === t.content) return { ...base, verb: "skip", note: `${t.label} already present` };
      // User-scope init leaves a project-scope rule in the repository alone,
      // whether recorded on this machine or committed by a teammate.
      const rec = record.files.find((f) => f.path === t.path);
      if (ctx.scope === "user" && t.inRepo) {
        if (rec !== undefined && sameFile(rec, t) && sha256(before) === rec.sha256) {
          return { ...base, verb: "update", note: t.label, apply: write };
        }
        if (
          (rec !== undefined && !sameFile(rec, t) && sha256(before) === rec.sha256) ||
          (t.skillRunner === undefined && isShippedInstructionFile(before, "project"))
        ) {
          return { ...base, verb: "keep", note: `${t.label}: a project-scope rule is already there; left as it is` };
        }
      } else if (ownedFile(record, t.path, before)) {
        return { ...base, verb: "update", note: t.label, apply: write };
      }
      // A skill as some version shipped it (npx skills add copies it as it
      // is) is ours: left in place it would never update. An edited one is not.
      if (t.skillRunner !== undefined && isShippedSkill(before, t.skillRunner)) {
        return { ...base, verb: "replace", note: `${t.label}, in place of a copy of the shipped skill, which never updates`, apply: write };
      }
      const recorded = rec !== undefined;
      return {
        ...base,
        verb: "keep",
        note: recorded ? `${t.label} was edited after install; left as it is` : `${t.label}: a file with other content is there; left alone`,
      };
    }
    case "hook-json": {
      const recs = record.hooks.filter((h) => h.path === t.path);
      const entry = { path: t.path, entry: t.group, usesLauncher: t.usesLauncher };
      if (before === null) {
        return {
          ...base,
          verb: "create",
          note: t.label,
          apply: () => {
            writeSettings(ctx.guard, t.path, json({ hooks: { PreToolUse: [t.group] } }), t.inRepo ? 0o644 : 0o600);
            record.hooks.push({ ...entry, createdFile: true });
          },
        };
      }
      const data = parseSettings(before);
      if (typeof data === "string") {
        return { ...base, verb: "refuse", failed: true, note: `${t.label}: the file ${data}; left untouched, fix it and run init again` };
      }
      const groups = data.hooks?.PreToolUse ?? [];
      const current = canonical(t.group);
      if (groups.some((g) => canonical(g) === current)) {
        // Exactly what we would write: ours, recorded or not.
        if (!recs.some((r) => canonical(r.entry) === current)) record.hooks.push({ ...entry, createdFile: false });
        return { ...base, verb: "skip", note: `${t.label} already present` };
      }
      const oldIndex = groups.findIndex((g) => recs.some((r) => canonical(r.entry) === canonical(g)));
      if (oldIndex !== -1) {
        const old = recs.find((r) => canonical(r.entry) === canonical(groups[oldIndex]))!;
        groups[oldIndex] = t.group;
        return {
          ...base,
          verb: "update",
          note: `${t.label}, replacing the one an earlier openqodex wrote`,
          apply: () => {
            writeSettings(ctx.guard, t.path, json(data));
            record.hooks = record.hooks.filter((r) => r !== old);
            record.hooks.push({ ...entry, createdFile: old.createdFile });
          },
        };
      }
      const ourCommands = new Set([...commandsOf(t.group), ...recs.flatMap((r) => commandsOf(r.entry))]);
      if (groups.some((g) => commandsOf(g).some((c) => ourCommands.has(c)))) {
        return { ...base, verb: "keep", note: `${t.label} was edited after install; left as it is` };
      }
      data.hooks ??= {};
      data.hooks.PreToolUse = [...groups, t.group];
      const hasBackup = record.backups.some((b) => b.of === t.path);
      return {
        ...base,
        verb: "merge",
        note: `${t.label}, other settings kept${hasBackup ? "" : ` (the file as it was is saved beside it as ${basename(t.path)}.openqodex.bak)`}`,
        apply: () => {
          if (!hasBackup) record.backups.push({ path: ctx.guard.backup(t.path, before), of: t.path });
          writeSettings(ctx.guard, t.path, json(data));
          record.hooks.push({ ...entry, createdFile: false });
        },
      };
    }
    case "allow-rules": {
      const data = before === null ? {} : parseSettings(before);
      if (typeof data === "string") return { ...base, verb: "refuse", failed: true, note: `${t.label}: the file ${data}; left untouched` };
      const have = (data.permissions?.allow ?? []) as unknown[];
      const wanted = t.rules;
      // Rules an earlier version granted and this one does not: removed while
      // still there as recorded. A rule the record does not name is never touched.
      const recorded = ourRules(ctx, t.path);
      const stale = recorded.filter((r) => !wanted.includes(r));
      const staleThere = stale.filter((r) => have.includes(r));
      const missing = wanted.filter((r) => !have.includes(r));
      const forgetStale = (gone: string[]): void => {
        record.allowRules = record.allowRules.filter((r) => r.path !== t.path || !gone.includes(r.rule));
      };
      if (missing.length === 0 && staleThere.length === 0) {
        forgetStale(stale);
        return { ...base, verb: "skip", note: t.rules.length > 0 ? `${t.label} already present` : `${t.label}: none in project scope` };
      }
      const parts = [
        ...(missing.length > 0 ? [`Claude Code runs these review commands without asking: ${missing.join(", ")}`] : []),
        ...(staleThere.length > 0 ? [`no longer allowed: ${staleThere.join(", ")}`] : []),
      ];
      // No guard field: the hook's action writes the same file just before.
      // unchangedSincePlan does the guard's work at write time.
      return {
        path: t.path,
        agent: t.agent,
        verb: recorded.length > 0 ? "update" : "merge",
        note: `${t.label}: ${parts.join("; ")}`,
        apply: () => {
          const text = unchangedSincePlan(t.path, before);
          const now = text === null ? {} : parseSettings(text);
          if (typeof now === "string") throw new Error(`the file ${now}`);
          const goneNow = recorded.filter((r) => !wanted.includes(r));
          removeAllow(now, goneNow.filter((r) => ((now.permissions?.allow ?? []) as unknown[]).includes(r)));
          const allow = (now.permissions?.allow ?? []) as unknown[];
          const add = wanted.filter((r) => !allow.includes(r));
          if (add.length > 0) now.permissions = { ...now.permissions, allow: [...allow, ...add] };
          writeSettings(ctx.guard, t.path, json(now), t.inRepo ? 0o644 : 0o600);
          forgetStale(goneNow);
          for (const rule of add) record.allowRules.push({ path: t.path, rule });
        },
      };
    }
    case "md-section": {
      const rec = record.sections.find((s) => sameSectionEntry(s, t));
      const createdBefore = record.sections.some((s) => s.path === t.path && s.createdFile);
      const section = t.section;
      const remember = (createdFile: boolean): void => {
        const keepCreated = createdFile || record.sections.some((s) => s.path === t.path && s.createdFile);
        record.sections = record.sections.filter((s) => !sameSectionEntry(s, t));
        record.sections.push({ path: t.path, text: section, createdFile: keepCreated });
      };
      if (before === null) {
        return {
          ...base,
          verb: "create",
          note: t.label,
          apply: () => {
            writeMarkdown(t, ctx, `${section}\n`);
            remember(true);
          },
        };
      }
      const at = sectionBounds(before);
      if (at === null) {
        const joined = before === "" ? `${section}\n` : `${before}${before.endsWith("\n") ? "\n" : "\n\n"}${section}\n`;
        return {
          ...base,
          verb: "append",
          note: `${t.label} section`,
          apply: () => {
            writeMarkdown(t, ctx, joined);
            remember(false);
          },
        };
      }
      const existing = before.slice(at.start, at.end);
      if (existing === section) {
        if (!rec || (createdBefore && !rec.createdFile)) remember(createdBefore);
        return { ...base, verb: "skip", note: `${t.label} section already present` };
      }
      // Team section wins on disk when both user-scope team instructions and a
      // project-scope agent section share the same file (AGENTS.md / CLAUDE.md).
      if (!isTeamSection(section) && isTeamSection(existing)) {
        if (!rec || rec.text !== section || (createdBefore && !rec.createdFile)) remember(createdBefore);
        return { ...base, verb: "skip", note: "the team review section is already there" };
      }
      if ((rec && existing === rec.text) || t.replaces?.some((r) => sameSection(existing, r))) {
        const replaced = before.slice(0, at.start) + section + before.slice(at.end);
        return {
          ...base,
          verb: "replace",
          note: `${t.label} section`,
          apply: () => {
            writeMarkdown(t, ctx, replaced);
            if (isTeamSection(section) && !isTeamSection(existing) && !record.sections.some((s) => s.path === t.path && !isTeamSection(s.text))) {
              record.sections.push({ path: t.path, text: existing, createdFile: false });
            }
            remember(rec?.createdFile ?? createdBefore);
          },
        };
      }
      return { ...base, verb: "keep", note: `${t.label} section was edited; left as it is` };
    }
    case "mcp-json":
      return planJsonInstall(t, ctx, before);
    case "mcp-toml":
      return planTomlInstall(t, ctx, before);
  }
}

// What is at a path, read the way init would write it: through the guard,
// so a path through a link the repository holds, or outside every folder
// init writes, holds nothing of ours. A link at the last name is followed
// (a settings file kept in a dotfiles folder). A regular file is opened
// without blocking (a named pipe cannot hold the open) and without
// following a link, and its text returned.
type Probe = { text: string } | "missing" | "dir" | "special" | "unreadable";

function probeRead(guard: Guard, path: string): Probe {
  let w: ReturnType<Guard["check"]>;
  try {
    w = guard.check(path, true);
  } catch {
    return "missing";
  }
  if (w.stat === null) return "missing";
  if (w.stat.isDirectory()) return "dir";
  if (!w.stat.isFile()) return "special";
  let fd: number;
  try {
    fd = openSync(join(w.dir, w.final), constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  } catch {
    return "unreadable";
  }
  try {
    return fstatSync(fd).isFile() ? { text: readFileSync(fd, "utf8") } : "special";
  } catch {
    return "unreadable";
  } finally {
    closeSync(fd);
  }
}

// `other`: the target is asked about for the other scope, where a record
// entry either scope may hold is no evidence (isTargetSetUp).
function isRecorded(t: Exclude<Target, { kind: "allow-rules" }>, record: InstallRecord, other: boolean): boolean {
  switch (t.kind) {
    case "file":
      return record.files.some((f) => sameFile(f, t) && !(other && isLegacyRule(f)));
    case "md-section":
      return record.sections.some((s) => sameSectionEntry(s, t));
    case "hook-json":
      return record.hooks.some((h) => h.path === t.path);
    case "mcp-json":
      return record.mcp.some((m) => m.path === t.path && m.kind === "json");
    case "mcp-toml":
      return record.mcp.some((m) => m.path === t.path && m.kind === "toml");
  }
}

// Whether OpenQodex's part of `t` is on disk, exactly as init wrote it.
// Uninstall asks it of the agents that stay (init.ts). Ours is what the
// record says init wrote and is still unchanged; in project scope also
// what some version ships for the team (a teammate's machine has no
// record, and a `git pull` brings another version's files). A foreign or
// edited file, a folder, or a file `npx skills add` copied is not. A file
// the record names that cannot be read, or is not a regular file, counts
// as there, so a doubt keeps a shared file.
// `evidence` "other": asked by an uninstall in the other scope. Only a
// target this machine's record holds counts then: files a teammate
// committed say nothing about this machine, and a rule either scope may
// have recorded says nothing about either. A recorded project file then
// counts as any version shipped it (a `git pull` moves the version).
export function isTargetSetUp(t: Target, record: InstallRecord, scope: Scope, guard: Guard, evidence: "own" | "other" = "own"): boolean {
  if (t.kind === "allow-rules") return false;
  const other = evidence === "other";
  const recorded = isRecorded(t, record, other);
  if ((scope === "user" || other) && !recorded) return false;
  const read = probeRead(guard, t.path);
  if (read === "missing" || read === "dir") return false;
  if (read === "special" || read === "unreadable") return recorded;
  const { text } = read;
  const project = scope === "project";
  switch (t.kind) {
    case "file": {
      const rec = record.files.find((f) => sameFile(f, t) && !(other && isLegacyRule(f)));
      if (rec !== undefined && sha256(text) === rec.sha256) return true;
      if (!project) return false;
      if (text === t.content) return true;
      return t.skillRunner !== undefined ? !fromSkillsAdd(text) && isShippedSkill(text, t.skillRunner) : isShippedInstructionFile(text, "project");
    }
    case "md-section": {
      const at = sectionBounds(text);
      if (at === null) return false;
      const existing = text.slice(at.start, at.end);
      const rec = record.sections.find((s) => sameSectionEntry(s, t));
      if (rec !== undefined && existing === rec.text) return true;
      return project && (existing === t.section || (t.replaces ?? []).some((r) => sameSection(existing, r)));
    }
    case "hook-json": {
      const data = parseSettings(text);
      if (typeof data === "string") return recorded;
      const groups = data.hooks?.PreToolUse ?? [];
      const recs = record.hooks.filter((h) => h.path === t.path).map((h) => canonical(h.entry));
      if (groups.some((g) => recs.includes(canonical(g)))) return true;
      return project && groups.some((g) => samePinned(canonical(t.group), canonical(g)));
    }
    case "mcp-json": {
      const rec = record.mcp.find((m) => m.path === t.path && m.kind === "json");
      if (rec?.kind === "json" && isMcpJsonSetUp(text, t.entry, rec)) return true;
      return project && isMcpJsonSetUp(text, t.entry);
    }
    case "mcp-toml": {
      const rec = record.mcp.find((m) => m.path === t.path && m.kind === "toml");
      if (rec?.kind === "toml" && isMcpTomlSetUp(text, t.block, rec)) return true;
      return project && isMcpTomlSetUp(text, t.block);
    }
  }
}

// Null when there is nothing of ours there.
export function planUninstall(t: Target, ctx: Ctx): Action | null {
  const { record, scope } = ctx;
  checkRepoPath(t, ctx);
  const before = readText(t.path);
  const base = { path: t.path, agent: t.agent, guard: { path: t.path, before } };
  switch (t.kind) {
    case "file": {
      const rec = record.files.find((f) => sameFile(f, t));
      const ours = rec ? before !== null && sha256(before) === rec.sha256 : scope === "project" && before === t.content;
      if (before === null || (!ours && !rec)) {
        dropFile(record, t);
        return null;
      }
      if (!ours) {
        dropFile(record, t);
        return { ...base, verb: "keep", note: `${t.label} was edited after install; left in place` };
      }
      return {
        ...base,
        verb: "remove",
        note: t.label,
        apply: () => {
          removeFile(ctx.guard, t.path);
          if (t.inRepo && ctx.repoRoot !== null) removeEmptyRepoFolders(ctx.guard, dirname(t.path), ctx.repoRoot);
          dropFile(record, t);
        },
      };
    }
    case "hook-json": {
      const recs = record.hooks.filter((h) => h.path === t.path);
      const forget = (): void => {
        record.hooks = record.hooks.filter((h) => h.path !== t.path);
      };
      if (before === null) {
        forget();
        return null;
      }
      const data = parseSettings(before);
      if (typeof data === "string") {
        return recs.length > 0 || scope === "project"
          ? { ...base, verb: "refuse", failed: true, note: `${t.label}: the file ${data}; left untouched` }
          : null;
      }
      const candidates = [...recs.map((r) => r.entry), ...(recs.length === 0 && scope === "project" ? [t.group] : [])];
      // Our permission rules in the same file go too, so the file can match
      // its copy from before install.
      removeAllow(data, ourRules(ctx, t.path));
      if (removeGroups(data, candidates) === 0) {
        forget();
        return recs.length > 0 ? { ...base, verb: "keep", note: `${t.label} was edited after install; left in place` } : null;
      }
      const backup = record.backups.find((b) => b.of === t.path);
      const backupText = backup ? readText(backup.path) : null;
      const backupData = backupText === null ? null : parseSettings(backupText);
      const dropBackup = (): void => {
        record.backups = record.backups.filter((b) => b !== backup);
      };
      if (backup && backupText !== null && typeof backupData !== "string" && canonical(backupData) === canonical(data)) {
        return {
          ...base,
          verb: "restore",
          note: `${t.label} removed; the file is back as it was before install`,
          apply: () => {
            writeSettings(ctx.guard, t.path, backupText);
            ctx.guard.remove(backup.path);
            dropBackup();
            forget();
          },
        };
      }
      const created = recs.length > 0 ? recs.some((r) => r.createdFile) : scope === "project";
      if (created && Object.keys(data).length === 0) {
        return {
          ...base,
          verb: "remove",
          note: `${t.label} (init created this file)`,
          apply: () => {
            removeSettings(ctx.guard, t.path);
            forget();
          },
        };
      }
      return {
        ...base,
        verb: "update",
        note: `${t.label} removed, other settings kept${backup ? ` (the copy from before install stays at ${backup.path})` : ""}`,
        apply: () => {
          writeSettings(ctx.guard, t.path, json(data));
          dropBackup();
          forget();
        },
      };
    }
    case "allow-rules": {
      const rules = ourRules(ctx, t.path);
      const forget = (): void => {
        record.allowRules = record.allowRules.filter((r) => r.path !== t.path);
      };
      if (rules.length === 0 || before === null) {
        forget();
        return null;
      }
      const data = parseSettings(before);
      if (typeof data === "string") return { ...base, verb: "refuse", failed: true, note: `${t.label}: the file ${data}; left untouched` };
      if (!rules.some((r) => (data.permissions?.allow ?? []).includes(r))) {
        forget();
        return null;
      }
      const created = record.hooks.some((h) => h.path === t.path && h.createdFile);
      return {
        path: t.path,
        agent: t.agent,
        verb: "update",
        note: `${t.label} removed: ${rules.join(", ")}`,
        apply: () => {
          const text = unchangedSincePlan(t.path, before);
          const now = text === null ? null : parseSettings(text);
          if (typeof now === "string") throw new Error(`the file ${now}`);
          // The hook's removal may already have taken the rules out, or put
          // the file back as it was: then there is nothing to write.
          if (now !== null && rules.some((r) => (now.permissions?.allow ?? []).includes(r))) {
            removeAllow(now, rules);
            if (created && Object.keys(now).length === 0) removeSettings(ctx.guard, t.path);
            else writeSettings(ctx.guard, t.path, json(now));
          }
          forget();
        },
      };
    }
    case "md-section": {
      const rec = record.sections.find((s) => sameSectionEntry(s, t));
      const other = record.sections.find((s) => s.path === t.path && !sameSectionEntry(s, t));
      const forget = (): void => {
        record.sections = record.sections.filter((s) => !sameSectionEntry(s, t));
      };
      const at = before === null ? null : sectionBounds(before);
      if (before === null || at === null) {
        forget();
        return null;
      }
      const existing = before.slice(at.start, at.end);
      // If the other owner's section is on disk (for example the team section
      // stays while a project-scope agent uninstalls), forget our entry only.
      if (isTeamSection(existing) !== isTeamSection(t.section)) {
        forget();
        return null;
      }
      const ours = rec
        ? existing === rec.text
        : scope === "project"
          ? existing === t.section
          : !t.inRepo && (existing === t.section || (t.replaces ?? []).some((r) => sameSection(existing, r)));
      if (!ours) {
        forget();
        return rec ? { ...base, verb: "keep", note: `${t.label} section was edited; left in place` } : null;
      }
      if (other !== undefined) {
        const swapped = before.slice(0, at.start) + other.text + before.slice(at.end);
        return {
          ...base,
          verb: "update",
          note: `${t.label} section replaced with remaining setup`,
          apply: () => {
            writeMarkdown(t, ctx, swapped);
            forget();
          },
        };
      }
      let head = before.slice(0, at.start);
      let tail = before.slice(at.end);
      if (tail.startsWith("\n")) tail = tail.slice(1);
      if (tail === "" && head.endsWith("\n\n")) head = head.slice(0, -1);
      else if (head === "" && tail.startsWith("\n")) tail = tail.slice(1);
      else if (head.endsWith("\n\n") && tail.startsWith("\n")) tail = tail.slice(1);
      const rest = head + tail;
      const created = rec ? rec.createdFile : scope === "project";
      if (rest.trim() === "" && created) {
        return {
          ...base,
          verb: "remove",
          note: `${t.label} (only our section was in it)`,
          apply: () => {
            removeMarkdown(t, ctx);
            forget();
          },
        };
      }
      return {
        ...base,
        verb: "update",
        note: `${t.label} section removed`,
        apply: () => {
          writeMarkdown(t, ctx, rest);
          forget();
        },
      };
    }
    case "mcp-json":
      return planJsonRemoval(t, ctx, before, false);
    case "mcp-toml":
      return planTomlRemoval(t, ctx, before, false);
  }
}

// --no-mcp: removes the code graph's MCP server where the record says init
// added it, and nothing a record does not name, in either scope. Null when
// there is nothing of ours there.
export function planMcpOff(t: Extract<Target, { kind: "mcp-json" | "mcp-toml" }>, ctx: Ctx): Action | null {
  checkRepoPath(t, ctx);
  const before = readText(t.path);
  return t.kind === "mcp-json" ? planJsonRemoval(t, ctx, before, true) : planTomlRemoval(t, ctx, before, true);
}

