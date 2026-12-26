// `openqodex review` with reviewers side by side: what the command writes
// and prints. The reviewers are scripted drivers, the one stand-in the
// repo's rules allow; git, the snapshot, the checks and the run folder are
// real.
//
// Ways it could fail, written before the code:
//  1. Two seats write their live records to one path, so one overwrites the
//     other: reviewer.json, rounds.json, the briefs.
//  2. A seat's folder name holds a slash or a colon from its name, so it
//     nests or cannot be made on Windows.
//  3. The top-level reviewer.json loses the shape the Action reads, or does
//     not say how each seat ended.
//  4. usage.json drops a seat's calls, or does not say whose each call was.
//  5. The receipt says nothing of a seat that failed, or of who found each
//     finding.
//  6. One seat blocking and the other passing exits 0.
//  7. A run with one reviewer writes a seats folder.
//  9. A run killed while its seats review leaves no top-level reviewer.json,
//     so the Action reads a review that started as one that never did.
//  8. A whole-repository run with the set replaces the push hooks' record
//     of the developer's change, or the checkout's record of the last
//     change review.
// 11. A stand-in takes a seat: the top level names the stand-in but not
//     the folder, named after the seat it took, where its files are.
// 10. Every seat fails: each seat's folder keeps its live record ("had not
//     ended") and no usage.json, and the top level does not say how each
//     seat ended.
// 15. A keyed provider's staged review, alone or in a seat, saves no ledger.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateLedger } from "@openqodex/core";
import type { LedgerRecord, Report, ReviewerEntry } from "@openqodex/core";
import { parseFlags } from "../src/flags.js";
import { runReview } from "../src/review-run.js";
import { DEPTH_ENV, reviewerError } from "@openqodex/review";
import type { ReviewerDriver, ReviewerSession, Turn } from "@openqodex/review";
import { chatReply, reviewAnswer, startChatStub } from "../../../tests/chat-stub.mjs";
import { removeTempDirs, tempDir } from "../../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

(globalThis as Record<string, unknown>).__OPENQODEX_VERSION__ = "0.0.0-test";

// The repository a caller's git points at (GIT_DIR and the rest), and the
// config it passes down (git -c, GIT_CONFIG_COUNT): a fixture never takes
// either, so a run from a git hook touches only its own repositories.
const GIT_OVERRIDES = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"];
const INHERITED_GIT_CONFIG = /^GIT_CONFIG_(PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)$/;
const inheritedGit = () => Object.keys(process.env).filter((k) => GIT_OVERRIDES.includes(k) || INHERITED_GIT_CONFIG.test(k));

function git(cwd: string, ...args: string[]): void {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  for (const k of inheritedGit()) delete env[k];
  const r = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@openqodex.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

function repo(review = ""): string {
  const dir = tempDir("oq-sbs-cli-");
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "notes.txt"), Array.from({ length: 12 }, (_, i) => `old ${i + 1}`).join("\n") + "\n");
  mkdirSync(join(dir, ".openqodex"));
  writeFileSync(join(dir, ".openqodex", "config.yaml"), `version: 1\nreview:\n  stages: false\n  block_on_severity: major\n${review}`);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "Base");
  writeFileSync(join(dir, "notes.txt"), Array.from({ length: 12 }, (_, i) => `new ${i + 1}`).join("\n") + "\n");
  return dir;
}

const LIMIT = reviewerError("You've hit your usage limit. Upgrade to Pro or try again later.");
type Found = { line: number; title: string; severity?: string };

// `during`: runs in each turn, before the answer.
function fake(name: string, how: { findings?: Found[]; limit?: boolean; during?: () => void } = {}): ReviewerDriver {
  return {
    name,
    traced: false,
    async detect() {
      return { ok: true as const, version: "9.9.9", bin: `/fake/${name}` };
    },
    start(): ReviewerSession {
      return {
        pid: 4242,
        async send(text: string): Promise<Turn> {
          const usage = { turns: 1, input_tokens: 10, output_tokens: 5, cost_usd: 0.01 };
          how.during?.();
          if (how.limit) return { finalText: "", calls: [], usage, sessionId: null, failure: LIMIT };
          const id = /`change_id`: `([0-9a-f]{12})`/.exec(text)?.[1] ?? "missing";
          const findings = (how.findings ?? []).map((f) => ({ severity: f.severity ?? "minor", category: "bug", confidence: 0.9, file_path: "notes.txt", line_number: f.line, title: f.title, problem: `${f.title}.`, consequence: "It breaks.", fix: "Fix it." }));
          return { finalText: JSON.stringify({ version: 2, change_id: id, summary: `Reviewed by ${name}.`, findings, dropped: [] }), calls: [], usage, sessionId: null, failure: null };
        },
        async close() {},
      };
    },
  };
}

let out: string;
let err: string;
beforeEach(() => {
  out = "";
  err = "";
  vi.stubEnv("OPENQODEX_HOME", tempDir("oq-sbs-home-"));
  vi.stubEnv(DEPTH_ENV, "");
  for (const k of inheritedGit()) vi.stubEnv(k, undefined);
  vi.stubEnv("CLAUDECODE", "");
  vi.stubEnv("CODEX_THREAD_ID", "");
  vi.stubEnv("CODEX_SANDBOX", "");
  vi.stubEnv("CURSOR_AGENT", "");
  vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

let runDir = "";
let repoDir = "";
async function review(drivers: ReviewerDriver[], sideBySide: ReviewerEntry[] | undefined, format = "terminal", more: { all?: boolean; stages?: "staged" } = {}, config = ""): Promise<number> {
  const dir = repo(config);
  repoDir = dir;
  const { global } = parseFlags(["--cwd", dir, "--no-color", "--format", format], {});
  const code = await runReview({ flags: global, scope: {}, noGraph: true, only: "sqllint", timeoutMs: 60_000, drivers, ...(sideBySide ? { sideBySide } : {}), ...more });
  const reviews = join(dir, ".openqodex", "reviews");
  runDir = join(reviews, readdirSync(reviews).filter((n) => n !== "history")[0]!);
  return code;
}
const json = (path: string) => JSON.parse(readFileSync(join(runDir, path), "utf8"));

describe("the fixtures", () => {
  it("never take the caller's repository or git config (second review finding 7)", () => {
    const decoy = tempDir("oq-sbs-decoy-");
    spawnSync("git", ["init", "-q", decoy]);
    vi.stubEnv("GIT_DIR", join(decoy, ".git"));
    vi.stubEnv("GIT_CONFIG_COUNT", "1");
    vi.stubEnv("GIT_CONFIG_KEY_0", "core.hooksPath");
    vi.stubEnv("GIT_CONFIG_VALUE_0", join(decoy, "hooks"));
    const dir = repo();
    vi.unstubAllEnvs();
    expect(spawnSync("git", ["-C", decoy, "rev-parse", "--verify", "-q", "HEAD"]).status).not.toBe(0);
    expect(spawnSync("git", ["-C", dir, "log", "--format=%s"], { encoding: "utf8" }).stdout.trim()).toBe("Base");
  });
});

describe("the command with reviewers side by side", () => {
  it("1, 2, 3, 4, 5. each seat has its own folder; the top level has every seat; the receipt names who found what", async () => {
    const code = await review([fake("claude", { findings: [{ line: 2, title: "Shared" }, { line: 9, title: "Only claude" }] }), fake("codex", { findings: [{ line: 2, title: "Shared" }] })], [{ tool: "claude", model: "opus" }, { tool: "codex" }]);
    expect(code).toBe(0);
    expect(readdirSync(join(runDir, "seats")).sort()).toEqual(["1-claude-opus", "2-codex"]);
    for (const seat of ["1-claude-opus", "2-codex"]) {
      for (const file of ["reviewer.json", "rounds.json", "usage.json", "submission.json", "trace.json"]) expect(existsSync(join(runDir, "seats", seat, file)), `${seat}/${file}`).toBe(true);
    }
    expect(json("seats/1-claude-opus/reviewer.json")).toMatchObject({ started: true, driver: "claude", model: "opus" });
    expect(json("seats/2-codex/reviewer.json")).toMatchObject({ started: true, driver: "codex" });
    expect(json("reviewer.json")).toMatchObject({ started: true, driver: "claude", seats: [{ name: "claude:opus", status: "complete" }, { name: "codex", status: "complete" }] });
    const usage = json("usage.json") as { calls: { seat?: string }[] };
    expect(new Set(usage.calls.map((c) => c.seat))).toEqual(new Set(["claude:opus", "codex"]));
    const report = json("report.json") as Report;
    expect(report.seats?.map((s) => s.name)).toEqual(["claude:opus", "codex"]);
    expect(Object.fromEntries(report.findings.map((f) => [f.title, f.found_by]))).toEqual({ Shared: ["claude:opus", "codex"], "Only claude": ["claude:opus"] });
    expect(out).toContain("Reviewers: 2 of 2 finished.");
    expect(out).toContain("- claude:opus finished. 2 findings, 1 only it found.");
    expect(out).toContain("Below the block level, numbers 1 to 2: 2 minor.");
    const md = readFileSync(join(runDir, "report.md"), "utf8");
    expect(md).toContain("Reviewers");
    expect(md).toContain("**Found by:** claude:opus, codex");
  });

  it("5. a seat at its limit: the other seat's findings stand and the receipt says why", async () => {
    const code = await review([fake("claude", { limit: true }), fake("codex", { findings: [{ line: 4, title: "Codex found" }] })], [{ tool: "claude" }, { tool: "codex" }]);
    expect(code).toBe(0);
    expect(out).toContain("Reviewers: 1 of 2 finished.");
    expect(out).toMatch(/- claude did not finish\. Claude failed: the reviewer hit its usage or plan limit/);
    expect(out).toContain("Below the block level, number 1: 1 minor.");
    expect(readFileSync(join(runDir, "report.md"), "utf8")).toContain("**Found by:** codex");
    expect(json("reviewer.json").seats).toEqual([{ name: "claude", status: "failed", folder: "seats/1-claude" }, { name: "codex", status: "complete", folder: "seats/2-codex" }]);
  });

  it("6. one seat blocks and the other passes: exit 1", async () => {
    const code = await review([fake("claude"), fake("codex", { findings: [{ line: 5, title: "Bad", severity: "critical" }] })], [{ tool: "claude" }, { tool: "codex" }]);
    expect(code).toBe(1);
    expect(out).toMatch(/Bad \[codex\]/);
    expect(out).toContain("notes.txt:5");
  });

  it("7. a run with one reviewer writes no seats folder and no seat fields", async () => {
    expect(await review([fake("claude")], undefined)).toBe(0);
    expect(existsSync(join(runDir, "seats"))).toBe(false);
    expect(json("reviewer.json").seats).toBeUndefined();
    expect((json("report.json") as Report).seats).toBeUndefined();
    expect(err + out).not.toContain("Reviewers:");
  });

  it("8. a whole-repository run with the set writes no record of the developer's change for the push hooks", async () => {
    const code = await review([fake("claude"), fake("codex")], [{ tool: "claude" }, { tool: "codex" }], "terminal", { all: true });
    expect(code).toBe(0);
    expect(existsSync(join(repoDir, ".openqodex", "latest.json"))).toBe(false);
    expect(existsSync(join(repoDir, ".openqodex", "latest-all.json"))).toBe(true);
    expect(existsSync(join(process.env.OPENQODEX_HOME!, "receipts"))).toBe(false);
  });

  it("11. a stand-in's seat names the folder it wrote to", async () => {
    const code = await review([fake("codex", { limit: true }), fake("claude")], [{ tool: "codex" }, { tool: "claude", model: "opus" }], "terminal", {}, "  reviewers:\n    - tool: claude\n      model: sonnet\n");
    expect(code).toBe(0);
    const seats = json("reviewer.json").seats as { name: string; folder: string }[];
    expect(seats).toEqual([{ name: "claude:sonnet", status: "complete", folder: "seats/1-codex" }, { name: "claude:opus", status: "complete", folder: "seats/2-claude-opus" }]);
    for (const s of seats) expect(existsSync(join(runDir, s.folder, "reviewer.json")), s.folder).toBe(true);
  });

  it("10. every seat fails: each seat's folder holds its final record and its calls", async () => {
    const code = await review([fake("claude", { limit: true }), fake("codex", { limit: true })], [{ tool: "claude" }, { tool: "codex" }]);
    expect(code).toBe(2);
    for (const seat of ["1-claude", "2-codex"]) {
      const note = json(`seats/${seat}/reviewer.json`) as { started: boolean; reasons?: string[]; sessions?: unknown };
      expect(note.started, seat).toBe(true);
      expect(note.reasons?.join(" "), seat).toMatch(/usage or plan limit/);
      expect(JSON.stringify(note), seat).not.toContain("had not ended");
      expect((json(`seats/${seat}/usage.json`) as { calls: unknown[] }).calls.length, seat).toBeGreaterThan(0);
    }
    expect(json("reviewer.json")).toMatchObject({ started: true, seats: [{ name: "claude", status: "failed" }, { name: "codex", status: "failed" }] });
  });

  it("9. while the seats review, the top-level reviewer.json already says a reviewer started", async () => {
    let seen: unknown = null;
    const during = () => {
      const reviews = join(repoDir, ".openqodex", "reviews");
      const top = join(reviews, readdirSync(reviews).filter((n) => n !== "history")[0]!, "reviewer.json");
      seen = existsSync(top) ? JSON.parse(readFileSync(top, "utf8")) : "missing";
    };
    expect(await review([fake("claude", { during }), fake("codex")], [{ tool: "claude" }, { tool: "codex" }])).toBe(0);
    expect(seen).toMatchObject({ started: true });
  });

  it("12. every keyed seat fails: sent_to and keyless reach each seat's reviewer.json, reviewer.json, and report.html", async () => {
    for (const k of ["NODE_USE_ENV_PROXY", "NODE_OPTIONS", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"]) vi.stubEnv(k, "");
    vi.stubEnv("FIRST_KEY", "test-first-key");
    const server = createServer((_req, res) => {
      res.writeHead(402, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "quota exceeded" } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      writeFileSync(
        join(process.env.OPENQODEX_HOME!, "config.yaml"),
        `providers:\n  first:\n    base_url: http://127.0.0.1:${port}/v1\n    key_env: FIRST_KEY\n  local:\n    base_url: http://localhost:${port}/v1\n    key_env: none\n`,
        { mode: 0o600 },
      );
      const code = await review([], [{ provider: "first", model: "m-a" }, { provider: "local", model: "m-b" }]);
      expect(code).toBe(2);
      const firstHost = `127.0.0.1:${port}`;
      const localHost = `localhost:${port}`;
      expect(json("seats/1-first-m-a/reviewer.json")).toMatchObject({ started: true, sent_to: [firstHost] });
      expect(json("seats/1-first-m-a/reviewer.json").keyless).toBeUndefined();
      expect(json("seats/2-local-m-b/reviewer.json")).toMatchObject({ started: true, sent_to: [localHost], keyless: [localHost] });
      expect(json("reviewer.json")).toMatchObject({
        started: true,
        sent_to: [firstHost, localHost],
        keyless: [localHost],
        seats: [
          { name: "first:m-a", status: "failed", sent_to: [firstHost] },
          { name: "local:m-b", status: "failed", sent_to: [localHost], keyless: [localHost] },
        ],
      });
      const html = readFileSync(join(runDir, "report.html"), "utf8");
      expect(html).toContain("Code sent to");
      expect(html).toContain(`first:m-a: Sent by key to ${firstHost}.`);
      expect(html).toContain(`local:m-b: Sent with no key to ${localHost}.`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("13. single review where every keyed provider fails: sent_to and keyless reach reviewer.json and report.html", async () => {
    for (const k of ["NODE_USE_ENV_PROXY", "NODE_OPTIONS", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"]) vi.stubEnv(k, "");
    const server = createServer((_req, res) => {
      res.writeHead(402, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "quota exceeded" } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      writeFileSync(
        join(process.env.OPENQODEX_HOME!, "config.yaml"),
        `providers:\n  local:\n    base_url: http://localhost:${port}/v1\n    key_env: none\n`,
        { mode: 0o600 },
      );
      const code = await review([], undefined, "terminal", {}, "  reviewers:\n    - provider: local\n      model: m-b\n    - tool: codex\n");
      expect(code).toBe(2);
      const localHost = `localhost:${port}`;
      const note = json("reviewer.json");
      expect(note).toMatchObject({ started: true, sent_to: [localHost], keyless: [localHost] });
      expect(note.seats).toBeUndefined();
      const html = readFileSync(join(runDir, "report.html"), "utf8");
      expect(html).toContain("Code sent to");
      expect(html).toContain(`Sent with no key to ${localHost}.`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("14. completed single review writes sent_to and keyless into reviewer.json", async () => {
    for (const k of ["NODE_USE_ENV_PROXY", "NODE_OPTIONS", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"]) vi.stubEnv(k, "");
    let failMode = true;
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += String(chunk); });
      req.on("end", () => {
        if (failMode) {
          res.writeHead(402, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "quota exceeded" } }));
          return;
        }
        const id = /`change_id`: `([0-9a-f]{12})`/.exec(body)?.[1] ?? "missing";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          model: "m-b",
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ version: 2, change_id: id, summary: "Reviewed by local.", findings: [], dropped: [] }) } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      writeFileSync(
        join(process.env.OPENQODEX_HOME!, "config.yaml"),
        `providers:\n  local:\n    base_url: http://localhost:${port}/v1\n    key_env: none\n`,
        { mode: 0o600 },
      );
      const localHost = `localhost:${port}`;
      // Agent takeover after failed keyed attempt.
      const codeAgent = await review([fake("codex")], undefined, "terminal", {}, "  reviewers:\n    - provider: local\n      model: m-b\n    - tool: codex\n");
      expect(codeAgent).toBe(0);
      expect(json("reviewer.json")).toMatchObject({ started: true, driver: "codex", sent_to: [localHost], keyless: [localHost] });
      // Keyed single review completing directly.
      failMode = false;
      const codeModel = await review([], undefined, "terminal", {}, "  reviewers:\n    - provider: local\n      model: m-b\n");
      expect(codeModel).toBe(0);
      expect(json("reviewer.json")).toMatchObject({ started: true, driver: "local", kind: "keyed", host: localHost, sent_to: [localHost], keyless: [localHost] });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("15. a keyed provider's staged review saves its ledger, alone and in a seat", async () => {
    for (const k of ["NODE_USE_ENV_PROXY", "NODE_OPTIONS", "NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"]) vi.stubEnv(k, "");
    // The stand-in raises it as major, which blocks here.
    const plant = { file: "notes.txt", line: 2, title: "Planted" };
    const stub = await startChatStub((request: { body: { messages: { content: string }[] } }) => {
      const brief = request.body.messages.map((m) => m.content).find((text) => text.startsWith("# OpenQodex review brief")) ?? "";
      return { body: chatReply({ text: reviewAnswer(brief, plant, () => "new 2"), model: "m-b" }) };
    });
    try {
      writeFileSync(join(process.env.OPENQODEX_HOME!, "config.yaml"), `providers:\n  local:\n    base_url: http://localhost:${stub.port}/v1\n    key_env: none\n`, { mode: 0o600 });
      const placed = (path: string): string[] => {
        const { events } = json(path) as LedgerRecord;
        expect(validateLedger(events)).toEqual({ ok: true, errors: [] });
        return events.flatMap((e) => (e.at === "placed" ? [`${e.id} ${e.group}`] : []));
      };
      expect(await review([], undefined, "terminal", { stages: "staged" }, "  reviewers:\n    - provider: local\n      model: m-b\n")).toBe(1);
      expect(placed("ledger.json")).toEqual(["k1 finding"]);
      expect(await review([], [{ provider: "local", model: "m-a" }, { provider: "local", model: "m-b" }], "terminal", { stages: "staged" })).toBe(1);
      expect(placed("seats/1-local-m-a/ledger.json")).toEqual(["k1 finding"]);
      expect(placed("seats/2-local-m-b/ledger.json")).toEqual(["k1 finding"]);
      expect(existsSync(join(runDir, "ledger.json"))).toBe(false);
    } finally {
      await stub.close();
    }
  });
});
