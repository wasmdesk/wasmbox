//go:build !js

package main

import (
	"errors"
	"io/fs"
	"testing"
)

// A directory without 06_core.rb must be refused: running the script on the
// stubs alone would not test the compositor.
func TestLoadCompositorCloseNeedsCore(t *testing.T) {
	script, err := loadCompositorClose(t.TempDir(), "")
	if !errors.Is(err, fs.ErrNotExist) || script != "" {
		t.Fatalf("got %d bytes and %v, want no script and a missing file", len(script), err)
	}
}
