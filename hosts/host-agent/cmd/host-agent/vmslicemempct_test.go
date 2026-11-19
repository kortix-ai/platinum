package main

import (
	"os"
	"path/filepath"
	"testing"
)

// Captured from prod .122 on 2026-10-17 (pt.slice/pt-vms.slice/memory.stat, trimmed to the
// keys that matter): 71 MB anon, 116,894 MB shmem (guest RAM), 164,033 MB of page cache.
// memory.high was 309043 MB (80% of 386303 MB).
const prodSliceStat = `anon 74448896
file 172000002048
kernel 1114636288
shmem 122570850304
file_mapped 1048576
slab_unreclaimable 19922944
`

func TestVMSliceMemPctCountsGuestShmemNotPageCache(t *testing.T) {
	high := "324054990848\n" // 309043 MB
	pct, ok := vmSliceMemPctFrom(prodSliceStat, high)
	if !ok {
		t.Fatal("a readable slice with a MemoryHigh must be measured")
	}
	// (anon + shmem) / high = (74448896 + 122570850304) / 324054990848 = 37.85%
	if pct < 37.8 || pct > 37.9 {
		t.Fatalf("got %.1f%%, want 37.8-37.9%%: page cache (file) must not count, guest shmem must", pct)
	}
}

func TestVMSliceMemPctAboveMemoryHighIsReported(t *testing.T) {
	// The slice over MemoryHigh is exactly the state the CP must see: >100 is real.
	stat := "anon 1073741824\nshmem 33285996544\nfile 0\n" // 1 GiB + 31 GiB
	pct, ok := vmSliceMemPctFrom(stat, "32212254720")      // 30 GiB
	if !ok || pct < 106.6 || pct > 106.7 {
		t.Fatalf("got %.1f ok=%v, want 106.7 (32 GiB of non-reclaimable memory over a 30 GiB MemoryHigh)", pct, ok)
	}
	// and the CP's schema bound is never exceeded
	if p, _ := vmSliceMemPctFrom("anon 1\nshmem 999999999999\n", "1"); p != 1000 {
		t.Fatalf("got %.1f, want the 1000 clamp", p)
	}
}

func TestVMSliceMemPctOmittedWhenUnmeasurable(t *testing.T) {
	for name, c := range map[string][2]string{
		"no MemoryHigh (the twin before 2026-10-16: an implicit slice)": {prodSliceStat, "max\n"},
		"empty memory.high":   {prodSliceStat, ""},
		"garbage memory.high": {prodSliceStat, "lots"},
		"no shmem key":        {"anon 1024\nfile 4096\n", "1048576"},
		"no anon key":         {"shmem 1024\n", "1048576"},
	} {
		if _, ok := vmSliceMemPctFrom(c[0], c[1]); ok {
			t.Errorf("%s: must be omitted (the CP fails open on absence, never on a guessed 0)", name)
		}
	}
}

func TestReadVMSliceMemPctReadsTheSliceFiles(t *testing.T) {
	dir := t.TempDir()
	defer func(old string) { vmSliceCgroupDir = old }(vmSliceCgroupDir)
	vmSliceCgroupDir = dir
	if _, ok := readVMSliceMemPct(); ok {
		t.Fatal("no cgroup files: must be omitted")
	}
	if err := os.WriteFile(filepath.Join(dir, "memory.stat"), []byte(prodSliceStat), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "memory.high"), []byte("324054990848\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if pct, ok := readVMSliceMemPct(); !ok || pct < 37.8 || pct > 37.9 {
		t.Fatalf("got %.1f ok=%v", pct, ok)
	}
}
