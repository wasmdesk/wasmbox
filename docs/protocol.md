# wasmbox external-client protocol

A Wayland-inspired, multi-instance compositor. The wire contract below was
introduced in **step B** and is unchanged; **steps C / C.1 moved where the
endpoints run** (see *Threading + memory*), so the older "compositor on the
main thread" wording is gone.

* **Step A** — every window lives inside one WebAssembly instance:
  `compositor.rb` owns the canvas *and* every "client". Not multi-instance.
* **Step B** — **external clients**, each in its own Web Worker (one wasm
  instance per worker), speaking to the compositor over `postMessage` + a
  `SharedArrayBuffer` (SAB) pixel surface (the `wl_shm` analog).
* **Step C** — the **compositor itself** moves off the main thread into a
  **dedicated Web Worker**: the page transfers the canvas via
  `transferControlToOffscreen()` and becomes a thin shell that owns the
  `<canvas>` element + relays DOM input. Ruby/wasm activity is all in the
  compositor worker.
* **Step C.1** — each client talks to the compositor over a **direct
  worker↔worker `MessageChannel`** (a `MessagePort` handed to the client at
  spawn), not relayed through the main thread.

Clients are spawned two ways: from a static worker URL
(`wasmboxSpawnExternal`) or pulled at runtime as an **OCI artifact**
(`wasmboxSpawnFromOCI` → `OCIAppsLoader`, see `ociapps-loader.js`); both end
on the same C.1 port handoff.

The compositor owns the canvas, the stacking order, focus and input routing. A
client owns only its surface (an off-screen byte buffer) and posts **commit**
messages naming the changed sub-rectangle; the compositor reads the SAB and
blits the damage onto the canvas at the window's current position.

This document is the wire contract. The Ruby end is
`WindowManager#handle_client_message` plus `ExternalWindow`; the JS end is
`clients/sdk/sdk.js` plus the worker bootloader (`compositor.worker.js`).

## Threading + memory

* The **compositor** runs in a **dedicated Web Worker** (step C): a single Go
  wasm instance hosting `compositor.rb`, rendering into an `OffscreenCanvas`
  transferred from the page. The **main thread** is a thin shell — it owns the
  `<canvas>` element, relays DOM input events to the compositor worker, and
  relays write-through `localStorage`. It runs no Ruby/wasm.
* Each **external client** runs in its own `Worker(workerUrl)` (or a Worker
  built from blob URLs, for OCI-streamed clients). The worker loads its own
  `wasm_exec.js` + client wasm, then instantiates the Go runtime.
* Client ↔ compositor messaging uses a **direct `MessageChannel`** (step C.1):
  the compositor worker creates the channel, keeps `port1`, and transfers
  `port2` to the client worker at spawn. The lifecycle below flows over that
  port — the main thread is not in the path.
* The pixel surface for each window is a `SharedArrayBuffer` of
  `4 * width * height` bytes, allocated on the **client side** and posted
  back to the compositor with the `hello` reply window setup. (Nested workers
  inherit cross-origin isolation, so SAB works in the client workers.)
* SharedArrayBuffer requires the page to be served with
  `Cross-Origin-Opener-Policy: same-origin` and
  `Cross-Origin-Embedder-Policy: require-corp`. `cmd/serve` does that;
  `python3 -m http.server` does not.

## Lifecycle (compositor ↔ client)

```
client (worker)                          compositor (worker)
       │                                        │
       │ ───── hello { title, w, h, sab } ────► │
       │                                        │  WindowManager.spawn_external
       │ ◄──── welcome { window_id, w, h } ──── │
       │                                        │
       │ paint into SAB …                       │
       │ ───── commit { window_id, damage } ──► │  ExternalWindow.paint copies
       │                                        │     SAB[damage] onto canvas
       │ ◄──── input  { window_id, event } ──── │  forwarded by focus
       │ ───── set_title { window_id, title } ► │
       │ ◄──── closed { window_id, reason } ─── │
```

## Messages

All messages are plain JSON-cloneable objects with a `type` field. Sides:

* **C → S** — client (worker) to compositor (compositor worker), over the port.
* **S → C** — compositor (compositor worker) to client (worker), over the port.

### `hello`  (C → S)

The first message a client sends after `Worker` instantiation completes.

```js
{
  type: "hello",
  title: "hello world",
  w: 200, h: 150,             // requested surface size, pixels
  sab: SharedArrayBuffer,     // 4*w*h bytes, RGBA32, row-major top-left
  stride: 4 * 200,            // bytes per row; canonical = 4*w
  role: "window",             // optional surface role (see below); default "window"
  ctl: SharedArrayBuffer,     // optional 1×Int32 seqlock control word (tear-free; see below)
  parent: 7,                  // popups only: parent window_id to anchor to
  rel_x: 20, rel_y: 30,       // popups only: offset inside the parent's body
  lock_aspect: 4.0 / 3.0,     // optional resize-grip aspect lock (see set_lock_aspect)
  inhibit_shortcuts: true,    // optional: keyboard-shortcuts inhibitor (see below)
}
```

`inhibit_shortcuts: true` is the analog of Wayland's
`zwp_keyboard_shortcuts_inhibitor_v1` (wayland-protocols,
keyboard-shortcuts-inhibit-unstable-v1). While the window has keyboard focus,
the compositor does not match its own chords: F3 Exposé, ⌘/Ctrl+Space Spotlight,
Alt/⌘/Ctrl+Tab and Shift+Tab switching, and Super or Ctrl+Alt+arrow snapping.
Those keys are forwarded to the client instead. Games need this: Doom fires
with Ctrl, strafes with Alt and loads a game with F3. Grabs the user opened
with the mouse (a menu, popup or overlay) still take the keyboard first, and
the mouse remains the way back to the desktop. Only a boolean `true` counts,
and only for `role: "window"`. There is no `active`/`inactive` event yet.

The SAB is transferred by reference (it is shared, not copied). The compositor
keeps it for the lifetime of the window and reads `damage` rectangles out of
it on every `commit`. `ctl` is optional — when present it enables the
tear-free seqlock (see *Tear-free presentation*); a client that omits it gets
the older "read whenever" behaviour. `parent` + `rel_x` + `rel_y` apply only to
`role: "popup"` (see *Popups* below).

**Surface roles** (`hello.role`, validated by the compositor — an unknown role
is treated as `"window"`):

* `"window"` — a normal, decorated, cascade-placed, focusable window.
* `"panel"` — a dock-style surface (the wlr-layer-shell analog): no
  decoration, bottom-center anchored, always-on-top, never draggable /
  closable / resizable, and excluded from the Alt-Tab focus cycle. Used by
  `clients/dock`.
* `"popup"` — a child surface anchored to a `parent` window (the xdg-popup /
  menu / tooltip analog): undecorated, placed at `(rel_x, rel_y)` inside the
  parent body, stacked directly above the parent, excluded from keyboard focus,
  and **grab-dismissed** — a click outside the popup closes it (a `closed`
  message). See *Popups* below.

### `welcome`  (S → C)

```js
{
  type: "welcome",
  window_id: 7,               // integer, unique to this compositor session
  granted_w: 200,
  granted_h: 150,
  color_scheme: "dark",       // optional: "dark" | "light", see "Color scheme"
}
```

The granted size may be smaller than the requested size (the compositor may
clamp). The client should re-allocate its SAB if `granted_w/h` differ from
the requested values — but the bundled SDK does not implement clamping yet.

### Color scheme: `appearance`  (S → C)

```js
{ type: "appearance", color_scheme: "light" }    // "dark" | "light"
```

Tells a client whether the system is in light or dark mode. A client runs in a
Web Worker, which has no `matchMedia`, so only the page can read
[`prefers-color-scheme`](https://developer.mozilla.org/en-US/docs/Web/CSS/@media/prefers-color-scheme).
The page relays it to the compositor worker, which relays it to clients:

- `welcome` carries the current value in `color_scheme`, including for a client
  that connects after a change.
- `appearance` is posted on the client's port on every later change, once per
  port (a client's popups share their parent's port), while the port has at
  least one open window. After the `closed` of its last one nothing more is
  sent; a new `welcome` on the port resumes the updates.
- When the scheme is not known (the browser cannot evaluate the media query),
  the field is omitted and no `appearance` message is sent.

`"light"` also covers a browser that reports no active preference: that is how
the media query is defined. A client that does not care ignores both; the
compositor's own decorations follow the selected theme, not this value.

### `commit`  (C → S)

The client tells the compositor "I have written new pixels into the SAB —
copy this rectangle onto the screen". One commit per frame is the expected
cadence.

```js
{
  type: "commit",
  window_id: 7,
  damage: { x: 0, y: 0, w: 200, h: 150 },  // sub-rect inside the surface
}
```

`damage` is in surface-local coordinates. The compositor translates by the
window's current screen position. A `damage` covering the full surface is
always valid (the SDK uses that as its default).

### `set_title`  (C → S)

```js
{ type: "set_title", window_id: 7, title: "hello, click me" }
```

### `request_close`  (C → S)

```js
{ type: "request_close", window_id: 7 }
```

The compositor responds by unmapping the window and posting `closed` back.

### `request_resize`  (C → S)

```js
{ type: "request_resize", window_id: 7, w: 320, h: 240 }
```

Reserved; the SDK does not implement it yet (would need a fresh SAB).

### `set_lock_aspect`  (C → S)

```js
{ type: "set_lock_aspect", window_id: 7, ratio: 4.0/3.0 }
```

A client declares an aspect-ratio lock for the interactive resize grip. While
the lock is set, the compositor's `resize_to` snaps `h = round(w / ratio)` on
every drag tick, so the surface's intrinsic shape survives the user dragging
the grip around. `ratio <= 0`, an unknown `window_id`, or a panel id are
dropped (the lock is opt-in; a 0 cannot silently disable an existing lock).

The lock may also be declared at hello time via an optional `lock_aspect`
field on the `hello` payload (same semantics: positive Float, or absent).

Used by the Quake client (4:3) so dragging the grip cannot stretch the
software-rasterised framebuffer into 16:9. The Doom client (go-doom/engine
`cmd/doom-wasmbox`) declares the same 4:3 lock in its `hello`.

### Audio: `audio_open`, `audio_welcome`, `audio_close`

`AudioContext` does not exist in a DedicatedWorker, and every client (and the
compositor) is one. A client therefore does not play sound itself: it writes PCM
into a ring in a `SharedArrayBuffer`, and the **page** (main thread) owns the one
`AudioContext` and plays each client's ring through an `AudioWorkletNode`. The
worklet reads the ring on the audio thread, so there is no `postMessage` per
buffer and no main-thread work in steady state.

```
client worker ── audio_open{sab,…} ──► compositor worker ── validate ──► page
      │ writes PCM into the ring           (audio-relay.js)      (audio-host.js)
      └──────────── SharedArrayBuffer ◄──── AudioWorkletNode reads it (audioring/audio-worklet.js, embedded as audioring.WorkletJS)
```

```js
// C → S (once per client port)
{ type: "audio_open", window_id: 7,   // informative label only
  sampleRate: 48000,                  // integer, 8000..192000
  channels: 2,                        // 1 or 2
  capacityFrames: 1024,               // power of two, 256..65536
  sab: SharedArrayBuffer }            // exactly 64 + capacityFrames*channels*4 bytes
// S → C
{ type: "audio_welcome", ok: true, id: 3 }
{ type: "audio_welcome", ok: false, reason: "sab size does not match the parameters" }
// C → S
{ type: "audio_close" }
```

`audio_*` messages are consumed by the compositor's JS layer and never reach the
Ruby window manager. A client's audio session is closed by `audio_close` or when
its worker is terminated.

**Ring layout.** 16 `Int32` header words (64 bytes), then `capacityFrames *
channels` interleaved `float32` (nominal -1..1):

| word | owner | meaning |
|---|---|---|
| 0 write | client | frames written, free-running `uint32` |
| 1 read | worklet | frames consumed, free-running `uint32` |
| 2 underruns | worklet | starvation events after playback started |
| 3 played | worklet | frames output |
| 4 overruns | client | frames dropped because the ring was full |
| 5 state | either | 0 open, 1 closed (the worklet stops; writers refuse) |
| 6 heartbeat | worklet | `+1` on every `process()` call, free-running; measures the consumer, not the producer: it stands still while the context is suspended or the page is gone (`audioring.Writer.Heartbeat`, since `audioring/v0.2.0`) |

Single producer, single consumer, no locks: the client stores the samples and
then the write index (`Atomics.store`, a release); the worklet loads the write
index (`Atomics.load`, an acquire) and then reads the samples. A power-of-two
capacity keeps the free-running counters correct across the 2^32 wrap. The
writer never blocks: what does not fit is dropped and counted.

**Playback.** One `AudioContext` for the desktop; each ring is
`AudioWorkletNode → GainNode → destination`, so the browser mixes the windows.
The processor handles the 128-frame render quantum, zero-pads and counts an
underrun once per starvation event (then re-primes two quanta, so a gap is one
gap rather than a stutter), and resamples with linear interpolation when the
client rate differs from the context rate. Latency is the ring's fill level,
bounded by `capacityFrames`; clients aim for about half of it.

**Voices (a mixer that survives a stalled producer).** `audio-worklet.js` registers
a second processor, `wasmbox-voices` (processorOptions `{ctl, bank, aheadFrames,
mixRate}`, two SharedArrayBuffers), for producers that cannot be trusted to run on
time. The producer loads PCM samples once into the bank (a table of 1024 entries,
then the data: 8-bit signed or 16-bit little-endian), and sends 16-byte commands
(`START`, `STOP`, `STOPALL`, `SETVOL`, each stamped with the slot's generation) over a
1024-entry single-producer ring. The worklet paints up to 128 voices `aheadFrames`
(Quake: 1103 = 0.1 s at 11025 Hz) in front of the play cursor into an int32 paint
buffer, clamps to 16 bits at transfer (as WinQuake's `S_TransferPaintBuffer`, so loud
mixes saturate instead of wrapping) and resamples linearly. A producer stall of any
length leaves sounds that are already playing, loops included, uninterrupted. The
control buffer also carries a snapshot of the voice table (generation, active,
frames remaining) that the producer allocates channels from, and the counters
`played`, `painted`, `starved` (always 0 unless the paint buffer cannot be topped up)
and `badcmd`. The layout is in `audioring/voices.go` (`Command.Encode`,
`DecodeCommand`; the decoder is fuzzed) and is tested against a closed-form oracle
under node by `audioring/voices_js_test.go`.

**Mixing policy.** All open windows are mixed at unity gain. Unfocused windows
are **not** ducked or muted: focus lives in the Ruby window manager, and the
per-window `GainNode` is already there (`__wasmboxAudio.setGain(id, v)`) for a
later policy.

**Autoplay.** The context is created on the first `audio_open` and is suspended
until the first user gesture on the page (pointer, key, touch), which resumes it;
an earlier gesture is honoured through `navigator.userActivation`.

**Security.** `sampleRate`, `channels`, `capacityFrames` and the buffer are
untrusted. They are bounded as above, copied once, and the SAB must be a
`SharedArrayBuffer` of exactly the implied size; the page validates again after
the compositor worker. At most 8 sessions exist at once, one per client port.
The session is bound to the compositor-side port, never to a client-supplied id,
and the page hands a ring only to the worklet created for it: a client holds no
reference to another client's ring and cannot read it.

**Clients.** Go: `github.com/wasmdesk/wasmbox/audioring` (`audioring.Open`,
`Writer.Write`). JavaScript: `clients/sdk/audio.js` (`WasmboxAudio`). Test client
and probe: `clients/audiotest`, `test/probe-audio.mjs`.

### `launch`  (C → S)

A client (typically the dock `panel`) asks the compositor to start another
client. The message carries **only an app id** — never a URL, path, or argv:

```js
{ type: "launch", app: "terminal" }
```

The compositor resolves `app` through its `LAUNCHABLE` table (the **trust
boundary**: a fixed id → spawn-descriptor map). A descriptor is either a static
worker URL (→ `spawn_external`) or `{ oci: "<ref>" }` (→ `spawn_external_oci`,
which pulls the client as an OCI artifact). An id not in the table is ignored.
This keeps a client from ever causing the compositor to load an arbitrary URL.

### `input`  (S → C)

The compositor forwards a DOM-style event to the **focused** external window.
Coordinates are translated from screen-space to surface-local space.

```js
{
  type: "input",
  window_id: 7,
  event: {
    kind: "mousedown",    // mousedown | mouseup | mousemove | wheel | keydown | keyup | paste
    x: 42, y: 17,         // surface-local pixels (mouse only)
    button: 0,            // 0=left 1=middle 2=right (mouse only)
    key: "a",             // KeyboardEvent.key (keyboard only)
    code: "KeyA",         // KeyboardEvent.code (keyboard only)
    ctrl: false, meta: false, alt: false, shift: false,  // modifier state (keydown / keyup)
    deltaX: 0, deltaY: -1,  // wheel delta (wheel only)
    text: "…",            // the clipboard text (paste only, see Clipboard)
  }
}
```

The modifier flags let a client tell Ctrl+C from `c` and Ctrl+Shift+V from `V`
(they were added with the clipboard; a client that ignores them is unaffected).

Only events that land on the focused window are dispatched. Decoration hits
(titlebar drag, close box, resize grip) are intercepted by the compositor
and never reach the client.

The compositor keeps a few keys for itself: its chords (Alt/Ctrl+Tab, Super or
Ctrl+Alt+arrows, F3, ⌘/Ctrl+Space) and every key while one of its overlays
(Exposé, the switcher, Spotlight) or a popup holds the keyboard. A window
whose `hello` set `inhibit_shortcuts` receives the chords too. Escape closes
an open root or window menu; with no menu up it goes to the focused client like
any other key (it is Doom's menu key).

### `closed`  (S → C)

```js
{ type: "closed", window_id: 7, reason: "user" }    // "user" | "client"
```

Sent once. After this the worker may shut itself down (`self.close()`).

## Clipboard

Text only. The compositor and the clients run in workers, which cannot reach the
browser's clipboard, so the **page** (`index.html`, the main thread) does the
browser work and the compositor relays. The model is go-widgets/webcanvas's
clipboard bridge; the difference is the transport.

### `clipboard_write`  (C → S, then S → page)

```js
{ type: "clipboard_write", window_id: 7, text: "hello" }       // client → compositor
{ type: "clipboard_write", text: "hello" }                     // compositor → page (bridge.js C2M_CLIPBOARD_WRITE)
```

The client copied `text` (SDK: `client.writeClipboard(text)`). The page calls
`navigator.clipboard.writeText(text)`, which the Clipboard API allows during a
user activation: a copy is made while handling the key press that asked for it,
a few milliseconds earlier, so it is inside the activation window. A refused write
(no activation, a denied permission, an insecure context) is swallowed: the text
stays in the client for its own paste.

The compositor accepts it **only from the window that has the keyboard** (the
focused window, or the popup holding the grab); from any other window it is
dropped, so a background window cannot overwrite what the user copied. An empty
text is dropped. The text is cut to 1 MiB (`clipboard.MaxBytes`) by the
compositor worker, the page and the Go client alike.

### `paste`  (page → S → C, an `input` event)

```js
{ type: "input", window_id: 7, event: { kind: "paste", text: "hello" } }   // S → C
{ type: "dom_event", target: "window", kind: "paste", text: "hello" }     // page → compositor
```

The only synchronous, prompt-free read of the browser's clipboard is a `paste`
event's `clipboardData`. So the page **holds** a paste shortcut (V with Ctrl or
Meta, not Alt) at `keydown` — not relayed, not prevented — until the browser
fires `paste`; it then sends the compositor the text, and only then relays the
held key. If no `paste` event comes within 200 ms (Chromium's Ctrl+Shift+V on a
non-editable page), the page falls back to `navigator.clipboard.readText()`
(which may prompt the user once); if that fails too, the key is relayed alone.
Whatever happens the key is relayed exactly once and unchanged — only its
timing moves (a few ms in the normal case).

The compositor forwards the `paste` event to the window that has the keyboard,
**ahead of** the shortcut's own `keydown` (both travel the same ordered
channels). The client records the text; its own paste action, triggered by the
`keydown`, then finds it. A paste is not forwarded while an Exposé / Spotlight /
Alt-Tab overlay holds the keyboard. A paste with no held key (the browser's Edit
menu) only refreshes the text.

In Go, `clients/clipboard` is a `toolkit.Clipboard` over these two messages:
`clipboard.Install(client)` (js/wasm) installs it with `toolkit.SetClipboard`;
route `paste` input events to its `Deliver`. `toolkit.Terminal` then copies with
Meta+C / Ctrl+Shift+C and pastes with Meta+V / Ctrl+Shift+V (a plain Ctrl+V is
`^V`, for the shell) and strips control characters from the pasted text.

Probe: `test/probe-terminal-clipboard.mjs`.

## Coordinate system

* The compositor's canvas has its origin at the top-left of the viewport.
* A window's "body" starts at `(window.x, window.y)`. Its titlebar sits
  *above* the body (`Theme::TITLE_H` pixels tall).
* The surface SAB covers exactly the body rectangle (no decorations). A
  client that wants to paint its own titlebar would need a larger surface
  *and* the compositor would need to suppress its decoration — see
  Roadmap (client-side decorations).
* `commit.damage` and `input.event.{x,y}` are **surface-local** (i.e.
  `(0,0)` is the top-left of the client surface, not the canvas).

## Reading the SAB from Ruby

Ruby code receives `sab` as a `JS::Ref` to the underlying
`SharedArrayBuffer`. The compositor wraps it once as a `Uint8ClampedArray`
view and keeps a sibling non-shared `ImageData` of the same size
(`wasmboxNewImageData`). On every commit, the JS helper
`wasmboxBlitFromSAB` copies the damage sub-rectangle out of the SAB view
into the ImageData's own buffer and then calls
`putImageData(image, x, y, dx, dy, dw, dh)`. The copy is needed because
modern Chromium refuses to construct an `ImageData` over a
SAB-backed array ("The provided Uint8ClampedArray value must not be
shared"); the SAB still avoids an extra structured-clone of the surface
across the worker/main boundary, which was the protocol's main goal.

## Tear-free presentation (seqlock)

A single-buffered surface can tear: the compositor's per-frame copy might run
while the client is mid-paint. The optional `ctl` control word fixes that with
a **seqlock** — no second buffer, so the incremental-damage model is preserved:

* **Client (writer, single thread):** bump `seq` to **odd** on the first pixel
  write of a frame (`Atomics.add`), and to **even** in `commit()`. Odd = "a
  frame is being painted".
* **Compositor (reader):** before copying, load `seq`; if it is **odd**, skip
  this frame's blit (keep the last complete frame). After copying into its
  private `ImageData`, load `seq` again; if it **changed**, the client wrote
  during the copy (a torn read) → discard it (don't `putImageData`). Only a
  copy bracketed by a stable, even `seq` is presented.

Because the compositor re-composites every window every `requestAnimationFrame`,
a skipped frame simply retries on the next raf once the client has committed —
so no update is lost, and a half-painted surface is never shown. A client that
sends no `ctl` keeps the older unsynchronised behaviour.

## Popups (child surfaces)

A popup is the xdg-popup / menu / tooltip primitive: a **child surface owned by
the same client as its parent window**. One worker can therefore drive several
surfaces — a window plus its popups — all multiplexed over the single
client↔compositor port. The SDK routes that traffic by surface: a `welcome` is
matched to the oldest surface still awaiting one (the compositor replies in
`hello` order over the ordered port), and everything else routes by `window_id`.

A client opens one with `parentClient.openPopup({ w, h, rel_x, rel_y })`, which
mints a second `WasmboxClient` with `role: "popup"`, `parent` set to the parent
window_id, and the relative offset. The compositor then:

* **places** the popup at `(parent.x + rel_x, parent.y + rel_y)` and stacks it
  directly above the parent (it owns its size — no MIN clamp);
* draws **no decoration** and stays **out of the keyboard-focus ring** (it
  never becomes the focused *window*);
* **grabs the pointer** (layered): a click inside the top-most popup under the
  cursor is forwarded to it *and* closes any popups stacked above it (open
  submenus the pointer left); a click outside every popup dismisses the whole
  chain (each gets a `closed`). Either way the click is consumed;
* **grabs the keyboard**: while any popup is open its keys are routed to the
  top-most popup instead of the focused window (so a menu can do arrow/Enter
  navigation), and **Escape dismisses the top-most popup** one level at a time
  (submenu before its parent). The pure routing policy is `WindowManager#key_target`;
* **orphans** are cleaned up — closing a window dismisses its popups, and
  closing a popup dismisses its child submenus. Every popup removed this way gets
  its own `closed`, deepest first, however the ancestor was closed.

**Nesting**: a popup's `parent` may be *another popup*, so a menu can open a
submenu (placed relative to the parent popup, stacked above it). The layered
grab means clicking back in the parent menu dismisses just the submenu, leaving
the parent open — standard menu/submenu behaviour.

`clients/hello` demonstrates it: clicking the window opens a menu popup; its
top item opens a submenu to the right; arrow keys move a highlight and Escape
closes it.

## Implemented since step B

* **Compositor in its own Worker** (step C) + **direct client↔compositor
  `MessageChannel`** (step C.1) — see *Threading + memory*.
* **Surface roles** — `panel` (dock / layer-shell analog) and `popup`
  (xdg-popup analog) alongside `window`.
* **Popups / subsurfaces** — multi-surface clients with grab-dismissed,
  parent-anchored child surfaces, including **nested submenus** with a layered
  pointer grab and **keyboard grab** (arrow routing + Escape-dismiss); see
  *Popups* above.
* **`launch`** — id-gated client spawning through the `LAUNCHABLE` trust table.
* **OCI client delivery** — clients pulled at runtime as OCI artifacts
  (`wasmboxSpawnFromOCI` / `OCIAppsLoader`).
* **Tear-free seqlock** — the optional `ctl` control word (see above).
* **Window shade** ("roll up" / *replier-déplier*) — a two-finger swipe (or
  wheel) over a window's titlebar folds it to just the titlebar (swipe up) and
  unfolds it (swipe down). Compositor-side only; no client message. Distinct
  from minimize (which folds a window into the dock iconbar).

## Roadmap / not yet implemented

* `request_resize` (would need a fresh SAB) + surface-size clamping negotiation.
* GPU offload (everything blits through 2D `putImageData`; no dmabuf/WebGPU).
* Client-side decorations (decorations are always compositor-drawn).
* IME / drag-and-drop. (Text clipboard: see *Clipboard*; images and rich text
  are not carried.)
