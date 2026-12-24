// Headless probe: external clients are told the system color scheme, at connect
// time and on every change. The page's prefers-color-scheme is emulated; the
// compositor, the client wire and the JS SDK are the real ones.
//
// The page boots the dock and the hello client too, and any 404 is a page error,
// so run after `task build:compositor build:hello build:dock`:
// node probe-appearance.mjs [engine...]  (default: chromium firefox webkit).

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import * as playwright from "playwright";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".wasm": "application/wasm" };

const server = createServer(async (req, res) => {
  try {
    let rel = normalize(decodeURIComponent((req.url || "/").split("?")[0]));
    if (rel === sep) rel = "index.html";
    const file = join(ROOT, rel);
    if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
    const body = await readFile(file);
    res.setHeader("Content-Type", MIME[extname(file)] || "application/octet-stream");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    res.writeHead(200).end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

// matchMedia: "missing" removes it; "not all" makes every query one the browser
// does not know.
async function boot(browser, { colorScheme, matchMedia = "real" }) {
  const context = await browser.newContext({ colorScheme });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.addInitScript((mode) => {
    const real = window.matchMedia.bind(window);
    if (mode === "missing") window.matchMedia = undefined;
    if (mode === "not all") window.matchMedia = () => real("not all");
    window.__got = [];
    const c = new BroadcastChannel("wasmbox-appearance-probe");
    c.onmessage = (e) => window.__got.push(e.data);
  }, matchMedia);
  await page.goto(`${base}/index.html`, { waitUntil: "load" });
  await page.waitForFunction(() => {
    if (globalThis.wasmboxError) throw new Error(String(globalThis.wasmboxError));
    return globalThis.wasmboxReady === true;
  }, undefined, { timeout: 30000 });
  return { context, page, errors };
}

// What client `who` received, restricted to the two messages under test.
const received = (page, who) => page.evaluate((who) => window.__got
  .filter((r) => r.who === who && (r.msg.type === "welcome" || r.msg.type === "appearance"))
  .map((r) => [r.msg.type, r.msg.color_scheme ?? null]), who);

async function until(page, who, count) {
  await page.waitForFunction(([who, count]) => window.__got
    .filter((r) => r.who === who && (r.msg.type === "welcome" || r.msg.type === "appearance")).length >= count,
    [who, count], { timeout: 15000 });
  return received(page, who);
}

const connect = (page, who) =>
  page.evaluate((who) => globalThis.wasmboxSpawnExternal("test/appearance-client.worker.js?name=" + who), who);

async function run(engine) {
  const browser = await playwright[engine].launch({ headless: true });
  try {
    const { page, errors } = await boot(browser, { colorScheme: "dark" });

    // Why the page has to relay at all.
    const compositor = page.workers().find((w) => w.url().includes("compositor.worker.js"));
    assert.ok(compositor, "compositor worker not found");
    assert.equal(await compositor.evaluate(() => typeof self.matchMedia), "undefined", "matchMedia in a worker");

    await connect(page, "a");
    assert.deepEqual(await until(page, "a", 1), [["welcome", "dark"]], "start in dark");

    await page.emulateMedia({ colorScheme: "light" });
    assert.deepEqual(await until(page, "a", 2), [["welcome", "dark"], ["appearance", "light"]], "live switch");

    await connect(page, "b");
    assert.deepEqual(await until(page, "b", 1), [["welcome", "light"]], "connect after a change");

    await page.emulateMedia({ colorScheme: "dark" });
    assert.deepEqual((await until(page, "a", 3))[2], ["appearance", "dark"], "second switch, first client");
    assert.deepEqual((await until(page, "b", 2))[1], ["appearance", "dark"], "second switch, later client");
    await page.waitForTimeout(300);
    assert.equal((await received(page, "a")).length, 3, "no duplicate for a");
    assert.equal((await received(page, "b")).length, 2, "no duplicate for b");

    // A client that closed its window is told nothing more.
    await page.evaluate(() => new BroadcastChannel("wasmbox-appearance-probe").postMessage({ close: "a" }));
    await page.waitForFunction(() => window.__got.some((r) => r.who === "a" && r.msg.type === "closed"),
      undefined, { timeout: 15000 });
    await page.emulateMedia({ colorScheme: "light" });
    assert.deepEqual((await until(page, "b", 3))[2], ["appearance", "light"], "switch after a close");
    await page.waitForTimeout(300);
    assert.equal((await received(page, "a")).length, 3, "nothing after closed");
    assert.deepEqual(errors, [], "page errors");

    // Scheme not known: no field, and nothing on a switch.
    for (const matchMedia of ["missing", "not all"]) {
      const unknown = await boot(browser, { colorScheme: "dark", matchMedia });
      await connect(unknown.page, "c");
      await until(unknown.page, "c", 1);
      await unknown.page.emulateMedia({ colorScheme: "light" });
      await unknown.page.waitForTimeout(500);
      assert.deepEqual(await received(unknown.page, "c"), [["welcome", null]], "unknown scheme, " + matchMedia);
      assert.deepEqual(unknown.errors, [], "page errors, matchMedia " + matchMedia);
      await unknown.context.close();
    }
  } finally {
    await browser.close();
  }
}

const engines = process.argv.length > 2 ? process.argv.slice(2) : ["chromium", "firefox", "webkit"];
let failed = 0;
for (const engine of engines) {
  try {
    await run(engine);
    console.log(`PASS ${engine}: color scheme at connect, on every change, and omitted when unknown`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${engine}: ${e.message}`);
  }
}
server.close();
process.exit(failed ? 1 : 0);
