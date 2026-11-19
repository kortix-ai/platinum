package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestKernelHasUffdReleaseFix(t *testing.T) {
	cases := []struct {
		rel          string
		fixed, known bool
	}{
		{"6.8.0-88-generic", false, true},   // the prod fleet on 2026-10-16
		{"6.8.0-97-generic", false, true},   // last noble release without it
		{"6.8.0-98-generic", true, true},    // noble 6.8.0-98.98 carries fe4cdc2c4e24
		{"6.8.0-100-generic", true, true},   // the redfox host's kernel
		{"6.15.0-1-generic", true, true},    // mainline release that merged it
		{"6.17.2", true, true},              // later mainline
		{"7.0.0-15-generic", true, true},    // later major
		{"6.11.0-29-generic", false, false}, // HWE line: backport unknown
		{"6.8.0", false, false},             // no ABI number: cannot tell
		{"", false, false},
		{"garbage", false, false},
	}
	for _, c := range cases {
		fixed, known := kernelHasUffdReleaseFix(c.rel)
		if fixed != c.fixed || known != c.known {
			t.Errorf("kernelHasUffdReleaseFix(%q) = (%v, %v), want (%v, %v)", c.rel, fixed, known, c.fixed, c.known)
		}
	}
}

func TestUffdLivelockExposure(t *testing.T) {
	// Exposed only when CH leaves holes registered at handler exit (hole-aware),
	// does not unregister first (no 0005), and the kernel lacks the fix.
	if got := uffdLivelockExposure(true, false, "6.8.0-88-generic"); got == "" {
		t.Fatal("hole-aware CH without 0005 on 6.8.0-88 must be reported as exposed")
	}
	if got := uffdLivelockExposure(true, false, "6.11.0-29-generic"); got == "" {
		t.Fatal("an unknown kernel must be reported (not assumed fixed)")
	}
	for _, c := range []struct {
		holeAware, unregister bool
		rel                   string
	}{
		{true, true, "6.8.0-88-generic"},   // 0005 closes the race in userspace
		{true, false, "6.8.0-98-generic"},  // the kernel no longer livelocks
		{false, false, "6.8.0-88-generic"}, // dense prefault leaves no missing pages
	} {
		if got := uffdLivelockExposure(c.holeAware, c.unregister, c.rel); got != "" {
			t.Errorf("uffdLivelockExposure(%v, %v, %q) = %q, want not exposed", c.holeAware, c.unregister, c.rel, got)
		}
	}
}

func TestBinaryContainsFindsThePatchMark(t *testing.T) {
	dir := t.TempDir()
	with := filepath.Join(dir, "ch-0005")
	without := filepath.Join(dir, "ch-0004")
	// A Rust format string keeps its literal pieces contiguous in .rodata.
	if err := os.WriteFile(with, []byte("\x00\x7fELF...UFFD handler: unregister failed: \x00no SEEK_HOLE"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(without, []byte("\x00\x7fELF...UFFD handler: prefault done in \x00no SEEK_HOLE"), 0o644); err != nil {
		t.Fatal(err)
	}
	if !binaryContains(with, chUffdUnregisterMark) {
		t.Error("a CH carrying 0005 must be detected")
	}
	if binaryContains(without, chUffdUnregisterMark) {
		t.Error("a CH without 0005 must not be detected")
	}
	if binaryContains(filepath.Join(dir, "missing"), chUffdUnregisterMark) {
		t.Error("an unreadable binary must read as not patched")
	}
}
