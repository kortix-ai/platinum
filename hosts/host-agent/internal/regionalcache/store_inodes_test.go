package regionalcache

import (
	"bytes"
	"context"
	"errors"
	"sync/atomic"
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

// The inode floor. Bytes evict, inodes refuse — the store cannot know how many
// of a filesystem's inodes are its own, so an eviction pass is not a remedy it
// can reason about.
func TestStoreRefusesPublicationThatWouldExhaustFilesystemInodes(t *testing.T) {
	var freeInodes atomic.Int64
	freeInodes.Store(10_000_000)
	s, err := NewStore(StoreConfig{
		Root: t.TempDir(), CapacityBytes: 4096, MaxObjectBytes: 256,
		HighWatermark: .8, LowWatermark: .5,
		DiskAvailableBytes: func(string) (int64, error) { return 1 << 40, nil },
		DiskTotalBytes:     func(string) (int64, error) { return 1 << 40, nil },
		DiskInodes:         func(string) (int64, int64, error) { return freeInodes.Load(), 120_000_000, nil },
	}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	body := bytes.Repeat([]byte("a"), 64)
	if _, _, err := s.Put(context.Background(), storeTestSHA(body), bytes.NewReader(body)); err != nil {
		t.Fatalf("Put with inodes to spare = %v", err)
	}

	// 1% of 120M is 1.2M, which is the floor here.
	freeInodes.Store(1_199_999)
	next := bytes.Repeat([]byte("b"), 64)
	_, _, err = s.Put(context.Background(), storeTestSHA(next), bytes.NewReader(next))
	if !errors.Is(err, ErrFilesystemFloor) {
		t.Fatalf("Put below the inode floor = %v, want ErrFilesystemFloor", err)
	}
	// The sentinel must stay inside the ErrCapacity chain: the server maps that
	// chain to 507 and anything outside it becomes a 500, which the host client
	// reads as a transport fault and retries.
	if !errors.Is(err, ErrCapacity) {
		t.Fatalf("ErrFilesystemFloor left the ErrCapacity chain: %v", err)
	}

	// Reads keep serving. An inode-starved node is degraded, not dark.
	f, _, openErr := s.Open(storeTestSHA(body))
	if openErr != nil {
		t.Fatalf("Open after an inode refusal = %v", openErr)
	}
	_ = f.Close()
	if stats := s.Stats(); !stats.DiskHealthy {
		t.Fatalf("an inode refusal marked the disk unhealthy: %q", stats.LastDiskError)
	}
}

// The byte floor's own refusal has to carry the same sentinel, or the metric
// counting floor refusals silently reads zero forever while the node refuses
// every write.
func TestStoreByteFloorRefusalCarriesTheFloorSentinel(t *testing.T) {
	s, err := NewStore(StoreConfig{
		Root: t.TempDir(), CapacityBytes: 4096, MaxObjectBytes: 256,
		HighWatermark: .8, LowWatermark: .5,
		DiskAvailableBytes: func(string) (int64, error) { return 0, nil },
		DiskTotalBytes:     func(string) (int64, error) { return 1_000_000, nil },
		DiskInodes:         func(string) (int64, int64, error) { return 10_000_000, 120_000_000, nil },
	}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	body := bytes.Repeat([]byte("a"), 64)
	_, _, err = s.Put(context.Background(), storeTestSHA(body), bytes.NewReader(body))
	if !errors.Is(err, ErrFilesystemFloor) {
		t.Fatalf("Put below the byte floor = %v, want ErrFilesystemFloor", err)
	}
	if !errors.Is(err, ErrCapacity) {
		t.Fatalf("ErrFilesystemFloor left the ErrCapacity chain: %v", err)
	}
}

// A filesystem that does not account inodes reports 0/0. Reading that as
// "exhausted" would refuse every write on every btrfs-backed node in the fleet.
func TestStoreAcceptsPublicationOnFilesystemWithoutInodeAccounting(t *testing.T) {
	for name, inodes := range map[string]func(string) (int64, int64, error){
		"not accounted": func(string) (int64, int64, error) { return 0, 0, nil },
		"unreadable":    func(string) (int64, int64, error) { return 0, 0, errors.New("statfs failed") },
	} {
		t.Run(name, func(t *testing.T) {
			s, err := NewStore(StoreConfig{
				Root: t.TempDir(), CapacityBytes: 4096, MaxObjectBytes: 256,
				HighWatermark: .8, LowWatermark: .5,
				DiskAvailableBytes: func(string) (int64, error) { return 1 << 40, nil },
				DiskTotalBytes:     func(string) (int64, error) { return 1 << 40, nil },
				DiskInodes:         inodes,
			}, rawVerifier)
			if err != nil {
				t.Fatal(err)
			}
			body := append([]byte(name), bytes.Repeat([]byte("."), 64)...)
			if _, _, err := s.Put(context.Background(), storeTestSHA(body), bytes.NewReader(body)); err != nil {
				t.Fatalf("Put on a filesystem with no inode answer = %v, want success", err)
			}
		})
	}
}

// A deliberately inode-poor filesystem must be degraded, not unusable from its
// first write: 100k absolute floor against a 4096-inode table would refuse
// everything.
func TestMinFreeInodesNeverExceedsHalfTheTable(t *testing.T) {
	for _, tc := range []struct{ total, want int64 }{
		{total: 4_096, want: 40},              // fraction, because 100k is past half
		{total: 1_000_000, want: 100_000},     // absolute floor
		{total: 120_000_000, want: 1_200_000}, // 1%
	} {
		if got := minFreeInodesFor(tc.total); got != tc.want {
			t.Fatalf("minFreeInodesFor(%d) = %d, want %d", tc.total, got, tc.want)
		}
	}
}
