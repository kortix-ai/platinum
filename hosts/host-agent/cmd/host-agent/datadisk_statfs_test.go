package main

import (
	"syscall"
	"testing"
)

const tgib = int64(1) << 30

// statfsOf builds a 4 KiB-block Statfs_t of total and free GiB.
func statfsOf(totalGiB, freeGiB int64) syscall.Statfs_t {
	var st syscall.Statfs_t
	st.Bsize = 4096
	st.Blocks = uint64(totalGiB * tgib / 4096)
	st.Bfree = uint64(freeGiB * tgib / 4096)
	st.Bavail = st.Bfree
	return st
}

func availGiB(st syscall.Statfs_t) int64 { return int64(st.Bavail) * int64(st.Bsize) / tgib }

func TestCapToBackingDisk(t *testing.T) {
	cases := []struct {
		name                  string
		total, free           int64 // inner, GiB
		outerAvail, fileAlloc int64 // GiB
		want                  int64 // GiB available after the cap
	}{
		// RedFox 2026-11-05: 1696 GiB inner, 440 free; the image held 1500 GiB
		// on a disk with 67 GiB left. 1500-1256 = 244 GiB freed inside but not
		// trimmed, so 311 GiB can really be written, not 440.
		{"sparse image on a nearly full disk", 1696, 440, 67, 1500, 311},
		// Same host after fstrim: the file shrank to what the XFS uses.
		{"trimmed sparse image", 1696, 440, 67, 1256, 67},
		// The outer disk has room for every inner free block: no cap.
		{"outer disk roomier than inner", 1000, 200, 900, 800, 200},
		// Preallocated image (fallocate): the outer disk is full, but every
		// inner block is already owned by the file. Must not read as pressure.
		{"preallocated image, outer disk full", 1000, 600, 0, 1000, 600},
		{"outer disk completely full, sparse", 1000, 600, 0, 400, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			st := statfsOf(c.total, c.free)
			capToBackingDisk(&st, backingSpace{outerAvail: c.outerAvail * tgib, fileAlloc: c.fileAlloc * tgib})
			if got := availGiB(st); got != c.want {
				t.Fatalf("avail = %d GiB, want %d", got, c.want)
			}
			if st.Bfree < st.Bavail {
				t.Fatalf("Bfree %d < Bavail %d", st.Bfree, st.Bavail)
			}
		})
	}
}

// The reclaim valve reads the capped number: RedFox's 74%-used inner XFS on a
// 97%-full disk is over the 85% mark.
func TestDataDiskUsedPctSeesBackingDisk(t *testing.T) {
	oldRoot, oldBacking := dataRoot, loopBacking
	t.Cleanup(func() { dataRoot, loopBacking = oldRoot, oldBacking })
	dataRoot = t.TempDir()

	var st syscall.Statfs_t
	if err := syscall.Statfs(dataRoot, &st); err != nil {
		t.Skip("statfs unavailable:", err)
	}
	total := int64(st.Blocks) * int64(st.Bsize)
	innerUsed := (int64(st.Blocks) - int64(st.Bfree)) * int64(st.Bsize)
	// The image holds exactly what the inner fs uses, and its disk has 5% of
	// the inner size left: at most 5% can be written.
	loopBacking = func(string) (backingSpace, bool) {
		return backingSpace{outerAvail: total / 20, fileAlloc: innerUsed}, true
	}
	pct, ok := statDataDiskUsedPct()
	if !ok {
		t.Fatal("statDataDiskUsedPct not ok")
	}
	if pct < diskPressureHighWaterPct {
		t.Fatalf("used = %d%%, want >= %d%% (backing disk nearly full)", pct, diskPressureHighWaterPct)
	}

	loopBacking = func(string) (backingSpace, bool) { return backingSpace{}, false }
	if plain, _ := statDataDiskUsedPct(); plain > pct {
		t.Fatalf("not loop-backed: %d%% should not exceed capped %d%%", plain, pct)
	}
}
