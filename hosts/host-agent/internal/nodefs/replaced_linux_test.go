package nodefs

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"
)

// replaceOnHost puts data at name the way the node replica's stream applier
// puts another host's version in place: a temp file renamed over the name,
// then the guests told (Hub.Changed).
func replaceOnHost(t testing.TB, root, name string, data []byte) {
	t.Helper()
	tmp := filepath.Join(root, ".pt-repl."+name+".tmp")
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, filepath.Join(root, name)); err != nil {
		t.Fatal(err)
	}
}

// A file the host renames another version over while a guest holds it open:
// reads and fstat(2) through the open fd keep working on the file the guest
// opened, and an open by name gets the new one.
func TestAFileReplacedWhileOpenKeepsItsHandle(t *testing.T) {
	root, a, b := pair(t, Options{})
	for _, by := range []string{"host", "peer"} {
		t.Run(by, func(t *testing.T) {
			name := "f-" + by
			if err := os.WriteFile(filepath.Join(root, name), []byte("old version"), 0o644); err != nil {
				t.Fatal(err)
			}
			fd := mustOpen(t, b.path(name), unix.O_RDONLY)
			defer unix.Close(fd)
			if by == "host" {
				replaceOnHost(t, root, name, []byte("new"))
			} else {
				if err := writeFile(a.path(name+".tmp"), []byte("new"), 0o644); err != nil {
					t.Fatal(err)
				}
				if err := os.Rename(a.path(name+".tmp"), a.path(name)); err != nil {
					t.Fatal(err)
				}
			}
			var st unix.Stat_t
			if err := unix.Fstat(fd, &st); err != nil {
				t.Fatalf("fstat of the open file after it was replaced: %v", err)
			}
			if st.Size != int64(len("old version")) {
				t.Fatalf("fstat size %d, want the open file's %d", st.Size, len("old version"))
			}
			buf := make([]byte, 64)
			if n, err := unix.Pread(fd, buf, 0); err != nil || string(buf[:n]) != "old version" {
				t.Fatalf("read of the open file: %q, %v", buf[:n], err)
			}
			if got, err := readFile(b.path(name)); err != nil || string(got) != "new" {
				t.Fatalf("open by name after the replace: %q, %v", got, err)
			}
		})
	}
}

// The replace lands between the guest's lookup of the name and its open: the
// open gets the new file.
func TestAFileReplacedBetweenLookupAndOpenOpensTheNewOne(t *testing.T) {
	root, _, b := pair(t, Options{})
	for i := range 50 {
		want := []byte(fmt.Sprintf("version %d", i+1))
		if i == 0 {
			replaceOnHost(t, root, "f", []byte("version 0"))
		}
		if _, err := os.Stat(b.path("f")); err != nil { // the lookup
			t.Fatal(err)
		}
		replaceOnHost(t, root, "f", want)
		fd, err := openFd(b.path("f"), unix.O_RDONLY, 0)
		if err != nil {
			t.Fatalf("round %d: open after the replace: %v", i, err)
		}
		var st unix.Stat_t
		ferr := unix.Fstat(fd, &st)
		got, rerr := readAllFd(fd, b.path("f"))
		unix.Close(fd)
		if ferr != nil || rerr != nil || !bytes.Equal(got, want) || st.Size != int64(len(want)) {
			t.Fatalf("round %d: fstat %v (size %d), read %q %v, want %q", i, ferr, st.Size, got, rerr, want)
		}
	}
}

// A file rewritten in place on the host while a guest holds it open: fstat
// and reads through the fd see the new bytes; nothing answers ESTALE.
func TestAFileOverwrittenInPlaceWhileOpen(t *testing.T) {
	root, _, b := pair(t, Options{})
	p := filepath.Join(root, "f")
	if err := os.WriteFile(p, []byte("aaaa"), 0o644); err != nil {
		t.Fatal(err)
	}
	fd := mustOpen(t, b.path("f"), unix.O_RDONLY)
	defer unix.Close(fd)
	if err := os.WriteFile(p, []byte("bbbbbbbb"), 0o644); err != nil {
		t.Fatal(err)
	}
	b.sess.hub.Changed(root, []string{"f"})
	// The change's invalidation reaches the guest asynchronously, and an
	// open that found the guest's attributes current left them: an fstat
	// sees the change within statBound, as a stat without an open does.
	var st unix.Stat_t
	for deadline := time.Now().Add(statBound); ; {
		if err := unix.Fstat(fd, &st); err == nil && st.Size == 8 {
			break
		} else if time.Now().After(deadline) {
			t.Fatalf("fstat after an in-place rewrite, %v on: size %d, %v", statBound, st.Size, err)
		}
		time.Sleep(100 * time.Microsecond)
	}
	buf := make([]byte, 16)
	if n, err := unix.Pread(fd, buf, 0); err != nil || string(buf[:n]) != "bbbbbbbb" {
		t.Fatalf("read after an in-place rewrite: %q, %v", buf[:n], err)
	}
}

// A reader that opens, fstats and reads a file (what every Python open()
// does) while the host renames a new version over it every 20 ms (2.5 times
// the rate of a guest rewriting a file every 50 ms on another host) never
// sees ESTALE, and always reads a whole version.
func TestAReaderOfAFileTheHostKeepsReplacingNeverSeesESTALE(t *testing.T) {
	root, _, b := pair(t, Options{})
	replaceOnHost(t, root, "f", []byte("version 0000"))
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 1; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			tmp := filepath.Join(root, ".pt-repl.f.tmp")
			if os.WriteFile(tmp, []byte(fmt.Sprintf("version %04d", i%10000)), 0o644) != nil || os.Rename(tmp, filepath.Join(root, "f")) != nil {
				t.Error("replace on the host failed")
				return
			}
			b.sess.hub.Changed(root, []string{"f"})
			time.Sleep(20 * time.Millisecond)
		}
	}()
	var stale, staleOpen, other int
	for range 3000 {
		fd, err := openFd(b.path("f"), unix.O_RDONLY, 0)
		if err != nil {
			if errors.Is(err, unix.ESTALE) {
				staleOpen++
			} else {
				other++
			}
			continue
		}
		var st unix.Stat_t
		if err := unix.Fstat(fd, &st); err != nil {
			if errors.Is(err, unix.ESTALE) {
				stale++
			} else {
				other++
			}
		}
		got, err := readAllFd(fd, b.path("f"))
		unix.Close(fd)
		if err != nil || len(got) != len("version 0000") || !bytes.HasPrefix(got, []byte("version ")) {
			other++
		}
	}
	close(stop)
	wg.Wait()
	if stale+staleOpen != 0 || other != 0 {
		t.Fatalf("of 3000 open+fstat+read: %d ESTALE from open, %d from fstat, %d other failures", staleOpen, stale, other)
	}
}

// Saves by write-temp-and-rename that never pause (editors, git, package
// managers; here two peers and the host at once), while a third guest
// opens, fstats and reads the name: no open answers ESTALE, even with
// several replaces inside one open's lookup-and-open, and every read is a
// whole version.
func TestOpensDuringBackToBackRenameSavesNeverSeeESTALE(t *testing.T) {
	backToBackSaves(t)
}

// The same when the host file system cannot open the file the name was
// resolved to because the name moved on again (client2 answers ESTALE for
// an inode whose last name went): the open resolves again, still inside the
// guest's retry, and must not answer the guest ESTALE for it.
func TestOpensDuringSavesWhenTheHostOpenLosesTheRace(t *testing.T) {
	var n atomic.Int64
	hostOpen = func(p string, mode int, perm uint32) (int, error) {
		if n.Add(1)%2 == 0 {
			return -1, unix.ESTALE
		}
		return unix.Open(p, mode, perm)
	}
	defer func() { hostOpen = unix.Open }()
	backToBackSaves(t)
}

// The same when the host can never open the inode the name was resolved to
// (every save on another host lands before the open): the open goes by name
// in one step and gets the current file.
func TestOpensWhenTheResolvedFileCanNeverBeOpenedOnTheHost(t *testing.T) {
	hostOpen = func(p string, mode int, perm uint32) (int, error) { return -1, unix.ESTALE }
	defer func() { hostOpen = unix.Open }()
	backToBackSaves(t)
}

// The host opens a newer version than the one whose times were read before the
// open: the guest's pages of the older one do not stay.
func TestOpenGoesByTheTimesOfTheOpenedFile(t *testing.T) {
	root := t.TempDir()
	f := filepath.Join(root, "f")
	if err := os.WriteFile(f, []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	var save atomic.Bool
	hostOpen = func(p string, mode int, perm uint32) (int, error) {
		if save.Load() {
			if err := os.WriteFile(f, []byte("new"), 0o644); err != nil {
				t.Error(err)
			}
		}
		return unix.Open(p, mode, perm)
	}
	t.Cleanup(func() { hostOpen = unix.Open }) // once the guest is gone
	g := mountGuest(t, newTestHub(), Options{Root: root})
	for range 2 {
		if v, err := readFile(g.path("f")); string(v) != "old" {
			t.Fatal(string(v), err)
		}
	}
	notifyOff.Store(true)
	defer notifyOff.Store(false)
	save.Store(true)
	if v, err := readFile(g.path("f")); string(v) != "new" {
		t.Fatalf("the open read %q (%v)", v, err)
	}
}

// Without the times of the opened file nobody knows whether the guest's pages
// are its bytes: the open fails and does not go by the older times.
func TestAnOpenWhoseFileHasNoTimesFails(t *testing.T) {
	root := t.TempDir()
	f := filepath.Join(root, "f")
	if err := os.WriteFile(f, []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	var save atomic.Bool
	hostOpen = func(p string, mode int, perm uint32) (int, error) {
		if !save.Load() {
			return unix.Open(p, mode, perm)
		}
		if err := os.WriteFile(f, []byte("new"), 0o644); err != nil {
			t.Error(err)
		}
		return 1 << 20, nil // no descriptor: its fstat fails
	}
	t.Cleanup(func() { hostOpen = unix.Open }) // once the guest is gone
	g := mountGuest(t, newTestHub(), Options{Root: root})
	for range 2 {
		if v, err := readFile(g.path("f")); string(v) != "old" {
			t.Fatal(string(v), err)
		}
	}
	notifyOff.Store(true)
	defer notifyOff.Store(false)
	save.Store(true)
	fd, err := unix.Open(g.path("f"), unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err == nil {
		defer unix.Close(fd)
		b := make([]byte, 3)
		n, err := unix.Pread(fd, b, 0)
		t.Fatalf("opened, and read %q (%v)", b[:max(n, 0)], err)
	}
	save.Store(false)
	if v, err := readFile(g.path("f")); string(v) != "new" {
		t.Fatalf("the next open read %q (%v)", v, err)
	}
}

func backToBackSaves(t *testing.T) {
	root, a, b := pair(t, Options{})
	c := mountGuest(t, b.sess.hub, Options{Root: root})
	replaceOnHost(t, root, "f", []byte("version 0000"))
	stop := make(chan struct{})
	var wg sync.WaitGroup
	var saves [3]int
	save := func(k int, dir string, changed bool) {
		defer wg.Done()
		for i := 1; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			tmp := filepath.Join(dir, fmt.Sprintf(".f.tmp%d", k))
			if writeFile(tmp, []byte(fmt.Sprintf("version %04d", i%10000)), 0o644) != nil || os.Rename(tmp, filepath.Join(dir, "f")) != nil {
				t.Error("save failed")
				return
			}
			if changed { // the host's applier: a version per ms at most
				b.sess.hub.Changed(root, []string{"f"})
				time.Sleep(time.Millisecond)
			}
			saves[k]++
		}
	}
	wg.Add(3)
	go save(0, root, true)
	go save(1, a.mnt, false)
	go save(2, c.mnt, false)
	var staleOpen, staleStat, other int
	const opens = 3000
	for range opens {
		fd, err := openFd(b.path("f"), unix.O_RDONLY, 0)
		if err != nil {
			if errors.Is(err, unix.ESTALE) {
				staleOpen++
			} else {
				other++
			}
			continue
		}
		var st unix.Stat_t
		if err := unix.Fstat(fd, &st); err != nil {
			if errors.Is(err, unix.ESTALE) {
				staleStat++
			} else {
				other++
			}
		}
		got, err := readAllFd(fd, b.path("f"))
		unix.Close(fd)
		if err != nil || len(got) != len("version 0000") || !bytes.HasPrefix(got, []byte("version ")) {
			other++
		}
	}
	close(stop)
	wg.Wait()
	t.Logf("%d opens during %v saves", opens, saves)
	if staleOpen+staleStat != 0 || other != 0 {
		t.Fatalf("of %d open+fstat+read: %d ESTALE from open, %d from fstat, %d other failures", opens, staleOpen, staleStat, other)
	}
}

// The retry window is the path's as well as the thread's: a request of
// another guest thread for a path that was just answered ESTALE is served,
// so an open whose syscall already spent its one retry on an ESTALE that
// could not be tied to its thread does not get a second one; the window
// closes when an open of the path succeeds.
func TestTheStaleWindowCoversThePathForAnyThread(t *testing.T) {
	s := &Session{}
	ctx := func(pid uint32) context.Context { return &fuse.Context{Caller: fuse.Caller{Pid: pid}} }
	if retry, _, _ := s.secondStale(ctx(7), "d/f"); retry {
		t.Fatal("the first mismatch was served")
	}
	if retry, _, _ := s.secondStale(ctx(8), "d/f"); !retry {
		t.Fatal("another thread's mismatch of the same path inside the window was answered ESTALE")
	}
	if retry, _, _ := s.secondStale(ctx(8), "d/g"); retry {
		t.Fatal("another path was served")
	}
	s.staleDone(ctx(7), "d/f")
	if retry, _, _ := s.secondStale(ctx(9), "d/f"); retry {
		t.Fatal("served after the path's open succeeded")
	}
}
