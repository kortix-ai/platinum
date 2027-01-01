//go:build linux

package main

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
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

// The hot-only warm reads the wake-up pages themselves, not the spans between
// them: pages 32 KiB apart are separate page-sized reads, and with readahead
// off for the warm's reads the pages between them stay cold (prod 2026-10-31:
// a 12 GiB image's 256 MiB of hot pages had become 664-738 MiB of reads).
func TestHotWarmReadsOnlyTheHotPages(t *testing.T) {
	const size = 64 << 20
	var pages []uint64
	for i := uint64(0); i < 100; i++ {
		pages = append(pages, i*(32<<10))
	}
	dir := writeHotSnap(t, [][2]uint64{{0, size}}, pages, size)
	meminfo := filepath.Join(dir, "meminfo")
	if err := os.WriteFile(meminfo, []byte("MemTotal: 8388608 kB\nMemAvailable: 4194304 kB\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	orig := meminfoPath
	meminfoPath = meminfo
	t.Cleanup(func() { meminfoPath = orig })
	t.Setenv("PT_RESUME_SYNC_WARM_HOT", "1")
	f, err := os.OpenFile(filepath.Join(dir, "memory-ranges"), os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	chunk := make([]byte, 8<<20)
	for i := range chunk {
		chunk[i] = byte(i*13 + 1)
	}
	for off := int64(0); off < 32<<20; off += int64(len(chunk)) {
		if _, err := f.WriteAt(chunk, off); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	_ = unix.Fadvise(int(f.Fd()), 0, 0, unix.FADV_DONTNEED)
	cached := func(off, n int64) int64 {
		r, ok := residentByCachestat(f, []fileExtent{{off: off, length: n}})
		if !ok {
			t.Skip("kernel has no cachestat(2) (Linux < 6.5)")
		}
		return r
	}
	if c := cached(0, 32<<20); c > 1<<20 {
		t.Skipf("page cache cannot be dropped here (%d bytes still cached)", c)
	}
	tries := 0
	// What the warm reads is checked strictly on every try; the hot pages being
	// cached after it rides out reclaim on a busy runner (requireResident says how).
	requireResident(t, func() (int64, string) {
		if tries++; tries > 1 {
			_ = unix.Fadvise(int(f.Fd()), 0, 0, unix.FADV_DONTNEED) // cold again
		}
		read, _, why := warmStopSnapMemorySync("sbx_test", dir, 5*time.Second)
		if why != "" {
			t.Fatalf("hot warm skipped: %q", why)
		}
		if read != 100*4096 {
			t.Fatalf("read %d bytes, want exactly the 100 hot pages (%d)", read, 100*4096)
		}
		// Between two hot pages: neither merged into a run nor read ahead.
		if c := cached(16<<10, 8<<10); c != 0 {
			t.Fatalf("%d bytes between hot pages were read; want none", c)
		}
		var missing int64
		first := int64(-1)
		for _, p := range pages {
			if c := cached(int64(p), 4096); c != 4096 {
				missing += 4096 - c
				if first < 0 {
					first = int64(p)
				}
			}
		}
		if missing > 0 {
			return missing, fmt.Sprintf("%d bytes of the 100 hot pages not cached after the warm (first at %d)", missing, first)
		}
		return 0, ""
	})
}
