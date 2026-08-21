package regionalcache

import (
	"os"
	"testing"
)

// The store holds a floor of free space back from every publication, so a
// store that reads the real filesystem answers differently depending on how
// full the machine running the suite is. A laptop with 7.9 GiB free failed
// fourteen tests that have nothing to do with disk pressure.
//
// Every test that does not care about the filesystem therefore runs against a
// synthetic, comfortably empty one. The tests that ARE about disk pressure —
// eviction under external pressure, the floor itself, repair reservations —
// inject DiskAvailableBytes/DiskTotalBytes/DiskInodes through StoreConfig, and
// those win over these defaults.
//
// The inode counters are here for the same reason and must stay here: the
// inode floor and the startup index clamp read them on paths every test
// crosses, so a default that measured the real filesystem would make the
// suite's answer depend on how many files the developer's disk already holds.
func TestMain(m *testing.M) {
	const synthetic = int64(1) << 40
	const syntheticInodes = int64(1) << 30
	defaultDiskAvailableBytes = func(string) (int64, error) { return synthetic, nil }
	defaultDiskTotalBytes = func(string) (int64, error) { return synthetic, nil }
	defaultDiskInodes = func(string) (int64, int64, error) { return syntheticInodes, syntheticInodes, nil }
	os.Exit(m.Run())
}
