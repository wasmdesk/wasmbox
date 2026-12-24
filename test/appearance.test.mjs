// Unit tests of appearance.js: what each client is told about the system
// color scheme. No dependencies: `node appearance.test.mjs`.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../appearance.js", import.meta.url), "utf8");

// A fresh module per test: the current scheme is module state.
function load() {
  const sandbox = vm.createContext({});
  vm.runInContext(source, sandbox);
  return sandbox.wasmboxAppearance;
}

// A client wrapper as compositor.worker.js builds it; `got` is what its port
// received. Messages are copied, as postMessage would.
function client(port = {}) {
  const got = [];
  return { _port: port, got, postMessage: (m) => got.push({ ...m }) };
}

const welcome = (id) => ({ type: "welcome", window_id: id });
const change = (s) => ({ type: "appearance", color_scheme: s });

const tests = {
  "unknown: the field is omitted and nothing else is sent"() {
    const a = load(), c = client();
    a.welcome(c, welcome(1));
    for (const bad of [undefined, null, "", "Dark", "no-preference", 1]) a.set(bad);
    a.welcome(c, welcome(2));
    assert.deepEqual(c.got, [welcome(1), welcome(2)]);
  },

  "welcome carries the current value"() {
    const a = load(), c = client();
    a.set("dark");
    a.welcome(c, welcome(1));
    assert.deepEqual(c.got, [{ ...welcome(1), color_scheme: "dark" }]);
  },

  "a change reaches every welcomed client, and only a change"() {
    const a = load(), c = client(), d = client();
    a.set("dark");
    a.welcome(c, welcome(1));
    a.welcome(d, welcome(2));
    a.set("dark");
    a.set("light");
    a.set("light");
    a.set("bogus");
    a.set("dark");
    for (const got of [c.got, d.got]) assert.deepEqual(got.slice(1), [change("light"), change("dark")]);
  },

  "a client connecting after a change gets the new value"() {
    const a = load(), early = client(), late = client();
    a.set("dark");
    a.welcome(early, welcome(1));
    a.set("light");
    a.welcome(late, welcome(2));
    assert.deepEqual(late.got, [{ ...welcome(2), color_scheme: "light" }]);
  },

  "a client welcomed before the value was known hears it later"() {
    const a = load(), c = client();
    a.welcome(c, welcome(1));
    a.set("dark");
    assert.deepEqual(c.got, [welcome(1), change("dark")]);
  },

  "surfaces sharing one port are told once"() {
    const a = load(), c = client();
    a.welcome(c, welcome(1));
    a.welcome(c, welcome(2));
    // A second wrapper of the same port is the same client.
    a.welcome(client(c._port), welcome(3));
    const d = client(c._port);
    a.welcome(d, welcome(4));
    a.set("dark");
    assert.deepEqual([...c.got, ...d.got].filter((m) => m.type === "appearance"), [change("dark")]);
  },

  "a port is told until its last window is closed, and again after a new welcome"() {
    const a = load(), c = client(), popup = client(c._port);
    const closed = (id) => ({ type: "closed", window_id: id });
    const told = () => [...c.got, ...popup.got].filter((m) => m.type === "appearance").length;
    a.welcome(c, welcome(1));
    a.welcome(popup, welcome(2));
    a.sent(c, { type: "input", window_id: 2 });
    a.sent(popup, closed(2));
    a.sent(popup, closed(2));
    a.set("dark");
    assert.equal(told(), 1, "one window is still open");
    a.sent(c, closed(1));
    a.sent(c, closed(1));
    a.set("light");
    assert.equal(told(), 1, "no window is left");
    a.welcome(c, welcome(3));
    a.set("dark");
    assert.equal(told(), 2, "a new window");
  },

  "a forgotten client is not told, and a throwing one does not starve the rest"() {
    const a = load(), gone = client(), c = client();
    const dead = { _port: {}, postMessage(m) { if (m.type === "appearance") throw new Error("dead"); } };
    a.welcome(gone, welcome(1));
    a.welcome(dead, welcome(2));
    a.welcome(c, welcome(3));
    a.forget(gone._port);
    a.set("light");
    assert.deepEqual(gone.got, [welcome(1)]);
    assert.deepEqual(c.got.slice(1), [change("light")]);
  },
};

let failed = 0;
for (const [name, test] of Object.entries(tests)) {
  try {
    test();
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + "\n" + e.message);
  }
}
process.exit(failed ? 1 : 0);
