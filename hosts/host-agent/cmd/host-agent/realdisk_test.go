package main

import (
	"errors"
	"testing"
)

const gb = int64(1 << 30)

func fakeProbe(fs map[string]diskUsage, backing map[string]string) diskProbe {
	return diskProbe{
		statfs: func(p string) (diskUsage, error) {
			if u, ok := fs[p]; ok {
				return u, nil
			}
			return diskUsage{}, errors.New("no such fs")
		},
		backing: func(p string) (string, bool) { f, ok := backing[p]; return f, ok },
	}
}

func TestRealDiskLoopBackedTakesTheMin(t *testing.T) {
	// Prod: the image's XFS sees 447 GB free of 7000; the SSD under it has 200 GB.
	p := fakeProbe(
		map[string]diskUsage{"/data": {7000 * gb, 447 * gb}, "/ssd": {7000 * gb, 200 * gb}},
		map[string]string{"/data": "/ssd/data.img"})
	total, avail, ok := realDisk(p, "/data")
	if !ok || avail != 200*gb || total != 7000*gb {
		t.Fatalf("got total=%d avail=%d ok=%v, want avail 200 GB", total/gb, avail/gb, ok)
	}
	// The image's own filesystem can be the tighter one.
	p = fakeProbe(
		map[string]diskUsage{"/data": {500 * gb, 50 * gb}, "/ssd": {7000 * gb, 3000 * gb}},
		map[string]string{"/data": "/ssd/data.img"})
	total, avail, _ = realDisk(p, "/data")
	if avail != 50*gb || total != 500*gb {
		t.Fatalf("got total=%d avail=%d, want 500/50", total/gb, avail/gb)
	}
}

func TestRealDiskPlainAndUnmeasurable(t *testing.T) {
	p := fakeProbe(map[string]diskUsage{"/data": {100 * gb, 40 * gb}}, nil)
	if total, avail, ok := realDisk(p, "/data"); !ok || total != 100*gb || avail != 40*gb {
		t.Fatalf("plain fs: %d %d %v", total, avail, ok)
	}
	if _, _, ok := realDisk(p, "/missing"); ok {
		t.Fatal("an unmeasurable path reported ok")
	}
	// A backing filesystem that cannot be read is left out, not treated as full.
	p = fakeProbe(map[string]diskUsage{"/data": {100 * gb, 40 * gb}}, map[string]string{"/data": "/gone/x.img"})
	if _, avail, ok := realDisk(p, "/data"); !ok || avail != 40*gb {
		t.Fatalf("unreadable backing: avail=%d ok=%v", avail/gb, ok)
	}
}

func TestDeriveL1MaxSkipsAnUnmeasurableDisk(t *testing.T) {
	l1DerivedMax.Store(0)
	t.Cleanup(func() { l1DerivedMax.Store(0) })
	bad := func() (int64, int64, bool) { return 0, 0, false }
	if n := deriveL1Max(bad, 300*gb, true); n != 0 {
		t.Fatalf("unmeasurable disk answered %d, want 0 (keep the current limit)", n)
	}
	good := func() (int64, int64, bool) { return 1000 * gb, 200 * gb, true }
	if n := deriveL1Max(good, 20*gb, true); n != 90*gb {
		t.Fatalf("got %d GB, want 90", n/gb)
	}
	if n := deriveL1Max(bad, 20*gb, false); n != 0 || l1DerivedMax.Load() != 90*gb {
		t.Fatalf("a failed read changed the remembered limit: %d", l1DerivedMax.Load()/gb)
	}
}

func TestL1DeriveMax(t *testing.T) {
	// 1000 GB disk: reserve is 6% = 60 GB.
	cases := []struct {
		name                   string
		total, avail, l1, prev int64
		first                  bool
		want                   int64
	}{
		{"headroom grows the cache by half of free above the reserve", 1000 * gb, 200 * gb, 20 * gb, 0, true, 90 * gb},
		{"capped at a fifth of capacity", 1000 * gb, 900 * gb, 100 * gb, 0, false, 200 * gb},
		{"first answer never below what the cache holds", 1000 * gb, 100 * gb, 459 * gb, 0, true, 459 * gb},
		{"first answer over the capacity share keeps the cache whole", 1000 * gb, 0, 459 * gb, 0, true, 459 * gb},
		{"a transiently tight disk keeps the previous limit", 1000 * gb, 10 * gb, 100 * gb, 150 * gb, false, 150 * gb},
		{"only the capacity share lowers it", 1000 * gb, 500 * gb, 300 * gb, 350 * gb, false, 200 * gb},
		{"never 0 (unbounded)", 1000 * gb, 0, 0, 0, false, l1MinBytes},
	}
	for _, c := range cases {
		if got := l1DeriveMax(c.total, c.avail, c.l1, c.prev, c.first); got != c.want {
			t.Errorf("%s: got %d GB, want %d GB", c.name, got/gb, c.want/gb)
		}
	}
}
