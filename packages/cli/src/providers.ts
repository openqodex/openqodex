// Keyed providers on the developer's machine: the `providers` block of
// <openqodex home>/config.yaml, read only from a folder no repository can
// write, and what a repository's `provider:` entry resolves to here. The
// repository names a provider and a model; this machine alone decides the
// address, the key's variable and every switch (core's providers.ts holds
// the presets and the repository side).
//
//   providers:
//     openrouter:                    a preset, switched on (also {} or true)
//     work-llm:                      the developer's own address
//       base_url: https://llm.example.com/v1
//       key_env: WORK_LLM_KEY        or none, for an address with no key
//       max_output_tokens: 16000     default 8192
//       fallback: true               may take over from another reviewer
//       models: ["deepseek/*"]       only these models; left out: any
//       repos: ["~/work/*"]          only these repositories; left out: any
//       allow_env_proxy: true        a proxy from the environment is allowed
import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import type { BigIntStats, Stats } from "node:fs";
import { userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { isMap, isNode, parseDocument } from "yaml";
import { FolderReader, NEVER_KEY_LINE, PROVIDER_MODEL, VENDOR_KEYS, neverAKey, nearestName, notSetUpLine, providerNameProblem, providerPreset, shownValue, writableByMeAlone } from "@openqodex/core";
import type { Id } from "@openqodex/core";
import { openqodexHomeDir } from "./launcher.js";

// The folder the tool calls its home (OPENQODEX_HOME, else $HOME/.openqodex),
// and the account's home as the operating system records it, which no
// variable moves.
export type MachineHomes = { home: string; account: string };

export function machineHomes(): MachineHomes {
  return { home: openqodexHomeDir(), account: userInfo().homedir };
}

export type ProviderDefinition = {
  name: string;
  baseUrl: string;
  // The host and port the key and the code go to, as a person reads it.
  host: string;
  // Null: no key is sent.
  keyEnv: string | null;
  // The key is sent only when its variable is set (the litellm preset).
  keyOptional: boolean;
  maxOutputTokens: number;
  fallback: boolean;
  models: string[] | null;
  repos: string[] | null;
  allowEnvProxy: boolean;
};

export type HomeTrust = { ok: true; home: string; rootId?: Id } | { ok: false; home: string; why: string; parent?: string };

export type MachineProviders = {
  trust: HomeTrust;
  definitions: Map<string, ProviderDefinition>;
  // A provider written but not usable, and why.
  problems: Map<string, string>;
  // Why the providers block as a whole cannot be read.
  fileProblem: string | null;
};

export const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
const CONFIG_MAX_BYTES = 256 * 1024;
const KNOWN = ["base_url", "key_env", "max_output_tokens", "fallback", "models", "repos", "allow_env_proxy"];
const KEY_WORDS = ["key", "api_key", "apikey", "token", "secret"];
const KEY_IN_FILE = "A key is never stored in this file. Put it in an environment variable. Name the variable in key_env.";
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const inside = (path: string, folder: string): boolean => path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
const realOr = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

// What is at `path`: undefined when nothing is, null when a part of the
// path above it is a file.
function entryAt(path: string): Stats | undefined | null {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOTDIR") return null;
    throw e;
  }
}

// Whether a folder from `path` up to the disk root holds a `.git` entry:
// the repository under review, a sibling clone, a worktree, a submodule and
// a review snapshot all do.
export function inGitWorkTree(path: string): boolean {
  for (const start of new Set([resolve(path), realOr(path)])) {
    for (let at = start; ; at = dirname(at)) {
      if (entryAt(join(at, ".git"))) return true;
      if (dirname(at) === at) break;
    }
  }
  return false;
}

// The folder provider definitions may be read from. The account's own
// .openqodex always; a moved home (OPENQODEX_HOME or HOME) only outside
// every git work tree and outside the account's review snapshots. In both
// cases the folder and config.yaml are reached with no link, owned by this
// user and writable by no one else. A clone can place files only in its own
// work tree, and OpenQodex copies them only into its snapshots, so a file
// that passes is the developer's own word.
// A folder on the way that cannot be opened leaves the home unchecked, so
// keyed providers are off and a login reviewer still reviews.
type ParentStat = { uid: number | bigint; mode: number | bigint; isSymbolicLink(): boolean; isDirectory(): boolean };

// Parent folders above a moved `home` may be owned by root as well as this user
// (e.g. /, /Users, /home, /tmp). Group- or world-writable directories like
// /tmp require the sticky bit so other accounts cannot rename or swap `home`.
function parentTrustProblem(st: ParentStat, myUid: number | undefined): string | null {
  if (st.isSymbolicLink()) {
    if (myUid !== undefined && Number(st.uid) !== myUid && Number(st.uid) !== 0) return "is not owned by you";
    return null;
  }
  if (!st.isDirectory()) return "is not a folder";
  if (myUid === undefined) return null;
  const uid = Number(st.uid);
  if (uid !== myUid && uid !== 0) return "is not owned by you";
  const mode = Number(st.mode);
  if ((mode & 0o022) !== 0 && (mode & 0o1000) === 0) return "is writable by other users";
  return null;
}

const MAX_SYMLINK_HOPS = 40;

// Walk every component from the filesystem root to `dirname(home)`, expanding
// each symbolic link one step at a time so every intermediate link and every
// ancestor of every intermediate target is checked.
function ancestorDirs(home: string): string[] {
  const parents = new Set<string>();
  const split = (p: string): { root: string; parts: string[] } => {
    const root = parse(p).root;
    return { root, parts: p.slice(root.length).split(/[\\/]+/).filter(Boolean) };
  };
  let { root: cur, parts } = split(dirname(home));
  parents.add(cur);
  let hops = 0;
  while (parts.length > 0) {
    const part = parts.shift()!;
    const next = join(cur, part);
    parents.add(next);
    const st = lstatSync(next, { throwIfNoEntry: false });
    if (st === undefined) {
      cur = next;
      continue;
    }
    if (st.isSymbolicLink()) {
      if (++hops > MAX_SYMLINK_HOPS) throw new Error("too many symbolic links");
      const target = resolve(cur, readlinkSync(next));
      const expanded = split(target);
      cur = expanded.root;
      parents.add(cur);
      parts = [...expanded.parts, ...parts];
      continue;
    }
    cur = next;
  }
  return [...parents];
}

export function trustedProviderHome(homes: MachineHomes = machineHomes()): HomeTrust {
  try {
    return homeTrust(homes);
  } catch {
    return { ok: false, home: resolve(homes.home), why: "could not be checked" };
  }
}

function homeTrust(homes: MachineHomes): HomeTrust {
  const home = resolve(homes.home);
  const own = resolve(homes.account, ".openqodex");
  const no = (why: string, parent?: string): HomeTrust => ({ ok: false, home, why, ...(parent !== undefined ? { parent } : {}) });
  const at = entryAt(home);
  if (at === null || (at !== undefined && !at.isSymbolicLink() && !at.isDirectory())) return no("is not a folder");
  const accountOwn = home === own || (existsSync(home) && realOr(home) === realOr(own));
  const myUid = process.getuid?.();
  if (!accountOwn) {
    if (inGitWorkTree(home)) return no("is inside a git repository");
    const snapshots = join(own, "checkouts");
    if (inside(home, snapshots) || inside(realOr(home), realOr(snapshots))) return no("is inside the review snapshots folder");
    for (const dir of ancestorDirs(home)) {
      const st = lstatSync(dir, { throwIfNoEntry: false });
      if (st === undefined) continue;
      const problem = parentTrustProblem(st, myUid);
      if (problem !== null) return no(problem, dir);
      if (st.isSymbolicLink()) {
        const target = statSync(dir, { throwIfNoEntry: false });
        if (target === undefined) return no("is not a folder", dir);
        const targetProblem = parentTrustProblem(target, myUid);
        if (targetProblem !== null) return no(targetProblem, dir);
      }
    }
  }
  let rootId: Id | undefined;
  for (const path of [home, join(home, "config.yaml")]) {
    const st: BigIntStats | undefined = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    // No home or no file: nothing is defined, so nothing is read.
    if (st === undefined) return { ok: true, home, ...(rootId !== undefined ? { rootId } : {}) };
    if (st.isSymbolicLink()) return no("is reached through a link");
    if (path === home && !st.isDirectory()) return no("is not a folder");
    if (myUid !== undefined && Number(st.uid) !== myUid) return no("is not owned by you");
    if (!writableByMeAlone(st)) return no("is writable by other users");
    if (path === home) rootId = { dev: st.dev, ino: st.ino };
  }
  return { ok: true, home, ...(rootId !== undefined ? { rootId } : {}) };
}

// The four lines a run prints once when the home is not trusted and the
// project names a provider.
// `named`: what the project or the flag names, keyed providers (the
// default) or a reviewer the machine must switch on (allow_reviewers).
export function untrustedHomeLines(trust: Extract<HomeTrust, { ok: false }>, named: { keyed: boolean; switched: boolean } = { keyed: true, switched: false }): string[] {
  const fix: Record<string, string> = {
    "is inside a git repository": "Unset OPENQODEX_HOME, or move that folder out of the repository.",
    "is inside the review snapshots folder": "Unset OPENQODEX_HOME, or point it outside the review snapshots.",
    "is reached through a link": "Replace the link with the folder or file itself.",
    "is writable by other users": "Remove write access for other users, with chmod go-w.",
    "is not owned by you": "Point OPENQODEX_HOME at a folder you own.",
    "is not a folder": "Point OPENQODEX_HOME at a folder, not a file.",
    "could not be checked": "Make sure you can open that folder and every folder above it.",
  };
  const off = [...(named.keyed ? ["keyed providers"] : []), ...(named.switched ? ["allow_reviewers"] : [])].join(" and ");
  if (trust.parent !== undefined) {
    const parentFix: Record<string, string> = {
      "is writable by other users": `Remove write access for other users on ${trust.parent}, with chmod go-w.`,
      "is not owned by you": `Point OPENQODEX_HOME outside ${trust.parent}, under a folder you own.`,
      "is not a folder": `Point OPENQODEX_HOME outside ${trust.parent}, under a real folder.`,
    };
    return [
      `openqodex: ${off} ${named.keyed ? "are" : "is"} off for this run.`,
      `Parent folder ${trust.parent} of the OpenQodex home ${trust.why}.`,
      `${named.keyed ? "Provider settings are" : "allow_reviewers is"} read only from a folder no repository can write.`,
      parentFix[trust.why] ?? `Point OPENQODEX_HOME outside ${trust.parent}, under a folder you own.`,
    ];
  }
  return [
    `openqodex: ${off} ${named.keyed ? "are" : "is"} off for this run.`,
    `The OpenQodex home is ${trust.home}, which ${trust.why}.`,
    `${named.keyed ? "Provider settings are" : "allow_reviewers is"} read only from a folder no repository can write.`,
    fix[trust.why] ?? "Point OPENQODEX_HOME at a folder you own.",
  ];
}

// An address a provider may be given, or what is wrong with it.
function checkBaseUrl(raw: unknown): { url: string; host: string } | string {
  const plain = "base_url must be an address such as https://llm.example.com/v1.";
  if (typeof raw !== "string") return plain;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return plain;
  }
  if (!(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)))) return "base_url must start with https. Plain http is allowed only for localhost, 127.0.0.1 and [::1].";
  if (url.username !== "" || url.password !== "") return "base_url must not hold a user name or a password.";
  if (url.search !== "" || url.hash !== "" || raw.includes("?") || raw.includes("#")) return "base_url must not hold a query or a fragment.";
  return { url: `${url.origin}${url.pathname}`.replace(/\/+$/, ""), host: url.host };
}

const KEY_ENV = /^[A-Z][A-Z0-9_]{0,63}$/;

// A provider refused for anything but its address or key variable: it still
// holds that variable, so no provider below it sends the key elsewhere.
type Refused = Pick<ProviderDefinition, "name" | "baseUrl" | "host" | "keyEnv"> & { problem: string };

// One provider of the block, or why it cannot be used. Its address and key
// variable are read before anything else is refused, so a provider refused
// for anything else still holds its key variable (Refused).
function definition(name: string, value: unknown): ProviderDefinition | Refused | string {
  const nameBad = providerNameProblem(name);
  const named = nameBad === null ? null : `providers.${shownValue(name)}: ${nameBad}`;
  if (value !== null && value !== true && !isRecord(value)) return named ?? `providers.${name} must be on (written alone, {} or true), off (false) or a set of keys.`;
  const v: Record<string, unknown> = isRecord(value) ? value : {};
  let unknown: string | null = null;
  for (const key of Object.keys(v)) {
    if (KNOWN.includes(key)) continue;
    if (KEY_WORDS.includes(key.toLowerCase().replace(/-/g, "_"))) unknown = KEY_IN_FILE;
    else {
      const near = nearestName(key, KNOWN);
      unknown = `unknown key ${shownValue(key)} under providers.${name}${near === null ? "" : ` (did you mean ${near}?)`}`;
    }
    break;
  }
  // What is refused first, as before, once the address and key are read.
  const first = named ?? unknown;
  const preset = providerPreset(name);
  let keyEnv: string | null | undefined;
  if (v.key_env !== undefined) {
    if (v.key_env === "none") keyEnv = null;
    else if (typeof v.key_env !== "string" || !KEY_ENV.test(v.key_env)) return first ?? "key_env takes the name of an environment variable, such as OPENROUTER_API_KEY, never the key itself.";
    else if (neverAKey(v.key_env)) return first ?? NEVER_KEY_LINE(v.key_env);
    else keyEnv = v.key_env;
  }
  let baseUrl: string;
  let host: string;
  let keyOptional = false;
  if (v.base_url !== undefined) {
    if (preset !== undefined && !preset.movable) return first ?? `${name} is a built-in name. Its address is fixed. Use another name for your own address.`;
    const checked = checkBaseUrl(v.base_url);
    if (typeof checked === "string") return first ?? checked;
    if (keyEnv === undefined) return first ?? `${name} sets base_url but no key_env. Name the variable that holds its key. Write key_env: none when the address needs no key.`;
    ({ url: baseUrl, host } = checked);
  } else if (preset !== undefined) {
    baseUrl = preset.baseUrl;
    host = new URL(preset.baseUrl).host;
    keyOptional = keyEnv === undefined && preset.keyOptional;
    if (keyEnv === undefined) keyEnv = preset.keyEnv;
  } else {
    return first ?? `${name} needs base_url and key_env. Add them under providers.${name} in ~/.openqodex/config.yaml.`;
  }
  const refused = (problem: string): Refused => ({ name, baseUrl: baseUrl!, host: host!, keyEnv: keyEnv!, problem });
  if (first !== null) return refused(first);
  const max = v.max_output_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  if (!(typeof max === "number" && Number.isInteger(max) && max >= 256 && max <= 200000)) return refused(`max_output_tokens under providers.${name} must be a whole number from 256 to 200000, not ${shownValue(max)}.`);
  for (const key of ["fallback", "allow_env_proxy"]) if (v[key] !== undefined && typeof v[key] !== "boolean") return refused(`${key} under providers.${name} must be true or false.`);
  const list = (key: string, ok: (s: string) => boolean): string[] | null | string => {
    if (v[key] === undefined) return null;
    const items = v[key];
    if (!Array.isArray(items) || !items.every((s) => typeof s === "string" && ok(s))) return `${key} under providers.${name} must be a list of ${key === "models" ? "model names, each may end in *" : "paths that are absolute or start with ~/, each may end in /* or /**"}.`;
    return items as string[];
  };
  const models = list("models", (s) => PROVIDER_MODEL.test(s.endsWith("*") ? `${s.slice(0, -1)}x` : s));
  if (typeof models === "string") return refused(models);
  // A relative path would be read from the folder the command started in.
  const repos = list("repos", (s) => isAbsolute(s) || s.startsWith("~/"));
  if (typeof repos === "string") return refused(repos);
  return { name, baseUrl: baseUrl!, host: host!, keyEnv: keyEnv!, keyOptional, maxOutputTokens: max, fallback: v.fallback === true, models, repos, allowEnvProxy: v.allow_env_proxy === true };
}

// Keep config.yaml's written provider order; Object.entries hoists
// integer-like names (such as "1") before earlier named keys.
function orderedProviderEntries(doc: ReturnType<typeof parseDocument>, providers: Record<string, unknown>): Array<[string, unknown]> {
  const node = doc.get("providers", true);
  if (!isMap(node)) return Object.entries(providers);
  const seen = new Set<string>();
  const entries: Array<[string, unknown]> = [];
  for (const pair of node.items) {
    const rawKey = pair.key == null ? "" : String(isNode(pair.key) ? pair.key.toJS(doc) : pair.key);
    if (seen.has(rawKey)) continue;
    seen.add(rawKey);
    const desc = Object.getOwnPropertyDescriptor(providers, rawKey);
    if (desc !== undefined) entries.push([rawKey, desc.value]);
  }
  for (const entry of Object.entries(providers)) {
    if (!seen.has(entry[0])) entries.push(entry);
  }
  return entries;
}

// The providers this machine defines, read from the trusted home only.
// OPENQODEX_PROVIDERS=0 turns every one off for the run (the GitHub Action
// sets it, so a runner's own providers never get the code).
export function machineProviders(homes: MachineHomes = machineHomes(), env: NodeJS.ProcessEnv = process.env): MachineProviders {
  const trust = trustedProviderHome(homes);
  const out: MachineProviders = { trust, definitions: new Map(), problems: new Map(), fileProblem: null };
  if (env.OPENQODEX_PROVIDERS === "0") {
    out.fileProblem = "keyed providers are off for this run: OPENQODEX_PROVIDERS is 0.";
    return out;
  }
  if (!trust.ok || trust.rootId === undefined) return out;
  let read;
  try {
    read = new FolderReader(trust.home, (st) => writableByMeAlone(st), trust.rootId).read(["config.yaml"], CONFIG_MAX_BYTES);
  } catch {
    read = { ok: false as const, why: "refused" as const };
  }
  if (!read.ok) {
    if (read.why !== "missing") out.fileProblem = `${join(trust.home, "config.yaml")} could not be read safely, so keyed providers are off.`;
    return out;
  }
  const doc = parseDocument(read.data.toString("utf8"));
  const unparsed = `${join(trust.home, "config.yaml")} does not parse as YAML, so keyed providers are off.`;
  if (doc.errors.length > 0) {
    out.fileProblem = unparsed;
    return out;
  }
  // toJS throws when aliases expand past the parser's limit.
  let data: unknown;
  try {
    data = doc.toJS();
  } catch {
    out.fileProblem = unparsed;
    return out;
  }
  if (!isRecord(data) || data.providers === undefined || data.providers === null) return out;
  if (!isRecord(data.providers)) {
    out.fileProblem = Array.isArray(data.providers)
      ? "providers in ~/.openqodex/config.yaml is a list. Write each provider as a key on its own line, such as openrouter:"
      : "providers in ~/.openqodex/config.yaml must hold one key per provider, such as openrouter:";
    return out;
  }
  // A key variable belongs to the first address it was written with.
  const owners = new Map<string, ProviderDefinition | Refused>();
  for (const [name, value] of orderedProviderEntries(doc, data.providers)) {
    if (value === false) continue;
    const d = definition(name, value);
    if (typeof d === "string") {
      out.problems.set(name, d);
      continue;
    }
    const problem = "problem" in d ? d.problem : null;
    if (d.keyEnv !== null) {
      const vendor = VENDOR_KEYS[d.keyEnv];
      if (vendor !== undefined && !(d.baseUrl.startsWith("https://") && d.host === vendor)) {
        out.problems.set(name, problem ?? `${d.keyEnv} belongs to ${vendor}. ${name} would send it to ${d.host}. Use another variable.`);
        continue;
      }
      const first = owners.get(d.keyEnv);
      if (first !== undefined) {
        const firstOrigin = new URL(first.baseUrl).origin;
        const nextOrigin = new URL(d.baseUrl).origin;
        if (firstOrigin !== nextOrigin) {
          const sameHost = first.host === d.host;
          const holder = "problem" in first ? `held for refused provider ${first.name}` : `where ${first.name} sends it`;
          out.problems.set(name, problem ?? `${d.keyEnv} belongs to ${sameHost ? firstOrigin : first.host}, ${holder}. ${name} would send it to ${sameHost ? nextOrigin : d.host}. Use another variable.`);
          continue;
        }
      }
      if (first === undefined) owners.set(d.keyEnv, d);
    }
    if ("problem" in d) {
      out.problems.set(name, d.problem);
      continue;
    }
    out.definitions.set(name, d);
  }
  return out;
}

// NODE_OPTIONS cut into words as Node cuts it: a double quote is dropped
// wherever it stands, and inside quotes \x is x. Any white space splits,
// where Node splits on spaces only, so a word may be split that Node keeps.
function nodeOptionsWords(options: string): string[] {
  const words: string[] = [];
  let word = "";
  let quoted = false;
  for (let i = 0; i < options.length; i++) {
    const c = options[i]!;
    if (quoted && c === "\\" && i + 1 < options.length) word += options[++i];
    else if (c === '"') quoted = !quoted;
    else if (!quoted && /\s/.test(c)) {
      if (word !== "") words.push(word);
      word = "";
    } else word += c;
  }
  if (word !== "") words.push(word);
  return words;
}

// Why a keyed provider must not be used from this process, or null. Each is
// something a repository can set without running code (an .envrc, an
// editor's workspace settings): any certificate accepted, a proxy taken
// from the environment, a certificate authority file or folder inside a
// repository. `allowProxy` lifts the proxy check only.
export function networkProblem(name: string, env: NodeJS.ProcessEnv, execArgv: readonly string[], allowProxy: boolean): string | null {
  const repoCanSet = "A repository can set that.";
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0") return `${name} was not used. This process accepts any TLS certificate (NODE_TLS_REJECT_UNAUTHORIZED is 0). ${repoCanSet}`;
  const proxyVar = env.NODE_USE_ENV_PROXY !== undefined && env.NODE_USE_ENV_PROXY.trim() !== "" && env.NODE_USE_ENV_PROXY.trim() !== "0";
  // Node reads _ as - in a flag's name and takes =value.
  const proxyFlag = [...execArgv, ...nodeOptionsWords(env.NODE_OPTIONS ?? "")].some((a) => a.split("=")[0]!.replace(/_/g, "-") === "--use-env-proxy");
  if (!allowProxy && (proxyVar || proxyFlag)) return `${name} was not used. This process routes network calls through a proxy from its environment. ${repoCanSet} Allow it with allow_env_proxy: true under providers.${name}.`;
  // Node trusts NODE_EXTRA_CA_CERTS always. It trusts SSL_CERT_FILE and
  // SSL_CERT_DIR under --use-openssl-ca, under --use-system-ca off macOS and
  // Windows, and with no flag in a build that uses OpenSSL's store
  // (Homebrew's Node is one). So all three are checked whatever the flags.
  // A folder on the way that cannot be opened leaves the setting unchecked,
  // which stops the provider, never the review.
  const unchecked = (key: string) => `${name} was not used. ${key} could not be checked: a folder on its way cannot be opened. ${repoCanSet}`;
  for (const key of ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"] as const) {
    const ca = env[key];
    if (ca === undefined || ca === "") continue;
    try {
      // The folder the file sits in as written, and the one a link at it leads to.
      if ([resolve(ca), realOr(ca)].some((path) => inGitWorkTree(dirname(path)))) return `${name} was not used. ${key} names a file inside a git repository. ${repoCanSet}`;
    } catch {
      return unchecked(key);
    }
  }
  // OpenSSL reads SSL_CERT_DIR as a list of folders.
  try {
    if ((env.SSL_CERT_DIR ?? "").split(delimiter).some((dir) => dir !== "" && inGitWorkTree(dir))) return `${name} was not used. SSL_CERT_DIR names a folder inside a git repository. ${repoCanSet}`;
  } catch {
    return unchecked("SSL_CERT_DIR");
  }
  return null;
}

// A path pattern of `repos`, absolute or from `~/` (definition() refuses
// any other): `~` is the account's home, `*` any name (never across a separator, / or the platform's own), `**` any folders. Every other character is itself. Matched one part at a
// time over the set of path positions reached so far, so the time grows
// with the pattern's length times the path's, never faster.
function repoMatches(pattern: string, path: string, account: string): boolean {
  const full = resolve(pattern.startsWith("~/") ? join(account, pattern.slice(2)) : pattern);
  const n = path.length;
  let reached = Array.from({ length: n + 1 }, (_, j) => j === 0);
  for (const part of full.split(/(\*\*|\*)/)) {
    const next = Array.from({ length: n + 1 }, () => false);
    let on = false;
    for (let j = 0; j <= n; j++) {
      if (part === "**") next[j] = on = on || reached[j]!;
      else if (part === "*") next[j] = on = reached[j]! || (on && path[j - 1] !== "/" && path[j - 1] !== sep);
      else if (reached[j] && path.startsWith(part, j)) next[j + part.length] = true;
    }
    reached = next;
  }
  return reached[n]!;
}

export type ResolvedProvider = {
  ok: true;
  name: string;
  model: string;
  baseUrl: string;
  host: string;
  keyEnv: string | null;
  key: string | null;
  maxOutputTokens: number;
  fallback: boolean;
};

// What `provider: <name>` with `model` means on this machine, or the one
// line it is passed over with. Nothing is sent.
export function resolveProvider(name: string, model: string, ctx: { repoRoot: string; env?: NodeJS.ProcessEnv; execArgv?: readonly string[]; homes?: MachineHomes; machine?: MachineProviders }): ResolvedProvider | { ok: false; reason: string } {
  const homes = ctx.homes ?? machineHomes();
  const env = ctx.env ?? process.env;
  const m = ctx.machine ?? machineProviders(homes, env);
  if (!m.trust.ok) {
    const where = m.trust.parent !== undefined ? `parent folder ${m.trust.parent}` : `the OpenQodex home ${m.trust.home}`;
    return { ok: false, reason: `keyed providers are off for this run: ${where} ${m.trust.why}` };
  }
  if (m.fileProblem !== null) return { ok: false, reason: m.fileProblem };
  const problem = m.problems.get(name);
  if (problem !== undefined) return { ok: false, reason: problem };
  const d = m.definitions.get(name);
  if (d === undefined) return { ok: false, reason: notSetUpLine(name) };
  if (d.models !== null && !d.models.some((p) => (p.endsWith("*") ? model.startsWith(p.slice(0, -1)) : model === p))) {
    return { ok: false, reason: `${name} is limited to ${d.models.join(", ")} on this machine. This repository asks for ${model}.` };
  }
  if (d.repos !== null) {
    const paths = [resolve(ctx.repoRoot), realOr(ctx.repoRoot)];
    if (!d.repos.some((p) => paths.some((path) => repoMatches(p, path, homes.account)))) return { ok: false, reason: `${name} is limited to some repositories on this machine. This repository is not one of them.` };
  }
  const net = networkProblem(name, env, ctx.execArgv ?? process.execArgv, d.allowEnvProxy);
  if (net !== null) return { ok: false, reason: net };
  let key: string | null = null;
  if (d.keyEnv !== null) {
    const value = env[d.keyEnv];
    if (value === undefined) {
      if (!d.keyOptional) return { ok: false, reason: `${name} needs a key. ${d.keyEnv} is not set in this environment.` };
    } else if (value.trim() === "") return { ok: false, reason: `${d.keyEnv} is set but empty. Put the key in it.` };
    else key = value;
  }
  return { ok: true, name, model, baseUrl: d.baseUrl, host: d.host, keyEnv: key === null ? null : d.keyEnv, key, maxOutputTokens: d.maxOutputTokens, fallback: d.fallback };
}
