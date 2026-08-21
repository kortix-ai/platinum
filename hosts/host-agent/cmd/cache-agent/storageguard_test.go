package main

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Synthetic device numbers with a real major, so the block-device rule sees
// what it sees on a box: nvme0n1 is 259:0, md1 is 9:1.
func mkdev(major, minor uint64) uint64 {
	return (minor & 0xff) | ((major & 0xfff) << 8) | ((minor &^ 0xff) << 12) | ((major &^ 0xfff) << 32)
}

var (
	devCacheArray = mkdev(9, 1)   // /dev/md1, the cache's own array
	devRootDisk   = mkdev(259, 2) // the OS filesystem
	devOtherDisk  = mkdev(259, 5)
)

// A sysfs fixture holding exactly the block devices a test says exist.
func testSysfs(t *testing.T, devs ...uint64) string {
	t.Helper()
	root := t.TempDir()
	blockDir := filepath.Join(root, "dev", "block")
	if err := os.MkdirAll(blockDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, dev := range devs {
		entry := filepath.Join(blockDir, fmt.Sprintf("%d:%d", devMajor(dev), devMinor(dev)))
		if err := os.WriteFile(entry, nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

// A guard wired to a fixture tree: st_dev comes from a table the test controls,
// so every mount topology a real box can end up in after a reboot is one map
// literal here.
func testGuard(t *testing.T, mount, nodeID string, devs map[string]uint64) *storageGuard {
	t.Helper()
	g := newStorageGuard(mount, mount+"/cache/chunks", nodeID)
	if g == nil {
		t.Fatal("newStorageGuard returned nil for a non-empty mount")
	}
	// Pinned to 0, NOT to os.Getuid(): the expectation IS that root owns the
	// marker, and a test that expects whoever happens to run it can never catch
	// a uid mismatch — which is how a marker the agent could not even open
	// reached hardware.
	g.markerUID = 0
	g.osPaths = []string{"/", "/boot", "/var", "/srv"}
	g.sysfsRoot = testSysfs(t, devCacheArray, devRootDisk, devOtherDisk)
	g.resolve = func(path string) (string, error) { return path, nil }
	g.statDev = func(path string) (uint64, error) {
		if dev, ok := devs[path]; ok {
			return dev, nil
		}
		return 0, os.ErrNotExist
	}
	// The marker really does live on the mount in every fixture below, so the
	// device it reports is the mount's. The one case that must NOT hold is
	// overridden in the bind-mount test.
	g.fileDev = func(*os.File) (uint64, error) { return devs[mount], nil }
	return g
}

func writeMarker(t *testing.T, mount, content string, mode os.FileMode) {
	t.Helper()
	path := filepath.Join(mount, storageMarkerName)
	if err := os.WriteFile(path, []byte(content+"\n"), mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
}

// A root-owned 0644 marker on the filesystem it names is the whole happy path.
// It must be 0644: the agent runs as platinum-cache with an empty
// CapabilityBoundingSet, so a 0600 root-owned marker is one open(2) refuses,
// and the guard would then refuse forever on every node in the fleet.
func TestStorageGuardPassesOnTheCachesOwnFilesystem(t *testing.T) {
	if uid := os.Getuid(); uid != 0 {
		t.Skipf("marker ownership is pinned to root; running as uid %d", uid)
	}
	mount := t.TempDir()
	writeMarker(t, mount, "cache_12345678", 0o644)
	g := testGuard(t, mount, "cache_12345678", map[string]uint64{
		mount: devCacheArray, mount + "/cache/chunks": devCacheArray,
		"/": devRootDisk, "/boot": devOtherDisk, "/var": devRootDisk,
	})
	if err := g.verify(); err != nil {
		t.Fatalf("verify on the cache's own filesystem = %v, want nil", err)
	}
}

// The same happy path, expressed so it runs unprivileged too: the ownership
// expectation is whatever this process is, and everything else is unchanged.
// The test above is the one that proves the production expectation is 0.
func TestStorageGuardPassesOnTheCachesOwnFilesystemUnprivileged(t *testing.T) {
	mount := t.TempDir()
	writeMarker(t, mount, "cache_12345678", 0o644)
	g := testGuard(t, mount, "cache_12345678", map[string]uint64{
		mount: devCacheArray, mount + "/cache/chunks": devCacheArray,
		"/": devRootDisk, "/boot": devOtherDisk, "/var": devRootDisk,
	})
	g.markerUID = uint32(os.Getuid())
	if err := g.verify(); err != nil {
		t.Fatalf("verify on the cache's own filesystem = %v, want nil", err)
	}
}

// The mode the guard demands is the mode the installer writes, and it is the
// only mode the unprivileged agent can actually read. A marker written 0600 is
// unreadable to this process — that is the failure that would take out every
// node — so the guard must be asking for 0644 and nothing else.
func TestStorageGuardExpectsAMarkerTheAgentCanRead(t *testing.T) {
	if storageMarkerMode != 0o644 {
		t.Fatalf("marker mode is %o; the agent runs unprivileged and cannot open a root-owned 0600 file", storageMarkerMode)
	}
	mount := t.TempDir()
	devs := map[string]uint64{mount: devCacheArray, mount + "/cache/chunks": devCacheArray, "/": devRootDisk}

	writeMarker(t, mount, "cache_12345678", 0o600)
	g := testGuard(t, mount, "cache_12345678", devs)
	g.markerUID = uint32(os.Getuid())
	err := g.verify()
	if err == nil {
		t.Fatal("a 0600 marker was accepted")
	}
	if !strings.Contains(err.Error(), storageMarkerName) {
		t.Fatalf("refusal does not name the marker: %v", err)
	}

	// …and the same file at 0644 passes, so the refusal above is about the
	// mode and not about anything else in the fixture.
	writeMarker(t, mount, "cache_12345678", 0o644)
	g = testGuard(t, mount, "cache_12345678", devs)
	g.markerUID = uint32(os.Getuid())
	if err := g.verify(); err != nil {
		t.Fatalf("verify with a 0644 marker = %v, want nil", err)
	}
}

// A marker somebody other than root owns is not one the installer wrote.
func TestStorageGuardRefusesAMarkerOwnedByAnotherUid(t *testing.T) {
	mount := t.TempDir()
	writeMarker(t, mount, "cache_12345678", 0o644)
	g := testGuard(t, mount, "cache_12345678", map[string]uint64{
		mount: devCacheArray, mount + "/cache/chunks": devCacheArray, "/": devRootDisk,
	})
	g.markerUID = uint32(os.Getuid()) + 1
	if err := g.verify(); err == nil {
		t.Fatal("a marker owned by another uid was accepted")
	}
}

// Hardware-proven: `mount --bind good-marker /mnt/cache/.platinum-cache-node`
// carries a perfectly valid marker onto any substitute filesystem. Every check
// on the file's contents passes; the only thing that differs is which device
// the file is actually on.
func TestStorageGuardRefusesAMarkerBindMountedInFromElsewhere(t *testing.T) {
	mount := t.TempDir()
	writeMarker(t, mount, "cache_12345678", 0o644)
	g := testGuard(t, mount, "cache_12345678", map[string]uint64{
		mount: devCacheArray, mount + "/cache/chunks": devCacheArray, "/": devRootDisk,
	})
	g.markerUID = uint32(os.Getuid())
	g.fileDev = func(*os.File) (uint64, error) { return devOtherDisk, nil }
	err := g.verify()
	if err == nil || !strings.Contains(err.Error(), "bind-mounted in from elsewhere") {
		t.Fatalf("verify with a bind-mounted marker = %v, want a refusal", err)
	}
}

// tmpfs, overlayfs and every other anonymous device class gets a major-0
// dev_t and no /sys/dev/block entry. One allowlist-shaped rule refuses all of
// them, rather than an enumeration of filesystem types that is wrong the
// moment a new one ships.
func TestStorageGuardRefusesAFilesystemThatIsNotABlockDevice(t *testing.T) {
	mount := t.TempDir()
	writeMarker(t, mount, "cache_12345678", 0o644)

	anonymous := mkdev(0, 44)
	g := testGuard(t, mount, "cache_12345678", map[string]uint64{
		mount: anonymous, mount + "/cache/chunks": anonymous, "/": devRootDisk,
	})
	g.markerUID = uint32(os.Getuid())
	g.fileDev = func(*os.File) (uint64, error) { return anonymous, nil }
	err := g.verify()
	if err == nil || !strings.Contains(err.Error(), "not a block device") {
		t.Fatalf("verify on a major-0 device = %v, want a refusal", err)
	}

	// A device with a plausible major that sysfs has never heard of is refused
	// by the same rule — the entry, not the number, is the evidence.
	unknown := mkdev(253, 7)
	g = testGuard(t, mount, "cache_12345678", map[string]uint64{
		mount: unknown, mount + "/cache/chunks": unknown, "/": devRootDisk,
	})
	g.markerUID = uint32(os.Getuid())
	g.fileDev = func(*os.File) (uint64, error) { return unknown, nil }
	err = g.verify()
	if err == nil || !strings.Contains(err.Error(), "not a block device") {
		t.Fatalf("verify on a device with no sysfs entry = %v, want a refusal", err)
	}
}

// A node that never claimed a whole filesystem has nothing to re-prove. Shared
// storage must behave exactly as it did before any of this existed.
func TestStorageGuardIsNotArmedForSharedStorage(t *testing.T) {
	if g := newStorageGuard("", "/var/platinum/cache/chunks", "cache_12345678"); g != nil {
		t.Fatalf("newStorageGuard(\"\") = %+v, want nil", g)
	}
	var nilGuard *storageGuard
	if nilGuard.armed() {
		t.Fatal("a nil guard reported itself armed")
	}
	if err := nilGuard.verify(); err != nil {
		t.Fatalf("nil guard verify = %v, want nil", err)
	}
}

// The refusal every earlier design was supposed to produce at install time and
// could not: the OS took its filesystem back at the next boot. An /etc/fstab
// entry, any of its four spellings, a duplicate UUID= or LABEL= line, and a
// systemd .mount unit are all the same event once the boot has happened — the
// path resolves to the filesystem, and no parsing was needed to find out.
func TestStorageGuardRefusesAFilesystemTheOSTookBack(t *testing.T) {
	mount := t.TempDir()
	writeMarker(t, mount, "cache_12345678", 0o644)
	for _, osPath := range []string{"/srv", "/var", "/boot"} {
		g := testGuard(t, mount, "cache_12345678", map[string]uint64{
			mount: devCacheArray, mount + "/cache/chunks": devCacheArray,
			"/": devRootDisk, osPath: devCacheArray,
		})
		g.markerUID = uint32(os.Getuid())
		err := g.verify()
		if err == nil {
			t.Fatalf("verify with %s on the cache's own device = nil, want a refusal", osPath)
		}
		if !strings.Contains(err.Error(), osPath) {
			t.Fatalf("refusal does not name %s: %v", osPath, err)
		}
	}
}

// Mount shadowing, which an admin reproduced by accident: `mount --bind /mnt
// /mnt` hides whatever was mounted under it, so the claimed path now resolves
// to the root filesystem while a mount table still describes the array. One
// channel cannot disagree with itself — the mount, the data root and / all
// answer with the same device, and that is the refusal.
func TestStorageGuardRefusesAShadowedMount(t *testing.T) {
	mount := t.TempDir()
	writeMarker(t, mount, "cache_12345678", 0o644)
	g := testGuard(t, mount, "cache_12345678", map[string]uint64{
		mount: devRootDisk, mount + "/cache/chunks": devRootDisk, "/": devRootDisk,
	})
	g.markerUID = uint32(os.Getuid())
	err := g.verify()
	if err == nil || !strings.Contains(err.Error(), "resolves to the same filesystem") {
		t.Fatalf("verify on a shadowed mount = %v, want a refusal naming the OS path", err)
	}

	// The half an OS-path list would miss on a box with no OS path on the root
	// filesystem: the data root is not even on the filesystem being claimed.
	g = testGuard(t, mount, "cache_12345678", map[string]uint64{
		mount: devCacheArray, mount + "/cache/chunks": devRootDisk, "/": devRootDisk,
	})
	g.markerUID = uint32(os.Getuid())
	g.osPaths = nil
	err = g.verify()
	if err == nil || !strings.Contains(err.Error(), "data root") {
		t.Fatalf("verify with the data root elsewhere = %v, want a refusal", err)
	}

	// …and a mount whose own path resolves somewhere else.
	g = testGuard(t, mount, "cache_12345678", map[string]uint64{
		mount: devCacheArray, mount + "/resolved": devOtherDisk, mount + "/cache/chunks": devCacheArray,
	})
	g.markerUID = uint32(os.Getuid())
	g.osPaths = nil
	g.resolve = func(string) (string, error) { return mount + "/resolved", nil }
	if err := g.verify(); err == nil {
		t.Fatal("verify on a mount that resolves elsewhere = nil, want a refusal")
	}
}

// The array did not assemble, so the mount point is a bare directory and the
// marker went with the disk. Nothing about the byte counts says so; only the
// marker's absence does, because the marker lives ON the filesystem.
func TestStorageGuardRefusesWhenTheMarkerIsGone(t *testing.T) {
	mount := t.TempDir()
	devs := map[string]uint64{
		mount: devCacheArray, mount + "/cache/chunks": devCacheArray, "/": devRootDisk,
	}
	g := testGuard(t, mount, "cache_12345678", devs)
	g.markerUID = uint32(os.Getuid())
	err := g.verify()
	if err == nil || !strings.Contains(err.Error(), storageMarkerName) {
		t.Fatalf("verify with no marker = %v, want a refusal naming the marker", err)
	}

	// A marker for somebody else's node is not this node's filesystem.
	writeMarker(t, mount, "cache_87654321", 0o644)
	g = testGuard(t, mount, "cache_12345678", devs)
	g.markerUID = uint32(os.Getuid())
	if err := g.verify(); err == nil || !strings.Contains(err.Error(), "cache_87654321") {
		t.Fatalf("verify with another node's marker = %v, want a refusal naming it", err)
	}

	// An install that died between mkfs and registration.
	writeMarker(t, mount, storageMarkerUnenrolled, 0o644)
	g = testGuard(t, mount, "cache_12345678", devs)
	g.markerUID = uint32(os.Getuid())
	if err := g.verify(); err == nil || !strings.Contains(err.Error(), storageMarkerUnenrolled) {
		t.Fatalf("verify with an unenrolled marker = %v, want a refusal", err)
	}
}

// A symlink must not be able to answer for a filesystem the marker does not
// live on, and a directory at the marker path is not a marker.
func TestStorageGuardRefusesAMarkerThatIsNotAPlainFileOnTheFilesystem(t *testing.T) {
	decoy := t.TempDir()
	writeMarker(t, decoy, "cache_12345678", 0o644)
	linked := t.TempDir()
	if err := os.Symlink(filepath.Join(decoy, storageMarkerName),
		filepath.Join(linked, storageMarkerName)); err != nil {
		t.Fatal(err)
	}
	g := testGuard(t, linked, "cache_12345678", map[string]uint64{
		linked: devCacheArray, linked + "/cache/chunks": devCacheArray, "/": devRootDisk,
	})
	g.markerUID = uint32(os.Getuid())
	if err := g.verify(); err == nil {
		t.Fatal("a symlinked marker was accepted")
	}

	dirAt := t.TempDir()
	if err := os.Mkdir(filepath.Join(dirAt, storageMarkerName), 0o700); err != nil {
		t.Fatal(err)
	}
	g = testGuard(t, dirAt, "cache_12345678", map[string]uint64{
		dirAt: devCacheArray, dirAt + "/cache/chunks": devCacheArray, "/": devRootDisk,
	})
	g.markerUID = uint32(os.Getuid())
	if err := g.verify(); err == nil {
		t.Fatal("a directory at the marker path was accepted")
	}
}

// A node that has lost its filesystem must still heartbeat. Going silent turns
// an operator-fixable state into an unexplained outage, so the reason travels
// with the beat and serve_data is forced false regardless of what the control
// plane answered.
func TestControlPlaneHeartbeatRefusesToServeWhenTheStorageClaimFails(t *testing.T) {
	control, store, cacheServer, _, sent := capacityControl(t, 0, 1<<42)
	mount := t.TempDir()
	control.storage = testGuard(t, mount, "cache_12345678", map[string]uint64{
		mount: devCacheArray, mount + "/cache/chunks": devCacheArray,
		"/": devRootDisk, "/srv": devCacheArray,
	})
	control.storage.markerUID = uint32(os.Getuid())
	allow, err := control.heartbeat(context.Background(), cacheServer, store)
	if err != nil {
		t.Fatal(err)
	}
	if allow {
		t.Fatal("heartbeat allowed serving from a filesystem the OS took back")
	}
	reason, _ := sent["storage_guard_error"].(string)
	if !strings.Contains(reason, "/srv") {
		t.Fatalf("heartbeat storage_guard_error = %q, want the conflicting path named", reason)
	}
	// The rest of the beat is unchanged: the control plane still gets the
	// node's numbers, which is how the operator sees it is alive and refusing.
	if _, ok := sent["used_bytes"]; !ok {
		t.Fatalf("a refusing node stopped reporting its state: %+v", sent)
	}
}

// …and once the array is back, nothing lingers: the error is absent, the mount
// is still named, and serve_data follows the control plane again.
func TestControlPlaneHeartbeatAlwaysNamesTheGuardedMount(t *testing.T) {
	control, store, cacheServer, _, sent := capacityControl(t, 0, 1<<42)
	mount := t.TempDir()
	writeMarker(t, mount, "cache_12345678", 0o644)
	control.storage = testGuard(t, mount, "cache_12345678", map[string]uint64{
		mount: devCacheArray, mount + "/cache/chunks": devCacheArray, "/": devRootDisk,
	})
	control.storage.markerUID = uint32(os.Getuid())
	allow, err := control.heartbeat(context.Background(), cacheServer, store)
	if err != nil || !allow {
		t.Fatalf("allow=%t err=%v", allow, err)
	}
	if _, ok := sent["storage_guard_error"]; ok {
		t.Fatalf("a healthy node reported a guard error: %+v", sent)
	}
	// Unconditional: without it the control plane cannot tell a passing guard
	// from a node whose guard was quietly disarmed by editing one env line.
	if got, _ := sent["storage_guard_mount"].(string); got != mount {
		t.Fatalf("heartbeat storage_guard_mount = %q, want %q", got, mount)
	}
}

// A shared-directory node heartbeats exactly as it did before the guard
// existed: neither field appears, and the control plane asks nothing of it.
func TestControlPlaneHeartbeatIsUnchangedForSharedStorage(t *testing.T) {
	control, store, cacheServer, _, sent := capacityControl(t, 0, 1<<42)
	if control.storage != nil {
		t.Fatalf("a node with no PT_CACHE_STORAGE_GUARD_MOUNT armed the guard: %+v", control.storage)
	}
	allow, err := control.heartbeat(context.Background(), cacheServer, store)
	if err != nil || !allow {
		t.Fatalf("allow=%t err=%v", allow, err)
	}
	for _, field := range []string{"storage_guard_error", "storage_guard_mount"} {
		if _, ok := sent[field]; ok {
			t.Fatalf("shared storage reported %s: %+v", field, sent)
		}
	}
}
