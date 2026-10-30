//go:build linux

package main

import (
	"encoding/binary"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// writeHotSnap lays out a stop-snap the way CH 0001-0008 does: RAM ranges at
// gpa 0 (3 GiB) and gpa 4 GiB, stored back to back in memory-ranges, and a
// memory-hot list of guest-physical pages.
func writeHotSnap(t *testing.T, ranges [][2]uint64, pages []uint64, fileSize int64) string {
	t.Helper()
	dir := t.TempDir()
	var data []map[string]uint64
	for _, r := range ranges {
		data = append(data, map[string]uint64{"gpa": r[0], "length": r[1]})
	}
	inner, _ := json.Marshal(map[string]any{"memory_ranges": map[string]any{"data": data}})
	state, _ := json.Marshal(map[string]any{"snapshots": map[string]any{
		"memory-manager": map[string]any{"snapshot_data": map[string]string{"state": string(inner)}},
	}})
	if err := os.WriteFile(filepath.Join(dir, "state.json"), state, 0o644); err != nil {
		t.Fatal(err)
	}
	hot := append([]byte("PTHOT001"), binary.LittleEndian.AppendUint64(nil, uint64(len(pages)))...)
	for _, p := range pages {
		hot = binary.LittleEndian.AppendUint64(hot, p)
	}
	if err := os.WriteFile(filepath.Join(dir, "memory-hot"), hot, 0o644); err != nil {
		t.Fatal(err)
	}
	f, err := os.Create(filepath.Join(dir, "memory-ranges"))
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(fileSize); err != nil {
		t.Fatal(err)
	}
	f.Close()
	return dir
}

func TestHotWarmRunsMapPagesAboveTheHoleAndMergeNeighbours(t *testing.T) {
	const gib = 1 << 30
	ranges := [][2]uint64{{0, 3 * gib}, {4 * gib, 1 * gib}}
	pages := []uint64{
		4*gib + 8192,  // above the PCI hole: file offset 3 GiB + 8 KiB
		4096, 0, 4096, // below it: offsets 0 and 4 KiB (a duplicate), one run
		20 << 20,     // a lone page far from the rest
		3*gib + 4096, // in the hole: no RAM there, dropped
	}
	dir := writeHotSnap(t, ranges, pages, 4*gib)
	runs, total, err := hotWarmRuns(dir, 4*gib)
	if err != nil {
		t.Fatal(err)
	}
	want := [][2]int64{{0, 8192}, {20 << 20, 4096}, {3*gib + 8192, 4096}}
	if len(runs) != len(want) {
		t.Fatalf("runs = %v, want %v", runs, want)
	}
	for i := range want {
		if runs[i] != want[i] {
			t.Fatalf("run %d = %v, want %v (all: %v)", i, runs[i], want[i], runs)
		}
	}
	if total != 8192+4096+4096 {
		t.Fatalf("total = %d", total)
	}
}

func TestHotWarmRunsRefuseWhatTheyCannotTrust(t *testing.T) {
	const gib = 1 << 30
	ranges := [][2]uint64{{0, 3 * gib}, {4 * gib, 1 * gib}}
	// The memory table does not add up to the file: the layout is not the one assumed.
	if _, _, err := hotWarmRuns(writeHotSnap(t, ranges, []uint64{4096}, 2*gib), 2*gib); err == nil {
		t.Fatal("a table that does not match memory-ranges was trusted")
	}
	dir := writeHotSnap(t, ranges, []uint64{4096}, 4*gib)
	if err := os.WriteFile(filepath.Join(dir, "memory-hot"), []byte("PTHOT002\x01\x00\x00\x00\x00\x00\x00\x00\x00\x10\x00\x00\x00\x00\x00\x00"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, _, err := hotWarmRuns(dir, 4*gib); err == nil {
		t.Fatal("a memory-hot with another magic was trusted")
	}
	if err := os.Remove(filepath.Join(dir, "memory-hot")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := hotWarmRuns(dir, 4*gib); err == nil {
		t.Fatal("no memory-hot, yet runs were returned")
	}
}
