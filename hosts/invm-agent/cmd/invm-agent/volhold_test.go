package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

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

// A request that read the mount table before a pull, and goes on after the
// hold is there, must not hide the hold from the requests after it.
func TestVolBusyPathAfterAnOldLookAtTheMounts(t *testing.T) {
	root := mountEntry{mountPoint: "/", fsType: "ext4", source: "/dev/vda"}
	hold := mountEntry{mountPoint: "/data", fsType: "tmpfs", source: volHoldSource}
	withMountinfo(t, nil)
	table := []mountEntry{root}
	first := true
	volHoldMountinfo = func() ([]mountEntry, error) {
		read := table
		if first { // the pull runs between this read and its use
			first = false
			volBeginHold("/data")
			table = []mountEntry{root, hold}
			volEndHold("/data")
		}
		return read, nil
	}
	volBusyPath("/other/x")
	if volBusyPath("/data/x") == "" {
		t.Fatal("a request under the hold was let through to it")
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
	withAwaitBound(t, 100*time.Millisecond)
	if r := doMkdir(filepath.Join(mp, "d"), 0o755); r.OK || !strings.HasPrefix(r.Error, volErrVolumeBusy) {
		t.Fatalf("file API past the wait bound: %+v, want volume_busy", r)
	}
	// A request inside the bound waits, and is served once the volume is back.
	volAwaitBound = 5 * time.Second
	waited := make(chan resp, 1)
	go func() { waited <- doMkdir(filepath.Join(mp, "d"), 0o755) }()
	time.Sleep(50 * time.Millisecond)
	mounts, _ := readMountinfo("/proc/self/mountinfo")
	if _, taken := volMountPathTaken(mounts, mp); taken {
		t.Fatal("the hold refuses the volume's own remount")
	}

	// The remount goes on top of the hold.
	mountVol()
	volMountDone(mp, true)
	select {
	case r := <-waited:
		if !r.OK {
			t.Fatalf("a request that waited for the remount: %+v", r)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("a waiting request was not woken by the remount")
	}
	if _, err := os.Stat(filepath.Join(mp, "d")); err != nil {
		t.Fatalf("the waited mkdir is not on the volume: %v", err)
	}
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

func withAwaitBound(t *testing.T, d time.Duration) {
	t.Helper()
	prev, prevTick := volAwaitBound, volAwaitRecheck
	volAwaitBound = d
	t.Cleanup(func() { volAwaitBound, volAwaitRecheck = prev, prevTick })
}

// swapMountinfo is withMountinfo whose table the test changes while a
// request waits.
func swapMountinfo(t *testing.T, mounts []mountEntry) func([]mountEntry) {
	t.Helper()
	var mu sync.Mutex
	cur := mounts
	prev := volHoldMountinfo
	volHoldMountinfo = func() ([]mountEntry, error) { mu.Lock(); defer mu.Unlock(); return cur, nil }
	volHoldMaybe.Store(true)
	t.Cleanup(func() { volHoldMountinfo = prev; volHoldMaybe.Store(true) })
	return func(m []mountEntry) { mu.Lock(); cur = m; mu.Unlock() }
}

// A file-API request under a pulled volume waits for it, and how the wait
// ends decides the answer.
func TestVolAwaitPath(t *testing.T) {
	root := mountEntry{mountPoint: "/", fsType: "ext4", source: "/dev/vda"}
	hold := mountEntry{mountPoint: "/data", fsType: "tmpfs", source: volHoldSource}
	vol := mountEntry{mountPoint: "/data", fsType: "ext4", source: "/dev/vdb"}
	held := []mountEntry{root, hold}
	await := func() (chan string, time.Time) {
		volHoldMu.Lock()
		delete(volAway, "/data") // a wait that ran out leaves its entry
		volHoldMu.Unlock()
		ch := make(chan string, 1)
		go func() { ch <- volAwaitPath("/data/x") }()
		for end, waits := time.Now().Add(3*time.Second), false; !waits && time.Now().Before(end); time.Sleep(time.Millisecond) {
			volHoldMu.Lock()
			waits = volAway["/data"] != nil
			volHoldMu.Unlock()
		}
		return ch, time.Now()
	}
	get := func(ch chan string) string {
		select {
		case got := <-ch:
			return got
		case <-time.After(3 * time.Second):
			t.Fatal("the request was not woken")
			return ""
		}
	}

	t.Run("served once the volume is back, at once", func(t *testing.T) {
		withAwaitBound(t, 10*time.Second)
		volAwaitRecheck = time.Hour // only the event may wake it
		set := swapMountinfo(t, held)
		ch, at := await()
		set([]mountEntry{root, hold, vol})
		volMountDone("/data", true)
		if got := get(ch); got != "" {
			t.Fatalf("got %q, want served", got)
		}
		if d := time.Since(at); d > 500*time.Millisecond {
			t.Fatalf("woken after %v", d)
		}
	})
	t.Run("a mount by another process is seen by the recheck", func(t *testing.T) {
		withAwaitBound(t, 10*time.Second)
		volAwaitRecheck = 20 * time.Millisecond
		set := swapMountinfo(t, held)
		ch, _ := await()
		set([]mountEntry{root, hold, vol})
		if got := get(ch); got != "" {
			t.Fatalf("got %q, want served", got)
		}
		volAwayEnd("/data", "") // the wait this process never settled
	})
	t.Run("a detach fails the wait", func(t *testing.T) {
		withAwaitBound(t, 10*time.Second)
		volAwaitRecheck = time.Hour
		set := swapMountinfo(t, held)
		ch, _ := await()
		set([]mountEntry{root})
		volDetached("/data")
		if got := get(ch); !strings.HasPrefix(got, volErrVolumeDetached+":") {
			t.Fatalf("got %q, want volume_detached", got)
		}
	})
	t.Run("a failed remount answers volume_busy at once", func(t *testing.T) {
		withAwaitBound(t, 10*time.Second)
		volAwaitRecheck = time.Hour
		swapMountinfo(t, held)
		ch, at := await()
		volMountDone("/data", false)
		if got := get(ch); !strings.HasPrefix(got, volErrVolumeBusy+":") {
			t.Fatalf("got %q, want volume_busy", got)
		}
		if d := time.Since(at); d > 500*time.Millisecond {
			t.Fatalf("answered after %v, not at once", d)
		}
	})
	t.Run("past the bound it answers volume_busy", func(t *testing.T) {
		withAwaitBound(t, 150*time.Millisecond)
		volAwaitRecheck = 20 * time.Millisecond
		swapMountinfo(t, held)
		start := time.Now()
		got := volAwaitPath("/data/x")
		if !strings.HasPrefix(got, volErrVolumeBusy+":") || time.Since(start) < 150*time.Millisecond {
			t.Fatalf("got %q after %v, want volume_busy after the bound", got, time.Since(start))
		}
		volAwayEnd("/data", "")
	})
	t.Run("a path under no pull never waits", func(t *testing.T) {
		withAwaitBound(t, 10*time.Second)
		swapMountinfo(t, held)
		start := time.Now()
		if got := volAwaitPath("/database/x"); got != "" || time.Since(start) > 50*time.Millisecond {
			t.Fatalf("got %q after %v", got, time.Since(start))
		}
	})
}
