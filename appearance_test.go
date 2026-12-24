//go:build !js

package main

import (
	"regexp"
	"strings"
	"testing"
)

// The relay itself is tested by test/appearance.test.mjs and the whole path by
// test/probe-appearance.mjs; these pin the wiring between the sources.

func TestWelcomeGoesThroughAppearance(t *testing.T) {
	core := readSource(t, "compositor/06_core.rb")
	if !strings.Contains(core, `JS.global.get("wasmboxAppearance").call("welcome", worker, welcome)`) {
		t.Error("compositor/06_core.rb does not send welcome through appearance.js")
	}
	if strings.Contains(core, `JS.global.call("wasmboxPostMessage", worker, welcome)`) {
		t.Error("compositor/06_core.rb sends a welcome that carries no color_scheme")
	}
}

func TestPageRelaysColorScheme(t *testing.T) {
	page := readSource(t, "index.html")
	for _, want := range []string{
		`matchMedia("(prefers-color-scheme: dark)")`,
		`darkQuery.addEventListener("change"`,
		"type: B.M2C_APPEARANCE",
	} {
		if !strings.Contains(page, want) {
			t.Errorf("index.html is missing %q", want)
		}
	}
	worker := readSource(t, "compositor.worker.js")
	set := strings.Index(worker, "wasmboxAppearance.set(m.color_scheme);\n      await bootWasm()")
	if set < 0 {
		t.Error("compositor.worker.js does not record the boot color_scheme before booting")
	}
}

// Every script the compositor worker imports must be copied into each deployed
// site, or the worker fails to start there and nowhere else.
func TestDeployedSitesCarryWorkerImports(t *testing.T) {
	imports := regexp.MustCompile(`(?m)^importScripts\("\./([^"]+)"\);`).
		FindAllStringSubmatch(readSource(t, "compositor.worker.js"), -1)
	if len(imports) == 0 {
		t.Fatal("no importScripts found in compositor.worker.js")
	}
	copyLine := regexp.MustCompile(`(?m)^\s*(?:- )?cp index\.html .*$`)
	for _, file := range []string{"Taskfile.yml", ".github/workflows/ci.yml", ".github/workflows/pages.yml"} {
		joined := strings.ReplaceAll(readSource(t, file), "\\\n", " ")
		lines := copyLine.FindAllString(joined, -1)
		if len(lines) == 0 {
			t.Errorf("%s: no site copy line found", file)
		}
		for _, line := range lines {
			for _, m := range imports {
				if !strings.Contains(line, " "+m[1]+" ") {
					t.Errorf("%s: a site copy line lacks %s", file, m[1])
				}
			}
		}
	}
}
