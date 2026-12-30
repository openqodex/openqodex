// The user config, <openqodex home>/config.yaml: what is the developer's,
// not the team's. Every command reads it through readUserConfig, so a key
// is named the same way everywhere and a typo is never taken for a default.
//
//   update: on | off              the daily check for a new release (on)
//   skip_version: <x.y.z>         a release `update --rollback` left: the
//                                 update never installs it or an older one
//   openqodex_telemetry: 0 | 1    the anonymous usage data on this machine
//                                 (1); any value but 1, true or on turns it
//                                 off (telemetry/config.ts)
//   providers: <name>: ...        the keyed providers this machine allows,
//                                 read by providers.ts from a trusted home
//                                 only
//   allow_reviewers: [<name>]     the reviewers that stay off until this
//                                 machine switches them on, read by
//                                 reviewers/allowed.ts from a trusted
//                                 home only
//   pr_comment: on | off          whether OpenQodex may comment on pull
//                                 requests or merge requests from this
//                                 machine (on)
//   gitlab_hosts: [<host>]        self-hosted GitLab host names (such as
//                                 gitlab.example.com) that openqodex comment
//                                 may post to through glab
//
// reviewer, reviewer_web, reviewer_model and reviewer_effort were read up to
// 0.23.0; each project's .openqodex/config.yaml chooses its reviewer now.
// They stay known keys, read only to name them in one warning
// (reviewers/settings.ts).
//
// A key this version does not know is named with the known key nearest to
// it in a warning, and never pauses automatic updates.
import { join } from "node:path";
import { isScalar, parseDocument, type Document } from "yaml";
import { CONFIG_KEYS, nearestName, type Config } from "@openqodex/core";
import { readText } from "./agents/files.js";

export const USER_KEYS = ["update", "reviewer", "reviewer_web", "reviewer_model", "reviewer_effort", "skip_version", "openqodex_telemetry", "providers", "allow_reviewers", "pr_comment", "gitlab_hosts"] as const;
export type UserKey = (typeof USER_KEYS)[number];

// Top-level keys that belong in the project config (.openqodex/config.yaml),
// never the machine config (~/.openqodex/config.yaml). Shared keys such as
// openqodex_telemetry stay in USER_KEYS.
const PROJECT_ONLY_KEYS: ReadonlySet<string> = new Set(
  [...CONFIG_KEYS.map((k) => k.key.split(".")[0]!), "pr_review"].filter((k) => !(USER_KEYS as readonly string[]).includes(k)),
);

export type UserConfig = {
  path: string;
  // The file's text; null when there is no file.
  raw: string | null;
  // Why the file cannot be used at all: it cannot be read, is not YAML, or
  // is not a mapping of keys to values.
  error: string | null;
  // The value of each known key, as written.
  values: Partial<Record<UserKey, unknown>>;
  // Project-config keys misplaced in the machine config: named with the
  // project path and never pause automatic updates.
  projectKeys: string[];
  // The keys this version does not know, each with the nearest known key.
  unknown: { key: string; nearest: string | null }[];
};

export function userConfigPath(home: string): string {
  return join(home, "config.yaml");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// The known key a misspelled one most likely meant (core's nearestName).
export function nearestKey(key: string, known: readonly string[] = USER_KEYS): string | null {
  return nearestName(key, known);
}

export function readUserConfig(home: string): UserConfig {
  const path = userConfigPath(home);
  const none = { values: {}, projectKeys: [], unknown: [] };
  let raw: string | null;
  try {
    raw = readText(path);
  } catch {
    return { path, raw: null, error: `${path} cannot be read`, ...none };
  }
  if (raw === null) return { path, raw, error: null, ...none };
  const doc = parseDocument(raw);
  if (doc.errors.length > 0) return { path, raw, error: `${path} does not parse as YAML`, ...none };
  const data: unknown = doc.toJS();
  if (data === null || data === undefined) return { path, raw, error: null, ...none };
  if (!isObject(data)) return { path, raw, error: `${path} is not a list of keys and values`, ...none };
  const values: Partial<Record<UserKey, unknown>> = {};
  const projectKeys: string[] = [];
  const unknown: UserConfig["unknown"] = [];
  for (const [key, value] of Object.entries(data)) {
    if ((USER_KEYS as readonly string[]).includes(key)) values[key as UserKey] = value;
    else if (PROJECT_ONLY_KEYS.has(key)) projectKeys.push(key);
    else unknown.push({ key, nearest: nearestKey(key) });
  }
  return { path, raw, error: null, values, projectKeys, unknown };
}

// One line per project-config key misplaced in the machine config.
export function projectKeysWarning(config: UserConfig, projectPath: string): string | null {
  if (config.projectKeys.length === 0) return null;
  return config.projectKeys.map((key) => `\`${key}\` belongs in the project config at ${projectPath}.`).join("\n");
}

// "unknown key reviewer-web in <path> (did you mean reviewer_web?)", or for
// more than one, "unknown keys a (did you mean b?), c in <path>".
export function unknownKeys(config: UserConfig): string | null {
  const hint = (u: UserConfig["unknown"][number]): string => (u.nearest === null ? "" : ` (did you mean ${u.nearest}?)`);
  if (config.unknown.length === 0) return null;
  if (config.unknown.length === 1) return `unknown key ${config.unknown[0]!.key} in ${config.path}${hint(config.unknown[0]!)}`;
  return `unknown keys ${config.unknown.map((u) => `${u.key}${hint(u)}`).join(", ")} in ${config.path}`;
}

// The line a command prints once for unknown keys.
export function unknownKeysWarning(config: UserConfig): string | null {
  const line = unknownKeys(config);
  return line === null ? null : `${line}: ignored`;
}

export function parsePrCommentValue(value: unknown): "on" | "off" | "unset" | "invalid" {
  if (value === undefined || value === null) return "unset";
  if (value === "on" || value === true) return "on";
  if (value === "off" || value === false) return "off";
  return "invalid";
}

// One warning line when machine pr_comment is set to something other than on or off.
export function invalidPrCommentWarning(config: UserConfig): string | null {
  if (config.error !== null) return null;
  if (parsePrCommentValue(config.values.pr_comment) !== "invalid") return null;
  return `pr_comment in ${config.path} is neither on nor off.`;
}

// Effective pull request comment switch from the project and machine configs.
// Off in either wins; an unreadable or invalid machine setting fails closed.
export function prCommentEnabled(project: Pick<Config, "prComment">, user: UserConfig): { enabled: boolean; reason: string | null } {
  if (project.prComment === false) return { enabled: false, reason: "review.pr_comment: off in project config" };
  if (user.error !== null) return { enabled: false, reason: `${user.path} cannot be used` };
  const machine = parsePrCommentValue(user.values.pr_comment);
  if (machine === "off") return { enabled: false, reason: `pr_comment: off in ${user.path}` };
  if (machine === "invalid") return { enabled: false, reason: `pr_comment in ${user.path} is neither on nor off` };
  return { enabled: true, reason: null };
}

const SAFE_GITLAB_HOST = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::(\d{1,5}))?$/;

export function parseGitLabHosts(value: unknown): { hosts: string[]; invalid: string[] } {
  if (value === undefined || value === null) return { hosts: [], invalid: [] };
  if (!Array.isArray(value)) return { hosts: [], invalid: [String(value)] };
  const hosts: string[] = [];
  const seen = new Set<string>();
  const invalid: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") {
      invalid.push(String(item));
      continue;
    }
    const normalized = item.trim().toLowerCase();
    const match = SAFE_GITLAB_HOST.exec(normalized);
    if (normalized === "" || match === null || normalized.includes("..")) {
      invalid.push(item);
      continue;
    }
    const portStr = match[1];
    if (portStr !== undefined) {
      const port = Number(portStr);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        invalid.push(item);
        continue;
      }
    }
    const hostOnly = portStr !== undefined ? normalized.slice(0, -(portStr.length + 1)) : normalized;
    if (hostOnly === "github.com") {
      invalid.push(item);
      continue;
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      hosts.push(normalized);
    }
  }
  return { hosts, invalid };
}

export function invalidGitLabHostsWarning(config: UserConfig): string | null {
  if (config.error !== null) return null;
  const { invalid } = parseGitLabHosts(config.values.gitlab_hosts);
  if (invalid.length === 0) return null;
  return `gitlab_hosts in ${config.path} must be a list of host names such as gitlab.example.com.`;
}

export function allowedGitLabHosts(user: UserConfig): Set<string> {
  if (user.error !== null) return new Set();
  const parsed = parseGitLabHosts(user.values.gitlab_hosts);
  return new Set(parsed.hosts);
}

// Makes the document a mapping, so keys can be set: a file of comments
// only, or `---` with nothing after it, keeps its comments.
export function asMapping(doc: Document): void {
  if (doc.contents === null) {
    doc.contents = doc.createNode({});
    return;
  }
  if (isScalar(doc.contents) && (doc.contents.value === null || doc.contents.value === undefined)) {
    const { commentBefore, comment } = doc.contents;
    doc.contents = doc.createNode({});
    doc.commentBefore = [doc.commentBefore, commentBefore, comment].filter((c) => c).join("\n") || null;
  }
}
