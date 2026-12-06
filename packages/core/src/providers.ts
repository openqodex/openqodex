// Keyed providers: a model reached over the network with an API key, beside
// the login tools (Claude Code, Codex). The safety rule, absolute:
//   1. A cloned repository can never cause the developer's code to be sent
//      to an address the developer did not choose.
//   2. A key never sits in a repository file.
// So a repository's .openqodex/config.yaml names a provider and a model
// only. The address, the key's variable and every switch live in the
// developer's own <openqodex home>/config.yaml (packages/cli/src/providers.ts
// reads it). The entry type has no field for an address or a key, and the
// parser copies only named fields, so a key the refusal below misses is
// ignored, never used. The refusal exists so a developer is told plainly.
import { OpenQodexError } from "./types.js";
import { REVIEWER_NAMES, shownValue } from "./reviewers.js";

// A provider's name: ASCII lower case, digits and `-`, so no look-alike
// letter and nothing that reads as a host, a path or a model.
export const PROVIDER_NAME = /^[a-z][a-z0-9-]{0,31}$/;

// A provider's model: it goes in the request body only, never the address.
export const PROVIDER_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;

// The built-in names. Each one's address is fixed, except litellm's: LiteLLM
// is a proxy each developer runs, so its address may be moved, and then its
// key variable must be named too. `keyOptional`: the key is sent only when
// its variable is set.
export type ProviderPreset = { name: string; baseUrl: string; keyEnv: string; keyOptional: boolean; movable: boolean };
export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  { name: "openrouter", baseUrl: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY", keyOptional: false, movable: false },
  { name: "deepseek", baseUrl: "https://api.deepseek.com", keyEnv: "DEEPSEEK_API_KEY", keyOptional: false, movable: false },
  { name: "litellm", baseUrl: "http://localhost:4000", keyEnv: "LITELLM_API_KEY", keyOptional: true, movable: true },
];

export function providerPreset(name: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((p) => p.name === name);
}

// A vendor's well-known key variable goes only to that vendor's host, over
// https on the default port.
export const VENDOR_KEYS: Readonly<Record<string, string>> = {
  OPENROUTER_API_KEY: "openrouter.ai",
  DEEPSEEK_API_KEY: "api.deepseek.com",
  ANTHROPIC_API_KEY: "api.anthropic.com",
  OPENAI_API_KEY: "api.openai.com",
  GEMINI_API_KEY: "generativelanguage.googleapis.com",
  GOOGLE_API_KEY: "generativelanguage.googleapis.com",
};

// Never a model key: tokens for other services.
export function neverAKey(name: string): boolean {
  return ["GITHUB_TOKEN", "GH_TOKEN", "NPM_TOKEN"].includes(name) || name.startsWith("AWS_");
}

export const NEVER_KEY_LINE = (name: string): string => `${name} is not a model key. Name the variable that holds this provider's key.`;

// Null when `name` may name a provider, else why not.
export function providerNameProblem(name: unknown): string | null {
  if (typeof name !== "string" || !PROVIDER_NAME.test(name)) return `a provider's name is lower case letters, digits and -, starting with a letter, at most 32 characters, not ${shownValue(name)}`;
  if (REVIEWER_NAMES.includes(name) || name === "auto" || name === "none") return `${name} is a reviewer's name, not a provider's`;
  return null;
}

// A name compared as the developer may have spelled it: `baseUrl`,
// `base_url` and `BASE-URL` are one name.
const squash = (key: string): string => key.toLowerCase().replace(/[_-]/g, "");

// What a repository file may never set under its review block or in a
// reviewer entry: an address, a key or its variable, headers, and the
// machine's own switches (a repository must not grant itself fallback).
const REFUSED = new Set(
  [
    "base_url", "api_base", "api_url", "url", "uri", "endpoint", "address", "host", "hostname", "origin", "proxy", "api",
    "headers", "header", "key", "api_key", "key_env", "key_file", "token", "secret", "auth", "authorization", "bearer", "password", "env",
    "fallback", "models", "max_output_tokens", "allow_env_proxy", "repos",
  ].map(squash),
);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// The machine's switch that turns on a reviewer such as Antigravity. Only
// the developer's own machine file may carry it.
function switchRefusal(file: string, where: string): never {
  throw new OpenQodexError([`${file} sets ${where}.`, "A repository cannot switch on a reviewer.", "Only your machine can, in ~/.openqodex/config.yaml."].join("\n"));
}

function refusal(file: string, where: string): never {
  throw new OpenQodexError(
    [`${file} sets ${where}.`, "A repository cannot set a provider's address or key.", "Define the provider in ~/.openqodex/config.yaml on your machine.", "Then name it here with provider: <name>."].join("\n"),
  );
}

// Stops a repository's config that sets a provider's address, a key or a
// machine switch, before the schema reads it (unknown keys are only warned
// about there). `data` is the file as parsed, its review block already
// under the name `review`; `where` prints a path as the developer wrote it
// (pr_review, not review). A YAML alias may share or loop one object: each
// is walked once as a severity_map and once as anything else, so the place
// it is first met never hides the other. A providers key anywhere stops the
// file, except as a label in a custom scanner's severity_map, or inside the
// hosted review's top-level probes block, which this tool never reads. So
// does allow_reviewers, the machine's switch for a reviewer such as
// Antigravity, with its own message.
export function refuseProviderKeys(data: unknown, file: string, where: (path: PropertyKey[]) => string): void {
  const seen = { labels: new Set<object>(), plain: new Set<object>() };
  const walk = (value: unknown, path: PropertyKey[]): void => {
    if (typeof value !== "object" || value === null) return;
    // A severity_map's keys are a scanner's own labels, never settings.
    const labels = !Array.isArray(value) && path.length > 0 && typeof path.at(-1) === "string" && squash(path.at(-1) as string) === "severitymap";
    const marks = labels ? seen.labels : seen.plain;
    if (marks.has(value)) return;
    marks.add(value);
    if (Array.isArray(value)) {
      value.forEach((v, i) => walk(v, [...path, i]));
      return;
    }
    for (const [k, v] of Object.entries(value)) {
      if (path.length === 0 && k === "probes") continue;
      if (!labels && squash(k) === "providers") refusal(file, where([...path, k]));
      if (!labels && squash(k) === "allowreviewers") switchRefusal(file, where([...path, k]));
      walk(v, [...path, k]);
    }
  };
  walk(data, []);
  if (!isRecord(data) || !isRecord(data.review)) return;
  const review = data.review;
  for (const k of Object.keys(review)) if (REFUSED.has(squash(k))) refusal(file, where(["review", k]));
  for (const listKey of ["reviewers", "side_by_side"]) {
    const entries = review[listKey];
    if (!Array.isArray(entries)) continue;
    entries.forEach((entry, i) => {
      if (!isRecord(entry)) return;
      for (const k of Object.keys(entry)) if (REFUSED.has(squash(k))) refusal(file, where(["review", listKey, i, k]));
    });
  }
}

// The line an entry naming `name` is passed over with when this machine has
// not set it up.
export function notSetUpLine(name: string): string {
  const preset = providerPreset(name);
  if (preset === undefined) return `${name} is not set up on this machine. This repository names it. Your machine decides its address. Add it under providers in ~/.openqodex/config.yaml, with base_url and key_env.`;
  const key = preset.keyOptional ? `Set ${preset.keyEnv} only if it needs a key.` : `Then set ${preset.keyEnv}.`;
  return `${name} is not set up on this machine. Add ${name}: under providers in ~/.openqodex/config.yaml. ${key}`;
}
