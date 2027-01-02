package nodefs

import (
	"bytes"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// handoverLoad is what a guest keeps doing while its root is rerooted:
// readers and writers holding files open across the move, and ones that
// open, write or read, and close in a loop. Every write it counts as done
// was acknowledged; finish checks every one of them is in the files, and
// that no read came back short, empty or with an error.
type handoverLoad struct {
	g    *guest
	data []byte
	stop chan struct{}
	wg   sync.WaitGroup

	held []int // fds of the files held open

	mu   sync.Mutex
	errs []error

	reads, reopens, shortReads, emptyReads atomic.Int64
	logRecs, blkRecs, files                atomic.Int64
}

const (
	loadDataSize = 4 << 20
	loadRecLen   = 16
)

func loadData() []byte {
	b := make([]byte, loadDataSize)
	for i := range b {
		b[i] = byte(i*7 + i>>9)
	}
	return b
}

func logRec(i int64) []byte { return []byte(fmt.Sprintf("log %011d\n", i)) }
func blkRec(i int64) []byte { return []byte(fmt.Sprintf("blk %011d\n", i)) }

func (l *handoverLoad) fail(err error) {
	l.mu.Lock()
	if len(l.errs) < 20 {
		l.errs = append(l.errs, err)
	}
	l.mu.Unlock()
}

func (l *handoverLoad) stopped() bool {
	select {
	case <-l.stop:
		return true
	default:
		return false
	}
}

func (l *handoverLoad) loop(name string, fn func() error) {
	l.wg.Add(1)
	go func() {
		defer l.wg.Done()
		for !l.stopped() {
			if err := fn(); err != nil {
				l.fail(fmt.Errorf("%s: %w", name, err))
				return
			}
			time.Sleep(200 * time.Microsecond)
		}
	}()
}

// startHandoverLoad writes the data file and starts the load on g.
func startHandoverLoad(t *testing.T, g *guest) *handoverLoad {
	t.Helper()
	l := &handoverLoad{g: g, data: loadData(), stop: make(chan struct{})}
	if err := writeFile(g.path("data"), l.data, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(g.path("f"), 0o755); err != nil {
		t.Fatal(err)
	}

	// A reader holding the data file open, at random offsets.
	rfd, err := openFd(g.path("data"), unix.O_RDONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	rnd := rand.New(rand.NewSource(1))
	buf := make([]byte, 64<<10)
	l.loop("held reader", func() error {
		off := rnd.Int63n(int64(len(l.data) - len(buf)))
		n, err := unix.Pread(rfd, buf, off)
		if err != nil {
			return err
		}
		l.reads.Add(1)
		if n != len(buf) {
			l.shortReads.Add(1)
			return fmt.Errorf("read %d bytes at %d, want %d", n, off, len(buf))
		}
		if !bytes.Equal(buf, l.data[off:off+int64(n)]) {
			return fmt.Errorf("wrong bytes at %d", off)
		}
		return nil
	})

	// A reader opening, reading and closing the data file.
	l.loop("reopening reader", func() error {
		b, err := readFile(g.path("data"))
		if err != nil {
			return err
		}
		l.reopens.Add(1)
		switch {
		case len(b) == 0:
			l.emptyReads.Add(1)
			return errors.New("read 0 bytes of the data file")
		case len(b) != len(l.data):
			l.shortReads.Add(1)
			return fmt.Errorf("read %d bytes of the data file, want %d", len(b), len(l.data))
		case !bytes.Equal(b, l.data):
			return errors.New("wrong bytes in the data file")
		}
		return nil
	})

	// An appender holding the log open.
	afd, err := openFd(g.path("log"), unix.O_WRONLY|unix.O_CREAT|unix.O_APPEND, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	l.loop("held appender", func() error {
		i := l.logRecs.Load()
		if err := writeAllFd(afd, logRec(i)); err != nil {
			return err
		}
		l.logRecs.Add(1)
		return nil
	})

	// A writer holding a file open, at offsets of its own.
	wfd, err := openFd(g.path("blk"), unix.O_RDWR|unix.O_CREAT, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	l.loop("held writer", func() error {
		i := l.blkRecs.Load()
		if _, err := unix.Pwrite(wfd, blkRec(i), i*loadRecLen); err != nil {
			return err
		}
		l.blkRecs.Add(1)
		return nil
	})

	// A writer creating, writing and closing files.
	l.loop("file writer", func() error {
		i := l.files.Load()
		if err := writeFile(g.path(fmt.Sprintf("f/%06d", i)), logRec(i), 0o644); err != nil {
			return err
		}
		l.files.Add(1)
		return nil
	})

	l.held = []int{rfd, afd, wfd}
	t.Cleanup(func() {
		l.halt()
		for _, fd := range l.held {
			unix.Close(fd)
		}
	})
	return l
}

func (l *handoverLoad) halt() {
	select {
	case <-l.stop:
	default:
		close(l.stop)
	}
	l.wg.Wait()
}

// finish stops the load, closes the files it held, and checks everything
// it was told was written is there, as read through check (a path in the
// guest, or another mount of the same files).
func (l *handoverLoad) finish(t *testing.T, check func(string) string) {
	t.Helper()
	l.halt()
	for _, fd := range l.held {
		if err := unix.Close(fd); err != nil {
			t.Errorf("close a held file: %v", err)
		}
	}
	l.held = nil
	l.mu.Lock()
	for _, err := range l.errs {
		t.Error(err)
	}
	l.mu.Unlock()
	if n := l.shortReads.Load() + l.emptyReads.Load(); n != 0 {
		t.Errorf("%d short or empty reads", n)
	}
	l.verify(t, check)
	t.Logf("load: %d held reads, %d whole reads, %d appends, %d writes, %d files; 0 lost, %d short or empty reads",
		l.reads.Load(), l.reopens.Load(), l.logRecs.Load(), l.blkRecs.Load(), l.files.Load(), l.shortReads.Load()+l.emptyReads.Load())
}

// verify checks every acknowledged write is in the files, read through
// check.
func (l *handoverLoad) verify(t *testing.T, check func(string) string) {
	t.Helper()
	var want bytes.Buffer
	for i := int64(0); i < l.logRecs.Load(); i++ {
		want.Write(logRec(i))
	}
	if got, err := os.ReadFile(check("log")); err != nil {
		t.Error(err)
	} else if !bytes.Equal(got, want.Bytes()) {
		t.Errorf("log: %d bytes, want %d (%d acknowledged appends)", len(got), want.Len(), l.logRecs.Load())
	}
	want.Reset()
	for i := int64(0); i < l.blkRecs.Load(); i++ {
		want.Write(blkRec(i))
	}
	if got, err := os.ReadFile(check("blk")); err != nil {
		t.Error(err)
	} else if !bytes.Equal(got, want.Bytes()) {
		t.Errorf("blk: %d bytes, want %d (%d acknowledged writes)", len(got), want.Len(), l.blkRecs.Load())
	}
	for i := int64(0); i < l.files.Load(); i++ {
		p := check(fmt.Sprintf("f/%06d", i))
		if got, err := os.ReadFile(p); err != nil || !bytes.Equal(got, logRec(i)) {
			t.Errorf("%s: %q, %v", p, got, err)
			break
		}
	}
}

// bindMount mounts src at a new directory: another mount of the same files
// (same inode numbers), as a new shared-volume client is to the old one.
func bindMount(t *testing.T, src string) string {
	t.Helper()
	dst := t.TempDir()
	if err := unix.Mount(src, dst, "", unix.MS_BIND, ""); err != nil {
		t.Skipf("bind mount: %v", err)
	}
	t.Cleanup(func() { unix.Unmount(dst, unix.MNT_DETACH) })
	return dst
}

// A root rerooted onto another mount of the same files while a guest reads
// and writes through files it holds open: nothing is lost or short, the
// session goes on, and nothing is left on the old mount, which then
// unmounts without MNT_DETACH.
func TestRerootMovesALiveSessionOffTheOldMount(t *testing.T) {
	needFuse(t)
	files := t.TempDir()
	a, b := bindMount(t, files), bindMount(t, files)
	hub := newTestHub()
	g := mountGuest(t, hub, Options{Root: a})
	load := startHandoverLoad(t, g)

	// A directory listing in progress across the move.
	for i := 0; i < 300; i++ {
		if err := os.WriteFile(filepath.Join(files, fmt.Sprintf("e%03d", i)), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	dir := openFile(t, g.path(""), os.O_RDONLY)
	defer dir.Close()
	first, err := dir.Readdirnames(10)
	if err != nil {
		t.Fatal(err)
	}

	time.Sleep(500 * time.Millisecond)
	st, err := hub.Reroot(a, b, 10*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("reroot: %+v", st)
	if st.Sessions != 1 || st.Moved < 3 || st.Kept != 0 {
		t.Errorf("reroot moved %+v, want 1 session and the 3 held files", st)
	}
	// Nothing of the guest's is on the old mount any more.
	if err := unix.Unmount(a, 0); err != nil {
		t.Fatalf("the old mount is still busy after the reroot: %v", err)
	}
	time.Sleep(500 * time.Millisecond)

	rest, err := dir.Readdirnames(-1)
	if err != nil {
		t.Fatalf("readdir across the reroot: %v", err)
	}
	seen := map[string]int{}
	for _, n := range append(first, rest...) {
		seen[n]++
	}
	for i := 0; i < 300; i++ {
		if n := seen[fmt.Sprintf("e%03d", i)]; n != 1 {
			t.Errorf("e%03d listed %d times", i, n)
		}
	}

	// A resume after the move, with a grant that names the new path, finds
	// the same session.
	grants.Store(g.peer, []Attachment{{ID: g.sess.attachID, Options: Options{Root: b}}})
	dials := g.link.dials.Load()
	g.link.kill(false)
	deadline := time.Now().Add(10 * time.Second)
	for g.link.dials.Load() == dials && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(300 * time.Millisecond)

	load.finish(t, func(p string) string { return filepath.Join(files, p) })
	if hub.Sessions() != 1 {
		t.Errorf("%d sessions after the resume, want the one", hub.Sessions())
	}
}

// The new mount hears of a file that the guest has just made a moment later: it is
// moved all the same. One that does not come stays on the old mount, after a while.
func TestRerootLooksAgainForAFileJustMade(t *testing.T) {
	needFuse(t)
	files := t.TempDir()
	old, next := filepath.Join(files, "old"), filepath.Join(files, "next") // one file system: a link has the same inode number
	for _, d := range []string{old, next} {
		if err := os.Mkdir(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	a, b := bindMount(t, old), bindMount(t, next)
	hub := newTestHub()
	g := mountGuest(t, hub, Options{Root: a})
	made := openFile(t, g.path("made"), os.O_RDWR|os.O_CREATE)
	defer made.Close()
	never := openFile(t, g.path("never"), os.O_RDWR|os.O_CREATE)
	defer never.Close()
	for _, f := range []*os.File{made, never} {
		if _, err := f.WriteString("before"); err != nil {
			t.Fatal(err)
		}
	}
	linked := make(chan error, 1)
	time.AfterFunc(100*time.Millisecond, func() { linked <- os.Link(filepath.Join(old, "made"), filepath.Join(next, "made")) })
	t0 := time.Now()
	st, err := hub.Reroot(a, b, 10*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if err := <-linked; err != nil {
		t.Fatal(err)
	}
	if took := time.Since(t0); st.Moved != 1 || st.Kept != 1 || took > lateNameMax+2*time.Second {
		t.Errorf("reroot in %v: %+v, want one file moved and one kept", took, st)
	}
	for _, f := range []*os.File{made, never} {
		if _, err := f.WriteString(" after"); err != nil {
			t.Error(err)
		}
	}
	made.Close()
	never.Close()
	for _, p := range []string{filepath.Join(next, "made"), filepath.Join(old, "never")} {
		if got, err := os.ReadFile(p); err != nil || string(got) != "before after" {
			t.Errorf("%s: %q, %v", p, got, err)
		}
	}
}

// A file the guest unlinked while holding it open exists only on the old
// mount: it stays there, readable, and the old mount stays busy until the
// guest closes it.
func TestRerootKeepsAnUnlinkedOpenFileOnTheOldMount(t *testing.T) {
	needFuse(t)
	files := t.TempDir()
	a, b := bindMount(t, files), bindMount(t, files)
	hub := newTestHub()
	g := mountGuest(t, hub, Options{Root: a})
	if err := writeFile(g.path("tmp"), []byte("scratch"), 0o644); err != nil {
		t.Fatal(err)
	}
	fd, err := openFd(g.path("tmp"), unix.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(g.path("tmp")); err != nil {
		t.Fatal(err)
	}
	t0 := time.Now()
	st, err := hub.Reroot(a, b, 10*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if took := time.Since(t0); st.Kept != 1 || st.Moved != 0 || took > lateNameMax {
		t.Errorf("reroot in %v: %+v, want the unlinked file kept, and not looked for again", took, st)
	}
	buf := make([]byte, 16)
	if n, err := unix.Pread(fd, buf, 0); err != nil || string(buf[:n]) != "scratch" {
		t.Fatalf("read the unlinked file after the reroot: %q, %v", buf[:n], err)
	}
	if err := unix.Unmount(a, 0); err != unix.EBUSY {
		t.Fatalf("unmount of the old mount with the kept file open: %v, want EBUSY", err)
	}
	unix.Close(fd)
	deadline := time.Now().Add(5 * time.Second)
	for {
		err := unix.Unmount(a, 0)
		if err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the old mount is still busy after the guest closed the kept file: %v", err)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := writeFile(g.path("after"), []byte("ok"), 0o644); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(filepath.Join(files, "after")); err != nil || string(b) != "ok" {
		t.Fatalf("a write after the reroot: %q, %v", b, err)
	}
}

// A reroot onto a path that cannot be opened changes nothing.
func TestRerootOntoAMissingRootChangesNothing(t *testing.T) {
	needFuse(t)
	files := t.TempDir()
	a := bindMount(t, files)
	hub := newTestHub()
	g := mountGuest(t, hub, Options{Root: a})
	if _, err := hub.Reroot(a, filepath.Join(t.TempDir(), "missing"), time.Second); err == nil {
		t.Fatal("reroot onto a missing root succeeded")
	}
	if err := writeFile(g.path("x"), []byte("still here"), 0o644); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(filepath.Join(files, "x")); err != nil || string(b) != "still here" {
		t.Fatalf("%q, %v", b, err)
	}
}
