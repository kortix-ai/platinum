//go:build linux

package main

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The residency the recording gate reads: a just-written image is in the page
// cache, a missing one cannot be measured.
func TestTemplateImageResidentReadsThePageCache(t *testing.T) {
	dir := t.TempDir()
	data := make([]byte, 1<<20)
	for i := range data {
		data[i] = byte(i)
	}
	if err := os.WriteFile(filepath.Join(dir, "memory-ranges"), data, 0o644); err != nil {
		t.Fatal(err)
	}
	if r := templateImageResident(dir); r < templateHotWarmFrac {
		t.Fatalf("a just-written image reads %.2f resident, want at least %.1f", r, templateHotWarmFrac)
	}
	if r := templateImageResident(filepath.Join(dir, "missing")); r != -1 {
		t.Fatalf("a missing image reads %.2f, want -1", r)
	}
}

// A FIFO planted as the record never blocks the collector (O_NONBLOCK) and is
// refused as not a regular file.
func TestTemplateHotRecordFIFOIsRefused(t *testing.T) {
	f := newTemplateHotFixture(t)
	_, jail := f.clone("sbx_fifo")
	rec := filepath.Join(jail, "snap", templateHotRecordFile)
	_ = os.Remove(rec)
	if err := syscall.Mkfifo(rec, 0o644); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	var why string
	go func() { _, why, _ = f.started[0].poll(); close(done) }()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("reading a FIFO record blocked")
	}
	if !strings.Contains(why, "not a regular file") {
		t.Fatalf("FIFO record: %q, want refused as not a regular file", why)
	}
}
