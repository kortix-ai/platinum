package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"golang.org/x/sys/unix"
)

func withMountinfo(t *testing.T, mounts []mountEntry) {
	t.Helper()
	prev := volHoldMountinfo
	volHoldMountinfo = func() ([]mountEntry, error) { return mounts, nil }
	volHoldMaybe.Store(true)
	t.Cleanup(func() { volHoldMountinfo = prev; volHoldMaybe.Store(true) })
}

// The file API refuses a path whose mount shows a hold, and only that.
func TestVolBusyPathFollowsTheShownMount(t *testing.T) {
	hold := mountEntry{mountPoint: "/data", fsType: "tmpfs", source: volHoldSource}
	vol := mountEntry{mountPoint: "/data", fsType: "ext4", source: "/dev/vdb"}
	root := mountEntry{mountPoint: "/", fsType: "ext4", source: "/dev/vda"}
	nested := mountEntry{mountPoint: "/data/sub", fsType: "tmpfs", source: "tmpfs"}
	cases := []struct {
		name   string
		mounts []mountEntry
		path   string
		busy   bool
	}{
		{"held", []mountEntry{root, hold}, "/data/x", true},
		{"the mount point itself", []mountEntry{root, hold}, "/data", true},
		{"volume on top of its hold", []mountEntry{root, hold, vol}, "/data/x", false},
		{"another path", []mountEntry{root, hold}, "/database/x", false},
		{"a mount inside the held path", []mountEntry{root, hold, nested}, "/data/sub/x", false},
		{"no hold", []mountEntry{root, vol}, "/data/x", false},
	}
	for _, c := range cases {
		withMountinfo(t, c.mounts)
		got := volBusyPath(c.path)
		if (got != "") != c.busy || (c.busy && !strings.HasPrefix(got, volErrVolumeBusy+":")) {
			t.Errorf("%s: volBusyPath(%s) = %q, want busy=%v", c.name, c.path, got, c.busy)
		}
	}
	if _, taken := volMountPathTaken([]mountEntry{root, hold}, "/data"); taken {
		t.Fatal("a hold must not refuse the volume's mount on top of it")
	}
	if _, taken := volMountPathTaken([]mountEntry{root, nested}, "/data/sub"); !taken {
		t.Fatal("a customer mount at the path must still refuse")
	}
	e, ok := parseMountinfoLine(`40 25 0:50 / /data ro,nosuid,nodev,noexec shared:9 - tmpfs pt-vol-hold ro,size=4k`)
	if !ok || !isHold(e) {
		t.Fatalf("a hold's mountinfo line: %+v", e)
	}
}

// Between the start of the unmount and the hold's mount the file API is
// already refusing.
func TestVolBusyPathDuringTheUnmount(t *testing.T) {
	withMountinfo(t, []mountEntry{{mountPoint: "/", fsType: "ext4"}})
	volBeginHold("/data")
	if volBusyPath("/data/x") == "" {
		t.Fatal("a path under an unmount in progress was not refused")
	}
	volEndHold("/data")
	if got := volBusyPath("/data/x"); got != "" {
		t.Fatalf("refused after the mark ended: %q", got)
	}
	if volHoldMaybe.Load() {
		t.Fatal("no hold anywhere, yet the file API keeps reading mountinfo")
	}
}

// A pull unmounts the volume; a write to the mount point must never land on
// the root disk underneath, where the remount would hide it (the write was
// acknowledged and reached no commit). Real mounts: a tmpfs stands in for the
// volume.
func TestVolPullHoldKeepsWritesOffTheRootDisk(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root (mounts)")
	}
	mp := filepath.Join(t.TempDir(), "data")
	if err := os.Mkdir(mp, 0o755); err != nil {
		t.Fatal(err)
	}
	mountVol := func() {
		if err := unix.Mount("vol", mp, "tmpfs", 0, "size=1m"); err != nil {
			t.Fatalf("mount the stand-in volume: %v", err)
		}
	}
	t.Cleanup(func() {
		for unix.Unmount(mp, unix.MNT_DETACH) == nil {
		}
	})
	mountVol()

	// The pull: mark, unmount, hold (doVolUnmount with hold).
	volBeginHold(mp)
	if err := unix.Unmount(mp, 0); err != nil {
		t.Fatal(err)
	}
	if err := volPlaceHold(mp); err != nil {
		t.Fatal(err)
	}
	volEndHold(mp)

	err := os.WriteFile(filepath.Join(mp, "w"), []byte("during the pull"), 0o644)
	if !errors.Is(err, syscall.EROFS) {
		t.Fatalf("a guest write during the pull: %v, want EROFS", err)
	}
	if r := doMkdir(filepath.Join(mp, "d"), 0o755); r.OK || !strings.HasPrefix(r.Error, volErrVolumeBusy) {
		t.Fatalf("file API during the pull: %+v, want volume_busy", r)
	}
	mounts, _ := readMountinfo("/proc/self/mountinfo")
	if _, taken := volMountPathTaken(mounts, mp); taken {
		t.Fatal("the hold refuses the volume's own remount")
	}

	// The remount goes on top of the hold.
	mountVol()
	if err := os.WriteFile(filepath.Join(mp, "after"), []byte("x"), 0o644); err != nil {
		t.Fatalf("write after the remount: %v", err)
	}
	if r := doStatFile(filepath.Join(mp, "after")); !r.OK {
		t.Fatalf("file API after the remount: %+v", r)
	}
	// The next pull's unmount uncovers the hold: never a bare directory.
	if err := unix.Unmount(mp, 0); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(mp, "w2"), []byte("x"), 0o644); !errors.Is(err, syscall.EROFS) {
		t.Fatalf("second pull: %v, want EROFS", err)
	}
	// A detach removes the hold, and nothing ever reached the directory.
	volDropHolds(mp)
	mounts, _ = readMountinfo("/proc/self/mountinfo")
	if volHeldAt(mounts, mp) {
		t.Fatal("hold left after the detach")
	}
	if ents, _ := os.ReadDir(mp); len(ents) != 0 {
		t.Fatalf("writes reached the root disk under the mount point: %v", ents)
	}
}
