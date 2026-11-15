package main

import (
	"errors"
	"fmt"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A sync leaves out a file the content guard refuses (head keeps it inside
// its inode, or encrypted, or in a layout the guard cannot place) and counts
// it in its answer; an I/O error is not a skip: the pass fails and is retried.
func TestASyncSkipsOnlyWhatTheContentGuardRefuses(t *testing.T) {
	out := map[string]any{}
	refused := fmt.Errorf("gateway: %w", fmt.Errorf("%w: inline_data: /a keeps its bytes inside its inode", volimg.ErrUnsupportedExt4))
	unknown := fmt.Errorf("x: %w", volimg.ErrExt4Unrecognised)
	if !volSyncSkips(out, refused, "sbx_t", "a") || !volSyncSkips(out, unknown, "sbx_t", "b") {
		t.Fatal("a refusal was not a skip")
	}
	if volSyncSkips(out, errors.New("GET blocks/ab: connection reset"), "sbx_t", "c") || volSyncSkips(out, nil, "sbx_t", "d") {
		t.Fatal("an I/O error or nothing was a skip")
	}
	if out["ext4_skipped"] != 2 {
		t.Fatalf("ext4_skipped = %v, want 2", out["ext4_skipped"])
	}
}
