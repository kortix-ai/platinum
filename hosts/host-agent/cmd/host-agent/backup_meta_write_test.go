package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Source tripwire for prod 2026-08-29.
//
// The backup staged `<id>.meta.json` with `_ = os.WriteFile(...)` — the error
// discarded — and then handed that filename straight to tar. A failed meta
// write was therefore silent, and the operator saw tar blamed for it:
//
//	backup tar: exit status 2: tar: sbx_01M17KVGQQVQ24P3T1AYB8SD61.meta.json:
//	Cannot stat: No such file or directory
//
// The sandbox was healthy the whole time (started 20:37:24, stopped normally
// at 20:53:00) — the backup simply could not report its own cause. This file
// keeps the check in place, because the failure it prevents is invisible: the
// only symptom is a confusing message on a DIFFERENT command.
func TestBackupMetaWriteErrorIsChecked(t *testing.T) {
	src, err := os.ReadFile(filepath.Join("main.go"))
	if err != nil {
		t.Fatalf("read main.go: %v", err)
	}
	s := string(src)

	if strings.Contains(s, "_ = os.WriteFile(metaPath") {
		t.Error("the backup meta write discards its error again; a failed write " +
			"silently becomes a confusing 'tar: Cannot stat' on the next line")
	}

	i := strings.Index(s, "os.WriteFile(metaPath")
	if i < 0 {
		t.Fatal("meta write not found in main.go — has the backup path been restructured?")
	}
	// The write must be guarded and must abort the backup, not fall through to tar.
	lo, hi := i-120, i+400
	if lo < 0 {
		lo = 0
	}
	if hi > len(s) {
		hi = len(s)
	}
	window := s[lo:hi]
	if !strings.Contains(window, "merr != nil") {
		t.Error("meta write is not error-checked")
	}
	if !strings.Contains(window, "backup meta:") {
		t.Error("the failure does not name itself — the operator will read a tar error instead")
	}
	if !strings.Contains(window, "break") {
		t.Error("a failed meta write must abort the backup, not fall through to tar")
	}
}
