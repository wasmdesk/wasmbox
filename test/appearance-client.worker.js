// Probe fixture for probe-appearance.mjs: an external client on the real JS SDK
// that reports every message the compositor posts on its port. The page reads
// them over a BroadcastChannel, under the name given as ?name=.

importScripts("../clients/sdk/sdk.js");

const report = new BroadcastChannel("wasmbox-appearance-probe");
const who = new URL(self.location.href).searchParams.get("name");

self.addEventListener("message", (ev) => {
  const m = ev.data;
  if (!m || m.type !== "__wasmbox_port" || !m.port) return;
  m.port.addEventListener("message", (e) => report.postMessage({ who, msg: e.data }));
});

const client = new WasmboxClient({ title: "appearance " + who, w: 160, h: 80 });
client.onWelcome(() => {
  client.pixels.fill(255);
  client.commit();
});
client.start();

// The probe asks a client, by name, to close its own window.
report.addEventListener("message", (ev) => {
  if (ev.data.close === who) client.requestClose();
});
