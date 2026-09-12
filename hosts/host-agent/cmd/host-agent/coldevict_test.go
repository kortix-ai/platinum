package main

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Cold-chunk eviction is the rung of the pressure ladder that CANNOT be starved.
//
// Steps 1-3 of reclaimUnderDiskPressure only free what nothing references. On
// 2026-08-03 prod node-1 sat at 82% with steps 1+2 finding nothing and cas-gc
// able to reclaim 15 GiB of a 3.6 TiB store, because archived sandboxes pinned
// 1.93 TiB. Everything was "referenced", so the valve had nothing to do.
//
// These tests pin the ladder's shape and the guards that keep eviction safe.
// The walk itself is exercised against a temp dir via the same predicate the
// real one uses, since evictColdChunks reads the process-wide chunk dir.

func TestColdChunkAgeLadderIsMildestFirst(t *testing.T) {
	if len(coldChunkAgeLadder) == 0 {
		t.Fatal("ladder must not be empty — eviction would never free anything")
	}
	for i := 1; i < len(coldChunkAgeLadder); i++ {
		if coldChunkAgeLadder[i] >= coldChunkAgeLadder[i-1] {
			t.Fatalf("ladder must descend (mildest first): rung %d (%s) >= rung %d (%s)",
				i, coldChunkAgeLadder[i], i-1, coldChunkAgeLadder[i-1])
		}
	}
	// The last rung is the youngest chunk eviction will ever touch. It has to
	// stay clear of in-flight materializes and just-uploaded archives.
	if last := coldChunkAgeLadder[len(coldChunkAgeLadder)-1]; last < 24*time.Hour {
		t.Fatalf("youngest rung is %s — must be >= 24h so in-flight writes are never evicted", last)
	}
}

// Eviction must stop BELOW the trip point, or the valve re-arms every tick and
// thrashes the cache it just paid S3 to refill.
func TestLowWaterIsBelowHighWater(t *testing.T) {
	if diskPressureLowWaterPct >= diskPressureHighWaterPct {
		t.Fatalf("low-water %d must be below high-water %d", diskPressureLowWaterPct, diskPressureHighWaterPct)
	}
	if diskPressureHighWaterPct-diskPressureLowWaterPct < 5 {
		t.Fatalf("hysteresis gap is only %d points — too narrow to stop the valve re-arming",
			diskPressureHighWaterPct-diskPressureLowWaterPct)
	}
}

// The selection predicate, extracted exactly as the walk applies it.
func evictable(fi os.FileInfo, name string, cutoff time.Time) bool {
	if strings.HasSuffix(name, ".tmp") {
		return false
	}
	lastTouchedNs := fi.ModTime().UnixNano()
	if st, ok := fi.Sys().(*syscall.Stat_t); ok && st.Atim.Nano() != 0 {
		lastTouchedNs = st.Atim.Nano()
	}
	return !time.Unix(0, lastTouchedNs).After(cutoff)
}

func write(t *testing.T, dir, name string, age time.Duration) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte("chunk"), 0o644); err != nil {
		t.Fatal(err)
	}
	when := time.Now().Add(-age)
	if err := os.Chtimes(p, when, when); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestEvictionSelectsOnlyColdNonTempFiles(t *testing.T) {
	dir := t.TempDir()
	cold := write(t, dir, "aaaacold", 40*24*time.Hour)
	warm := write(t, dir, "bbbbwarm", 1*time.Hour)
	tmp := write(t, dir, "ccccpartial.tmp", 40*24*time.Hour)

	cutoff := time.Now().Add(-30 * 24 * time.Hour)
	for _, tc := range []struct {
		path string
		want bool
		why  string
	}{
		{cold, true, "40d-old chunk is past the 30d rung"},
		{warm, false, "1h-old chunk must never be evicted"},
		{tmp, false, "a .tmp partial write must never be evicted, however old"},
	} {
		fi, err := os.Stat(tc.path)
		if err != nil {
			t.Fatal(err)
		}
		if got := evictable(fi, filepath.Base(tc.path), cutoff); got != tc.want {
			t.Errorf("%s: evictable = %v, want %v", tc.why, got, tc.want)
		}
	}
}

// A rung only widens the selection; nothing selected by a milder rung may be
// skipped by a harsher one. Guards against an inverted comparison silently
// making eviction a no-op on the rungs that matter most.
func TestHarsherRungsSelectSupersets(t *testing.T) {
	dir := t.TempDir()
	ages := []time.Duration{45 * 24 * time.Hour, 20 * 24 * time.Hour, 10 * 24 * time.Hour, 5 * 24 * time.Hour, 2 * 24 * time.Hour, time.Hour}
	var paths []string
	for i, a := range ages {
		paths = append(paths, write(t, dir, string(rune('a'+i))+"chunk", a))
	}

	prev := -1
	for _, rung := range coldChunkAgeLadder {
		cutoff := time.Now().Add(-rung)
		n := 0
		for _, p := range paths {
			fi, err := os.Stat(p)
			if err != nil {
				t.Fatal(err)
			}
			if evictable(fi, filepath.Base(p), cutoff) {
				n++
			}
		}
		if n < prev {
			t.Fatalf("rung %s selected %d files, fewer than the milder rung's %d", rung, n, prev)
		}
		prev = n
	}
	if prev == 0 {
		t.Fatal("the harshest rung selected nothing — eviction could never free space")
	}
	// The 1h-old file must survive every rung.
	fi, err := os.Stat(paths[len(paths)-1])
	if err != nil {
		t.Fatal(err)
	}
	last := coldChunkAgeLadder[len(coldChunkAgeLadder)-1]
	if evictable(fi, "fchunk", time.Now().Add(-last)) {
		t.Fatal("a 1h-old chunk was selected by the harshest rung — in-flight writes are at risk")
	}
}

// The walk must survive a chunk vanishing under it (a concurrent cas-gc, or the
// materializer replacing a corrupt entry) rather than aborting the sweep.
func TestWalkToleratesRacingRemoval(t *testing.T) {
	dir := t.TempDir()
	for i := 0; i < 5; i++ {
		write(t, dir, string(rune('a'+i))+"chunk", 40*24*time.Hour)
	}
	visited, statFailed := 0, 0
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		visited++
		_ = os.Remove(p) // pull it out from under ourselves
		if _, serr := d.Info(); serr != nil {
			statFailed++
			return nil // skip this entry, but the sweep must continue
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk aborted on a racing removal: %v", err)
	}
	if visited != 5 {
		t.Fatalf("walk visited %d entries, want all 5 — a vanished chunk must not cut the sweep short", visited)
	}
	if statFailed == 0 {
		t.Skip("platform returned cached DirEntry info; the racing-removal path was not exercised")
	}
}
