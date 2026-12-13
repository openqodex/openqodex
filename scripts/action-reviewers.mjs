// The Action runs this beside action-scan.sh, without the package installed.
// It gets the names of available providers, never the keys. Only the workflow
// can supply an address or choose a custom provider, never the checkout.
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const validateOnly = args[0] === "--validate";
const [dir, ...available] = validateOnly ? [] : args;
const { REVIEWER: reviewer = "", PROVIDER_BASE_URL: url = "" } = process.env;
const agents = ["claude", "codex", "antigravity"];
const presets = ["openai", "openrouter", "deepseek", "litellm"];
const NAME = /^[a-z][a-z0-9-]{0,31}$/;
const CLAUDE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}(\[[A-Za-z0-9]{1,16}\])?$/;
const CODEX_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const AGY_MODEL = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const PROVIDER_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/;

function invalid(message) {
  console.error(`::error title=OpenQodex input::${message}`);
  process.exit(1);
}

function modelPattern(name) {
  if (name === "claude") return CLAUDE_MODEL;
  if (name === "codex") return CODEX_MODEL;
  if (name === "antigravity") return AGY_MODEL;
  return PROVIDER_MODEL;
}

function parseReviewerInput() {
  const colon = reviewer.indexOf(":");
  const name = colon === -1 ? reviewer : reviewer.slice(0, colon);
  const model = colon === -1 ? null : reviewer.slice(colon + 1);
  if (url && (!name || agents.includes(name) || ["openai", "openrouter", "deepseek"].includes(name))) {
    invalid("provider-base-url needs a custom reviewer or litellm");
  }
  if (!reviewer) return null;
  if (!NAME.test(name) || ["auto", "none", "cursor"].includes(name) || (model !== null && !modelPattern(name).test(model))) {
    invalid("reviewer must be an agent or provider:model");
  }
  if (agents.includes(name)) return { entries: [{ tool: name }] };
  if (model === null) invalid("a provider reviewer needs a model");
  if (!presets.includes(name) && !url) invalid("a custom reviewer needs provider-base-url");
  if (url) {
    let address = null;
    try {
      address = new URL(url);
    } catch {}
    if (!address || address.username || address.password || address.search || address.hash || url.includes("?") || url.includes("#") ||
        !(address.protocol === "https:" || (address.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(address.hostname)))) {
      invalid("provider-base-url must be a public HTTPS address or a local HTTP address without credentials, query or fragment");
    }
  }
  return { entries: [{ provider: name }] };
}

function selection() {
  const parsed = parseReviewerInput();
  if (validateOnly) process.exit(0);
  if (parsed !== null) return parsed;
  // Older versions and a failed doctor leave the choice to review itself.
  try {
    return JSON.parse(readFileSync(join(dir, "reviewers.json"), "utf8")).reviewers;
  } catch {
    return null;
  }
}

const choice = selection();
if (!choice || typeof choice !== "object") process.exit(0);
const seats = choice.side_by_side ?? [];
const entries = [...seats, ...(choice.entries ?? [])];
const tools = new Set(entries.map((e) => e.tool).filter((tool) => agents.includes(tool)));
const keyed = entries.filter((e) => e.provider);
const providers = {};
const enabled = new Set();
// As in the CLI, a provider may start a review or take a seat. A fallback
// requires separate consent, which this Action does not grant.
for (const { provider } of entries.slice(0, seats.length || 1)) {
  if (!provider) continue;
  const preset = presets.includes(provider);
  if (!preset && !reviewer) continue;
  const key = preset ? provider : "custom";
  const hasKey = available.includes(key);
  if (!hasKey && provider !== "litellm") continue;
  enabled.add(key);
  if (provider === "openai") providers.openai = { base_url: "https://api.openai.com/v1", key_env: "OPENAI_API_KEY" };
  else if (url) providers[provider] = { base_url: url, key_env: preset ? (hasKey ? "LITELLM_API_KEY" : "none") : "OPENQODEX_API_KEY" };
  else providers[provider] = true;
}

if (enabled.size) {
  // Reuse the scanner cache, never the runner's provider definitions. JSON
  // is valid YAML and cannot introduce another setting through a URL.
  const home = join(dir, "review-home");
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, "config.yaml"), JSON.stringify({ providers }), { mode: 0o600, flag: "wx" });
  const baseHome = process.env.OPENQODEX_HOME || join(process.env.HOME || homedir(), ".openqodex");
  symlinkSync(resolve(baseHome, "tools"), join(home, "tools"));
}

// Each field is a number or a list of fixed names, never arbitrary input.
console.log([[...tools].join(" "), keyed.length, seats.length, [...enabled].join(" ")].join("\n"));
