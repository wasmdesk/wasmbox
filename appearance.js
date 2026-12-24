// SPDX-License-Identifier: BSD-3-Clause
//
// The system color scheme, relayed to external clients (docs/protocol.md
// "Color scheme"). A client runs in a Web Worker, which has no matchMedia, so
// only the page can know whether the system is in light or dark mode: it reads
// the media query and tells the compositor worker, which keeps the value here.
//
// Two paths reach a client, and each covers what the other cannot:
//   - `welcome` carries the current value, for a client that connects after
//     the last change;
//   - an `appearance` message carries every later change to the clients that
//     were already welcomed.
//
// Loaded with importScripts by compositor.worker.js.

"use strict";

(function (g) {
  let scheme = null;     // "dark" | "light" | null (not known)
  // One entry per client wire: MessagePort -> { worker, windows: open ids }.
  const ports = new Map();

  function known(s) { return s === "dark" || s === "light"; }

  g.wasmboxAppearance = Object.freeze({
    // Record the page's value. On a real change every welcomed client is told
    // once, however many surfaces share its port. Anything that is not "dark"
    // or "light" is ignored: an unknown value never replaces a known one.
    set(next) {
      if (!known(next) || next === scheme) return;
      scheme = next;
      for (const { worker } of ports.values()) {
        try {
          worker.postMessage({ type: "appearance", color_scheme: scheme });
        } catch (_) { /* a dead client must not starve the others */ }
      }
    },

    // Send a `welcome`, adding the current value when there is one, and
    // remember the client for later changes.
    welcome(worker, msg) {
      if (scheme !== null) msg.color_scheme = scheme;
      const port = worker._port || worker;
      const windows = ports.get(port)?.windows ?? new Set();
      windows.add(msg.window_id);
      ports.set(port, { worker, windows });
      worker.postMessage(msg);
    },

    // Called with every message the compositor posts. A `closed` ends one
    // window; the client is dropped with its last one, since several windows
    // (a window and its popups) share a port. A later `welcome` adds it back.
    sent(worker, msg) {
      if (msg.type !== "closed") return;
      const port = worker._port || worker;
      const client = ports.get(port);
      if (!client) return;
      client.windows.delete(msg.window_id);
      if (client.windows.size === 0) ports.delete(port);
    },

    // Drop a client whose port is being closed.
    forget(port) { ports.delete(port); },
  });
})(globalThis);
