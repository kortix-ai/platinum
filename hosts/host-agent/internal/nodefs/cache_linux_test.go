package nodefs

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

const (
	opRead       = 15
	opOpendir    = 27
	opReaddir    = 28
	opReaddirPlu = 44
)

// listNames lists p through the guest with raw getdents, as a guest program
// would, without "." and "..".
func listNames(t testing.TB, p string) []string {
	t.Helper()
	fd, err := openFd(p, unix.O_RDONLY|unix.O_DIRECTORY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	var names []string
	buf := make([]byte, 8<<10)
	for {
		n, err := unix.Getdents(fd, buf)
		if err != nil {
			t.Fatal(err)
		}
		if n == 0 {
			break
		}
		for off := 0; off < n; {
			reclen := int(buf[off+16]) | int(buf[off+17])<<8
			name := string(buf[off+19 : off+reclen])
			if i := strings.IndexByte(name, 0); i >= 0 {
				name = name[:i]
			}
			if name != "." && name != ".." {
				names = append(names, name)
			}
			off += reclen
		}
	}
	sort.Strings(names)
	return names
}

func hostNames(t testing.TB, p string) []string {
	t.Helper()
	ents, err := os.ReadDir(p)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range ents {
		names = append(names, e.Name())
	}
	sort.Strings(names)
	return names
}

// withoutNotifications runs the test with every cross-guest invalidation
// dropped: what a guest caches must be right without them.
func withoutNotifications(t *testing.T) {
	notifyOff.Store(true)
	t.Cleanup(func() { notifyOff.Store(false) })
}

// A listing B has cached is used while the directory is unchanged (one
// OPENDIR, no READDIR), and B lists every change A made the moment A's call
// returned, notifications or not, changes within one clock tick included.
func TestADirectoryListingIsCachedUntilItChanges(t *testing.T) {
	root, a, b := pair(t, Options{})
	withoutNotifications(t)
	os.Mkdir(filepath.Join(root, "d"), 0o755)
	for i := 0; i < 300; i++ {
		os.WriteFile(filepath.Join(root, "d", fmt.Sprintf("e%03d", i)), nil, 0o644)
	}
	listNames(t, b.path("d"))
	time.Sleep(20 * time.Millisecond) // the directory's ctime settles
	listNames(t, b.path("d"))         // refills the cache under a settled stamp

	opens, reads := b.sess.Requests(opOpendir), b.sess.Requests(opReaddir)
	for i := 0; i < 20; i++ {
		if got := listNames(t, b.path("d")); len(got) != 300 {
			t.Fatalf("listed %d entries", len(got))
		}
	}
	if k := b.sess.Requests(opReaddir) - reads; k != 0 {
		t.Fatalf("20 listings of an unchanged directory sent %d READDIRs, want 0", k)
	}
	if k := b.sess.Requests(opOpendir) - opens; k != 20 {
		t.Fatalf("20 listings sent %d OPENDIRs, want 20", k)
	}
	if b.sess.Requests(opReaddirPlu) != 0 {
		t.Fatal("READDIRPLUS was negotiated")
	}

	// Each change by A, then at once a listing by B: create, unlink,
	// rename, a rename back (the same names as before the pair), several
	// in one tick, and now and then a pause past a tick.
	for i := 0; i < 400; i++ {
		var err error
		switch i % 4 {
		case 0:
			err = writeFile(a.path(fmt.Sprintf("d/n%03d", i)), nil, 0o644)
		case 1:
			err = os.Remove(a.path(fmt.Sprintf("d/e%03d", i/4)))
		case 2:
			err = os.Rename(a.path(fmt.Sprintf("d/n%03d", i-2)), a.path(fmt.Sprintf("d/r%03d", i)))
		case 3:
			err = os.Rename(a.path(fmt.Sprintf("d/r%03d", i-1)), a.path(fmt.Sprintf("d/n%03d", i-3)))
		}
		if err != nil {
			t.Fatal(err)
		}
		if got, want := listNames(t, b.path("d")), hostNames(t, filepath.Join(root, "d")); strings.Join(got, ",") != strings.Join(want, ",") {
			t.Fatalf("change %d: B lists %d entries, the host has %d", i, len(got), len(want))
		}
		if i%37 == 0 {
			time.Sleep(10 * time.Millisecond)
		}
	}
}

// File pages B has cached are kept across opens while the file is
// unchanged (no READ), and B's next open+read after A's write and close
// returns A's bytes, notifications or not: same size, same clock tick.
func TestFilePagesAreKeptUntilTheFileChanges(t *testing.T) {
	root, a, b := pair(t, Options{})
	withoutNotifications(t)
	p := filepath.Join(root, "f")
	os.WriteFile(p, []byte("v0000"), 0o644)
	readFile(b.path("f"))
	time.Sleep(20 * time.Millisecond)
	readFile(b.path("f"))
	reads := b.sess.Requests(opRead)
	for i := 0; i < 20; i++ {
		if got, _ := readFile(b.path("f")); string(got) != "v0000" {
			t.Fatalf("read %q", got)
		}
	}
	if k := b.sess.Requests(opRead) - reads; k != 0 {
		t.Fatalf("20 open+reads of an unchanged file sent %d READs, want 0", k)
	}

	for i := 1; i <= 1000; i++ {
		want := fmt.Sprintf("v%04d", i) // the same size every time
		fd, err := openFd(a.path("f"), unix.O_WRONLY, 0)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := unix.Pwrite(fd, []byte(want), 0); err != nil {
			t.Fatal(err)
		}
		unix.Close(fd)
		if got, err := readFile(b.path("f")); err != nil || string(got) != want {
			t.Fatalf("write %d: B reads %q (%v), want %q", i, got, err, want)
		}
		if i%101 == 0 {
			time.Sleep(10 * time.Millisecond)
		}
	}
}

// A handle of B still open from before a change keeps B's cache untrusted:
// pages it reads may be older than what a later open validated.
func TestACacheIsUntrustedWhileAnOlderHandleIsOpen(t *testing.T) {
	st := func(size int64, sec int64) *syscall.Stat_t {
		return &syscall.Stat_t{Size: size, Mtim: syscall.Timespec{Sec: sec}, Ctim: syscall.Timespec{Sec: sec}}
	}
	old := st(1, 100) // long settled
	changed := st(2, 200)
	var c cacheState
	h1, keep, cacheable := c.opened(old, true)
	if keep || !cacheable {
		t.Fatalf("first open: keep %v cacheable %v, want false true", keep, cacheable)
	}
	h2, keep, _ := c.opened(old, true)
	if !keep {
		t.Fatal("an unchanged object's cache was not kept")
	}
	h2.release()
	h3, keep, cacheable := c.opened(changed, true)
	if keep || cacheable {
		t.Fatalf("open after a change with an older handle open: keep %v cacheable %v, want false false", keep, cacheable)
	}
	h4, keep, _ := c.opened(changed, true)
	if keep {
		t.Fatal("kept a cache while a handle from before the change is open")
	}
	h4.release()
	h1.release()
	h1.release() // idempotent
	h5, keep, cacheable := c.opened(changed, true)
	if keep || !cacheable {
		t.Fatalf("first open with no older handle left: keep %v cacheable %v, want false true", keep, cacheable)
	}
	h6, keep, _ := c.opened(changed, true)
	if !keep {
		t.Fatal("not kept once no older handle is open")
	}
	if _, keep, _ := c.opened(changed, false); keep {
		t.Fatal("kept when the open may not keep (O_TRUNC)")
	}
	h3.release()
	h5.release()
	h6.release()

	// A stamp the coarse clock has not moved past is not settled: another
	// change in the same tick could leave it unchanged. Its ctime is one
	// second ahead, not the clock's current value: the coarse clock ticks
	// every 1-4 ms, and a tick between this read and settled()'s own
	// (go test -race on a busy runner) settled a ctime of "now" (CI, PR
	// 2495: "trusted an unsettled stamp"; 15 of 20,000 runs under load).
	var now unix.Timespec
	unix.ClockGettime(unix.CLOCK_REALTIME_COARSE, &now)
	fresh := &syscall.Stat_t{Size: 3, Ctim: syscall.Timespec{Sec: now.Sec + 1, Nsec: now.Nsec}}
	var c2 cacheState
	if _, _, cacheable := c2.opened(fresh, true); cacheable {
		t.Fatal("trusted an unsettled stamp")
	}
	if _, keep, _ := c2.opened(fresh, true); keep {
		t.Fatal("kept a cache filled under an unsettled stamp")
	}
}

// A read-only open closes without FLUSH; a writable one still flushes.
func TestReadOnlyClosesSendNoFlush(t *testing.T) {
	root, _, b := pair(t, Options{})
	os.WriteFile(filepath.Join(root, "f"), []byte("x"), 0o644)
	const opFlush = 25
	f0 := b.sess.Requests(opFlush)
	for i := 0; i < 10; i++ {
		readFile(b.path("f"))
	}
	if k := b.sess.Requests(opFlush) - f0; k != 0 {
		t.Fatalf("10 read-only closes sent %d FLUSHes", k)
	}
	fd := mustOpen(t, b.path("f"), unix.O_RDWR)
	unix.Close(fd)
	if k := b.sess.Requests(opFlush) - f0; k != 1 {
		t.Fatalf("a writable close sent %d FLUSHes, want 1", k)
	}
}

// fsync of a directory works (it answered EOPNOTSUPP before directories
// had a handle of their own).
func TestFsyncOfADirectory(t *testing.T) {
	_, a, _ := pair(t, Options{})
	os.Mkdir(a.path("d"), 0o755)
	fd := mustOpen(t, a.path("d"), unix.O_RDONLY|unix.O_DIRECTORY)
	defer unix.Close(fd)
	if err := unix.Fsync(fd); err != nil {
		t.Fatalf("fsync dir: %v", err)
	}
}
