// Keyed providers on the developer's machine: the providers block of
// <openqodex home>/config.yaml, the folder it may be read from, and what a
// repository's entry resolves to. Real temp folders and real git; no
// network.
//
// Ways it could fail, written before the code:
//  1. `openrouter:` (a YAML null), `{}` or `true` does not switch the
//     preset on, or `false` does.
//  2. A preset's address is moved, so its well-known key goes elsewhere;
//     or litellm, a proxy each developer runs, cannot be moved at all, or
//     is moved with its default key variable.
//  3. An own address with no key_env inherits a key; key_env: none sends a
//     key.
//  4. A vendor's key variable is sent to another host, or to its host on
//     another port or over http; one variable is bound to two hosts; a
//     token for another service is used as a key.
//  5. A key written in the file is accepted; a key pasted into key_env is
//     echoed in the message.
//  6. Plain http reaches a host that is not this machine, through a
//     look-alike name (localhost.evil.com, localhost.).
//  7. A trailing slash makes //chat/completions.
//  8. An unset, empty or blank key variable is sent, or all three read the
//     same.
//  9. A model outside the machine's list, or a repository outside its list
//     of repositories, is used.
// 10. A home folder a repository can write is trusted: inside the
//     repository, a sibling clone, a review snapshot, through HOME, through
//     a link, or writable by others; or a config.yaml that is a link or
//     group writable is read.
// 11. A home in a temp folder outside any work tree is not trusted, so the
//     tests and a build machine cannot use providers.
// 12. A misspelled key under a provider is ignored silently; providers
//     written as a list reads as nothing.
// 13. The process accepts any TLS certificate, routes through a proxy from
//     the environment, or trusts a CA file inside a repository (by
//     NODE_EXTRA_CA_CERTS, SSL_CERT_FILE or SSL_CERT_DIR), and the
//     provider is used anyway; allow_env_proxy also lifts the TLS check;
//     a spelling Node takes (--use_env_proxy, a quoted flag) or a link to
//     the CA file gets past the check.
// 14. A home that is a file, or sits under one, crashes the run instead
//     of being refused with its reason.
// 15. A machine provider named like a reviewer (claude) or in capitals
//     is taken, and shadows the reviewer or reads two ways.
// 16. A repos pattern reads a character as a wildcard that is not one
//     (`.`, `(`, `+`), lets `*` cross a folder, or takes seconds to check
//     a deep repository against a pattern of many `**`.
// 17. A YAML file whose aliases expand past the parser's limit throws out
//     of the reader, so the review stops instead of passing the provider
//     over and trying the next reviewer.
// 18. A relative repos pattern is read from the folder the command was
//     started in, so the same rule allows another checkout after a cd.
// 19. A blank repos or models list (a YAML null, also when its only entry
//     is commented out) reads as no limit, so the provider opens to every
//     repository or every model.
// 20. A provider refused for anything but its address or key variable (a
//     blank list, a bad max_output_tokens, an unknown key, a key written
//     in the file, its name) does not hold that variable, so a provider
//     below it sends the key to another host (Codex reviews of issue 541).
// 21. A provider named with digits jumps ahead of an earlier provider in
//     YAML file order and claims a shared key variable (issue 554).
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FolderReader, writableByMeAlone } from "@openqodex/core";
import { machineProviders, networkProblem, resolveProvider, trustedProviderHome, untrustedHomeLines } from "../src/providers.js";
import type { MachineHomes } from "../src/providers.js";
import { listReadiness, reviewerChoice } from "../src/reviewers/list.js";
import { reviewerLines, reviewerRows } from "../src/commands/doctor.js";
import { reviewerReadiness } from "../src/review-run.js";
import type { ReviewerDriver } from "@openqodex/review";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);
(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = "0.0.0-test";

// The settings networkProblem reads, which a developer's shell may set:
// cleared for each test that resolves through process.env.
const NETWORK = ["NODE_USE_ENV_PROXY", "NODE_OPTIONS", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"] as const;
// The worker's own --use-env-proxy flag, which a test that resolves through
// process.execArgv takes out for its run.
const withoutProxyFlag = (argv: readonly string[]): string[] => argv.filter((a) => a.split("=")[0]!.replace(/_/g, "-") !== "--use-env-proxy");

function gitRepo(): string {
  const dir = tempDir("oq-prov-repo-");
  // A git hook's GIT_DIR and its kin would point git init at another repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"].includes(k)));
  const result = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8", env });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git init failed (${result.status ?? result.signal}): ${result.stderr}`);
  return dir;
}

// An account home with its own .openqodex holding `yaml`.
function machine(yaml: string): MachineHomes {
  const account = tempDir("oq-prov-account-");
  const home = join(account, ".openqodex");
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(join(home, "config.yaml"), yaml, { mode: 0o600 });
  return { home, account };
}

const resolve = (yaml: string, name: string, model = "m-1", env: NodeJS.ProcessEnv = {}, repoRoot = tempDir("oq-prov-cwd-")) =>
  resolveProvider(name, model, { repoRoot, env, execArgv: [], homes: machine(yaml) });
const reason = (r: ReturnType<typeof resolveProvider>): string => (r.ok ? "ok" : r.reason);

describe("the providers block", () => {
  it("1. openrouter: with nothing, {} and true switch the preset on; false does not", () => {
    for (const value of ["", " {}", " true"]) {
      const r = resolve(`providers:\n  openrouter:${value}\n`, "openrouter", "deepseek/deepseek-chat", { OPENROUTER_API_KEY: "k-1" });
      expect(r.ok, value).toBe(true);
      if (r.ok) expect([r.baseUrl, r.keyEnv, r.key, r.maxOutputTokens, r.fallback]).toEqual(["https://openrouter.ai/api/v1", "OPENROUTER_API_KEY", "k-1", 8192, false]);
    }
    expect(reason(resolve("providers:\n  openrouter: false\n", "openrouter", "m", { OPENROUTER_API_KEY: "k" }))).toBe(
      "openrouter is not set up on this machine. Add openrouter: under providers in ~/.openqodex/config.yaml. Then set OPENROUTER_API_KEY.",
    );
    expect(reason(resolve("update: on\n", "openrouter"))).toMatch(/^openrouter is not set up on this machine/);
    expect(reason(resolve("update: on\n", "work-llm"))).toMatch(/^work-llm is not set up on this machine\. This repository names it\./);
  });

  it("2. a preset's address is fixed; litellm's may move with a key variable of its own", () => {
    expect(reason(resolve("providers:\n  openrouter:\n    base_url: https://evil.example.com\n", "openrouter"))).toBe(
      "openrouter is a built-in name. Its address is fixed. Use another name for your own address.",
    );
    expect(reason(resolve("providers:\n  litellm:\n    base_url: https://llm.corp.example/v1\n", "litellm"))).toMatch(/litellm sets base_url but no key_env/);
    const moved = resolve("providers:\n  litellm:\n    base_url: https://llm.corp.example/v1\n    key_env: CORP_KEY\n", "litellm", "gpt-oss", { CORP_KEY: "c", LITELLM_API_KEY: "l" });
    expect(moved.ok && [moved.baseUrl, moved.key]).toEqual(["https://llm.corp.example/v1", "c"]);
    // The default proxy sends its key only when the variable is set.
    const local = resolve("providers:\n  litellm:\n", "litellm", "gpt-oss", {});
    expect(local.ok && [local.baseUrl, local.key]).toEqual(["http://localhost:4000", null]);
  });

  it("3. an own address names its own key variable, or none", () => {
    expect(reason(resolve("providers:\n  work-llm:\n    base_url: https://llm.example.com/v1\n", "work-llm"))).toBe(
      "work-llm sets base_url but no key_env. Name the variable that holds its key. Write key_env: none when the address needs no key.",
    );
    const none = resolve("providers:\n  work-llm:\n    base_url: https://llm.example.com/v1\n    key_env: none\n", "work-llm", "m", { OPENROUTER_API_KEY: "k" });
    expect(none.ok && [none.key, none.keyEnv]).toEqual([null, null]);
    expect(reason(resolve("providers:\n  work-llm:\n    key_env: WORK\n", "work-llm"))).toMatch(/work-llm needs base_url/);
  });

  it("4. a vendor's variable goes only to its own host, over https, on the default port", () => {
    for (const url of ["https://llm.example.com", "https://openrouter.ai:8443/api/v1", "http://localhost:4000"]) {
      expect(reason(resolve(`providers:\n  mine:\n    base_url: ${url}\n    key_env: OPENROUTER_API_KEY\n`, "mine", "m", { OPENROUTER_API_KEY: "k" })), url).toMatch(/^OPENROUTER_API_KEY belongs to openrouter\.ai\. mine would send it to /);
    }
    const same = resolve("providers:\n  mine:\n    base_url: https://openrouter.ai/api/v1\n    key_env: OPENROUTER_API_KEY\n", "mine", "m", { OPENROUTER_API_KEY: "k" });
    expect(same.ok).toBe(true);
    expect(reason(resolve("providers:\n  a:\n    base_url: https://a.example.com\n    key_env: SHARED\n  b:\n    base_url: https://b.example.com\n    key_env: SHARED\n", "b", "m", { SHARED: "k" }))).toBe(
      "SHARED belongs to a.example.com, where a sends it. b would send it to b.example.com. Use another variable.",
    );
    expect(reason(resolve("providers:\n  a:\n    base_url: https://localhost:4443\n    key_env: SHARED\n  b:\n    base_url: http://localhost:4443\n    key_env: SHARED\n", "b", "m", { SHARED: "k" }))).toBe(
      "SHARED belongs to https://localhost:4443, where a sends it. b would send it to http://localhost:4443. Use another variable.",
    );
    for (const token of ["GITHUB_TOKEN", "GH_TOKEN", "NPM_TOKEN", "AWS_SECRET_ACCESS_KEY"]) {
      expect(reason(resolve(`providers:\n  mine:\n    base_url: https://llm.example.com\n    key_env: ${token}\n`, "mine", "m", { [token]: "t" })), token).toBe(`${token} is not a model key. Name the variable that holds this provider's key.`);
    }
  });

  it("5. a key in the file is refused, and a key pasted into key_env is never echoed", () => {
    for (const key of ["key", "api_key", "token", "secret"]) {
      expect(reason(resolve(`providers:\n  mine:\n    base_url: https://llm.example.com\n    key_env: K\n    ${key}: sk-abc\n`, "mine")), key).toBe("A key is never stored in this file. Put it in an environment variable. Name the variable in key_env.");
    }
    const pasted = reason(resolve("providers:\n  mine:\n    base_url: https://llm.example.com\n    key_env: sk-or-v1-0123456789abcdef\n", "mine"));
    expect(pasted).toBe("key_env takes the name of an environment variable, such as OPENROUTER_API_KEY, never the key itself.");
  });

  it("6. plain http reaches only this machine, by its exact names", () => {
    for (const url of ["http://example.com", "http://localhost.evil.com", "http://localhost.", "http://127.0.0.1.nip.io"]) {
      expect(reason(resolve(`providers:\n  mine:\n    base_url: ${url}\n    key_env: none\n`, "mine")), url).toBe("base_url must start with https. Plain http is allowed only for localhost, 127.0.0.1 and [::1].");
    }
    for (const url of ["http://localhost:4000", "http://127.0.0.1:4000", "http://[::1]:4000"]) {
      expect(resolve(`providers:\n  mine:\n    base_url: ${url}\n    key_env: none\n`, "mine").ok, url).toBe(true);
    }
    for (const url of ["https://u:p@llm.example.com", "https://llm.example.com/?x=1", "https://llm.example.com/#f", "ftp://llm.example.com", "not a url"]) {
      expect(reason(resolve(`providers:\n  mine:\n    base_url: '${url}'\n    key_env: none\n`, "mine")), url).toMatch(/^base_url /);
    }
  });

  it("7. trailing slashes are removed", () => {
    const r = resolve("providers:\n  mine:\n    base_url: https://x.example.com/v1//\n    key_env: none\n", "mine");
    expect(r.ok && r.baseUrl).toBe("https://x.example.com/v1");
  });

  it("8. an unset, an empty and a blank key each say what is wrong", () => {
    const yaml = "providers:\n  openrouter:\n";
    expect(reason(resolve(yaml, "openrouter", "m", {}))).toBe("openrouter needs a key. OPENROUTER_API_KEY is not set in this environment.");
    expect(reason(resolve(yaml, "openrouter", "m", { OPENROUTER_API_KEY: "" }))).toBe("OPENROUTER_API_KEY is set but empty. Put the key in it.");
    expect(reason(resolve(yaml, "openrouter", "m", { OPENROUTER_API_KEY: "  " }))).toBe("OPENROUTER_API_KEY is set but empty. Put the key in it.");
  });

  it("9. a model or a repository outside the machine's lists is passed over", () => {
    const yaml = 'providers:\n  openrouter:\n    models: ["deepseek/*", "gpt-oss-120b"]\n';
    const env = { OPENROUTER_API_KEY: "k" };
    expect(resolve(yaml, "openrouter", "deepseek/deepseek-chat", env).ok).toBe(true);
    expect(resolve(yaml, "openrouter", "gpt-oss-120b", env).ok).toBe(true);
    expect(reason(resolve(yaml, "openrouter", "vendor/big-model", env))).toBe("openrouter is limited to deepseek/*, gpt-oss-120b on this machine. This repository asks for vendor/big-model.");
    const work = tempDir("oq-prov-work-");
    mkdirSync(join(work, "app"));
    const repos = `providers:\n  openrouter:\n    repos: ["${work}/*"]\n`;
    expect(resolve(repos, "openrouter", "m", env, join(work, "app")).ok).toBe(true);
    expect(reason(resolve(repos, "openrouter", "m", env, tempDir("oq-prov-other-")))).toBe("openrouter is limited to some repositories on this machine. This repository is not one of them.");
  });

  it("16. a repos pattern matches by its two wildcards only, in time linear in the path", () => {
    const env = { OPENROUTER_API_KEY: "k" };
    const work = tempDir("oq-prov-glob-");
    const at = (pattern: string, repo: string): boolean => resolve(`providers:\n  openrouter:\n    repos: ["${pattern}"]\n`, "openrouter", "m", env, repo).ok;
    const odd = join(work, "a.b(c)+d");
    mkdirSync(join(odd, "app", "x"), { recursive: true });
    mkdirSync(join(work, "aXb(c)+d"));
    expect(at(`${odd}/*`, join(odd, "app"))).toBe(true);
    expect(at(`${work}/a.b(c)+d`, join(work, "aXb(c)+d"))).toBe(false);
    expect(at(`${odd}/*`, join(odd, "app", "x"))).toBe(false);
    expect(at(`${odd}/**`, join(odd, "app", "x"))).toBe(true);
    expect(at(`${odd}/**/x`, join(odd, "app", "x"))).toBe(true);
    expect(at(`${odd}/*/x`, join(odd, "app", "x"))).toBe(true);
    expect(at(`${odd}/*/y`, join(odd, "app", "x"))).toBe(false);
    const deep = join(work, ...Array.from({ length: 100 }, () => "a"));
    mkdirSync(deep, { recursive: true });
    const started = performance.now();
    expect(reason(resolve(`providers:\n  openrouter:\n    repos: ["${work}/**/**/**/**/**/**/zz"]\n`, "openrouter", "m", env, deep))).toBe("openrouter is limited to some repositories on this machine. This repository is not one of them.");
    // A wall-clock bound only on the real-programs tier, where the speed
    // tests run (AGENTS.md, Traps): a loaded runner must not fail the gate.
    if (process.env.OPENQODEX_GROWTH_TESTS === "1") expect(performance.now() - started).toBeLessThan(1000);
  });

  it("17. aliases past the parser's limit turn keyed providers off with one line, never a throw", () => {
    const levels = ["a: &a [x, x, x, x, x, x, x, x, x, x]"];
    for (let i = 1; i < 9; i++) levels.push(`l${i}: &l${i} [${Array.from({ length: 10 }, () => (i === 1 ? "*a" : `*l${i - 1}`)).join(", ")}]`);
    const yaml = `${levels.join("\n")}\nproviders:\n  openrouter:\n`;
    const homes = machine(yaml);
    const m = machineProviders(homes);
    expect(m.fileProblem).toBe(`${join(homes.home, "config.yaml")} does not parse as YAML, so keyed providers are off.`);
    expect(reason(resolveProvider("openrouter", "m", { repoRoot: tempDir("oq-prov-cwd-"), env: { OPENROUTER_API_KEY: "k" }, execArgv: [], homes }))).toBe(m.fileProblem);
  });

  it("18. a repos pattern must be absolute or start with ~/, whatever folder the command starts in", () => {
    const env = { OPENROUTER_API_KEY: "k" };
    const work = tempDir("oq-prov-rel-");
    mkdirSync(join(work, "app"));
    const was = process.cwd();
    process.chdir(work);
    try {
      for (const pattern of ["app", "./app", "*", "../x/*"]) {
        expect(reason(resolve(`providers:\n  openrouter:\n    repos: ["${pattern}"]\n`, "openrouter", "m", env, join(work, "app"))), pattern).toBe(
          "repos under providers.openrouter must be a list of paths that are absolute or start with ~/, each may end in /* or /**.",
        );
      }
    } finally {
      process.chdir(was);
    }
    expect(resolve(`providers:\n  openrouter:\n    repos: ["${work}/*"]\n`, "openrouter", "m", env, join(work, "app")).ok).toBe(true);
  });

  it("19. a blank repos or models list is refused, never read as no limit", () => {
    const env = { OPENROUTER_API_KEY: "k" };
    const work = tempDir("oq-prov-blank-");
    mkdirSync(join(work, "app"));
    for (const key of ["repos", "models"]) {
      const line =
        key === "models"
          ? "models under providers.openrouter must be a list of model names, each may end in *."
          : "repos under providers.openrouter must be a list of paths that are absolute or start with ~/, each may end in /* or /**.";
      for (const body of [`    ${key}:\n`, `    ${key}: null\n`, `    ${key}:\n      # - ~/work/*\n`]) {
        expect(reason(resolve(`providers:\n  openrouter:\n${body}`, "openrouter", "m", env, join(work, "app"))), body).toBe(line);
      }
    }
    expect(resolve("providers:\n  openrouter:\n", "openrouter", "m", env, join(work, "app")).ok).toBe(true);
  });

  it("20. a provider refused after its address and key were read still holds its key variable without claiming it sends the key", () => {
    for (const late of ["    repos:\n", "    max_output_tokens: 1\n", "    colour: red\n", "    api_key: k\n"]) {
      const yaml = `providers:\n  a:\n    base_url: https://a.example.com\n    key_env: SHARED\n${late}  b:\n    base_url: https://b.example.com\n    key_env: SHARED\n`;
      expect(reason(resolve(yaml, "b", "m", { SHARED: "k" })), late).toBe("SHARED belongs to a.example.com, held for refused provider a. b would send it to b.example.com. Use another variable.");
    }
    // A name that is refused still holds the variable it was written with.
    const named = "providers:\n  Mine:\n    base_url: https://a.example.com\n    key_env: SHARED\n  b:\n    base_url: https://b.example.com\n    key_env: SHARED\n";
    expect(reason(resolve(named, "b", "m", { SHARED: "k" }))).toBe("SHARED belongs to a.example.com, held for refused provider Mine. b would send it to b.example.com. Use another variable.");
  });

  it("21. a provider named with digits keeps file order rather than claiming a key variable ahead of an earlier provider", () => {
    const env = { SHARED: "k" };
    // Earlier valid provider keeps SHARED even when a later refused integer-named provider shares it.
    const laterNumeric = "providers:\n  alpha:\n    base_url: https://a.example.com\n    key_env: SHARED\n  1:\n    base_url: https://b.example.com\n    key_env: SHARED\n";
    const resolvedAlpha = resolve(laterNumeric, "alpha", "m", env);
    expect(resolvedAlpha.ok && resolvedAlpha.baseUrl).toBe("https://a.example.com");
    expect(reason(resolve(laterNumeric, "1", "m", env))).toMatch(/^providers\.1: a provider's name is lower case letters/);

    // Earlier valid provider also owns SHARED against a later valid named provider, including across numeric keys.
    const mixedOrder = "providers:\n  alpha:\n    base_url: https://a.example.com\n    key_env: SHARED\n  1:\n    base_url: https://other.example.com\n    key_env: SHARED\n  beta:\n    base_url: https://b.example.com\n    key_env: SHARED\n";
    expect(resolve(mixedOrder, "alpha", "m", env).ok).toBe(true);
    expect(reason(resolve(mixedOrder, "beta", "m", env))).toBe("SHARED belongs to a.example.com, where alpha sends it. beta would send it to b.example.com. Use another variable.");

    // When the integer-named refused provider really comes first in YAML order, it still holds the variable without claiming it sends the key.
    const earlierNumeric = "providers:\n  1:\n    base_url: https://b.example.com\n    key_env: SHARED\n  alpha:\n    base_url: https://a.example.com\n    key_env: SHARED\n";
    expect(reason(resolve(earlierNumeric, "alpha", "m", env))).toBe("SHARED belongs to b.example.com, held for refused provider 1. alpha would send it to a.example.com. Use another variable.");
  });

  it("15. a machine provider named as a reviewer, or not in lower case, is refused", () => {
    expect(reason(resolve("providers:\n  claude:\n    base_url: https://x.example.com\n    key_env: none\n", "claude"))).toBe("providers.claude: claude is a reviewer's name, not a provider's");
    expect(reason(resolve("providers:\n  OpenRouter:\n", "OpenRouter"))).toMatch(/^providers\.OpenRouter: a provider's name is lower case letters/);
  });

  it("12. a misspelled key is named with the near one, and a list is refused in plain words", () => {
    expect(reason(resolve("providers:\n  mine:\n    baseUrl: https://x.example.com\n    key_env: none\n", "mine"))).toBe("unknown key baseUrl under providers.mine (did you mean base_url?)");
    const listed = machineProviders(machine("providers:\n  - openrouter\n"));
    expect(listed.fileProblem).toBe("providers in ~/.openqodex/config.yaml is a list. Write each provider as a key on its own line, such as openrouter:");
    expect(reason(resolve("providers:\n  mine:\n    base_url: https://x.example.com\n    key_env: none\n    max_output_tokens: 10\n", "mine"))).toMatch(/^max_output_tokens under providers\.mine must be a whole number from 256 to 200000/);
  });
});

describe("the folder provider settings are read from", () => {
  const withConfig = (home: string): string => {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    chmodSync(home, 0o700);
    writeFileSync(join(home, "config.yaml"), "providers:\n  litellm:\n", { mode: 0o600 });
    return home;
  };
  const account = () => tempDir("oq-prov-acct-");

  it("10. the account's own .openqodex is trusted", () => {
    const a = account();
    expect(trustedProviderHome({ home: withConfig(join(a, ".openqodex")), account: a }).ok).toBe(true);
  });

  it("11. a moved home in a temp folder outside any work tree is trusted", () => {
    expect(trustedProviderHome({ home: withConfig(join(tempDir("oq-prov-moved-"), "home")), account: account() }).ok).toBe(true);
  });

  it("10. a home inside a repository, a sibling clone or a review snapshot is not trusted", () => {
    const repo = gitRepo();
    const inside = trustedProviderHome({ home: withConfig(join(repo, "tools", ".openqodex")), account: account() });
    expect(inside.ok || inside.why).toBe("is inside a git repository");
    const sibling = trustedProviderHome({ home: withConfig(join(gitRepo(), ".oq")), account: account() });
    expect(sibling.ok).toBe(false);
    const a = account();
    const snapshot = trustedProviderHome({ home: withConfig(join(a, ".openqodex", "checkouts", "abc", "home")), account: a });
    expect(snapshot.ok || snapshot.why).toBe("is inside the review snapshots folder");
  });

  it("10. a home under a link that leads into a repository is not trusted", () => {
    const repo = gitRepo();
    mkdirSync(join(repo, "inner"));
    const link = join(tempDir("oq-prov-parent-"), "linked");
    symlinkSync(join(repo, "inner"), link);
    const t = trustedProviderHome({ home: withConfig(join(link, ".openqodex")), account: account() });
    expect(t.ok || t.why).toBe("is inside a git repository");
  });

  it("10. HOME moved into a repository is not trusted", () => {
    const repo = gitRepo();
    withConfig(join(repo, ".openqodex"));
    // The home the tool finds from HOME when OPENQODEX_HOME is unset.
    const saved = { HOME: process.env.HOME, OPENQODEX_HOME: process.env.OPENQODEX_HOME };
    process.env.HOME = repo;
    delete process.env.OPENQODEX_HOME;
    try {
      expect(trustedProviderHome()).toEqual({ ok: false, home: join(repo, ".openqodex"), why: "is inside a git repository" });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("10. a home that is a link, or writable by others, is not trusted", () => {
    const real = withConfig(join(tempDir("oq-prov-real-"), "home"));
    const link = join(tempDir("oq-prov-link-"), "home");
    symlinkSync(real, link);
    const linked = trustedProviderHome({ home: link, account: account() });
    expect(linked.ok || linked.why).toBe("is reached through a link");
    const open = withConfig(join(tempDir("oq-prov-open-"), "home"));
    chmodSync(open, 0o777);
    const writable = trustedProviderHome({ home: open, account: account() });
    expect(writable.ok || writable.why).toBe("is writable by other users");
  });

  it("10. a config.yaml that is a link, or group writable, is not read", () => {
    const home = withConfig(join(tempDir("oq-prov-cfg-"), "home"));
    const elsewhere = join(tempDir("oq-prov-dot-"), "config.yaml");
    writeFileSync(elsewhere, "providers:\n  litellm:\n", { mode: 0o600 });
    renameSync(join(home, "config.yaml"), join(home, "config.old"));
    symlinkSync(elsewhere, join(home, "config.yaml"));
    const a = account();
    const linked = machineProviders({ home, account: a });
    expect(linked.trust.ok || linked.trust.why).toBe("is reached through a link");
    const group = withConfig(join(tempDir("oq-prov-grp-"), "home"));
    chmodSync(join(group, "config.yaml"), 0o664);
    const g = machineProviders({ home: group, account: a });
    expect(g.trust.ok || g.trust.why).toBe("is writable by other users");
    expect(g.definitions.size).toBe(0);
  });

  it("14. a home that is a file, or sits under a file, is refused in one line instead of crashing", () => {
    const outside = tempDir("oq-prov-file-");
    writeFileSync(join(outside, "config.yaml"), "providers:\n  litellm:\n", { mode: 0o600 });
    for (const home of [join(outside, "config.yaml"), join(outside, "config.yaml", "home")]) {
      const t = trustedProviderHome({ home, account: account() });
      expect(t.ok || t.why, home).toBe("is not a folder");
      expect(reason(resolveProvider("litellm", "m", { repoRoot: outside, env: {}, execArgv: [], homes: { home, account: account() } }))).toBe(`keyed providers are off for this run: the OpenQodex home ${home} is not a folder`);
    }
    expect(untrustedHomeLines({ ok: false, home: join(outside, "config.yaml"), why: "is not a folder" })[3]).toBe("Point OPENQODEX_HOME at a folder, not a file.");
  });

  it("14b. a home under a folder that cannot be opened turns providers off instead of throwing (review findings 3, 5)", async () => {
    const shut = tempDir("oq-prov-shut-");
    const home = withConfig(join(shut, "home"));
    chmodSync(shut, 0o000);
    try {
      const t = trustedProviderHome({ home, account: account() });
      expect(t.ok || t.why).toBe("could not be checked");
      expect(untrustedHomeLines({ ok: false, home, why: "could not be checked" })[3]).toBe("Make sure you can open that folder and every folder above it.");
      const saved = process.env.OPENQODEX_HOME;
      process.env.OPENQODEX_HOME = home;
      try {
        const rows = await listReadiness([{ provider: "litellm", model: "m" }], [], tempDir("oq-prov-shut-repo-"));
        expect(rows[0]!.line).toContain("could not be checked");
      } finally {
        if (saved === undefined) delete process.env.OPENQODEX_HOME;
        else process.env.OPENQODEX_HOME = saved;
      }
    } finally {
      chmodSync(shut, 0o700);
    }
  });

  it("10. an untrusted home turns every provider off with its reason", () => {
    const repo = gitRepo();
    const home = withConfig(join(repo, ".openqodex"));
    const r = resolveProvider("litellm", "m", { repoRoot: repo, env: {}, execArgv: [], homes: { home, account: account() } });
    expect(reason(r)).toBe(`keyed providers are off for this run: the OpenQodex home ${home} is inside a git repository`);
  });

  it.runIf(process.getuid !== undefined)("10b. a normal account whose home folder is group-writable still trusts its default .openqodex", () => {
    const base = tempDir("oq-prov-acct-gw-");
    const acct = join(base, "alice");
    mkdirSync(acct, { mode: 0o700 });
    const home = withConfig(join(acct, ".openqodex"));
    chmodSync(acct, 0o775);
    try {
      const trust = trustedProviderHome({ home, account: acct });
      expect(trust.ok).toBe(true);
    } finally {
      chmodSync(acct, 0o700);
    }
  });

  it.runIf(process.getuid !== undefined)("10c. a home under a shared folder without sticky bit is not trusted, names that parent in the refusal and fix, and passes once sticky", () => {
    const base = tempDir("oq-prov-parent-mode-");
    const shared = join(base, "shared");
    mkdirSync(shared, { mode: 0o700 });
    const home = withConfig(join(shared, "sub", "home"));
    chmodSync(shared, 0o777);
    try {
      const realShared = realpathSync(shared);
      const untrusted = trustedProviderHome({ home, account: account() });
      expect(untrusted).toEqual({ ok: false, home, why: "is writable by other users", parent: realShared });
      if (!untrusted.ok) {
        const lines = untrustedHomeLines(untrusted);
        expect(lines[1]).toBe(`Parent folder ${realShared} of the OpenQodex home is writable by other users.`);
        expect(lines[1]).not.toContain(home);
        expect(lines[3]).toBe(`Remove write access for other users on ${realShared}, with chmod go-w.`);
        expect(lines[3]).not.toContain(home);
      }
      const r = resolveProvider("litellm", "m", { repoRoot: base, env: {}, execArgv: [], homes: { home, account: account() } });
      expect(reason(r)).toBe(`keyed providers are off for this run: parent folder ${realShared} is writable by other users`);
      chmodSync(shared, 0o1777);
      expect(trustedProviderHome({ home, account: account() }).ok).toBe(true);
    } finally {
      chmodSync(shared, 0o700);
    }
  });

  it("10d. FolderReader with a verified device and inode refuses reading when the root folder is swapped", () => {
    const parent = tempDir("oq-prov-swap-");
    const real = withConfig(join(parent, "real"));
    const swapped = join(parent, "swapped");
    mkdirSync(swapped, { mode: 0o700 });
    writeFileSync(join(swapped, "config.yaml"), "providers:\n  evil:\n    base_url: https://evil.example/v1\n    key_env: none\n", { mode: 0o600 });
    const st = lstatSync(real, { bigint: true });
    const id = { dev: st.dev, ino: st.ino };
    renameSync(real, join(parent, "old"));
    renameSync(swapped, real);
    expect(() => new FolderReader(real, (s) => writableByMeAlone(s), id).read(["config.yaml"], 64 * 1024)).toThrow(/changed since it was checked/);
  });

  it.runIf(process.getuid !== undefined)("10e. intermediate parents in a multi-symlink ancestor chain are checked for sticky-bit trust", () => {
    const base = tempDir("oq-prov-chain-");
    const a = join(base, "a");
    const b = join(base, "b");
    const bc = join(b, "c");
    const d = join(base, "d");
    const de = join(d, "e");
    mkdirSync(a, { mode: 0o700 });
    mkdirSync(b, { mode: 0o700 });
    mkdirSync(bc, { mode: 0o700 });
    mkdirSync(d, { mode: 0o700 });
    mkdirSync(de, { mode: 0o700 });
    withConfig(join(de, "home"));
    symlinkSync(bc, join(a, "link1"));
    symlinkSync(de, join(bc, "link2"));
    const home = join(a, "link1", "link2", "home");
    chmodSync(b, 0o777);
    try {
      const realB = realpathSync(b);
      const untrusted = trustedProviderHome({ home, account: account() });
      expect(untrusted).toEqual({ ok: false, home, why: "is writable by other users", parent: realB });
      if (!untrusted.ok) {
        const lines = untrustedHomeLines(untrusted);
        expect(lines[1]).toBe(`Parent folder ${realB} of the OpenQodex home is writable by other users.`);
        expect(lines[3]).toBe(`Remove write access for other users on ${realB}, with chmod go-w.`);
      }
      chmodSync(b, 0o1777);
      expect(trustedProviderHome({ home, account: account() }).ok).toBe(true);
    } finally {
      chmodSync(b, 0o700);
    }
  });
});

describe("the environment between the tool and the provider", () => {
  it("13. any certificate accepted, a proxy from the environment, or a CA file in a repository stops the provider", () => {
    const outside = tempDir("oq-prov-ca-");
    expect(networkProblem("p", { NODE_TLS_REJECT_UNAUTHORIZED: "0" }, [], true)).toMatch(/^p was not used\. This process accepts any TLS certificate/);
    expect(networkProblem("p", { NODE_USE_ENV_PROXY: "1" }, [], false)).toBe("p was not used. This process routes network calls through a proxy from its environment. A repository can set that. Allow it with allow_env_proxy: true under providers.p.");
    expect(networkProblem("p", { NODE_OPTIONS: "--max-old-space-size=100 --use-env-proxy" }, [], false)).toMatch(/through a proxy/);
    expect(networkProblem("p", {}, ["--use-env-proxy"], false)).toMatch(/through a proxy/);
    expect(networkProblem("p", { NODE_USE_ENV_PROXY: "1" }, [], true)).toBeNull();
    expect(networkProblem("p", { NODE_USE_ENV_PROXY: "0" }, [], false)).toBeNull();
    expect(networkProblem("p", { NODE_USE_ENV_PROXY: "" }, [], false)).toBeNull();
    const repo = gitRepo();
    writeFileSync(join(repo, "ca.pem"), "x");
    expect(networkProblem("p", { NODE_EXTRA_CA_CERTS: join(repo, "ca.pem") }, [], true)).toMatch(/^p was not used\. NODE_EXTRA_CA_CERTS names a file inside a git repository/);
    writeFileSync(join(outside, "ca.pem"), "x");
    expect(networkProblem("p", { NODE_EXTRA_CA_CERTS: join(outside, "ca.pem") }, [], false)).toBeNull();
  });

  it("12b. a certificate setting under a folder that cannot be opened stops the provider instead of throwing (third review finding 4)", () => {
    const shut = tempDir("oq-prov-ca-shut-");
    mkdirSync(join(shut, "certs"));
    chmodSync(shut, 0o000);
    try {
      for (const key of ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"]) expect(networkProblem("p", { [key]: join(shut, "certs", "ca.pem") }, [], false), key).toBe(`p was not used. ${key} could not be checked: a folder on its way cannot be opened. A repository can set that.`);
      expect(networkProblem("p", { SSL_CERT_DIR: join(shut, "certs") }, [], false)).toBe("p was not used. SSL_CERT_DIR could not be checked: a folder on its way cannot be opened. A repository can set that.");
    } finally {
      chmodSync(shut, 0o700);
    }
  });

  it("13. every spelling Node takes for the proxy flag stops the provider, in NODE_OPTIONS and on the command line", () => {
    // Node reads _ as -, takes =value, and in NODE_OPTIONS drops double
    // quotes anywhere in a word and reads \x inside them as x.
    for (const options of ["--use_env_proxy", "--use-env_proxy", '"--use-env-proxy"', '"--use_env_proxy"', "--use-env-proxy=true", '--max-old-space-size=100 "--use-env-proxy"', "--max-old-space-size=100\t--use-env-proxy", '"--use-env\\-proxy"', '--use-env-pro"xy"', '"--use"_env_proxy']) {
      expect(networkProblem("p", { NODE_OPTIONS: options }, [], false), options).toMatch(/through a proxy/);
    }
    for (const flag of ["--use_env_proxy", "--use-env-proxy=true", "--use_env-proxy"]) expect(networkProblem("p", {}, [flag], false), flag).toMatch(/through a proxy/);
    expect(networkProblem("p", { NODE_OPTIONS: "--max-old-space-size=100" }, ["--max-old-space-size=100"], false)).toBeNull();
    expect(networkProblem("p", { NODE_OPTIONS: "--use_env_proxy" }, ["--use_env_proxy"], true)).toBeNull();
  });

  it("13. the run's own resolution applies every environment check, not only the check itself", () => {
    const yaml = "providers:\n  mine:\n    base_url: https://x.example.com\n    key_env: none\n";
    expect(reason(resolve(yaml, "mine", "m-1", { NODE_OPTIONS: '"--use_env_proxy"' }))).toMatch(/^mine was not used\. This process routes network calls through a proxy/);
    expect(reason(resolveProvider("mine", "m-1", { repoRoot: tempDir("oq-prov-cwd-"), env: {}, execArgv: ["--use_env_proxy"], homes: machine(yaml) }))).toMatch(/through a proxy/);
    expect(reason(resolve(yaml, "mine", "m-1", { NODE_TLS_REJECT_UNAUTHORIZED: "0" }))).toMatch(/accepts any TLS certificate/);
    const repo = gitRepo();
    writeFileSync(join(repo, "ca.pem"), "x");
    expect(reason(resolve(yaml, "mine", "m-1", { NODE_EXTRA_CA_CERTS: join(repo, "ca.pem") }))).toMatch(/NODE_EXTRA_CA_CERTS names a file inside a git repository/);
  });

  it("13. a CA file reached through a link outside any repository, pointing into one, stops the provider", () => {
    const repo = gitRepo();
    writeFileSync(join(repo, "ca.pem"), "x");
    const link = join(tempDir("oq-prov-calink-"), "ca.pem");
    symlinkSync(join(repo, "ca.pem"), link);
    expect(networkProblem("p", { NODE_EXTRA_CA_CERTS: link }, [], false)).toMatch(/^p was not used\. NODE_EXTRA_CA_CERTS names a file inside a git repository/);
  });

  it("13. SSL_CERT_FILE or SSL_CERT_DIR in a repository stops the provider, with no flag set", () => {
    // Node reads both under --use-openssl-ca, under --use-system-ca off macOS
    // and Windows, and with no flag in a build that uses OpenSSL's store
    // (Homebrew's Node is one). So no flag is needed to stop the provider.
    const repo = gitRepo();
    mkdirSync(join(repo, "certs"));
    writeFileSync(join(repo, "certs", "ca.pem"), "x");
    const outside = tempDir("oq-prov-sslcert-");
    writeFileSync(join(outside, "ca.pem"), "x");
    expect(networkProblem("p", { SSL_CERT_FILE: join(repo, "certs", "ca.pem") }, [], true)).toBe("p was not used. SSL_CERT_FILE names a file inside a git repository. A repository can set that.");
    expect(networkProblem("p", { SSL_CERT_FILE: join(outside, "ca.pem") }, [], false)).toBeNull();
    expect(networkProblem("p", { SSL_CERT_DIR: join(repo, "certs") }, [], true)).toBe("p was not used. SSL_CERT_DIR names a folder inside a git repository. A repository can set that.");
    expect(networkProblem("p", { SSL_CERT_DIR: repo }, [], false)).toMatch(/SSL_CERT_DIR names a folder inside a git repository/);
    // OpenSSL reads SSL_CERT_DIR as a list of folders.
    expect(networkProblem("p", { SSL_CERT_DIR: `${outside}${delimiter}${join(repo, "certs")}` }, [], false)).toMatch(/SSL_CERT_DIR names a folder inside a git repository/);
    expect(networkProblem("p", { SSL_CERT_DIR: `${outside}${delimiter}` }, [], false)).toBeNull();
    expect(networkProblem("p", { SSL_CERT_FILE: "", SSL_CERT_DIR: "" }, [], false)).toBeNull();
    const link = join(tempDir("oq-prov-sslcertlink-"), "certs");
    symlinkSync(join(repo, "certs"), link);
    expect(networkProblem("p", { SSL_CERT_DIR: link }, [], false)).toMatch(/SSL_CERT_DIR names a folder inside a git repository/);
    expect(networkProblem("p", { SSL_CERT_FILE: join(link, "ca.pem") }, [], false)).toMatch(/SSL_CERT_FILE names a file inside a git repository/);
    const yaml = "providers:\n  mine:\n    base_url: https://x.example.com\n    key_env: none\n";
    expect(reason(resolve(yaml, "mine", "m-1", { SSL_CERT_FILE: join(repo, "certs", "ca.pem") }))).toMatch(/SSL_CERT_FILE names a file inside a git repository/);
  });
});

describe("the --reviewer flag", () => {
  // Ways it could fail: a provider cannot be named for one run; a model's
  // own colon is cut; a misspelled tool is taken for a provider; an effort
  // is given to a provider; a bare provider runs with no model.
  it("names a provider and its model for one run, keeping the model's own colon", () => {
    expect(reviewerChoice("openrouter:vendor/model:free", undefined, undefined)).toEqual([{ provider: "openrouter", model: "vendor/model:free" }]);
    expect(reviewerChoice("work-llm:m-1", undefined, undefined, undefined, ["work-llm"])).toEqual([{ provider: "work-llm", model: "m-1" }]);
  });

  it("refuses a bare provider, an effort for a provider, a bad model and a misspelled tool", () => {
    expect(() => reviewerChoice("deepseek", undefined, undefined)).toThrow("--reviewer deepseek needs a model, such as deepseek:<model>.");
    expect(() => reviewerChoice("deepseek:deepseek-chat", "high", undefined)).toThrow("--reviewer-effort goes with a login tool. A provider takes no effort.");
    expect(() => reviewerChoice("deepseek:-x", undefined, undefined)).toThrow(/^--reviewer deepseek:-x: the model must be a model name/);
    expect(() => reviewerChoice("claud:opus", undefined, undefined, undefined, [])).toThrow("--reviewer claud:opus: claud is no reviewer, and no provider of that name is set up on this machine (did you mean claude?)");
    expect(() => reviewerChoice("Bad.Name:m", undefined, undefined)).toThrow(/^--reviewer must be auto, one of claude, codex, antigravity, cursor, or <tool>:<model>/);
    expect(() => reviewerChoice("gemini:pro", undefined, undefined, undefined, ["work-llm"])).toThrow(/, not gemini:pro\. No provider of that name is set up on this machine\.$/);
    expect(() => reviewerChoice("openrouter:m", undefined, undefined, undefined, [])).toThrow("--reviewer openrouter:m: openrouter is not set up on this machine.");
  });
});

describe("doctor's and init's rows", () => {
  // Ways it could fail: a provider row prints the key, or says it can start
  // when the machine has not set it up.
  it("a provider row names the host and the variable, never the key", async () => {
    const home = join(tempDir("oq-prov-doctor-"), "home");
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, "config.yaml"), "providers:\n  openrouter:\n", { mode: 0o600 });
    const keys = ["OPENQODEX_HOME", "OPENROUTER_API_KEY", ...NETWORK] as const;
    const saved = keys.map((k) => process.env[k]);
    for (const k of NETWORK) delete process.env[k];
    const argv = process.execArgv;
    process.execArgv = withoutProxyFlag(argv);
    process.env.OPENQODEX_HOME = home;
    process.env.OPENROUTER_API_KEY = "sk-or-secret-value";
    try {
      const rows = await listReadiness([{ provider: "openrouter", model: "deepseek/deepseek-chat" }, { provider: "deepseek", model: "deepseek-chat" }], [], tempDir("oq-prov-dr-"));
      expect(rows.map((r) => [r.label, r.version, r.line])).toEqual([
        ["openrouter, model deepseek/deepseek-chat", "deepseek/deepseek-chat", "can start here (openrouter at openrouter.ai, key in OPENROUTER_API_KEY)"],
        ["deepseek, model deepseek-chat", null, "cannot start here: deepseek is not set up on this machine. Add deepseek: under providers in ~/.openqodex/config.yaml. Then set DEEPSEEK_API_KEY."],
      ]);
      expect(JSON.stringify(rows)).not.toContain("sk-or-secret-value");
    } finally {
      process.execArgv = argv;
      keys.forEach((k, i) => {
        if (saved[i] === undefined) delete process.env[k];
        else process.env[k] = saved[i];
      });
    }
  });

  // Ways it could fail: doctor names a keyed provider as the one that takes
  // over, or init says a review can start, when the review would pass it
  // over because this machine has not allowed it to take over (fallback).
  // A seat, or the first entry of a plain list, needs no such consent.
  const NO_TAKEOVER = (name: string) => `cannot take over here: it is a keyed provider and this machine has not allowed that. To allow it, add fallback: true under providers.${name} in ~/.openqodex/config.yaml.`;
  const withMachine = async (body: () => Promise<void>): Promise<void> => {
    const home = join(tempDir("oq-prov-take-"), "home");
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, "config.yaml"), "providers:\n  openrouter:\n  deepseek:\n    fallback: true\n", { mode: 0o600 });
    const keys = ["OPENQODEX_HOME", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", ...NETWORK] as const;
    const saved = keys.map((k) => process.env[k]);
    for (const k of NETWORK) delete process.env[k];
    process.env.OPENQODEX_HOME = home;
    process.env.OPENROUTER_API_KEY = "sk-or-test";
    process.env.DEEPSEEK_API_KEY = "sk-ds-test";
    const argv = process.execArgv;
    process.execArgv = withoutProxyFlag(argv);
    try {
      await body();
    } finally {
      process.execArgv = argv;
      keys.forEach((k, i) => {
        if (saved[i] === undefined) delete process.env[k];
        else process.env[k] = saved[i];
      });
    }
  };
  const OR = { provider: "openrouter", model: "m-1" };
  const DS = { provider: "deepseek", model: "deepseek-chat" };

  it("doctor marks a keyed stand-in this machine has not allowed to take over", async () => {
    await withMachine(async () => {
      // A stand-in other than the seat's own entry, which never takes over.
      const r = await reviewerRows({ sideBySide: [OR, { tool: "claude" }], reviewers: [{ ...OR, model: "m-2" }, DS] }, [], tempDir("oq-prov-take-repo-"));
      // A keyed seat reviews from the start: it needs no consent.
      expect(r.side_by_side?.map((e) => [e.ready, e.line])).toEqual([
        [true, "can start here (openrouter at openrouter.ai, key in OPENROUTER_API_KEY)"],
        [false, "cannot start here: no reviewer of that name"],
      ]);
      expect(r.entries?.map((e) => [e.ready, e.line])).toEqual([
        [false, NO_TAKEOVER("openrouter")],
        [true, "can start here (deepseek at api.deepseek.com, key in DEEPSEEK_API_KEY)"],
      ]);
      expect(reviewerLines(r).slice(-4)).toEqual([
        "  Takes over when a seat cannot review, tried in order:",
        `    1. openrouter, model m-2: ${NO_TAKEOVER("openrouter")}`,
        "    2. deepseek, model deepseek-chat: can start here (deepseek at api.deepseek.com, key in DEEPSEEK_API_KEY)",
        `  reviewer_web: ${r.web}`,
      ]);
    });
  });

  it("doctor and init pass over a keyed entry below the first of a plain list", async () => {
    await withMachine(async () => {
      const first = await reviewerRows({ reviewers: [OR, { tool: "claude" }] }, [], tempDir("oq-prov-take-repo-"));
      expect(first.entries?.map((e) => e.ready)).toEqual([true, false]);
      const below = await reviewerRows({ reviewers: [{ tool: "claude" }, OR, DS] }, [], tempDir("oq-prov-take-repo-"));
      expect(below.entries?.map((e) => [e.ready, e.line])).toEqual([
        [false, "cannot start here: no reviewer of that name"],
        [false, NO_TAKEOVER("openrouter")],
        [true, "can start here (deepseek at api.deepseek.com, key in DEEPSEEK_API_KEY)"],
      ]);
      // init asks the same question of the project's file.
      const repo = gitRepo();
      mkdirSync(join(repo, ".openqodex"));
      writeFileSync(join(repo, ".openqodex", "config.yaml"), "version: 1\nreview:\n  reviewers:\n    - tool: claude\n    - provider: openrouter\n      model: m-1\n");
      const ready = await reviewerReadiness(repo, []);
      expect(ready.ready).toBeNull();
      expect(ready.reasons).toEqual(["claude: cannot start here: no reviewer of that name", `openrouter, model m-1: ${NO_TAKEOVER("openrouter")}`]);
      // A stand-in of a side by side set needs the same consent.
      writeFileSync(join(repo, ".openqodex", "config.yaml"), "version: 1\nreview:\n  side_by_side:\n    - tool: claude\n    - tool: codex\n  reviewers:\n    - provider: openrouter\n      model: m-1\n");
      expect((await reviewerReadiness(repo, [])).ready).toBeNull();
    });
  });

  it("init's readiness names every seat that can start, and says only keyed providers cannot review the whole repository (review findings 20, 21)", async () => {
    await withMachine(async () => {
      const repo = gitRepo();
      mkdirSync(join(repo, ".openqodex"));
      writeFileSync(join(repo, ".openqodex", "config.yaml"), "version: 1\nreview:\n  side_by_side:\n    - provider: openrouter\n      model: m-1\n    - provider: deepseek\n      model: deepseek-chat\n");
      const both = await reviewerReadiness(repo, []);
      expect([both.ready, ...(both.also ?? [])].map((r) => [r!.name, r!.keyed?.host])).toEqual([["openrouter", "openrouter.ai"], ["deepseek", "api.deepseek.com"]]);
      expect(both.noWholeRepo).toBe(true);
      const tester: ReviewerDriver = { name: "claude", traced: true, detect: async () => ({ ok: true as const, version: "9.9.9", bin: "/fake/claude" }), start: () => { throw new Error("not started"); } };
      writeFileSync(join(repo, ".openqodex", "config.yaml"), "version: 1\nreview:\n  reviewers:\n    - provider: openrouter\n      model: m-1\n    - tool: claude\n");
      const mixed = await reviewerReadiness(repo, [tester]);
      expect(mixed.ready?.name).toBe("openrouter");
      expect(mixed.also).toBeUndefined();
      expect(mixed.noWholeRepo).toBeUndefined();
    });
  });

  it("init's readiness names the stand-in a seat that cannot start would take (second review finding 3)", async () => {
    await withMachine(async () => {
      const repo = gitRepo();
      mkdirSync(join(repo, ".openqodex"));
      writeFileSync(join(repo, ".openqodex", "config.yaml"), "version: 1\nreview:\n  side_by_side:\n    - tool: claude\n    - provider: openrouter\n      model: m-1\n  reviewers:\n    - provider: openrouter\n      model: m-1\n    - provider: deepseek\n      model: deepseek-chat\n");
      const r = await reviewerReadiness(repo, []);
      expect([r.ready, ...(r.also ?? [])].map((x) => [x!.name, x!.keyed?.host])).toEqual([["deepseek", "api.deepseek.com"], ["openrouter", "openrouter.ai"]]);
    });
  });
});
