package nodefs

import (
	"bytes"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// sharedFile is a file of ten pages of A with one guest's cached page 8 of it,
// open in the guest twice, and on the host.
type sharedFile struct {
	g             *guest
	p             string
	fd, fd2, host int
}

const page8 = 8 * 4096

func newSharedFile(t *testing.T, cfg Config) *sharedFile {
	t.Helper()
	needFuse(t)
	root := t.TempDir()
	l := &sharedFile{g: mountGuest(t, newTestHub(cfg), Options{Root: root}), p: filepath.Join(root, "f")}
	if err := os.WriteFile(l.p, bytes.Repeat([]byte("A"), 10*4096), 0o644); err != nil {
		t.Fatal(err)
	}
	open := func(p string) int {
		fd, err := openFd(p, unix.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { unix.Close(fd) })
		return fd
	}
	l.host, l.fd, l.fd2 = open(l.p), open(l.g.path("f")), open(l.g.path("f"))
	for _, fd := range []int{l.fd, l.fd2} {
		if err := unix.Fadvise(fd, 0, 0, unix.FADV_RANDOM); err != nil {
			t.Fatal(err)
		}
	}
	l.reads(t, 'A')
	return l
}

// reads checks what the guest reads of page 8.
func (l *sharedFile) reads(t *testing.T, want byte) {
	t.Helper()
	b := []byte{0}
	if _, err := unix.Pread(l.fd, b, page8); err != nil || b[0] != want {
		t.Errorf("the guest reads %q, %v; want %q", b, err, want)
	}
}

// write is another writer's change of page 8, on the host.
func (l *sharedFile) write(t *testing.T, c byte) {
	t.Helper()
	if _, err := unix.Pwrite(l.host, []byte{c}, page8); err != nil {
		t.Error(err)
	}
}

// lock takes the guest's lock and sends what came of it.
func (l *sharedFile) lock() <-chan error {
	c := make(chan error, 1)
	go func() {
		c <- unix.FcntlFlock(uintptr(l.fd), unix.F_OFD_SETLKW, &unix.Flock_t{Type: unix.F_WRLCK, Len: 1})
	}()
	return c
}

func granted(t *testing.T, c <-chan error) {
	t.Helper()
	select {
	case err := <-c:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("no lock after 30 s")
	}
}

// holdRead makes the guest read page 0 through its second handle and holds the
// READ on the host until release is called: a notification for the file's pages
// waits for it in the guest's kernel.
func (l *sharedFile) holdRead(t *testing.T) (release func()) {
	t.Helper()
	s := l.g.sess
	var held *file
	s.filesMu.Lock()
	for f := range s.files { // the handle opened last has the highest host fd
		if h := f.cur.Load(); held == nil || h.f.Fd() > held.cur.Load().f.Fd() {
			held = f
		}
	}
	s.filesMu.Unlock()
	held.io.Lock()
	const opRead = 15
	before, done := s.Requests(opRead), make(chan struct{})
	go func() {
		defer close(done)
		unix.Pread(l.fd2, make([]byte, 1), 0)
	}()
	waitFor(t, "the READ", 5*time.Second, func() bool { return s.Requests(opRead) > before })
	return sync.OnceFunc(func() { held.io.Unlock(); <-done })
}

// The guest's kernel can take long to drop its pages: one may wait for a READ.
// The grant waits for that too, however long.
func TestLockGrantWaitsForTheDrop(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	l := newSharedFile(t, Config{})
	release := l.holdRead(t)
	defer release()
	l.write(t, 'B')
	time.AfterFunc(time.Second, release)
	granted(t, l.lock())
	l.reads(t, 'B')
}

// While a grant waits for the guest to drop its pages, the answer to another
// lock request must not stand in the way of the READ that the drop waits for.
func TestLockAnswerHoldsUpNoRead(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	l := newSharedFile(t, Config{})
	release := l.holdRead(t)
	defer release()
	l.write(t, 'B')
	c := l.lock()
	time.Sleep(50 * time.Millisecond) // the drop waits for the READ
	other := make(chan error, 1)
	go func() {
		other <- unix.FcntlFlock(uintptr(l.fd2), unix.F_OFD_SETLK, &unix.Flock_t{Type: unix.F_UNLCK, Start: 5, Len: 1})
	}()
	time.Sleep(50 * time.Millisecond) // it is answered on the host
	t0 := time.Now()
	release()
	if d := time.Since(t0); d > 250*time.Millisecond {
		t.Errorf("the READ took %v more", d)
	}
	granted(t, c)
	granted(t, other)
	l.reads(t, 'B')
}

// A guest away while its lock is granted has the grant once it is back, and its
// pages must be gone then too, though what was sent meanwhile is lost.
func TestLockGrantedWhileTheGuestIsAway(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	l := newSharedFile(t, Config{})
	lockPart0(t, l.host, unix.F_WRLCK)
	c := l.lock()
	time.Sleep(50 * time.Millisecond) // it waits on the host
	l.g.link.down.Store(true)
	l.g.link.kill(false)
	waitFor(t, "the cut", 5*time.Second, func() bool { return !l.g.sess.Attached() })
	l.write(t, 'B')
	lockPart0(t, l.host, unix.F_UNLCK)
	time.Sleep(50 * time.Millisecond) // it is granted on the host
	l.g.link.down.Store(false)
	granted(t, c)
	l.reads(t, 'B')
}

// A guest away for longer than its session waits loses its locks, the one it
// was just granted too. It must not be told it has that one.
func TestLockGrantOfADormantGuestIsTakenAgain(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	l := newSharedFile(t, Config{Linger: 50 * time.Millisecond})
	lockPart0(t, l.host, unix.F_WRLCK)
	c := l.lock()
	time.Sleep(50 * time.Millisecond)
	l.g.link.down.Store(true)
	l.g.link.kill(false)
	lockPart0(t, l.host, unix.F_UNLCK)
	waitFor(t, "dormancy", 5*time.Second, l.g.sess.Dormant)
	lockPart0(t, l.host, unix.F_WRLCK) // another writer's turn
	l.g.link.down.Store(false)
	time.Sleep(200 * time.Millisecond)
	select {
	case err := <-c:
		t.Fatalf("the guest has the lock another writer holds (%v)", err)
	default:
	}
	l.write(t, 'B')
	lockPart0(t, l.host, unix.F_UNLCK)
	granted(t, c)
	l.reads(t, 'B')
	if err := unix.FcntlFlock(uintptr(l.host), unix.F_OFD_SETLK, &unix.Flock_t{Type: unix.F_WRLCK, Len: 1}); err != unix.EAGAIN {
		t.Errorf("another writer's lock while the guest holds it: %v, want EAGAIN", err)
	}
}

// The same for a guest whose files move to another mount of the volume while it
// waits for a lock: the one it gets on the old mount goes with that.
func TestLockGrantAcrossARerootIsTakenAgain(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	needFuse(t)
	files := t.TempDir()
	a, b := bindMount(t, files), bindMount(t, files)
	hub := newTestHub()
	l := &sharedFile{g: mountGuest(t, hub, Options{Root: a})}
	p := filepath.Join(files, "f")
	if err := os.WriteFile(p, bytes.Repeat([]byte("A"), 10*4096), 0o644); err != nil {
		t.Fatal(err)
	}
	l.host, l.fd = mustOpen(t, p, unix.O_RDWR), mustOpen(t, l.g.path("f"), unix.O_RDWR)
	defer unix.Close(l.host)
	defer unix.Close(l.fd)
	l.reads(t, 'A')
	lockPart0(t, l.host, unix.F_WRLCK)
	c := l.lock()
	time.Sleep(50 * time.Millisecond) // it waits on the host
	if st, err := hub.Reroot(a, b, 10*time.Second); err != nil || st.Moved != 1 {
		t.Fatalf("reroot: %+v, %v", st, err)
	}
	l.write(t, 'B')
	lockPart0(t, l.host, unix.F_UNLCK)
	granted(t, c)
	l.reads(t, 'B')
	if err := unix.FcntlFlock(uintptr(l.host), unix.F_OFD_SETLK, &unix.Flock_t{Type: unix.F_WRLCK, Len: 1}); err != unix.EAGAIN {
		t.Errorf("another writer's lock while the guest holds it: %v, want EAGAIN", err)
	}
}

// A question asked before a notification went out says nothing about it, also
// when both are under way at the same moment.
func TestAnAnswerCoversOnlyWhatWasSentBefore(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	l := newSharedFile(t, Config{})
	release := l.holdRead(t)
	defer release()
	s := l.g.sess
	n := s.known("f")
	if n == nil {
		t.Fatal("no node")
	}
	s.note(func() {
		if !s.notesIn(n) { // another program's
			t.Error("no answer")
		}
		n.NotifyContent(0, 0) // waits for the page that is being read
	})
	in := make(chan bool, 1)
	go func() { in <- s.notesIn(n) }()
	select {
	case <-in:
		t.Error("the notification counts as done while the page is there")
	case <-time.After(200 * time.Millisecond):
		release()
		if !<-in {
			t.Error("no answer")
		}
	}
}
