package regionalcache

import (
	"errors"
	"testing"
)

// A store measured only in bytes cannot see the failure that actually ends a
// cache of small objects: a filesystem with terabytes free and no inodes left.
// These assert the counters reach Stats, and that an unreadable or
// inode-less filesystem reports "unknown" rather than "exhausted".
func TestStoreStatsReportsFilesystemInodesAndFloor(t *testing.T) {
	s, err := NewStore(StoreConfig{
		Root: t.TempDir(), CapacityBytes: 1 << 20, MaxObjectBytes: 1 << 10,
		HighWatermark: .8, LowWatermark: .5,
		DiskAvailableBytes: func(string) (int64, error) { return 800 << 30, nil },
		DiskTotalBytes:     func(string) (int64, error) { return 1000 << 30, nil },
		DiskInodes:         func(string) (int64, int64, error) { return 4_000_000, 120_000_000, nil },
	}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	stats := s.Stats()
	if stats.FilesystemFreeInodes != 4_000_000 || stats.FilesystemTotalInodes != 120_000_000 {
		t.Fatalf("inode stats = free %d total %d, want 4000000/120000000",
			stats.FilesystemFreeInodes, stats.FilesystemTotalInodes)
	}
	// 2% of 1000 GiB, which is above the 8 GiB absolute floor.
	if want := int64(20) << 30; stats.MinFreeBytes != want {
		t.Fatalf("MinFreeBytes = %d, want %d", stats.MinFreeBytes, want)
	}
}

func TestStoreStatsReportsUnknownInodesAsZeroNotExhausted(t *testing.T) {
	s, err := NewStore(StoreConfig{
		Root: t.TempDir(), CapacityBytes: 1 << 20, MaxObjectBytes: 1 << 10,
		HighWatermark: .8, LowWatermark: .5,
		DiskAvailableBytes: func(string) (int64, error) { return 800 << 30, nil },
		DiskTotalBytes:     func(string) (int64, error) { return 1000 << 30, nil },
		DiskInodes:         func(string) (int64, int64, error) { return 0, 0, errors.New("statfs failed") },
	}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	stats := s.Stats()
	if stats.FilesystemFreeInodes != 0 || stats.FilesystemTotalInodes != 0 {
		t.Fatalf("unreadable inode counters = free %d total %d, want 0/0",
			stats.FilesystemFreeInodes, stats.FilesystemTotalInodes)
	}
	// A statfs that merely failed is not a disk fault: the node must not
	// depool itself over telemetry it could not collect.
	if !stats.DiskHealthy {
		t.Fatalf("an unreadable inode counter marked the disk unhealthy: %q", stats.LastDiskError)
	}
}

// clampInodeCount exists because a filesystem is free to report a synthesised
// count larger than an int64 can hold, and a wrapped negative would invert
// every comparison the floor and the startup clamp make.
func TestClampInodeCountNeverGoesNegative(t *testing.T) {
	for _, v := range []uint64{0, 1, 1 << 62, ^uint64(0)} {
		if got := clampInodeCount(v); got < 0 {
			t.Fatalf("clampInodeCount(%d) = %d, want a non-negative count", v, got)
		}
	}
}
