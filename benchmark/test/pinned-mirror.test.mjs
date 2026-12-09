// Failures guarded, each test written before the code:
// 1. A pinned file's own site deletes it (the Greptile page script answered
//    404 on 2026-12-02) and every fresh-cache ingest fails. A pin may name a
//    `mirror`; the download tries the pin's url first and the mirror only
//    when the url fails, then checks the same sha256.
// 2. A mirror serves other bytes than the pin: the file is refused with an
//    error naming both URLs, and nothing is cached.
import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { afterAll, expect, it } from "vitest";
import { fetchPinned } from "../ingest/aacr.mjs";
import { rawPath, sha256 } from "../lib/suites.mjs";
import { removeTempDirs, tempDir } from "../../tests/temp-dirs.mjs";

afterAll(removeTempDirs);

async function serve(routes) {
  const server = createServer((req, res) => {
    const body = routes[req.url];
    if (body === undefined) { res.statusCode = 404; res.end("gone"); } else res.end(body);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, close: () => new Promise((done) => server.close(done)) };
}

it("falls back to the mirror when the pinned url answers 404, and keeps the pinned path", async () => {
  const bytes = "the pinned page script";
  const site = await serve({ "/mirror.js": bytes });
  try {
    const cache = tempDir("oq-mirror-ok-");
    const pin = { path: "greptile/x.js", url: `${site.base}/gone.js`, mirror: `${site.base}/mirror.js`, sha256: sha256(bytes) };
    const got = await fetchPinned(cache, "greptile", pin, { offline: false });
    expect(got.toString()).toBe(bytes);
    expect(readFileSync(rawPath(cache, "greptile", pin), "utf8")).toBe(bytes);
  } finally { await site.close(); }
});

it("refuses a mirror with the wrong bytes, names both URLs and caches nothing", async () => {
  const site = await serve({ "/mirror.js": "someone else's bytes" });
  try {
    const cache = tempDir("oq-mirror-bad-");
    const pin = { path: "greptile/x.js", url: `${site.base}/gone.js`, mirror: `${site.base}/mirror.js`, sha256: sha256("the pinned page script") };
    const error = await fetchPinned(cache, "greptile", pin, { offline: false }).then(() => null, (e) => e);
    expect(error?.message).toContain(pin.url);
    expect(error?.message).toContain(pin.mirror);
    expect(existsSync(rawPath(cache, "greptile", pin))).toBe(false);
  } finally { await site.close(); }
});

it("retries HTTP 429 on a mirror and does not retry HTTP 404 on the primary url", async () => {
  const bytes = "the pinned page script";
  let goneHits = 0;
  let mirrorHits = 0;
  const server = createServer((req, res) => {
    if (req.url === "/gone.js") {
      goneHits++;
      res.statusCode = 404;
      res.end("gone");
      return;
    }
    if (req.url === "/mirror.js") {
      mirrorHits++;
      if (mirrorHits < 3) {
        res.statusCode = 429;
        res.setHeader("Retry-After", "1");
        res.end("slow down");
        return;
      }
      res.end(bytes);
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const cache = tempDir("oq-mirror-429-");
    const waits = [];
    const pin = { path: "greptile/x.js", url: `${base}/gone.js`, mirror: `${base}/mirror.js`, sha256: sha256(bytes) };
    const got = await fetchPinned(cache, "greptile", pin, {
      offline: false,
      downloadOptions: { wait: async (ms) => { waits.push(ms); } },
    });
    expect(got.toString()).toBe(bytes);
    expect(goneHits).toBe(1);
    expect(mirrorHits).toBe(3);
    expect(waits).toEqual([1000, 1000]);
  } finally {
    await new Promise((done) => server.close(done));
  }
});
