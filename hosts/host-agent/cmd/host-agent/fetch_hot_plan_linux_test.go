//go:build linux

package main

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"
)

func TestFetchedHotPlanNeedsTheFlagAndASoundMemoryHot(t *testing.T) {
	dir := t.TempDir()
	write := func(b []byte) {
		if err := os.WriteFile(filepath.Join(dir, "memory-hot"), b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	hot := func(count uint64) []byte {
		b := append([]byte("PTHOT001"), make([]byte, 8)...)
		binary.LittleEndian.PutUint64(b[8:], count)
		return append(b, make([]byte, 8*count)...)
	}
	t.Setenv("PT_RESUME_SYNC_WARM_HOT", "1")
	if fetchedHotPlan(dir) {
		t.Fatal("no memory-hot: must keep the full warm")
	}
	write([]byte("NOTHOT01" + "\x01\x00\x00\x00\x00\x00\x00\x00"))
	if fetchedHotPlan(dir) {
		t.Fatal("bad magic accepted")
	}
	write(hot(0))
	if fetchedHotPlan(dir) {
		t.Fatal("an empty page list is not a hot plan")
	}
	write(hot(3))
	if !fetchedHotPlan(dir) {
		t.Fatal("a sound memory-hot was not taken")
	}
	t.Setenv("PT_RESUME_SYNC_WARM_HOT", "")
	if fetchedHotPlan(dir) {
		t.Fatal("without PT_RESUME_SYNC_WARM_HOT the fetch must keep the full warm")
	}
}
