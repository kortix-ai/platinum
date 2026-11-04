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

func TestL1DefaultMax(t *testing.T) {
	cases := []struct {
		name         string
		total, avail int64
		want         int64
	}{
		{"healthy disk: a fifth of capacity", 1000 * gb, 900 * gb, 200 * gb},
		{"sparse image on a full SSD: half of real free", 7000 * gb, 100 * gb, 50 * gb},
		{"nearly full: floor, never 0 (unbounded)", 1000 * gb, 0, l1MinBytes},
	}
	for _, c := range cases {
		if got := l1DefaultMax(c.total, c.avail); got != c.want {
			t.Errorf("%s: got %d GB, want %d GB", c.name, got/gb, c.want/gb)
		}
	}
}
