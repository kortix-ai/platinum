package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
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

// A request that found the volume in place is served there, also when a pull
// starts before it has opened its file: the pull waits for the request, or the
// request for the pull. Otherwise the file could be written to the bare
// directory between the unmount and the hold, answered as saved, and be hidden
// once the volume is back. Plain directories stand in for the mounts.
func TestVolPullAndARequestUnderWay(t *testing.T) {
	for _, at := range []int32{1, 2} { // the look at the mount table after which the pull starts
		mp := filepath.Join(t.TempDir(), "data")
		away := mp + ".volume"
		must := func(err error) {
			t.Helper()
			if err != nil {
				t.Error(err)
			}
		}
		must(os.Mkdir(mp, 0o755))
		withMountinfo(t, nil)
		unmounted, answered, back := make(chan struct{}), make(chan struct{}), make(chan struct{})
		pull := func() {
			defer close(back)
			volBeginHold(mp)
			must(os.Rename(mp, away)) // the unmount bares the directory
			must(os.Mkdir(mp, 0o755))
			close(unmounted)
			select {
			case <-answered:
			case <-time.After(200 * time.Millisecond):
			}
			must(os.RemoveAll(mp)) // the remount hides what is in it
			must(os.Rename(away, mp))
			volMountDone(mp, true)
		}
		var looks atomic.Int32
		volHoldMountinfo = func() ([]mountEntry, error) {
			if looks.Add(1) == at { // the volume is there, and then the request gets no turn for a while
				go pull()
				select {
				case <-unmounted:
				case <-time.After(200 * time.Millisecond):
				}
			}
			return []mountEntry{{mountPoint: mp, fsType: "ext4", source: "/dev/vdb"}}, nil
		}

		client, agent := net.Pipe()
		go handleWriteFile(agent, req{Path: filepath.Join(mp, "f"), Size: 5})
		go client.Write([]byte("hello"))
		var r resp
		must(readJSON(client, &r, 5*time.Second))
		close(answered)
		if looks.Load() >= at {
			<-back
		}
		if !r.OK {
			t.Errorf("pull at look %d: the write was refused: %s", at, r.Error)
		} else if b, err := os.ReadFile(filepath.Join(mp, "f")); string(b) != "hello" {
			t.Errorf("pull at look %d: the write was answered as saved, and the volume has %q, %v", at, b, err)
		}
	}
}

// A request that never gets to its file does not hold up a pull for good.
func TestVolPullDoesNotWaitForeverForARequest(t *testing.T) {
	withMountinfo(t, nil)
	prev := volUseBound
	volUseBound = 50 * time.Millisecond
	t.Cleanup(func() { volUseBound = prev; volEndHold("/data") })
	leave, refused := volEnter("/data/x")
	if refused != "" {
		t.Fatal(refused)
	}
	if volBeginHold("/data") {
		t.Error("the volume counts as free while a request uses it")
	}
	volEndHold("/data")
	leave()
	if !volBeginHold("/data") {
		t.Error("the volume counts as used after the request")
	}
}

// A path that reaches the volume by a symlink is a path on the volume: a pull
// waits for its request, and it waits for a pull.
func TestVolPullAndAPathThroughASymlink(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	mp, other := filepath.Join(dir, "data"), filepath.Join(dir, "other")
	for _, d := range []string{mp + "/sub", other + "/sub", dir + "/work"} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for at, target := range map[string]string{
		"work/abs":     mp,
		"work/rel":     "../data/sub",
		"work/twice":   other + "/on",
		"other/on":     mp,
		"data/out":     other,
		"work/file":    mp + "/f",
		"work/loop":    "loop",
		"work/nowhere": mp + "/sub/new",
		"work/passes":  mp + "/sub/../../other",
		"work/mounted": mp,
	} {
		if err := os.Symlink(target, filepath.Join(dir, at)); err != nil {
			t.Fatal(err)
		}
	}
	withMountinfo(t, nil)
	withAwaitBound(t, 50*time.Millisecond)
	prev := volUseBound
	volUseBound = 20 * time.Millisecond
	t.Cleanup(func() { volUseBound = prev })
	for _, c := range []struct {
		path, mount string
		on          bool
	}{
		{mp + "/f", mp, true},
		{dir + "/work/abs/f", mp, true},
		{dir + "/work/abs/not/yet/f", mp, true},
		{dir + "/work/rel/f", mp, true},
		{dir + "/work/twice/f", mp, true},
		{dir + "/work/twice/f", other, true}, // the second symlink is on it
		{dir + "/work/file", mp, true},
		{dir + "/work/nowhere/f", mp, true},
		{dir + "/work/passes/f", mp, true},
		{mp + "/out/f", other, true},
		{mp + "/out/f", mp, true},
		{mp + "/f", dir + "/work/mounted", true}, // the mount path is the symlink
		{dir + "/work/loop/f", mp, false},
		{dir + "/work/f", mp, false},
		{dir + "/work/f", dir + "/work/mounted", false},
		{other + "/f", mp, false},
	} {
		leave, refused := volEnter(c.path)
		if refused != "" {
			t.Fatalf("%s: %s", c.path, refused)
		}
		if free := volBeginHold(c.mount); free == c.on {
			t.Errorf("a request at %s is under way: the pull of %s may unmount = %v", c.path, c.mount, free)
		}
		leave()
		leave, refused = volEnter(c.path)
		if (refused != "") != c.on {
			t.Errorf("a pull of %s is under way: a request at %s is answered %q", c.mount, c.path, refused)
		}
		if leave != nil {
			leave()
		}
		volEndHold(c.mount)
	}
}

// A volume that is away hides its symlinks. A request that looked then looks
// again once the volume is back, and is known to the volume it really goes to.
func TestVolPathBehindAVolumeThatWasAway(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	a, b := filepath.Join(dir, "a"), filepath.Join(dir, "b")
	for _, d := range []string{a, b} {
		if err := os.Mkdir(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	// a's symlink to b is there only from the second look at the mounts on.
	var once sync.Once
	withMountinfo(t, nil)
	volHoldMountinfo = func() ([]mountEntry, error) {
		once.Do(func() {
			if err := os.Symlink(b, a+"/link"); err != nil {
				t.Error(err)
			}
		})
		return nil, nil
	}
	prev := volUseBound
	volUseBound = 20 * time.Millisecond
	t.Cleanup(func() { volUseBound = prev; volEndHold(b) })
	leave, refused := volEnter(a + "/link/f")
	if refused != "" {
		t.Fatal(refused)
	}
	defer leave()
	if volBeginHold(b) {
		t.Error("the pull may unmount the volume that the request goes to")
	}
}

// A request ends also when what its path leads to is another place at every look,
// and when one pull follows another.
func TestVolEnterEnds(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	mp, link := filepath.Join(dir, "data"), filepath.Join(dir, "current")
	elsewhere := mountEntry{mountPoint: filepath.Join(dir, "other"), fsType: "tmpfs", source: volHoldSource}
	withAwaitBound(t, 200*time.Millisecond)
	for _, tc := range []struct {
		name, path, refused string
		look                func(n int) []mountEntry
	}{
		{"a symlink that is swapped all the time", link + "/f", "", func(n int) []mountEntry {
			_ = os.Remove(link)
			if err := os.Symlink(fmt.Sprintf("release-%d", n), link); err != nil {
				t.Error(err)
			}
			return []mountEntry{elsewhere}
		}},
		{"pull after pull", mp + "/f", volErrVolumeBusy, func(n int) []mountEntry {
			time.Sleep(time.Millisecond)
			if n%2 == 0 { // begun since the request looked
				return []mountEntry{elsewhere, {mountPoint: mp, fsType: "tmpfs", source: volHoldSource}}
			}
			return []mountEntry{elsewhere}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			withMountinfo(t, nil)
			var looks atomic.Int32
			over := make(chan struct{})
			volHoldMountinfo = func() ([]mountEntry, error) {
				select {
				case <-over:
					return nil, nil
				default:
					return tc.look(int(looks.Add(1))), nil
				}
			}
			answer := make(chan string, 1)
			go func() {
				leave, refused := volEnter(tc.path)
				if leave != nil {
					leave()
				}
				answer <- refused
			}()
			select {
			case got := <-answer:
				if close(over); !strings.HasPrefix(got, tc.refused) || tc.refused == "" && got != "" {
					t.Errorf("it is answered %q, want %q", got, tc.refused)
				}
			case <-time.After(3 * time.Second):
				close(over)
				<-answer
				t.Errorf("no answer after %d looks", looks.Load())
			}
		})
	}
}

// The mount path can have a symlink on the way, and the mount table then has
// another name for it. Its hold is found there all the same: one is enough, a
// detach takes it away, and a request that waits is told.
func TestVolHoldAtAPathWithASymlink(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir+"/real/vol", 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("real", dir+"/link"); err != nil {
		t.Fatal(err)
	}
	mp := dir + "/link/vol"
	var mounts []mountEntry
	set := swapMountinfo(t, nil)
	prevMount, prevUnmount := volHoldMountFn, volHoldUnmountFn
	t.Cleanup(func() { volHoldMountFn, volHoldUnmountFn = prevMount, prevUnmount })
	volHoldMountFn = func(p string) error {
		p, err := filepath.EvalSymlinks(p)
		mounts = append(mounts, mountEntry{mountPoint: p, fsType: "tmpfs", source: volHoldSource})
		set(slices.Clone(mounts))
		return err
	}
	volHoldUnmountFn = func(string) error {
		mounts = mounts[:len(mounts)-1]
		set(slices.Clone(mounts))
		return nil
	}
	for range 2 { // pulls
		volBeginHold(mp)
		if err := volPlaceHold(mp); err != nil {
			t.Fatal(err)
		}
		volEndHold(mp)
	}
	if len(mounts) != 1 {
		t.Errorf("%d holds", len(mounts))
	}
	withAwaitBound(t, 5*time.Second)
	volAwaitRecheck = time.Hour
	answer := make(chan string, 1)
	go func() {
		_, refused := volEnter(mp + "/f")
		answer <- refused
	}()
	for waits := false; !waits; time.Sleep(time.Millisecond) {
		volHoldMu.Lock()
		waits = volAway[dir+"/real/vol"] != nil
		volHoldMu.Unlock()
	}
	volDropHolds(mp)
	if volDetached(mp); len(mounts) != 0 {
		t.Errorf("the detach leaves %+v", mounts)
	}
	if got := <-answer; !strings.HasPrefix(got, volErrVolumeDetached) {
		t.Errorf("the request that waited is answered %q", got)
	}
}

// Once its file is open, an upload is no request that a pull waits for, however
// long its bytes take: the open file keeps the volume mounted, also until a
// replaced file has its name.
func TestVolPullDoesNotWaitForAnUpload(t *testing.T) {
	for name, handle := range map[string]func(net.Conn, req){"write": handleWriteFile, "replace": handleReplaceFile} {
		t.Run(name, func(t *testing.T) {
			mp := t.TempDir()
			withMountinfo(t, nil)
			prev := volUseBound
			volUseBound = 20 * time.Millisecond
			t.Cleanup(func() { volUseBound = prev; volEndHold(mp) })
			watch, err := unix.InotifyInit1(unix.IN_NONBLOCK | unix.IN_CLOEXEC)
			if err != nil {
				t.Fatal(err)
			}
			defer unix.Close(watch)
			if _, err := unix.InotifyAddWatch(watch, mp, unix.IN_CLOSE_WRITE|unix.IN_MOVED_TO); err != nil {
				t.Fatal(err)
			}
			client, agent := net.Pipe()
			go handle(agent, req{Path: mp + "/f", Size: 5})
			if _, err := client.Write([]byte("h")); err != nil { // taken, so the file is open
				t.Fatal(err)
			}
			if !volBeginHold(mp) {
				t.Error("the pull waits for the upload")
			}
			go client.Write([]byte("ello"))
			var r resp
			if err := readJSON(client, &r, 5*time.Second); err != nil || !r.OK {
				t.Fatalf("%+v, %v", r, err)
			}
			if b, err := os.ReadFile(mp + "/f"); string(b) != "hello" {
				t.Errorf("the file has %q, %v", b, err)
			}
			buf := make([]byte, 4096)
			if n, err := unix.Read(watch, buf); err != nil || n < 16 {
				t.Fatalf("nothing seen: %d, %v", n, err)
			}
			if mask := binary.NativeEndian.Uint32(buf[4:]); name == "replace" && mask&unix.IN_MOVED_TO == 0 {
				t.Errorf("the file is closed before it has its name: first event %#x", mask)
			}
		})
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
