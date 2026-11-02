//go:build linux

package main

import (
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// --- removeAllNoCross without mounts: os.RemoveAll's contract ----------------

func TestRemoveAllNoCrossRemovesATreeAndNeverFollowsASymlink(t *testing.T) {
	base := t.TempDir()
	outside := filepath.Join(base, "outside")
	mustMkFile(t, filepath.Join(outside, "precious"), "keep me")

	tree := filepath.Join(base, "tree")
	mustMkFile(t, filepath.Join(tree, "a", "b", "c", "deep"), "x")
	mustMkFile(t, filepath.Join(tree, "top"), "x")
	if err := os.Mkdir(filepath.Join(tree, "empty"), 0o755); err != nil {
		t.Fatal(err)
	}
	// A symlink to a directory, and one that dangles: both are entries to
	// unlink, never paths to walk.
	if err := os.Symlink(outside, filepath.Join(tree, "a", "link-to-outside")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/nonexistent/x", filepath.Join(tree, "dangling")); err != nil {
		t.Fatal(err)
	}
	// Many entries in one directory (more than one getdents buffer).
	for i := 0; i < 3000; i++ {
		mustMkFile(t, filepath.Join(tree, "many", "f"+strings.Repeat("x", i%7)+strconv.Itoa(i)), "")
	}

	if err := removeAllNoCross(tree); err != nil {
		t.Fatalf("removeAllNoCross: %v", err)
	}
	if _, err := os.Lstat(tree); !os.IsNotExist(err) {
		t.Fatalf("tree still present: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(outside, "precious")); err != nil || string(b) != "keep me" {
		t.Fatalf("a symlink target was touched: %q, %v", b, err)
	}

	// A symlink AS the path is unlinked; its target stays.
	link := filepath.Join(base, "root-link")
	if err := os.Symlink(outside, link); err != nil {
		t.Fatal(err)
	}
	if err := removeAllNoCross(link); err != nil {
		t.Fatalf("removeAllNoCross(symlink): %v", err)
	}
	if _, err := os.Lstat(link); !os.IsNotExist(err) {
		t.Fatalf("symlink still present: %v", err)
	}
	if _, err := os.Stat(filepath.Join(outside, "precious")); err != nil {
		t.Fatalf("symlink target removed: %v", err)
	}

	// A plain file as the path.
	f := filepath.Join(base, "file")
	mustMkFile(t, f, "x")
	if err := removeAllNoCross(f); err != nil {
		t.Fatalf("removeAllNoCross(file): %v", err)
	}
}

func TestRemoveAllNoCrossMissingPathAndRefusals(t *testing.T) {
	base := t.TempDir()
	for _, p := range []string{"", filepath.Join(base, "missing"), filepath.Join(base, "no", "parent")} {
		if err := removeAllNoCross(p); err != nil {
			t.Errorf("removeAllNoCross(%q) = %v, want nil (as os.RemoveAll)", p, err)
		}
	}
	for _, p := range []string{"/", "relative/dir", "."} {
		if err := removeAllNoCross(p); err == nil {
			t.Errorf("removeAllNoCross(%q) = nil, want a refusal", p)
		}
	}
}

func TestMountTargetsUnderIsDeepestFirstAndPrefixSafe(t *testing.T) {
	mi := filepath.Join(t.TempDir(), "mountinfo")
	line := func(mp string) string {
		return "36 35 98:0 / " + strings.ReplaceAll(mp, " ", `\040`) + " rw - tmpfs x rw\n"
	}
	body := line("/") + line("/d/b") + line("/d/b/rfs/proc") + line("/d/b/rfs/dev") +
		line("/d/b/rfs/dev") + line("/d/bb/x") + line("/d/b/a b")
	if err := os.WriteFile(mi, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	got, err := mountTargetsUnder(mi, "/d/b/")
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"/d/b/rfs/proc", "/d/b/rfs/dev", "/d/b/rfs/dev", "/d/b/a b", "/d/b"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("mountTargetsUnder = %q, want %q", got, want)
	}
	if _, err := mountTargetsUnder(filepath.Join(t.TempDir(), "missing"), "/d"); err == nil {
		t.Fatal("an unreadable mount table must be an error, never 'no mounts'")
	}
}

// --- the prod 2026-10-21 node-4 failure, reproduced with real mounts ---------

// leakedDevBind rebuilds, inside a private arena, what node-4 had on disk when
// the reaper ran: a "host /dev" (a shared tmpfs carrying device entries and a
// mqueue submount, as the host's devtmpfs does) bind-mounted at
// <dataRoot>/build-tmp/tmp.LEAKED/rfs/dev and made rslave, exactly as
// template-from-docker.sh's mount_chroot_kfs does, in a scratch dir already past
// buildScratchGrace. It returns the "host /dev" and the leaked scratch dir.
func leakedDevBind(t *testing.T) (hostDev, leaked string) {
	t.Helper()
	if os.Geteuid() != 0 {
		t.Skip("needs root to mount")
	}
	arena := t.TempDir()
	// A private bind of the arena onto itself: nothing mounted below it can
	// propagate to the rest of the machine, and one lazy unmount clears it all.
	if err := unix.Mount(arena, arena, "", unix.MS_BIND, ""); err != nil {
		t.Skipf("cannot mount here: %v", err)
	}
	t.Cleanup(func() { _ = unix.Unmount(arena, unix.MNT_DETACH) })
	if err := unix.Mount("", arena, "", unix.MS_PRIVATE, ""); err != nil {
		t.Fatal(err)
	}

	hostDev = filepath.Join(arena, "hostdev")
	mustMount(t, "tmpfs", hostDev, "tmpfs", 0, "size=1m,mode=0755")
	if err := unix.Mount("", hostDev, "", unix.MS_SHARED, ""); err != nil {
		t.Fatal(err) // the host's /dev is `shared:2`
	}
	if err := unix.Mknod(filepath.Join(hostDev, "null"), unix.S_IFCHR|0o666, int(unix.Mkdev(1, 3))); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{"kvm", "zero", "urandom", filepath.Join("net", "tun"), filepath.Join("disk", "by-uuid", "abcd")} {
		mustMkFile(t, filepath.Join(hostDev, f), "")
	}
	if err := os.Symlink("/proc/self/fd", filepath.Join(hostDev, "fd")); err != nil {
		t.Fatal(err)
	}
	// /dev/mqueue is its own mount on the host; through the non-recursive bind
	// it is a bare directory whose rmdir fails EBUSY (the prod error).
	mustMount(t, "tmpfs", filepath.Join(hostDev, "mqueue"), "tmpfs", 0, "size=64k")

	prevRoot := dataRoot
	dataRoot = filepath.Join(arena, "data")
	t.Cleanup(func() { dataRoot = prevRoot })
	leaked = filepath.Join(buildScratchDir(), "tmp.LEAKED")
	rfs := filepath.Join(leaked, "rfs")
	mustMkFile(t, filepath.Join(rfs, "etc", "os-release"), "x")
	mustMkFile(t, filepath.Join(leaked, "rootfs.tar"), "x")
	if err := os.MkdirAll(filepath.Join(rfs, "dev"), 0o755); err != nil {
		t.Fatal(err)
	}
	// mount --bind /dev "$rfs/dev" && mount --make-rslave "$rfs/dev"
	mustMount(t, hostDev, filepath.Join(rfs, "dev"), "", unix.MS_BIND, "")
	if err := unix.Mount("", filepath.Join(rfs, "dev"), "", unix.MS_SLAVE|unix.MS_REC, ""); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * buildScratchGrace)
	if err := os.Chtimes(leaked, old, old); err != nil {
		t.Fatal(err)
	}
	return hostDev, leaked
}

func mustMount(t *testing.T, src, target, fstype string, flags uintptr, data string) {
	t.Helper()
	if err := os.MkdirAll(target, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := unix.Mount(src, target, fstype, flags, data); err != nil {
		t.Fatalf("mount %s on %s: %v", src, target, err)
	}
}

// devEntries lists everything under the "host /dev", recursively.
func devEntries(t *testing.T, hostDev string) []string {
	t.Helper()
	var out []string
	err := filepath.Walk(hostDev, func(p string, _ os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if p != hostDev {
			out = append(out, strings.TrimPrefix(p, hostDev+"/"))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(out)
	return out
}

// What the reaper did before this fix, on what node-4 had: os.RemoveAll walks
// through the rslave bind and empties the host's /dev, then fails EBUSY on
// mqueue and leaves the dir for the next hourly run to do it again. rslave is
// no protection: an unlink through a bind is an unlink on the bound filesystem.
func TestOSRemoveAllDeletesThroughALeakedDevBind(t *testing.T) {
	hostDev, leaked := leakedDevBind(t)
	err := os.RemoveAll(leaked)
	if !errors.Is(err, unix.EBUSY) || !strings.HasSuffix(errPath(err), "rfs/dev/mqueue") {
		t.Fatalf("os.RemoveAll = %v, want the prod error: unlinkat .../rfs/dev/mqueue: device or resource busy", err)
	}
	if got := devEntries(t, hostDev); strings.Join(got, ",") != "mqueue" {
		t.Fatalf("host /dev after os.RemoveAll = %q, want only the mqueue mount point left (everything else deleted through the bind)", got)
	}
}

// The fix, end to end: the hourly reaper meets the same leaked scratch dir,
// detaches the dead build's mounts, removes the dir, and the host's /dev keeps
// every entry. Red before the fix (the reaper used os.RemoveAll).
func TestReapBuildScratchNeverDeletesThroughALeakedDevBind(t *testing.T) {
	hostDev, leaked := leakedDevBind(t)
	before := devEntries(t, hostDev)
	reapBuildScratch()
	if got := devEntries(t, hostDev); strings.Join(got, ",") != strings.Join(before, ",") {
		t.Fatalf("host /dev changed by the reaper:\n before %q\n after  %q", before, got)
	}
	if _, err := os.Lstat(leaked); !os.IsNotExist(err) {
		t.Fatalf("leaked scratch dir not reaped (it would leak forever): %v", err)
	}
	if left, err := mountTargetsUnder(selfMountInfo, leaked); err != nil || len(left) > 0 {
		t.Fatalf("mounts left under the reaped dir: %q, %v", left, err)
	}
}

// The guard on its own, with no detach in front of it: removeAllNoCross refuses
// the mount point, deletes everything else it can reach, and touches nothing on
// the far side, including a bind of the SAME filesystem (same st_dev; only
// openat2's RESOLVE_NO_XDEV sees it).
func TestRemoveAllNoCrossRefusesEveryMountPoint(t *testing.T) {
	hostDev, leaked := leakedDevBind(t)
	before := devEntries(t, hostDev)

	keep := filepath.Join(filepath.Dir(dataRoot), "keep")
	mustMkFile(t, filepath.Join(keep, "precious"), "x")
	sameFS := filepath.Join(leaked, "rfs", "samefs")
	mustMount(t, keep, sameFS, "", unix.MS_BIND, "")

	err := removeAllNoCross(leaked)
	if !errors.Is(err, errCrossesMount) {
		t.Fatalf("removeAllNoCross = %v, want errCrossesMount", err)
	}
	if got := devEntries(t, hostDev); strings.Join(got, ",") != strings.Join(before, ",") {
		t.Fatalf("host /dev changed:\n before %q\n after  %q", before, got)
	}
	if _, err := os.Stat(filepath.Join(keep, "precious")); err != nil {
		t.Fatalf("a same-filesystem bind was deleted through: %v", err)
	}
	// Everything that is not behind a mount is gone.
	for _, p := range []string{"rootfs.tar", filepath.Join("rfs", "etc")} {
		if _, err := os.Lstat(filepath.Join(leaked, p)); !os.IsNotExist(err) {
			t.Errorf("%s not removed: %v", p, err)
		}
	}
	// And the reaper clears it on its next pass (the partial delete above
	// refreshed the dir's mtime; age it past the grace window again).
	old := time.Now().Add(-2 * buildScratchGrace)
	if err := os.Chtimes(leaked, old, old); err != nil {
		t.Fatal(err)
	}
	reapBuildScratch()
	if _, err := os.Lstat(leaked); !os.IsNotExist(err) {
		t.Fatalf("reaper left the dir: %v", err)
	}
	if _, err := os.Stat(filepath.Join(keep, "precious")); err != nil {
		t.Fatalf("the reaper deleted through the same-filesystem bind: %v", err)
	}
}

func errPath(err error) string {
	var pe *os.PathError
	if errors.As(err, &pe) {
		return pe.Path
	}
	return ""
}
