package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

func TestMemAvailableBytesFrom(t *testing.T) {
	cases := []struct {
		name    string
		meminfo string
		want    int64
	}{
		{"typical", "MemTotal:       395575156 kB\nMemAvailable:    104857600 kB\nMemFree: 1 kB\n", 104857600 * 1024},
		{"exhausted_zero", "MemTotal: 100 kB\nMemAvailable:          0 kB\n", 0},
		{"missing", "MemTotal: 100 kB\nMemFree: 50 kB\n", 0},
		{"empty", "", 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := memAvailableBytesFrom(tc.meminfo); got != tc.want {
				t.Fatalf("memAvailableBytesFrom(%q) = %d, want %d", tc.meminfo, got, tc.want)
			}
		})
	}
}

func TestMemAvailableBytesUnreadable(t *testing.T) {
	orig := meminfoPath
	t.Cleanup(func() { meminfoPath = orig })
	meminfoPath = filepath.Join(t.TempDir(), "no-such-file")
	if got := memAvailableBytes(); got != 0 {
		t.Fatalf("memAvailableBytes() on unreadable path = %d, want 0", got)
	}
}

// The index walk budget is sized from MemTotal; an unreadable or odd
// meminfo reads 0 (the budget then stays at its floor).
func TestMemTotalBytes(t *testing.T) {
	orig := meminfoPath
	t.Cleanup(func() { meminfoPath = orig })
	dir := t.TempDir()
	meminfoPath = filepath.Join(dir, "no-such-file")
	if got := memTotalBytes(); got != 0 {
		t.Fatalf("unreadable: %d", got)
	}
	meminfoPath = filepath.Join(dir, "meminfo")
	for text, want := range map[string]int64{
		"MemTotal:       395575156 kB\nMemAvailable:    104857600 kB\n": 395575156 * 1024,
		"MemFree: 50 kB\n": 0,
		"":                 0,
	} {
		if err := os.WriteFile(meminfoPath, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
		if got := memTotalBytes(); got != want {
			t.Fatalf("memTotalBytes(%q) = %d, want %d", text, got, want)
		}
	}
}

// PT_VOL_WALK_MAX_MIB sets the walk budget as given; without it the budget
// is the host's eighth (at least the floor, at most a quarter of a small
// host), which an old PT_VOL_WALK_MAX_PATH_MIB (set to save a large tree)
// only ever raises.
func TestVolWalkBytes(t *testing.T) {
	const gib = int64(1) << 30
	cases := []struct {
		walk, path int
		mem, want  int64
	}{
		{0, 0, 377 * gib, 377 * gib / 8},
		{0, 0, 0, volimg.MinWalkBytes},
		{0, 0, 64 * gib, volimg.MinWalkBytes},
		{0, 0, 32 * gib, 8 * gib},
		{4096, 0, 377 * gib, 4 * gib},
		{4096, 8192, 377 * gib, 4 * gib},
		{0, 2048, 377 * gib, 377 * gib / 8},
		{0, 4096, 377 * gib, 64 * gib},
		{0, 2048, 32 * gib, 32 * gib},
	}
	for _, c := range cases {
		if got := volWalkBytes(c.walk, c.path, c.mem); got != c.want {
			t.Errorf("volWalkBytes(%d, %d, %d GiB) = %d MiB, want %d MiB", c.walk, c.path, c.mem/gib, got>>20, c.want>>20)
		}
	}
}

func TestReadaheadBudget(t *testing.T) {
	const gib = int64(1) << 30
	cases := []struct {
		name        string
		data, avail int64
		want        int64
	}{
		// Plenty of headroom: warm the whole (hole-excluded) image.
		{"fits_in_half", 4 * gib, 32 * gib, 4 * gib},
		// Image larger than half of available: capped at half.
		{"capped_at_half", 20 * gib, 32 * gib, 16 * gib},
		// Below the 2 GiB floor: skip entirely.
		{"too_tight", 4 * gib, 1 * gib, 0},
		// Unknown MemAvailable: conservative skip, never guess.
		{"unknown_avail", 4 * gib, 0, 0},
		// No data (disk-only / empty image): nothing to warm.
		{"no_data", 0, 32 * gib, 0},
		// Exactly at the floor is allowed; half of 2 GiB = 1 GiB cap.
		{"at_floor", 4 * gib, 2 * gib, gib},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := readaheadBudget(tc.data, tc.avail); got != tc.want {
				t.Fatalf("readaheadBudget(%d, %d) = %d, want %d", tc.data, tc.avail, got, tc.want)
			}
		})
	}
}

// warmStopSnapMemoryAsync must be a safe no-op when the snapshot dir has no
// memory image (disk-only stop, or the fetch-already-warmed case). It launches
// a goroutine, so the real assertion is that the call returns without panicking
// on a missing/empty path; the goroutine's own open simply fails and returns.
func TestWarmStopSnapMemoryAsyncNoImage(t *testing.T) {
	orig := meminfoPath
	t.Cleanup(func() { meminfoPath = orig })
	// A high, readable MemAvailable so the only reason to skip is the absent image.
	p := filepath.Join(t.TempDir(), "meminfo")
	if err := os.WriteFile(p, []byte("MemTotal: 100000000 kB\nMemAvailable: 90000000 kB\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	meminfoPath = p
	// snapDir that exists but holds no memory-ranges file.
	warmStopSnapMemoryAsync("sbx_test", t.TempDir())
}
