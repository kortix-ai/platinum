package nodefs

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// Every check reads exactly once after the writer's close returned: a
// retry would hide the stale-cache bugs this is about.

func TestWriteCloseIsVisibleToThePeerAtOnce(t *testing.T) {
	_, a, b := pair(t, Options{})
	f := "same-size.txt"
	for i := 0; i < 300; i++ {
		// Same length every time: a stale cached size would not show, but
		// stale cached pages or attrs from the same mtime tick would.
		want := []byte(fmt.Sprintf("%0200d", i))
		if i > 0 {
			if _, err := os.Stat(b.path(f)); err != nil { // B caches what it can
				t.Fatal(err)
			}
		}
		if err := writeFile(a.path(f), want, 0o644); err != nil {
			t.Fatal(err)
		}
		got, err := readFile(b.path(f))
		if err != nil {
			t.Fatalf("round %d: %v", i, err)
		}
		if !bytes.Equal(got, want) {
			t.Fatalf("round %d: B read %q, want %q", i, got[:min(len(got), 16)], want[:16])
		}
	}
}

// B caches the file's attributes (a stat just before A's write), and its
// open+read right after A's close still sees every byte: the open drops
// what B cached (attr_linux.go). A stat alone sees the new size within
// statBound.
func TestGrowingFileIsVisibleToThePeerAtOnce(t *testing.T) {
	_, a, b := pair(t, Options{})
	f := "grow.txt"
	var want []byte
	for i := 0; i < 200; i++ {
		if i > 0 {
			if _, err := os.Stat(b.path(f)); err != nil {
				t.Fatal(err)
			}
		}
		want = append(want, []byte(fmt.Sprintf("line %d\n", i))...)
		if err := writeFile(a.path(f), want, 0o644); err != nil {
			t.Fatal(err)
		}
		got, _ := readFile(b.path(f))
		if !bytes.Equal(got, want) {
			t.Fatalf("round %d: B read %d bytes, want %d", i, len(got), len(want))
		}
		if i%2 == 0 {
			// Not after a read of B's own: a stat right after A's write.
			want = append(want, 'x')
			if err := writeFile(a.path(f), want, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		statWithin(t, b.path(f), func(fi os.FileInfo, err error) error {
			if err != nil {
				return err
			}
			if fi.Size() != int64(len(want)) {
				return fmt.Errorf("round %d: B sees size %d, want %d", i, fi.Size(), len(want))
			}
			return nil
		})
	}
}

// A file that A makes shorter ends there for B too, which read the longer one
// and reads this one without asking for its size (readorder_linux.go of the
// relay). Without that, several in 100 such reads got zeros after the end.
func TestShorterFileIsVisibleToThePeerAtOnce(t *testing.T) {
	_, a, b := pair(t, Options{})
	long := bytes.Repeat([]byte("x"), 1<<20)
	var wg sync.WaitGroup
	for k := 0; k < 8; k++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			f := fmt.Sprintf("s%d", k)
			for i := 0; i < 100; i++ {
				want := long[:1+(k*100+i)*7919%900_000]
				if err := writeFile(a.path(f), long, 0o644); err != nil {
					t.Error(err)
					return
				}
				if got, err := readFile(b.path(f)); err != nil || !bytes.Equal(got, long) {
					t.Errorf("round %d: B read %d bytes of the long file, want %d (%v)", i, len(got), len(long), err)
				}
				if err := unix.Truncate(a.path(f), int64(len(want))); err != nil {
					t.Error(err)
					return
				}
				if got, err := readFile(b.path(f)); err != nil || !bytes.Equal(got, want) {
					t.Errorf("round %d: B read %d bytes, %d of them zeros, want %d (%v)", i, len(got), bytes.Count(got, []byte{0}), len(want), err)
				}
			}
		}()
	}
	wg.Wait()
}

// statBound is how long after a peer's change a stat (no open) may still
// see what the guest cached before: fileAttrTimeout, rounded up to the
// guest's clock tick, with room for a loaded test host.
const statBound = fileAttrTimeout + 20*time.Millisecond

// statWithin stats p until check passes, failing if it still does not
// statBound after the first try.
func statWithin(t *testing.T, p string, check func(os.FileInfo, error) error) {
	t.Helper()
	deadline := time.Now().Add(statBound)
	for {
		fi, err := os.Stat(p)
		e := check(fi, err)
		if e == nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("after %v: %v", statBound, e)
		}
		time.Sleep(100 * time.Microsecond)
	}
}

// Atomic save (write a temp file, rename it over the name) replaces the
// inode under a name B has cached. B's cached node must answer ESTALE and
// B must end up on the new inode, not the old one.
func TestRenameOverIsVisibleToThePeerAtOnce(t *testing.T) {
	_, a, b := pair(t, Options{})
	for i := 0; i < 200; i++ {
		want := []byte(fmt.Sprintf("version %06d", i))
		tmp := a.path(fmt.Sprintf(".tmp-%d", i))
		if err := writeFile(tmp, want, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(tmp, a.path("config")); err != nil {
			t.Fatal(err)
		}
		got, err := readFile(b.path("config"))
		if err != nil {
			t.Fatalf("round %d: %v", i, err)
		}
		if !bytes.Equal(got, want) {
			t.Fatalf("round %d: B read %q, want %q", i, got, want)
		}
	}
}

func TestNamespaceChangesAreVisibleToThePeerAtOnce(t *testing.T) {
	root, a, b := pair(t, Options{})
	for i := 0; i < 100; i++ {
		d := fmt.Sprintf("d%d", i)
		if _, err := os.Stat(b.path(d)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("round %d: B stat before create: %v", i, err)
		}
		if err := os.MkdirAll(a.path(d+"/sub"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := writeFile(a.path(d+"/sub/f"), []byte(d), 0o644); err != nil {
			t.Fatal(err)
		}
		if got, err := readFile(b.path(d + "/sub/f")); err != nil || string(got) != d {
			t.Fatalf("round %d: B read %q, %v", i, got, err)
		}
		if err := os.RemoveAll(a.path(d)); err != nil {
			t.Fatal(err)
		}
		if _, err := readFile(b.path(d + "/sub/f")); !errors.Is(err, os.ErrNotExist) {
			dumpDebug(t)
			_, host := os.Stat(filepath.Join(root, d))
			t.Fatalf("round %d: B still opens the removed file: %v (host: %v)", i, err, host)
		}
		statWithin(t, b.path(d+"/sub/f"), func(_ os.FileInfo, err error) error {
			if !errors.Is(err, os.ErrNotExist) {
				return fmt.Errorf("round %d: B still sees the removed file: %v", i, err)
			}
			return nil
		})
		// Moved, not removed: the inode lives on under another name.
		if err := writeFile(a.path("mv-src"), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(b.path("mv-src")); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(a.path("mv-src"), a.path("mv-dst")); err != nil {
			t.Fatal(err)
		}
		// An open of the old name fails at once (ESTALE, then the guest
		// looks it up again); a stat may answer from attributes B cached
		// for up to statBound.
		if _, err := readFile(b.path("mv-src")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("round %d: B still opens the old name: %v", i, err)
		}
		statWithin(t, b.path("mv-src"), func(_ os.FileInfo, err error) error {
			if !errors.Is(err, os.ErrNotExist) {
				return fmt.Errorf("round %d: B still sees the old name: %v", i, err)
			}
			return nil
		})
		os.Remove(a.path("mv-dst"))
	}
	ents, err := os.ReadDir(b.mnt)
	if err != nil {
		t.Fatal(err)
	}
	if len(ents) != 0 {
		t.Fatalf("B lists %d entries in an empty root", len(ents))
	}
}

// A reader that keeps a file open sees an in-place rewrite once the
// notification lands (no reopen, no new size, maybe the same mtime tick).
func TestOpenReaderCatchesUpWithAnInPlaceRewrite(t *testing.T) {
	_, a, b := pair(t, Options{})
	if err := writeFile(a.path("f"), bytes.Repeat([]byte("a"), 4096), 0o644); err != nil {
		t.Fatal(err)
	}
	rf := mustOpen(t, b.path("f"), unix.O_RDONLY)
	defer unix.Close(rf)
	buf := make([]byte, 4096)
	if _, err := unix.Pread(rf, buf, 0); err != nil {
		t.Fatal(err)
	}
	var worst time.Duration
	for i := 0; i < 50; i++ {
		c := byte('b' + i%20)
		wf := mustOpen(t, a.path("f"), unix.O_WRONLY)
		unix.Pwrite(wf, bytes.Repeat([]byte{c}, 4096), 0)
		unix.Close(wf)
		start := time.Now()
		for {
			unix.Pread(rf, buf, 0)
			if buf[0] == c && buf[4095] == c {
				break
			}
			if time.Since(start) > 2*time.Second {
				t.Fatalf("round %d: open reader still sees %q after 2s", i, buf[0])
			}
			time.Sleep(50 * time.Microsecond)
		}
		worst = max(worst, time.Since(start))
	}
	t.Logf("open reader caught up within %v (worst of 50)", worst)
}

func TestConcurrentAppendsFromTwoGuestsLoseNothing(t *testing.T) {
	root, a, b := pair(t, Options{})
	const writers, lines = 4, 500
	var wg sync.WaitGroup
	for _, g := range []*guest{a, b} {
		for w := 0; w < writers; w++ {
			wg.Add(1)
			go func(g *guest, w int) {
				defer wg.Done()
				f, err := openFd(g.path("log"), unix.O_WRONLY|unix.O_APPEND|unix.O_CREAT, 0o644)
				if err != nil {
					t.Error(err)
					return
				}
				defer unix.Close(f)
				tag := map[*guest]string{a: "A", b: "B"}[g]
				for i := 0; i < lines; i++ {
					// One write(2) per line: an append is atomic per call.
					if err := writeAllFd(f, []byte(fmt.Sprintf("%s%d-%05d\n", tag, w, i))); err != nil {
						t.Error(err)
						return
					}
				}
			}(g, w)
		}
	}
	wg.Wait()
	data, err := os.ReadFile(filepath.Join(root, "log"))
	if err != nil {
		t.Fatal(err)
	}
	got := strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
	if len(got) != 2*writers*lines {
		t.Fatalf("log has %d lines, want %d (lost or torn appends)", len(got), 2*writers*lines)
	}
	sort.Strings(got)
	for i := 1; i < len(got); i++ {
		if got[i] == got[i-1] || len(got[i]) != len("A0-00000") {
			t.Fatalf("bad line %q", got[i])
		}
	}
}

func TestFlockConflictsAcrossGuests(t *testing.T) {
	_, a, b := pair(t, Options{})
	writeFile(a.path("lock"), nil, 0o644)
	fa := mustOpen(t, a.path("lock"), unix.O_RDONLY)
	defer unix.Close(fa)
	fb := mustOpen(t, b.path("lock"), unix.O_RDONLY)
	defer unix.Close(fb)

	if err := unix.Flock(fa, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		t.Fatalf("A flock: %v", err)
	}
	if err := unix.Flock(fb, unix.LOCK_EX|unix.LOCK_NB); err != unix.EWOULDBLOCK {
		t.Fatalf("B flock while A holds it: %v, want EWOULDBLOCK", err)
	}
	got := make(chan error, 1)
	go func() { got <- unix.Flock(fb, unix.LOCK_EX) }()
	select {
	case err := <-got:
		t.Fatalf("B's blocking flock returned while A holds it: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	unix.Flock(fa, unix.LOCK_UN)
	select {
	case err := <-got:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("B's blocking flock not granted after A unlocked")
	}
}

func TestFcntlLocksConflictAcrossGuests(t *testing.T) {
	_, a, b := pair(t, Options{})
	writeFile(a.path("db"), make([]byte, 100), 0o644)
	fa := mustOpen(t, a.path("db"), unix.O_RDWR)
	defer unix.Close(fa)
	fb := mustOpen(t, b.path("db"), unix.O_RDWR)
	defer unix.Close(fb)

	wr := func(start, l int64) *unix.Flock_t {
		return &unix.Flock_t{Type: unix.F_WRLCK, Whence: 0, Start: start, Len: l}
	}
	if err := unix.FcntlFlock(uintptr(fa), unix.F_SETLK, wr(0, 10)); err != nil {
		t.Fatalf("A F_SETLK: %v", err)
	}
	probe := wr(5, 1)
	if err := unix.FcntlFlock(uintptr(fb), unix.F_GETLK, probe); err != nil {
		t.Fatal(err)
	}
	if probe.Type != unix.F_WRLCK {
		t.Fatalf("B F_GETLK sees type %d, want A's write lock", probe.Type)
	}
	if err := unix.FcntlFlock(uintptr(fb), unix.F_SETLK, wr(5, 1)); err != unix.EAGAIN && err != unix.EACCES {
		t.Fatalf("B F_SETLK on A's range: %v, want EAGAIN", err)
	}
	if err := unix.FcntlFlock(uintptr(fb), unix.F_SETLK, wr(20, 10)); err != nil {
		t.Fatalf("B F_SETLK on a free range: %v", err)
	}
	got := make(chan error, 1)
	go func() { got <- unix.FcntlFlock(uintptr(fb), unix.F_SETLKW, wr(0, 1)) }()
	select {
	case err := <-got:
		t.Fatalf("B F_SETLKW returned while A holds the range: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	unix.FcntlFlock(uintptr(fa), unix.F_SETLK, &unix.Flock_t{Type: unix.F_UNLCK, Start: 0, Len: 10})
	select {
	case err := <-got:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("B F_SETLKW not granted after A unlocked")
	}
}

// A guest that disappears must not keep its locks: they are host locks on
// host fds, and the session closes those when the channel goes.
func TestLocksOfAVanishedGuestAreReleased(t *testing.T) {
	_, a, b := pair(t, Options{})
	writeFile(a.path("lock"), nil, 0o644)
	fa := mustOpen(t, a.path("lock"), unix.O_RDONLY)
	if err := unix.Flock(fa, unix.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	fb := mustOpen(t, b.path("lock"), unix.O_RDONLY)
	defer unix.Close(fb)
	a.sess.Close() // the host side of A's channel goes away
	deadline := time.Now().Add(2 * time.Second)
	for {
		err := unix.Flock(fb, unix.LOCK_EX|unix.LOCK_NB)
		if err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("B still cannot lock 2s after A vanished: %v", err)
		}
		time.Sleep(5 * time.Millisecond)
	}
	unix.Close(fa)
}

func TestAGuestWhoseServerGoesAwayGetsENOTCONN(t *testing.T) {
	_, a, _ := pair(t, Options{})
	writeFile(a.path("f"), []byte("x"), 0o644)
	a.sess.Close()
	select {
	case <-a.relay.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("relay did not notice the server going away")
	}
	done := make(chan error, 1)
	go func() { _, err := readFile(a.path("f")); done <- err }()
	select {
	case err := <-done:
		// ECONNABORTED: the read raced the abort in the kernel.
		if !errors.Is(err, syscall.ENOTCONN) && !errors.Is(err, syscall.ECONNABORTED) {
			t.Fatalf("read after the server went away: %v, want ENOTCONN", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("read hangs after the server went away")
	}
}

func TestReadOnlyRootRefusesEveryChange(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	os.WriteFile(filepath.Join(root, "f"), []byte("data"), 0o644)
	os.Mkdir(filepath.Join(root, "d"), 0o755)
	g := mountGuest(t, newTestHub(), Options{Root: root, ReadOnly: true})

	if got, err := readFile(g.path("f")); err != nil || string(got) != "data" {
		t.Fatalf("read: %q, %v", got, err)
	}
	checks := map[string]func() error{
		"create":   func() error { return writeFile(g.path("new"), nil, 0o644) },
		"write":    func() error { _, err := openFd(g.path("f"), unix.O_WRONLY, 0); return err },
		"truncate": func() error { return os.Truncate(g.path("f"), 0) },
		"chmod":    func() error { return os.Chmod(g.path("f"), 0o600) },
		"mkdir":    func() error { return os.Mkdir(g.path("d2"), 0o755) },
		"rmdir":    func() error { return os.Remove(g.path("d")) },
		"unlink":   func() error { return os.Remove(g.path("f")) },
		"rename":   func() error { return os.Rename(g.path("f"), g.path("g")) },
		"symlink":  func() error { return os.Symlink("f", g.path("l")) },
		"link":     func() error { return os.Link(g.path("f"), g.path("h")) },
		"mkfifo":   func() error { return unix.Mkfifo(g.path("p"), 0o644) },
		"utimes":   func() error { return os.Chtimes(g.path("f"), time.Now(), time.Now()) },
	}
	for name, fn := range checks {
		if err := fn(); !errors.Is(err, syscall.EROFS) {
			t.Errorf("%s: %v, want EROFS", name, err)
		}
	}
	if got, _ := os.ReadFile(filepath.Join(root, "f")); string(got) != "data" {
		t.Fatalf("host file changed: %q", got)
	}
}

// Through the kernel, a subdir session shows only its subdir, and a
// sibling session sees its writes (the group spans subdir sessions).
func TestSubdirSessionSeesOnlyItsSubdir(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	os.MkdirAll(filepath.Join(root, "children/a"), 0o755)
	os.WriteFile(filepath.Join(root, "secret"), []byte("parent only"), 0o644)
	hub := newTestHub()
	parent := mountGuest(t, hub, Options{Root: root})
	child := mountGuest(t, hub, Options{Root: root, Subdir: "children/a"})

	if _, err := os.Stat(child.path("secret")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("child sees the parent's file: %v", err)
	}
	if _, err := os.Stat(child.path("../secret")); err == nil {
		// The guest kernel resolves ".." at its own mount root, so this
		// is the guest's /tmp, never the share; it must not be the secret.
		if b, _ := readFile(child.path("../secret")); string(b) == "parent only" {
			t.Fatal("child reached the parent's file through ..")
		}
	}
	if err := writeFile(child.path("out.txt"), []byte("from child"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, err := readFile(parent.path("children/a/out.txt")); err != nil || string(got) != "from child" {
		t.Fatalf("parent reads %q, %v", got, err)
	}
	if err := writeFile(parent.path("children/a/in.txt"), []byte("from parent"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, err := readFile(child.path("in.txt")); err != nil || string(got) != "from parent" {
		t.Fatalf("child reads %q, %v", got, err)
	}
}

func TestOwnershipOfNewFilesIsTheCallers(t *testing.T) {
	root, a, _ := pair(t, Options{})
	os.Chmod(a.mnt, 0o777)
	os.Chmod(root, 0o777)
	setpriv, err := exec.LookPath("setpriv")
	if err != nil {
		t.Skip("needs setpriv to act as another user")
	}
	// Another process, as uid 1000, creates a file through the mount.
	cmd := exec.Command(setpriv, "--reuid=1000", "--regid=1000", "--clear-groups",
		"sh", "-c", "echo x > "+a.path("mine")+" && mkdir "+a.path("mydir"))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	var st unix.Stat_t
	if err := unix.Stat(filepath.Join(root, "mine"), &st); err != nil {
		t.Fatal(err)
	}
	if st.Uid != 1000 || st.Gid != 1000 {
		t.Fatalf("host file owned by %d:%d, want 1000:1000", st.Uid, st.Gid)
	}
	if err := unix.Stat(filepath.Join(root, "mydir"), &st); err != nil || st.Uid != 1000 {
		t.Fatalf("host dir owned by %d (%v), want 1000", st.Uid, err)
	}
}

func mustOpen(t *testing.T, p string, flags int) int {
	t.Helper()
	fd, err := openFd(p, flags, 0o644)
	if err != nil {
		t.Fatalf("open %s: %v", p, err)
	}
	return fd
}

// A file another guest deleted while this guest holds it open: stat by
// path sees it gone within statBound (like any change a stat without an
// open sees: the open may have kept the attributes its LOOKUP brought,
// attr_linux.go), reads through the open fd keep working, and
// fstat answers ESTALE (the server cannot tell it from a stat through the
// stale name), as on NFS. Known P0 limitation, see the doc.
func TestAFileDeletedByAPeerWhileOpen(t *testing.T) {
	_, a, b := pair(t, Options{})
	writeFile(a.path("tmp"), []byte("scratch"), 0o644)
	fd := mustOpen(t, b.path("tmp"), unix.O_RDONLY)
	defer unix.Close(fd)
	if err := os.Remove(a.path("tmp")); err != nil {
		t.Fatal(err)
	}
	statWithin(t, b.path("tmp"), func(_ os.FileInfo, err error) error {
		if !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("stat by path: %v, want not-exist", err)
		}
		return nil
	})
	buf := make([]byte, 16)
	if n, err := unix.Pread(fd, buf, 0); err != nil || string(buf[:n]) != "scratch" {
		t.Fatalf("read of the unlinked file: %q, %v", buf[:n], err)
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil && err != unix.ESTALE {
		t.Fatalf("fstat: %v, want success or ESTALE", err)
	}
}

func TestFstatOfAFileThisGuestUnlinkedAnswersAtOnce(t *testing.T) {
	_, a, _ := pair(t, Options{})
	writeFile(a.path("tmp"), []byte("scratch"), 0o644)
	fd := mustOpen(t, a.path("tmp"), unix.O_RDWR)
	defer unix.Close(fd)
	if err := os.Remove(a.path("tmp")); err != nil {
		t.Fatal(err)
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil || st.Size != 7 || st.Nlink != 0 {
		t.Fatalf("fstat: size %d nlink %d, %v", st.Size, st.Nlink, err)
	}
	if err := unix.Ftruncate(fd, 3); err != nil {
		t.Fatalf("ftruncate of the unlinked file: %v", err)
	}
}
