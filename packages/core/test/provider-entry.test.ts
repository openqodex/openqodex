// A keyed provider named in the repository's .openqodex/config.yaml: the
// entry takes a name and a model, nothing else. The address and the key
// live only on the developer's machine.
//
// Ways it could fail, written before the code:
//  1. A tool-only list parses, warns or hashes differently than before
//     providers existed.
//  2. A provider entry with no model, with a tool too, or with an effort
//     is accepted.
//  3. A provider named like a reviewer, `auto`, `none`, or with a capital
//     letter, a dot, a slash or a colon is accepted, so a name can shadow a
//     reviewer or read as an address.
//  4. A repository sets an address, a key, its variable, headers, fallback,
//     the model list, the output limit, the proxy switch or the repository
//     list, in any spelling (camelCase, kebab-case, upper case), and the
//     setting is taken or only warned about.
//  5. The same under pr_review is missed, or the message names review
//     instead of the key the developer wrote.
//  6. A providers block anywhere in the file, at any depth, is accepted.
//  7. A key set directly under the review block is accepted.
//  8. An unrelated unknown key in an entry stops the file, where today it
//     is a warning.
//  9. A YAML alias that points back at itself hangs or crashes the check.
// 10. A custom scanner's severity_map whose scanner names a label
//     `providers` is refused, though it is the scanner's own word.
// 11. A repository switches on a reviewer of weaker proof with
//     allow_reviewers, at the top, under review, in an entry or under
//     side_by_side, in any spelling (T23).
import { describe, expect, it } from "vitest";
import { configHash, entryLabel, entryName, parseConfig } from "../src/index.js";

const list = (...entries: string[]) => `review:\n  reviewers:\n${entries.map((e) => `    - ${e.replace(/\n/g, "\n      ")}\n`).join("")}`;
const error = (text: string): string => {
  try {
    parseConfig(text);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected the file to be refused");
};

describe("a provider entry in the repository file", () => {
  it("1. a list of tools parses, warns and hashes exactly as before", () => {
    const { config, warnings } = parseConfig(list("tool: claude\nmodel: opus\neffort: high", "tool: codex"));
    expect(warnings).toEqual([]);
    expect(config.reviewers).toEqual([{ tool: "claude", model: "opus", effort: "high" }, { tool: "codex" }]);
    // Recorded from the build before providers existed.
    expect(configHash(config)).toBe("023c3d5f52bb5704c81f383e71f7d015bf03ec71f99180d4185d9dfa64f32eed");
  });

  it("2. takes a provider with a model, beside a tool", () => {
    const { config, warnings } = parseConfig(list("tool: claude\nmodel: opus", "provider: openrouter\nmodel: deepseek/deepseek-chat:free"));
    expect(warnings).toEqual([]);
    expect(config.reviewers).toEqual([{ tool: "claude", model: "opus" }, { provider: "openrouter", model: "deepseek/deepseek-chat:free" }]);
    expect(entryName(config.reviewers![1]!)).toBe("openrouter");
    expect(entryLabel(config.reviewers![1]!)).toBe("openrouter, model deepseek/deepseek-chat:free");
  });

  it("2. refuses a provider with no model, with a tool too, or with an effort", () => {
    expect(error(list("provider: deepseek"))).toMatch(/review\.reviewers\[0\]\.model: deepseek needs a model, such as provider: deepseek with model: <name>/);
    expect(error(list("tool: claude\nprovider: deepseek\nmodel: x"))).toMatch(/review\.reviewers\[0\]: an entry names a tool or a provider, not both/);
    expect(error(list("provider: deepseek\nmodel: deepseek-chat\neffort: high"))).toMatch(/review\.reviewers\[0\]\.effort: a provider takes no effort/);
    expect(error(list("model: opus"))).toMatch(/review\.reviewers\[0\]: an entry needs a tool \(claude, codex or antigravity\) or a provider/);
    expect(error(list("provider: deepseek\nmodel: '-x'"))).toMatch(/review\.reviewers\[0\]\.model: /);
    expect(error(list("provider: deepseek\nmodel: 'a b'"))).toMatch(/review\.reviewers\[0\]\.model: /);
  });

  it("3. refuses a name that shadows a reviewer or reads as an address", () => {
    for (const name of ["claude", "codex", "cursor", "auto", "none", "OpenRouter", "my.host", "a/b", "a:b", "-x", "1abc", "", "a".repeat(33)]) {
      expect(error(list(`provider: '${name}'\nmodel: m`)), name).toMatch(/review\.reviewers\[0\]\.provider: /);
    }
  });

  it("4. refuses an address, a key or a machine switch in an entry, in any spelling, with the four-line message", () => {
    for (const key of ["base_url", "baseUrl", "API-BASE", "url", "endpoint", "key_env", "keyEnv", "api_key", "token", "headers", "fallback", "models", "max_output_tokens", "allow_env_proxy", "repos", "proxy"]) {
      const text = list(`provider: openrouter\nmodel: m\n${key}: x`);
      expect(error(text), key).toBe(
        [
          `.openqodex/config.yaml sets review.reviewers[0].${key}.`,
          "A repository cannot set a provider's address or key.",
          "Define the provider in ~/.openqodex/config.yaml on your machine.",
          "Then name it here with provider: <name>.",
        ].join("\n"),
      );
    }
    // On a tool entry too: a repository never grants itself a switch.
    expect(error(list("tool: claude\nfallback: true"))).toMatch(/^\.openqodex\/config\.yaml sets review\.reviewers\[0\]\.fallback\./);
  });

  it("5. refuses the same under pr_review, naming pr_review", () => {
    expect(error("pr_review:\n  reviewers:\n    - provider: openrouter\n      model: m\n      base_url: https://x\n")).toMatch(/^\.openqodex\/config\.yaml sets pr_review\.reviewers\[0\]\.base_url\./);
  });

  it("6. refuses a providers block at the top, under review, and three deep", () => {
    expect(error("providers:\n  openrouter: {}\n")).toMatch(/^\.openqodex\/config\.yaml sets providers\./);
    expect(error("review:\n  providers:\n    x: {}\n")).toMatch(/^\.openqodex\/config\.yaml sets review\.providers\./);
    expect(error("graph:\n  a:\n    b:\n      Providers: {}\n")).toMatch(/^\.openqodex\/config\.yaml sets graph\.a\.b\.Providers\./);
    expect(error("scanners:\n  custom:\n    - providers: {}\n")).toMatch(/sets scanners\.custom\[0\]\.providers\./);
  });

  it("11. refuses allow_reviewers anywhere in a repository file, with its own message (T23)", () => {
    const lines = (where: string) => [`.openqodex/config.yaml sets ${where}.`, "A repository cannot switch on a reviewer.", "Only your machine can, in ~/.openqodex/config.yaml."].join("\n");
    expect(error("allow_reviewers: [antigravity]\n")).toBe(lines("allow_reviewers"));
    expect(error("review:\n  allow_reviewers: [antigravity]\n")).toBe(lines("review.allow_reviewers"));
    expect(error(list("tool: claude\nallow_reviewers: [antigravity]"))).toBe(lines("review.reviewers[0].allow_reviewers"));
    expect(error("review:\n  side_by_side:\n    allow_reviewers: [antigravity]\n")).toBe(lines("review.side_by_side.allow_reviewers"));
    expect(error("review:\n  side_by_side:\n    - tool: claude\n      allowReviewers: [antigravity]\n")).toBe(lines("review.side_by_side[0].allowReviewers"));
    expect(error("pr_review:\n  Allow-Reviewers: [antigravity]\n")).toBe(lines("pr_review.Allow-Reviewers"));
  });

  it("10. takes a custom scanner's severity label named providers", () => {
    const custom = "scanners:\n  custom:\n    - source: https://github.com/example/jsontool\n      run: jsontool --json {target}\n      format: json-map\n      map:\n        items: r\n        file: f\n        line: l\n        rule: r\n        message: m\n        severity_map: { providers: low, Providers: high }\n";
    expect(JSON.stringify(parseConfig(custom).config.custom)).toContain('"severity_map":{"providers":"low","Providers":"high"}');
    expect(error(`${custom}providers: {}\n`)).toMatch(/^\.openqodex\/config\.yaml sets providers\./);
  });

  it("10b. a severity_map shared by alias with an ordinary place is refused there, in either order (review findings 28, 31)", () => {
    const custom = (map: string) => `scanners:\n  custom:\n    - source: https://github.com/example/jsontool\n      run: jsontool --json {target}\n      format: json-map\n      map:\n        items: r\n        file: f\n        line: l\n        rule: r\n        message: m\n        severity_map: ${map}\n`;
    expect(error(`${custom("&m { providers: low }")}graph: *m\n`)).toMatch(/sets graph\.providers\./);
    expect(error(`graph: &m { providers: low }\n${custom("*m")}`)).toMatch(/sets graph\.providers\./);
  });

  it("10c. a providers key inside the hosted probes block is the hosted review's, never refused (review finding 27)", () => {
    const { warnings } = parseConfig("probes:\n  web:\n    providers: [a]\n");
    expect(warnings.join("\n")).toMatch(/probes/);
    expect(error("probes: &p\n  providers: [a]\nreview: *p\n")).toMatch(/sets review\.providers\./);
  });

  it("7. refuses an address or a key directly under the review block", () => {
    expect(error("review:\n  base_url: https://x\n")).toMatch(/^\.openqodex\/config\.yaml sets review\.base_url\./);
    expect(error("review:\n  KEY: x\n")).toMatch(/sets review\.KEY\./);
  });

  it("8. an unrelated unknown key in an entry stays a warning", () => {
    const { config, warnings } = parseConfig(list("provider: deepseek\nmodel: deepseek-chat\ncolor: blue"));
    expect(warnings).toEqual(["unknown key review.reviewers[0].color is ignored"]);
    expect(config.reviewers).toEqual([{ provider: "deepseek", model: "deepseek-chat" }]);
  });

  it("9. an alias that points back at itself ends with an answer", () => {
    const run = () => parseConfig("graph: &a\n  self: *a\n");
    // Either the parser refuses the file or the check walks past the loop;
    // it never hangs or overflows the stack.
    try {
      run();
    } catch (e) {
      expect((e as Error).message).not.toMatch(/Maximum call stack/);
    }
  });
});
