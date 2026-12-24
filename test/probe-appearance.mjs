// Headless probe: external clients are told the system color scheme, at connect
// time and on every change. The page's prefers-color-scheme is emulated; the
// compositor, the client wire and the JS SDK are the real ones.
//
// Run after `task build:compositor`: node probe-appearance.mjs [engine...]
// (default: chromium firefox webkit).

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

async function boot(browser, { colorScheme, noMatchMedia = false }) {
  const context = await browser.newContext({ colorScheme });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.addInitScript((drop) => {
    if (drop) window.matchMedia = undefined;
    window.__got = [];
    const c = new BroadcastChannel("wasmbox-appearance-probe");
    c.onmessage = (e) => window.__got.push(e.data);
  }, noMatchMedia);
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
    assert.deepEqual(errors, [], "page errors");

    // Scheme not known: no field, and nothing on a switch.
    const unknown = await boot(browser, { colorScheme: "dark", noMatchMedia: true });
    await connect(unknown.page, "c");
    await until(unknown.page, "c", 1);
    await unknown.page.emulateMedia({ colorScheme: "light" });
    await unknown.page.waitForTimeout(500);
    assert.deepEqual(await received(unknown.page, "c"), [["welcome", null]], "unknown scheme");
    assert.deepEqual(unknown.errors, [], "page errors without matchMedia");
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
