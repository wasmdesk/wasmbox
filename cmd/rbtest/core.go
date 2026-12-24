//go:build !js

package main

import (
	"os"
	"path/filepath"
)

// loadCompositorClose returns the pure-WM sources, 06_core.rb and the script
// that drives the Compositor's close paths. 06_core.rb touches JavaScript only
// inside methods, so it loads natively; coreStubs stands in for what the tested
// paths call.
func loadCompositorClose(dir, pure string) (string, error) {
	core, err := os.ReadFile(filepath.Join(dir, "06_core.rb"))
	if err != nil {
		return "", err
	}
	return pure + "\n" + string(core) + "\n" + coreStubs + coreScript, nil
}

const coreStubs = `
$posted = []
module JS
  class FakeGlobal
    def call(name, *args)
      if name == "wasmboxMakeObject"
        h = {}
        i = 0
        while i < args.length
          h[args[i]] = args[i + 1]
          i += 2
        end
        return h
      end
      $posted.push([args[1]["type"], args[1]["window_id"], args[0]]) if name == "wasmboxPostMessage"
      nil
    end
  end
  def self.global = FakeGlobal.new
end

class Compositor
  def initialize(wm)
    @wm = wm
  end
  def decode_message(data) = data
  def notify_windows_changed = nil
  def drop_tray_for_window(id) = nil
end
`

const coreScript = `
def check(actual, expected, msg)
  unless actual == expected
    raise "ASSERT_EQ FAILED (#{msg}): expected #{expected.inspect}, got #{actual.inspect}"
  end
end

def open_surface(wm, role, parent = nil)
  msg = { type: "hello", title: role, role: role, w: 100, h: 80 }
  msg[:parent] = parent.id if parent
  wm.handle_client_message(msg)
  win = wm.last_registered
  win.worker = "worker#{win.id}"
  win
end

# A window with a popup and a submenu of that popup.
def scene
  $posted = []
  wm = WindowManager.new
  win = open_surface(wm, "window")
  pop = open_surface(wm, "popup", win)
  sub = open_surface(wm, "popup", pop)
  [wm, Compositor.new(wm), win, pop, sub]
end

def closed(w) = ["closed", w.id, w.worker]

def check_all_closed(wm, win, pop, sub, path)
  check($posted, [closed(sub), closed(pop), closed(win)], "#{path}: every surface is told, deepest first")
  check(wm.popups.length, 0, "#{path}: no popup stays registered")
end

wm, comp, win, pop, sub = scene
comp.route_worker_message(win.worker, { type: "request_close", window_id: win.id })
check_all_closed(wm, win, pop, sub, "the client closes itself")

wm, comp, win, pop, sub = scene
comp.route_worker_message("dock", { type: "close", window_id: win.id })
check_all_closed(wm, win, pop, sub, "the dock closes it")

wm, comp, win, pop, sub = scene
comp.dispatch_menu_action([:close, win.id])
check_all_closed(wm, win, pop, sub, "the menu closes it")

# The close box (on_mousedown) dismisses the popups itself, then the window.
wm, comp, win, pop, sub = scene
comp.dismiss_popups(wm.child_popups(win.id))
wm.close(win)
comp.notify_closed(win, "user")
check_all_closed(wm, win, pop, sub, "the close box")

# A click outside dismisses a list holding a popup and its own submenu.
wm, comp, win, pop, sub = scene
comp.dismiss_popups(wm.popups)
check($posted, [closed(sub), closed(pop)], "outside click: each popup is told once")

# The parent id is the client's: a popup naming itself must not loop.
wm = WindowManager.new
win = open_surface(wm, "window")
wm.handle_client_message({ type: "hello", title: "self", role: "popup", parent: win.id + 1 })
own = wm.last_registered
wm.close(own)
check(wm.popups.length, 0, "a popup that is its own parent closes")

puts "compositor close paths: ok"
`
