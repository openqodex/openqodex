// Frozen normalisation contract for the laptop golden runs.
//
// Each rule below replaces a value that changes between two identical runs,
// with the reason it changes. Nothing else is touched.
//
// Exact values, replaced wherever they appear in any file:
// - the temporary home, demo and snapshot folders (<HOME>, <DEMO>,
//   <SNAPSHOT>): each run makes new ones with mkdtemp;
// - the review run id (<RUN_ID>): the run folder's name, made of the UTC
//   clock and random characters;
// - the repo id (<REPO_ID>): the SHA-256 of the demo's real path, which is a
//   new temporary folder each run;
// - the graph generation (<GRAPH_GENERATION>): the graph store names each
//   build from the clock, a counter, the process id and random bytes
//   (packages/graph/src/store/store.ts);
// - the snapshot hash: replaced by the hash of the normalised snapshot, by
//   the two-step rule below.
//
// JSON fields, in .json and .sarif files and in the JSON printed on stdout:
// - clocks (<TIMESTAMP>): created_at, generated_at, written_at, started_at,
//   ended_at, createdAt and builtAt, as ISO strings or epoch milliseconds;
// - durations (<DURATION_MS>): durationMs and duration_ms (scanner, graph
//   build and reviewer wall time), resolveMs (a scanner's tool lookup),
//   predictedMs (the graph's estimate, made from the earlier builds' wall
//   time), every value of a "stages" object (the graph build's time per
//   stage) and every value of a "timings" object (report.json's time per
//   phase of the run and its total_ms). A scanner's "stages" object, the
//   one that names changedLines, holds counts of findings, not times, and
//   stays;
// - the reviewer's process id (<REVIEWER_PID>), inside the reviewer record
//   only: the operating system gives each review a new process.
//
// The same times as rendered text, each where its renderer prints it:
// - stderr: the reviewer's process number, the code graph's build time
//   (packages/graph/src/build.ts), and every "Reviewer still working" line,
//   which is printed every 15 seconds of wall time, so how many there are
//   depends on the machine's speed;
// - brief.md: the graph build time in "Built on this machine from ... in
//   0.2 s" (packages/graph/src/render.ts); the rest of that line and of the
//   brief stays;
// - report.md: the reviewer's seconds (packages/core/src/render/review.ts)
//   and the scanner table's seconds (packages/core/src/render/markdown.ts);
// - report.html: the reviewer's seconds, the scanner table's seconds, the
//   graph build time and the two "Generated" times
//   (packages/core/src/render/html.ts).
// Rendered seconds become <SECONDS> and keep their unit.
//
// Never replaced: change ids, candidate ids, contract versions, coverage
// fields, finding content, the brief's text (beyond the paths and the graph
// build time above) and receipt kinds.
//
// Two hashes are made from files that hold the values above, so they follow
// a two-step rule. Capture first checks the raw hash against the raw files
// it captured (a mismatch fails the capture), then records the hash of the
// normalised files. A check applies the same rule to its fresh capture.
// - last-review.json's report_sha256 is the SHA-256 of the raw report.json.
// - The completion record's snapshot hash (before and after) covers every
//   file of the snapshot the reviewer was given, the graph files with their
//   timing among them (packages/cli/src/review-run.ts, hashSnapshot). The
//   model provider stand-in copies that snapshot when it starts.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const sha256 = (text) => createHash("sha256").update(text).digest("hex");
// The version the package declares, the one every run file names.
const PACKAGE_VERSION = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../packages/cli/package.json"), "utf8")).version;
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const CLOCK_KEYS = "created_at|generated_at|written_at|started_at|ended_at|createdAt|builtAt";
const DURATION_KEYS = "durationMs|duration_ms|resolveMs|predictedMs";
const SECONDS = String.raw`\d+(?:\.\d+)? s`;
const COMPACT_DURATION = String.raw`(?:\d+h \d+m|\d+m \d+s|\d+s)`;

export function normalize(name, raw, context) {
  let text = raw;
  // Longest paths first, so replacing the home does not hide the snapshot.
  const paths = [[context.snapshot, "<SNAPSHOT>"], [context.demo, "<DEMO>"], [context.home, "<HOME>"]]
    .filter(([path]) => path).sort((a, b) => b[0].length - a[0].length);
  for (const [path, token] of paths) text = text.split(path).join(token);
  const values = [[context.runId, "<RUN_ID>"], [context.repoId, "<REPO_ID>"], [context.generation, "<GRAPH_GENERATION>"], [context.snapshotHash?.raw, context.snapshotHash?.normalized]];
  for (const [value, token] of values) {
    if (value && token) text = text.split(value).join(token);
  }
  // The package's own version: a release bumps it and nothing else, and the
  // recording must hold across releases, or the version pull request's gate
  // fails on every release. Only the exact version the package declares is
  // masked, so a manifest that names a stale or unknown runtime still differs.
  text = text.replace(new RegExp(String.raw`("runtime_version"\s*:\s*)"${escapeRe(PACKAGE_VERSION)}"`, "g"), '$1"<VERSION>"');
  text = text.split(`by openqodex ${PACKAGE_VERSION}`).join("by openqodex <VERSION>");
  if (name.endsWith(".json") || name.endsWith(".sarif")) {
    text = text.replace(new RegExp(String.raw`("(?:${CLOCK_KEYS})"\s*:\s*)("\d{4}-\d{2}-\d{2}T[^"\n]+"|\d{13})`, "g"), '$1"<TIMESTAMP>"');
    text = text.replace(new RegExp(String.raw`("(?:${DURATION_KEYS})"\s*:\s*)\d+(?:\.\d+)?`, "g"), '$1"<DURATION_MS>"');
    text = text.replace(/("(?:stages|timings)"\s*:\s*\{)([^{}]*)(\})/g, (whole, open, inner, close) => (/"changedLines"\s*:/.test(inner) ? whole : `${open}${inner.replace(/(:\s*)\d+(?:\.\d+)?/g, '$1"<DURATION_MS>"')}${close}`));
    // Only a pid within the reviewer record, not arbitrary provider input.
    text = text.replace(/("reviewer"\s*:\s*\{[^{}]*?"pid"\s*:\s*)\d+/g, '$1"<REVIEWER_PID>"');
  }
  if (name === "stderr.txt") {
    text = text.replace(/(Reviewer: (?:claude|codex) [\d.]+ started \(process )\d+(\))/g, "$1<REVIEWER_PID>$2");
    // The staged review's sessions: "Finder for unit u1 (...) started (process N)" and "Verifier 2 for app/x.py started (process N)".
    text = text.replace(/^((?:Finder for unit|Verifier) [^\n]*? started \(process )\d+(\))/gm, "$1<REVIEWER_PID>$2");
    text = text.replace(/^Reviewers still working: \d+ sessions live, \d+ done\n/gm, "");
    // Concurrent sessions print their lines in completion order. The lines
    // are put back in their own slots, sorted, so the recording holds.
    const lines = text.split("\n");
    const slots = lines.map((line, i) => (/^(?:Finder for unit |Verifier [^\s]+ for |(?:Finder for unit|Verifier [^\s]+ for)[^\n]*: correction round )/.test(line) ? i : -1)).filter((i) => i >= 0);
    const sorted = slots.map((i) => lines[i]).sort();
    slots.forEach((i, n) => { lines[i] = sorted[n]; });
    text = lines.join("\n");
    text = text.replace(new RegExp(String.raw`(Code graph: [^\n]*? in )${SECONDS}`, "g"), "$1<SECONDS> s");
    text = text.replace(/^Reviewer still working: \d+ s\n/gm, "");
  }
  if (name === "brief.md" || name.startsWith("briefs/")) {
    text = text.replace(new RegExp(String.raw`(Built on this machine from [^\n]*? in )${SECONDS}`, "g"), "$1<SECONDS> s");
  }
  if (name === "stdout.txt") {
    text = text.replace(new RegExp(String.raw`(^Usage: )${COMPACT_DURATION}(, )`, "gm"), "$1<SECONDS>$2");
  }
  if (name === "report.md") {
    text = text.replace(/(Reviewer: (?:claude|codex) [\d.]+, (?:effort [a-z]+, )?)\d+ s/g, "$1<SECONDS> s");
    text = text.replace(new RegExp(String.raw`(\| \d+ \| \d+ \| )${SECONDS}( \|)`, "g"), "$1<SECONDS> s$2");
    text = text.replace(new RegExp(String.raw`(\| Usage \| )${COMPACT_DURATION}(, )`, "g"), "$1<SECONDS>$2");
    text = text.replace(new RegExp(String.raw`(## Usage\n\n)${COMPACT_DURATION}(, )`, "g"), "$1<SECONDS>$2");
  }
  if (name === "report.html") {
    text = text.replace(/((?:claude|codex) [\d.]+, (?:effort [a-z]+, )?)\d+ s/g, "$1<SECONDS> s");
    text = text.replace(/(<section class="scanners"[\s\S]*?<\/section>)/g, (section) => section.replace(new RegExp(String.raw`(<td class="n">)${SECONDS}(</td>)`, "g"), "$1<SECONDS> s$2"));
    text = text.replace(/(<details class="group" id="scanners"[\s\S]*?<\/details>)/g, (section) => section.replace(new RegExp(String.raw`(<td class="r" data-h="Time">)${SECONDS}(</td>)`, "g"), "$1<SECONDS> s$2"));
    text = text.replace(new RegExp(String.raw`(Built on this machine from the call graph of \d+ files? in )${SECONDS}`, "g"), "$1<SECONDS> s");
    text = text.replace(/(<dt>Generated<\/dt><dd>)\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC(<\/dd>)/g, "$1<TIMESTAMP>$2");
    text = text.replace(/(\. Generated )\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/g, "$1<TIMESTAMP>");
    text = text.replace(/(\. )\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC(<\/span><\/header>)/g, "$1<TIMESTAMP>$2");
    text = text.replace(new RegExp(String.raw`(Session timeline \(\d+ sessions?, )${COMPACT_DURATION}(\))`, "g"), "$1<SECONDS>$2");
    text = text.replace(new RegExp(String.raw`(The sessions ran side by side for )${COMPACT_DURATION}(\.)`, "g"), "$1<SECONDS>$2");
    text = text.replace(new RegExp(String.raw`(Their time adds up to )${COMPACT_DURATION}(\.)`, "g"), "$1<SECONDS>$2");
    text = text.replace(
      new RegExp(String.raw`(<rect class="(?:find|check|stop)" x="\d+" )y="\d+"( width="\d+" )height="\d+"( rx="1\.5"><title>[^<]+?, )${COMPACT_DURATION}(<\/title><\/rect>)`, "g"),
      '$1y="<Y>"$2height="<H>"$3<SECONDS>$4',
    );
    text = text.replace(/(<p class="repo" id="repo">[\s\S]*?<\/p>)/g, (strip) =>
      strip.replace(new RegExp(String.raw`(title=")\d{4}-\d{2}-\d{2}(, [^"]+? )${COMPACT_DURATION}(\.")`, "g"), "$1<DATE>$2<SECONDS>$3"),
    );
    text = text.replace(new RegExp(String.raw`(<dt>Reviewer time<\/dt><dd>)${COMPACT_DURATION}(<\/dd>)`, "g"), "$1<SECONDS>$2");
    text = text.replace(
      new RegExp(String.raw`(Before the reviewer: scanners )${SECONDS}(, code graph )${SECONDS}(\. The whole run took )${COMPACT_DURATION}(\.)`, "g"),
      "$1<SECONDS> s$2<SECONDS> s$3<SECONDS>$4",
    );
    text = text.replace(
      new RegExp(String.raw`(Before the reviewer: scanners )${SECONDS}(\. The whole run took )${COMPACT_DURATION}(\.)`, "g"),
      "$1<SECONDS> s$2<SECONDS>$3",
    );
  }
  return text;
}

export function normalizedLastReview(rawReceipt, rawReport, normalizedReport, context) {
  const receipt = JSON.parse(rawReceipt);
  if (receipt.report_sha256 !== sha256(rawReport)) throw new Error("last-review.json raw report hash does not match captured report.json");
  const normalized = normalize("last-review.json", rawReceipt, context);
  return normalized.replace(receipt.report_sha256, sha256(normalizedReport));
}

// Golden fixtures stay small enough to normalise each file in memory.
const MAX_FILE_BYTES = 5 * 1024 * 1024;

// The snapshot's files as review-run.ts lists them: every regular file, the
// top-level .git left out, sorted by path.
function snapshotFiles(dir) {
  const out = [];
  const walk = (rel) => {
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const path = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (path === ".git") continue;
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out.push(path);
    }
  };
  walk("");
  return out.sort();
}

function hashFiles(dir, content) {
  const h = createHash("sha256");
  for (const path of snapshotFiles(dir)) {
    if (lstatSync(join(dir, path)).size > MAX_FILE_BYTES) throw new Error(`snapshot file ${path} is over the golden normaliser's 5 MB in-memory limit`);
    h.update(`${path}\0`);
    h.update(content(path, readFileSync(join(dir, path))));
    h.update("\0");
  }
  return h.digest("hex");
}

// The content hash snapshot.ts takes, for the bounded golden fixtures.
export const snapshotHash = (dir) => hashFiles(dir, (_, bytes) => bytes);

// Step one: the copy's raw hash must equal every raw hash the run recorded.
// Step two: the hash of the same files, each normalised by its own name.
export function normalizedSnapshotHash(dir, rawHashes, context) {
  const raw = snapshotHash(dir);
  if (rawHashes.some((h) => h !== raw)) throw new Error(`the snapshot hash ${rawHashes.join(", ")} does not match the snapshot the reviewer was given (${raw})`);
  const { snapshotHash: _, ...rest } = context;
  return hashFiles(dir, (path, bytes) => {
    const text = bytes.toString("utf8");
    return Buffer.from(text, "utf8").equals(bytes) ? Buffer.from(normalize(basename(path), text, rest), "utf8") : bytes;
  });
}
