// Failure list, written before the code:
// 1. A hand-edited README number (in Martian or Validation Bench) passes --check.
// 2. Missing board numbers are presented as measured numbers.
// 3. A results folder supplies a number absent from the index.
// 4. A stale full page passes --check, or checking rewrites it.
// 5. Historical accepted runs appear instead of the current group pointers.
// 6. Board metrics and A/A noise are lost or mixed with issue recall.
// 7. A run whose findings all wait for a ruling shows 0% issue recall as if measured.
// 8. An AACR-Bench row with no board numbers and no ruled hit is dropped from docs/benchmark-results.md.
// 9. An accepted entry's board numbers are edited after they were recorded, and the page shows them.
// 10. A number tuned on its own cases (tunedOn) is shown as if it were a score.
// 11. A Greptile or Martian row shows its best repeat, or its range as a confidence interval (O9).
// 12. Two full-page rows of one reviewer and model read alike when their groups differ, including unknown reviewer model resolution (issues #280, #310).
// 13. The planted-bug chart shows a number the index does not hold, or a hand-edited chart passes --check.
// 14. The planted-bug chart shows a run tuned on its own cases because its scoring rules are newer.
// 15. An internal control baseline appears in docs/benchmark-results.md or README.md.
// 16. martian-board.json disagrees with its pinned repeat counts, aggregate evidence hashes, or leaks private paths/PR identities and passes.
// 17. Martian places disagree with openqodex.com (#1 for 0.32.0 our run, #2 Copilot, ties at 3 and 5, clarified as table sort not official Martian ranking, no beat-Copilot-every-run claim), or Validation Bench assigns an official rank to our 0.32.0 RC self-run, misplaces it, drops judge/training caveats tied to our run, or admits a general coding agent or invalid self-run counts.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";
import { aacrOutside } from "./outside-fixture.mjs";
import { boardHash, groupKeys, scoreHash } from "../lib/index.mjs";
import { rangeLine } from "../../scripts/benchmark-results.mjs";

afterAll(removeTempDirs);
const repo = fileURLToPath(new URL("../../", import.meta.url));
const script = join(repo, "scripts/benchmark-results.mjs");
function fixture() {
  const root = tempDir("benchmark-results-");
  mkdirSync(join(root, "docs"));
  cpSync(join(repo, "benchmark/index"), join(root, "benchmark/index"), { recursive: true });
  writeFileSync(join(root, "README.md"), "# Test\n\n<!-- benchmark-results:start -->\n<!-- benchmark-results:end -->\n");
  return root;
}
const run = (root, ...args) => spawnSync(process.execPath, [script, "--root", root, ...args], { encoding: "utf8" });
const page = (root) => readFileSync(join(root, "docs/benchmark-results.md"), "utf8");
const readme = (root) => readFileSync(join(root, "README.md"), "utf8");
// The tests read the accepted pointer, so a newly accepted run does not break them.
const pointer = (root) => JSON.parse(readFileSync(join(root, "benchmark/index/accepted.json"), "utf8"));
const entryFile = (root, runId) => join(root, "benchmark/index/runs", `${runId}.json`);
// Writes an edited entry and records its board numbers in the pointer, as accept or a board refresh would.
const putRecorded = (root, entry) => {
  writeFileSync(entryFile(root, entry.runId), JSON.stringify(entry));
  const accepted = pointer(root);
  for (const a of [accepted, ...Object.values(accepted.groups)]) {
    if (a.runId !== entry.runId) continue;
    if (entry.outside === undefined) delete a.boardHash;
    else a.boardHash = boardHash(entry);
  }
  writeFileSync(join(root, "benchmark/index/accepted.json"), JSON.stringify(accepted));
};
const aacrGroup = (root, { boarded = false } = {}) => {
  const accepted = pointer(root);
  const key = Object.keys(accepted.groups).find((k) => k.startsWith("aacr|") && (!boarded || accepted.groups[k].boardHash));
  expect(key).toBeDefined();
  const { runId } = pointer(root).groups[key];
  const entry = JSON.parse(readFileSync(entryFile(root, runId), "utf8"));
  return { runId, config: groupKeys(entry).find((g) => g.key === key).config };
};

it("rejects a hand-edited README number in Martian or Validation Bench and names its first differing line", () => {
  const root = fixture();
  expect(run(root).status).toBe(0);
  expect(run(root, "--check").status).toBe(0);
  const path = join(root, "README.md");
  const original = readme(root);
  const lines = original.split("\n");
  for (const marker of ["| **1** | **OpenQodex 0.32.0** |", "| *Self-run* | **OpenQodex 0.32.0** |"]) {
    const editedLines = [...lines];
    const index = editedLines.findIndex((l) => l.includes(marker) && /\d+\.\d%/.test(l));
    expect(index).toBeGreaterThan(-1);
    editedLines[index] = editedLines[index].replace(/(\d+)\.(\d)%/, (_, whole, tenth) => `${whole}.${(Number(tenth) + 1) % 10}%`);
    const edited = editedLines.join("\n");
    expect(edited).not.toBe(original);
    writeFileSync(path, edited);
    const result = run(root, "--check");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`README.md:${index + 1}`);
    expect(readFileSync(path, "utf8")).toBe(edited);
    writeFileSync(path, original);
  }
});

it("labels an accepted AACR row without board numbers as not yet board-scored", () => {
  const root = fixture();
  const { runId } = aacrGroup(root);
  const entry = JSON.parse(readFileSync(entryFile(root, runId), "utf8"));
  delete entry.outside;
  putRecorded(root, entry);
  expect(run(root).status).toBe(0);
  const line = page(root).split("\n").find((l) => l.startsWith(`[${runId}]`));
  expect(line).toContain("not yet board-scored");
  expect(line).not.toMatch(/\d%/);
});

it("never takes a number from a results folder", () => {
  const root = fixture();
  expect(run(root).status).toBe(0);
  const before = page(root);
  const results = join(root, "benchmark/results", pointer(root).runId);
  mkdirSync(results, { recursive: true });
  writeFileSync(join(results, "score.json"), JSON.stringify({ outside: { aacr: { precision: 0.123456 } } }));
  expect(run(root, "--check").status).toBe(0);
  expect(run(root).status).toBe(0);
  expect(page(root)).toBe(before);
});

it("rejects a stale full page without rewriting it", () => {
  const root = fixture();
  expect(run(root).status).toBe(0);
  const path = join(root, "docs/benchmark-results.md");
  writeFileSync(path, "wrong\n");
  const result = run(root, "--check");
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("docs/benchmark-results.md:1");
  expect(page(root)).toBe("wrong\n");
});

it("publishes only the current accepted non-control groups", () => {
  const root = fixture();
  expect(run(root).status).toBe(0);
  const groups = Object.entries(pointer(root).groups).filter(([key]) => key.split("|")[5] !== "control");
  const controlGroups = Object.entries(pointer(root).groups).filter(([key]) => key.split("|")[5] === "control");
  expect(controlGroups.length).toBeGreaterThan(0);
  // One full-page row per published accepted group; each row links its run.
  expect(page(root).split("\n").filter((l) => l.startsWith("| ") && l.includes("/releases/download/")).length).toBe(groups.length);
  for (const [, { runId }] of groups) expect(page(root)).toContain(`[${runId}]`);
  // Internal plain-agent control baselines stay in accepted.json and off public docs and README.
  for (const [, { runId }] of controlGroups) expect(page(root)).not.toContain(runId);
  for (const text of [page(root), readme(root)]) expect(text).not.toContain("control-graph-off");
  // A legacy run that no group points at.
  expect(page(root)).not.toContain("2026-10-08-752b77f");
});

it("keeps indexed board metrics and A/A issue noise separate", () => {
  const root = fixture();
  const { runId, config: aacrConfig } = aacrGroup(root);
  const path = entryFile(root, runId);
  const entry = JSON.parse(readFileSync(path, "utf8"));
  entry.outside = aacrOutside(aacrConfig, {
    generated: 5, expected: 4, matched: 2, semanticMatched: 1, mode: "llm",
  });
  expect(entry.outside.aacr.problems).toEqual([]);
  expect(entry.outside.aacr.byConfig[aacrConfig].mean).toEqual({
    line: { matches: 2, generated: 5, expected: 4, precision: 0.4, recall: 0.5, f1: expect.closeTo(4 / 9) },
    semantic: { precision: 0.2, recall: 0.25, f1: expect.closeTo(2 / 9), noiseRate: 0.8 },
  });
  putRecorded(root, entry);
  // An A/A twin of an accepted run with at least three issues found, three issues apart.
  const accepted = Object.entries(pointer(root).groups).map(([key, a]) => {
    const e = JSON.parse(readFileSync(entryFile(root, a.runId), "utf8"));
    return { e, config: groupKeys(e).find((g) => g.key === key).config };
  });
  const { e: parent, config } = accepted.find(({ e, config }) => e.scores[config].issueRecall.all.hit >= 3);
  const twin = structuredClone(parent);
  twin.runId = `${parent.runId}-aa`;
  twin.asset.url = parent.asset.url.replace(`/${parent.runId}.tar.gz`, `/${twin.runId}.tar.gz`);
  Object.assign(twin, { accepted: false, acceptedAt: null, acceptedBy: null });
  twin.scores[config].issueRecall.all.hit -= 3;
  writeFileSync(entryFile(root, twin.runId), JSON.stringify(twin));
  expect(run(root).status).toBe(0);
  expect(page(root)).toContain("20.0% | 25.0% | 22.2% | 80.0% | 40.0% | 50.0%");
  expect(page(root)).toContain(`The difference is 3 issues across ${parent.repeat} repeats`);
});

it("shows a run whose findings all wait for a ruling as not yet ruled, never as 0%", () => {
  const root = fixture();
  const accepted = pointer(root);
  const [key, { runId }] = Object.entries(accepted.groups).find(([k]) => k.startsWith("planted|") && k.includes("|review|"));
  const entry = JSON.parse(readFileSync(entryFile(root, runId), "utf8"));
  const { config } = groupKeys(entry).find((g) => g.key === key);
  const s = entry.scores[config];
  s.issueRecall.all.hit = 0;
  s.precision.lower.hit = 0;
  s.precision.upper.hit = s.precision.upper.of;
  writeFileSync(entryFile(root, runId), JSON.stringify(entry));
  // The pointer records the changed numbers, as an accept of this entry would.
  for (const a of [accepted, ...Object.values(accepted.groups)]) if (a.runId === runId) a.scoreHash = scoreHash(entry);
  writeFileSync(join(root, "benchmark/index/accepted.json"), JSON.stringify(accepted));
  expect(run(root).status).toBe(0);
  const row = page(root).split("\n").find((l) => l.includes(`[${runId}]`));
  expect(row).toContain("not yet ruled");
  expect(row).not.toContain(`0/${s.issueRecall.all.of}`);
});

it("keeps an AACR-Bench row on docs/benchmark-results.md whether or not it has board numbers", () => {
  const root = fixture();
  const { runId, config } = aacrGroup(root);
  const entry = JSON.parse(readFileSync(entryFile(root, runId), "utf8"));
  delete entry.outside;
  expect(entry.scores[config].issueRecall.all.hit).toBe(0);
  putRecorded(root, entry);
  expect(run(root).status).toBe(0);
  expect(page(root).split("\n").some((l) => l.startsWith("| ") && l.includes(`[${runId}]`))).toBe(true);
  expect(readme(root)).not.toContain("AACR-Bench");
  entry.outside = aacrOutside(config);
  putRecorded(root, entry);
  expect(run(root).status).toBe(0);
  expect(page(root)).toContain("Semantic precision");
});

it("rejects an accepted entry whose board numbers were edited after they were recorded", () => {
  const root = fixture();
  const { runId, config } = aacrGroup(root, { boarded: true });
  const entry = JSON.parse(readFileSync(entryFile(root, runId), "utf8"));
  expect(Object.values(pointer(root).groups).find((a) => a.runId === runId).boardHash).toBe(boardHash(entry));
  entry.outside.aacr.byConfig[config].mean.semantic.precision = 0.9;
  writeFileSync(entryFile(root, runId), JSON.stringify(entry));
  for (const args of [[], ["--check"]]) {
    const result = run(root, ...args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`the board numbers of ${runId} are not the ones recorded`);
  }
});

it("labels the number of an entry tuned on its own cases", () => {
  const root = fixture();
  const { runId } = aacrGroup(root);
  const entry = JSON.parse(readFileSync(entryFile(root, runId), "utf8"));
  putRecorded(root, { ...entry, tunedOn: true });
  const r = run(root);
  expect(r.status, r.stderr).toBe(0);
  expect(page(root), "a tuned number is shown without its label").toMatch("(tuned on these cases)");
});

it("a Greptile or Martian row prints the mean of its repeats with the lowest and highest, and says the range is not a confidence interval", () => {
  const asset = { url: "https://example.invalid/run.tar.gz" };
  const greptile = { runId: "r-greptile", asset, suite: "greptile", outside: { greptile: { range: { library: { metric: "caught", of: 50, repeats: 3, min: 28, mean: 30, max: 33 } } } } };
  expect(rangeLine(greptile, { config: "model-gpt-6.1-sol-graph-on" })).toBe("[r-greptile](https://example.invalid/run.tar.gz), model-gpt-6.1-sol-graph-on: caught 30.0 of 50 cases on average (60.0%), from 28 to 33 across 3 repeats. The range is the lowest and highest repeat, not a confidence interval.");
  const martian = { runId: "r-martian", asset, suite: "martian", outside: { martian: { range: { "cli-claude": { metric: "f1", profile: "core", repeats: 3, min: 0.25, mean: 0.375, max: 0.5 } } } } };
  expect(rangeLine(martian, { config: "claude-graph-on" })).toContain("F1 37.5% on average, from 25.0% to 50.0% across 3 repeats");
  expect(rangeLine({ ...martian, outside: undefined }, { config: "claude-graph-on" })).toBeNull();
});

it("a board score line of an entry tuned on its own cases carries the label", () => {
  const greptile = { runId: "r-greptile", asset: { url: "https://example.invalid/run.tar.gz" }, suite: "greptile", tunedOn: true, outside: { greptile: { range: { library: { metric: "caught", of: 50, repeats: 3, min: 28, mean: 30, max: 33 } } } } };
  expect(rangeLine(greptile, { config: "model-gpt-6.1-sol-graph-on" }), "a tuned board score is shown without its label").toContain("caught 30.0 of 50 cases on average (60.0%), from 28 to 33 (tuned on these cases) across 3 repeats");
});

it("gives every full-page row a distinct label when groups share a reviewer and model, including unknown reviewer models", () => {
  const root = fixture();
  const accepted = pointer(root);
  const [key, { runId }] = Object.entries(accepted.groups).find(([k]) => k.startsWith("planted|") && k.includes("|review|"));
  const entry = JSON.parse(readFileSync(entryFile(root, runId), "utf8"));
  const { config } = groupKeys(entry).find((g) => g.key === key);
  const plant = (suffix, edit) => {
    const twin = structuredClone(entry);
    twin.runId = `${runId}-${suffix}`;
    twin.asset.url = entry.asset.url.replace(`/${runId}.tar.gz`, `/${twin.runId}.tar.gz`);
    edit(twin);
    writeFileSync(entryFile(root, twin.runId), JSON.stringify(twin));
    const twinKey = groupKeys(twin).find((g) => g.config === config).key;
    expect(twinKey).not.toBe(key);
    accepted.groups[twinKey] = { ...accepted.groups[key], runId: twin.runId, scoreHash: scoreHash(twin) };
    return twin;
  };
  const rules = plant("rules", (t) => { t.rulesVersion = entry.rulesVersion + 100; });
  const path = plant("path", (t) => { t.path = entry.path === "server" ? "laptop" : "server"; });
  plant("unknown-model", (t) => { t.reviewers = { "model:claude": { version: null, model: "claude-opus-5-5" } }; });
  writeFileSync(join(root, "benchmark/index/accepted.json"), JSON.stringify(accepted));
  const r = run(root);
  expect(r.status, r.stderr).toBe(0);
  const rows = page(root).split("\n").filter((l) => l.startsWith("| ") && l.includes("/releases/download/"));
  const labels = rows.map((l) => l.split(" | ").slice(0, 3).join(" | "));
  expect(new Set(labels).size, `rows a reader cannot tell apart:\n${labels.join("\n")}`).toBe(labels.length);
  expect(labels.some((l) => l.includes(`scoring rules ${rules.rulesVersion}`))).toBe(true);
  expect(labels.some((l) => l.includes(`${path.path} path`))).toBe(true);
  expect(labels.some((l) => l.includes("group model unknown"))).toBe(true);
  // A non-colliding row whose display model resolved from reviewers does not carry a contradictory unknown label.
  const nonColliding = rows.find((l) => l.includes("2026-10-12-b43b25b-aacr-gpt61"));
  expect(nonColliding).toContain("| gpt-6.1-sol |");
  expect(nonColliding).not.toContain("unknown");
});

it("draws the planted-bug chart from the newest accepted planted-bug review by Claude Code, and rejects a hand-edited chart", () => {
  const root = fixture();
  expect(run(root).status).toBe(0);
  // The headline rule, read here from the pointer and the entries: the highest scoring rules, then the latest accepted.
  const picked = Object.entries(pointer(root).groups)
    .filter(([key]) => key.startsWith("planted|dev|") && key.split("|")[3] === "review" && key.split("|")[5] === "claude" && key.split("|")[7].endsWith("-graph-on"))
    .map(([, a]) => ({ a, e: JSON.parse(readFileSync(entryFile(root, a.runId), "utf8")) }))
    .filter(({ e }) => !e.subset && e.tunedOn !== true)
    .sort((x, y) => y.e.rulesVersion - x.e.rulesVersion || y.a.acceptedAt.localeCompare(x.a.acceptedAt))[0];
  const s = picked.e.scores[picked.e.configs.find((c) => c.startsWith("claude"))];
  const shown = (r) => `${r.hit}/${r.of} (${((100 * r.hit) / r.of).toFixed(1)}%)`;
  const want = [
    shown(s.issueRecall.all),
    shown(s.location.recall),
    `${shown(s.precision.lower)} to ${shown(s.precision.upper)}`,
    shown(s.controls),
    `openqodex ${picked.e.build.cliVersion}, run on ${picked.e.date}, scoring rules ${picked.e.rulesVersion}`,
  ];
  for (const skin of ["light", "dark"]) {
    const path = join(root, `.github/assets/benchmark-${skin}.svg`);
    const svg = readFileSync(path, "utf8");
    const texts = [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);
    for (const value of want) expect(texts.some((t) => t.includes(value)), `${skin} chart lacks ${value}`).toBe(true);
    // Every number the chart prints is one of those.
    const printed = texts.flatMap((t) => t.match(/\d+\/\d+ \(\d+\.\d%\)/g) ?? []);
    expect(printed.length).toBe(5);
    for (const value of printed) expect(want.some((w) => w.includes(value)), `${skin} chart prints ${value}`).toBe(true);
    writeFileSync(path, svg.replace(want[0], want[0].replace(/\((\d+)\./, (_, n) => `(${Number(n) - 1}.`)));
    const result = run(root, "--check");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`.github/assets/benchmark-${skin}.svg:`);
    writeFileSync(path, svg);
  }
  expect(run(root, "--check").status).toBe(0);
});

it("never puts a run tuned on its own cases in the planted-bug chart, even under newer scoring rules", () => {
  const root = fixture();
  expect(run(root).status).toBe(0);
  const before = readFileSync(join(root, ".github/assets/benchmark-light.svg"), "utf8");
  const accepted = pointer(root);
  // The run the chart shows now, and a tuned twin of it, accepted beside it under newer rules with other numbers.
  const shownId = Object.values(accepted.groups).map((a) => a.runId).find((id) => before.includes(`scoring rules ${JSON.parse(readFileSync(entryFile(root, id), "utf8")).rulesVersion},`) && id.includes("planted-claude"));
  expect(shownId).toBeDefined();
  const entry = JSON.parse(readFileSync(entryFile(root, shownId), "utf8"));
  const twin = structuredClone(entry);
  twin.runId = `${entry.runId}-tuned`;
  twin.asset.url = entry.asset.url.replace(`/${entry.runId}.tar.gz`, `/${twin.runId}.tar.gz`);
  twin.rulesVersion = entry.rulesVersion + 100;
  twin.tunedOn = true;
  const config = twin.configs.find((c) => c.startsWith("claude"));
  twin.scores[config].issueRecall.all.hit -= 1;
  writeFileSync(entryFile(root, twin.runId), JSON.stringify(twin));
  const key = groupKeys(twin).find((g) => g.config === config).key;
  const [shownKey] = Object.entries(accepted.groups).find(([, a]) => a.runId === shownId);
  accepted.groups[key] = { ...accepted.groups[shownKey], runId: twin.runId, scoreHash: scoreHash(twin) };
  writeFileSync(join(root, "benchmark/index/accepted.json"), JSON.stringify(accepted));
  const r = run(root);
  expect(r.status, r.stderr).toBe(0);
  for (const skin of ["light", "dark"]) {
    const svg = readFileSync(join(root, `.github/assets/benchmark-${skin}.svg`), "utf8");
    expect(svg, `${skin} chart shows the tuned run`).not.toContain(`scoring rules ${twin.rulesVersion}`);
  }
  expect(readFileSync(join(root, ".github/assets/benchmark-light.svg"), "utf8")).toBe(before);
  // The tuned run is still in the full results page, labelled.
  expect(page(root)).toContain(`scoring rules ${twin.rulesVersion}`);
});

it("generates separate Martian 0.32.0 and Validation Bench 0.32.0 RC README tables with accurate places, unranked Validation Bench self-run and caveats", () => {
  const root = fixture();
  expect(run(root).status).toBe(0);
  const out = readme(root);
  expect(out).toContain("We ran OpenQodex on Martian, Validation Bench and ReviewBench.");
  expect(out).not.toContain("\u2014");

  // Marketing leads contain no version numbers, no PR counts, no "Greptile v5", scope win to Martian, and do not claim beating Copilot every run.
  const martianLead = out.split("### [Martian]")[1].split("\n\n")[1];
  expect(martianLead).toContain("On Martian,");
  expect(martianLead).toContain("80.9%");
  expect(martianLead).toContain("CodeRabbit and Greptile.");
  expect(martianLead).not.toMatch(/Copilot|\b0\.\d+\.\d+\b|v\d|\b\d+ PRs?\b|\bpull requests\b/i);

  const vbLead = out.split("### [Validation Bench]")[1].split("\n\n")[1];
  expect(vbLead).toBe("Validation Bench is Greptile's public benchmark of code review tools.");
  expect(vbLead).not.toMatch(/\b0\.\d+\.\d+\b|v\d|\b\d+ PRs?\b|\bpull requests\b|\babove\b/i);

  // Martian table: 16 tools sorted by bugs caught (#1 OpenQodex 0.32.0, #2 Copilot, #3 Augment/Cubic, #5 CodeRabbit/Qodo, ..., #16 Graphite).
  const martianBlock = out.split("### [Martian]")[1].split("### [Validation Bench]")[0];
  expect(martianBlock).toContain("not an official Martian ranking");
  const martianRows = martianBlock.split("\n").filter((l) => /^\| (?:\*\*)?\d+(?:\*\*)? \|/.test(l));
  expect(martianRows.length).toBe(16);
  expect(martianRows[0]).toBe("| **1** | **OpenQodex 0.32.0** | **63.7%** | **80.9%** | **23.4%** | **34.2%** | **2026-12-28** |");
  expect(martianRows[1]).toBe("| 2 | GitHub Copilot v2 | 63.3% | 68.5% | 33.2% | 43.6% | 2026-06-24 |");
  expect(martianRows.map((l) => l.split(" | ")[0].replaceAll("*", ""))).toEqual([
    "| 1", "| 2", "| 3", "| 3", "| 5", "| 5", "| 7", "| 8", "| 9", "| 10", "| 11", "| 12", "| 13", "| 14", "| 15", "| 16",
  ]);
  expect(martianBlock).toContain("published npm OpenQodex 0.32.0 with Claude Code 2.1.358 and Claude Opus 5.6 at medium effort, run on 2026-12-28.");
  expect(martianBlock).toContain("(98, 102 and 102 of 158 known bugs), which caught 62.0% to 64.6%.");
  expect(martianBlock).toContain("49 of the 50 pull requests per repeat (one incompatible pull request counts as empty on all 50, and 2 of the 147 reviews were incomplete).");
  expect(martianBlock).toContain("On the 22 whose known bugs we never opened, OpenQodex caught 58.1%, CodeRabbit 58.1% and Greptile v5 45.2%.");

  // Validation Bench table: published rows ranked 1..10 (168 PRs x 3 runs); our unranked bold 0.32.0 RC self-run placed by F1 between #3 and #4.
  const vbBlock = out.split("### [Validation Bench]")[1];
  const vbRows = vbBlock.split("\n").filter((l) => /^\| (?:\d+|\*Self-run\*) \|/.test(l));
  expect(vbRows.length).toBe(11);
  expect(vbRows.map((l) => l.split(" | ")[0])).toEqual([
    "| 1", "| 2", "| 3", "| *Self-run*", "| 4", "| 5", "| 6", "| 7", "| 8", "| 9", "| 10",
  ]);
  expect(vbRows[3]).toBe("| *Self-run* | **OpenQodex 0.32.0** | **71.5%** | **60.5%** | **87.3%** | **149** | **1** | **2026-12-27** |");
  expect(vbBlock).toContain("Published rows are ranked 1 to 10 on 168 PRs across 3 runs. OpenQodex is our own unranked self-run on 149 PRs (1 run), with different judges.");
  expect(vbBlock).toContain("on the 0.32.0 release candidate (commit 758765c1, not the published release), on 149 PRs (1 run), with Claude Opus 5.6 at medium effort, judged by Claude Opus 5.6 and GPT-6.2 Sol. The benchmark keeps Claude Opus 5.6 results in a separate table because that model may have seen these PRs in training.");
});

it("refuses martian-board.json when self-run summaries disagree with pinned repeat counts, evidence hashes are missing, or private info leaks", () => {
  const root = fixture();
  const path = join(root, "benchmark/index/martian-board.json");
  const original = readFileSync(path, "utf8");

  for (const [field, mutate, expected] of [
    ["f1", (b) => { b.rows.find((r) => r.ours).all.f1.value = 40.0; }, "ours.all.f1.value"],
    ["caught", (b) => { b.rows.find((r) => r.ours).all.caught.value = 65.0; }, "ours.all.caught.value"],
    ["highSeverity", (b) => { b.rows.find((r) => r.ours).all.highSeverity.value = 78.4; }, "ours.all.highSeverity.value"],
    ["precision", (b) => { b.rows.find((r) => r.ours).all.precision.value = 24.6; }, "ours.all.precision.value"],
    ["neverSeen", (b) => { b.rows.find((r) => r.ours).neverSeen.caught.value = 65.6; }, "ours.neverSeen.caught.value"],
    ["severity sum", (b) => { b.rows.find((r) => r.ours).all.runs[0].severity.high += 1; }, "severity counts add up to"],
    ["evidence hash", (b) => { b.provenance.openqodexRun.evidence.scoresSha256 = "not-a-hash"; }, "64-hex sha256 evidence hashes"],
    ["private path leak", (b) => { b.provenance.note = "/Users/s/private"; }, "leaks private path or PR identity"],
  ]) {
    const board = JSON.parse(original);
    mutate(board);
    writeFileSync(path, JSON.stringify(board));
    const result = run(root, "--check");
    expect(result.status, `${field} mismatch passed`).toBe(1);
    expect(result.stderr, `${field} mismatch message`).toContain(expected);
  }
});

it("refuses validation-bench-board.json with a general coding agent or invalid self-run counts", () => {
  const root = fixture();
  const path = join(root, "benchmark/index/validation-bench-board.json");
  const original = readFileSync(path, "utf8");

  const withAgent = JSON.parse(original);
  withAgent.publishedRows.push({ name: "Claude Code", detail: "Opus 5.5", f1: 61.69, recall: 72.54, precision: 53.66, pullRequests: 168, runs: 3, startDate: "2026-12-16" });
  writeFileSync(path, JSON.stringify(withAgent));
  expect(run(root, "--check").stderr).toContain("general coding agent");

  const badCounts = JSON.parse(original);
  badCounts.selfRun.foundSerious = badCounts.selfRun.totalSerious + 1;
  writeFileSync(path, JSON.stringify(badCounts));
  expect(run(root, "--check").stderr).toContain("serious-bug counts are invalid");
});

it("handles a zero-score Validation Bench self-run without NaN and keeps the unpublished-release caveat when commit is omitted", () => {
  const root = fixture();
  const path = join(root, "benchmark/index/validation-bench-board.json");
  const board = JSON.parse(readFileSync(path, "utf8"));
  board.selfRun.foundSerious = 0;
  board.selfRun.matchedComments = 0;
  board.selfRun.judgedTruePositives = 0;
  delete board.provenance.selfRun.commit;
  writeFileSync(path, JSON.stringify(board));

  const res = run(root);
  expect(res.status, res.stderr).toBe(0);
  const out = readme(root);
  expect(out).toContain("| *Self-run* | **OpenQodex 0.32.0** | **0.0%** | **0.0%** | **0.0%** | **149** | **1** | **2026-12-27** |");
  expect(out).not.toContain("NaN");
  expect(out).toContain("We ran our own row on the 0.32.0 release candidate (not the published release), on 149 PRs (1 run),");
});

it("derives the short display version from board data and rejects non-semver versions", () => {
  const root = fixture();
  const path = join(root, "benchmark/index/validation-bench-board.json");
  const original = readFileSync(path, "utf8");

  const nextRc = JSON.parse(original);
  nextRc.selfRun.version = "0.33.1 release candidate";
  nextRc.provenance.selfRun.version = "0.33.1 release candidate";
  writeFileSync(path, JSON.stringify(nextRc));
  const ok = run(root);
  expect(ok.status, ok.stderr).toBe(0);
  const out = readme(root);
  expect(out).toContain("| *Self-run* | **OpenQodex 0.33.1** | **71.5%** |");
  expect(out).toContain("We ran our own row on the 0.33.1 release candidate (commit 758765c1, not the published release),");

  const badVer = JSON.parse(original);
  badVer.selfRun.version = "release candidate";
  badVer.provenance.selfRun.version = "release candidate";
  writeFileSync(path, JSON.stringify(badVer));
  const bad = run(root, "--check");
  expect(bad.status).toBe(1);
  expect(bad.stderr).toContain("must start with major.minor.patch");
});
