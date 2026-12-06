package nodefs

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"
	"golang.org/x/sys/unix"
)

// The record of what the guest may hold (attr_linux.go sentAttrs): an open
// trusts it only when every reply since the last invalidation agreed and
// the stamp is settled, and a reply that read the attributes before an open
// left them, and disagrees with them, is stale. That is per node.
func TestSentAttrsRecord(t *testing.T) {
	s := &Session{}
	a := fuse.Attr{Ino: 7, Size: 10, Mode: syscall.S_IFREG | 0o644, Nlink: 1, Ctime: 5}
	cur := keyOfAttr(&a)
	if s.guestHas(1, cur, true) {
		t.Fatal("nothing recorded, but trusted")
	}
	s.noteAttrs(1, &a, s.attrStart())
	s.noteAttrs(1, &a, s.attrStart())
	if s.guestHas(1, cur, false) {
		t.Fatal("unsettled stamp trusted")
	}
	b := a
	b.Size = 11
	if s.guestHas(1, keyOfAttr(&b), true) {
		t.Fatal("trusted although the file changed since")
	}
	// Replies being made while an open leaves the attributes: one about
	// node 1 that read older ones, one about node 3, one that read the same.
	early, other, same := s.attrStart(), s.attrStart(), s.attrStart()
	s.noteAttrs(3, &b, s.attrStart())
	if !s.guestHas(1, cur, true) {
		t.Fatal("one stamp recorded twice, not trusted (with replies about it in flight)")
	}
	if !s.guestHas(3, keyOfAttr(&b), true) {
		t.Fatal("node 3 not trusted while replies about node 1 are in flight")
	}
	if s.noteAttrs(1, &a, same) {
		t.Fatal("a reply carrying the attributes the open left is stale")
	}
	if s.noteAttrs(3, &b, other) {
		t.Fatal("node 3's reply stale")
	}
	if !s.noteAttrs(1, &b, early) {
		t.Fatal("a reply that read other attributes before the open left them is not stale")
	}
	if s.guestHas(1, cur, true) {
		t.Fatal("trusted after a stale reply")
	}
	if s.noteAttrs(1, &b, s.attrStart()) || !s.guestHas(1, keyOfAttr(&b), true) {
		t.Fatal("the record did not restart after a stale reply")
	}
	late := s.attrStart() // after that open: never stale
	if s.noteAttrs(1, &a, late) {
		t.Fatal("a reply begun after the open is stale")
	}
	if s.guestHas(1, cur, true) || s.guestHas(1, keyOfAttr(&b), true) {
		t.Fatal("trusted after two different replies")
	}
	s.forgetAttrs(1)
	s.noteAttrs(1, &b, s.attrStart())
	if !s.guestHas(1, keyOfAttr(&b), true) {
		t.Fatal("not trusted after the record restarted")
	}
	if !s.unknownAttrs(1, late) {
		t.Fatal("a STATX begun before the open left the attributes is not stale")
	}
	s.unknownAttrs(1, s.attrStart())
	if s.guestHas(1, keyOfAttr(&b), true) {
		t.Fatal("trusted after a STATX reply")
	}
	d := fuse.Attr{Mode: syscall.S_IFDIR | 0o755}
	s.noteAttrs(2, &d, s.attrStart())
	if s.guestHas(2, keyOfAttr(&d), true) {
		t.Fatal("a directory is recorded")
	}
}

// A cold read (LOOKUP, OPEN, fstat, READ) of files nobody changes keeps
// the attributes the LOOKUP brought: the open sends no invalidation and
// the fstat after it needs no GETATTR, at least while the guest's clock
// tick lasts (most of the time).
func TestColdReadKeepsTheLookupsAttributes(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	const n = 300
	for i := 0; i < n; i++ {
		if err := os.WriteFile(filepath.Join(root, fmt.Sprintf("f%d", i)), bytes.Repeat([]byte{'a' + byte(i%26)}, 100+i), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(20 * time.Millisecond) // settled
	g := mountGuest(t, newTestHub(), Options{Root: root})
	before := g.sess.ch.opsSnapshot()
	skips := g.sess.attrSkips.Load()
	for i := 0; i < n; i++ {
		p := g.path(fmt.Sprintf("f%d", i))
		fd, err := openFd(p, unix.O_RDONLY, 0)
		if err != nil {
			t.Fatal(err)
		}
		var st unix.Stat_t
		if err := unix.Fstat(fd, &st); err != nil {
			t.Fatal(err)
		}
		got, err := readAllFd(fd, p)
		unix.Close(fd)
		if err != nil {
			t.Fatal(err)
		}
		if st.Size != int64(100+i) || len(got) != 100+i || got[0] != 'a'+byte(i%26) {
			t.Fatalf("f%d: fstat size %d, read %d bytes", i, st.Size, len(got))
		}
	}
	after := g.sess.ch.opsSnapshot()
	getattrs := after[3] - before[3]
	kept := g.sess.attrSkips.Load() - skips
	t.Logf("%d cold reads: %d GETATTR, %d opens kept the attributes", n, getattrs, kept)
	if kept < n/2 || getattrs > n/2 {
		t.Fatalf("%d opens kept the attributes and %d GETATTRs were sent, want most opens to keep them", kept, getattrs)
	}
}

// A change made on the host with no notification to the guest (as a write
// from another host of a shared volume arrives) is seen by the guest's
// next open: its size by fstat, its bytes by read. B looks the file up or
// stats it just before, so it holds the old attributes when it opens, and
// a third goroutine keeps stat'ing so replies with attributes are in
// flight at random moments.
func TestAnOpenSeesAHostChangeTheGuestWasNotToldOf(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	g := mountGuest(t, newTestHub(), Options{Root: root})
	host := filepath.Join(root, "f")
	if err := os.WriteFile(host, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	var stop atomic.Bool
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		var st unix.Stat_t
		for !stop.Load() {
			unix.Stat(g.path("f"), &st)
			time.Sleep(50 * time.Microsecond)
		}
	}()
	defer func() { stop.Store(true); wg.Wait() }()
	for i := 0; i < 400; i++ {
		var st unix.Stat_t
		if err := unix.Stat(g.path("f"), &st); err != nil { // the guest holds the old attributes
			t.Fatal(err)
		}
		// Same length on even rounds (only the times change), another
		// length on odd ones.
		want := []byte(fmt.Sprintf("%0*d", 100+(i%2)*(i%37), i))
		if err := os.WriteFile(host, want, 0o644); err != nil {
			t.Fatal(err)
		}
		if i%3 == 0 {
			time.Sleep(time.Duration(i%5) * time.Millisecond) // settled or not
		}
		p := g.path("f")
		fd, err := openFd(p, unix.O_RDONLY, 0)
		if err != nil {
			t.Fatal(err)
		}
		if err := unix.Fstat(fd, &st); err != nil {
			t.Fatal(err)
		}
		got, err := readAllFd(fd, p)
		unix.Close(fd)
		if err != nil {
			t.Fatal(err)
		}
		if st.Size != int64(len(want)) || !bytes.Equal(got, want) {
			t.Fatalf("round %d: fstat size %d, read %q; want %d bytes %q", i, st.Size, got, len(want), want)
		}
	}
}

// Readers of different files in parallel keep the attributes their lookups
// brought: what an open checks for in-flight replies is per file, so the
// lookups of the other readers do not make it invalidate.
func TestParallelReadersKeepTheirAttributes(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	const readers, per = 8, 100
	for r := 0; r < readers; r++ {
		os.Mkdir(filepath.Join(root, fmt.Sprint(r)), 0o755)
		for i := 0; i < per; i++ {
			if err := os.WriteFile(filepath.Join(root, fmt.Sprint(r), fmt.Sprintf("f%d", i)), bytes.Repeat([]byte{'a'}, 100+i), 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	time.Sleep(20 * time.Millisecond) // settled
	g := mountGuest(t, newTestHub(), Options{Root: root})
	skips := g.sess.attrSkips.Load()
	var wg sync.WaitGroup
	for r := 0; r < readers; r++ {
		wg.Add(1)
		go func(r int) {
			defer wg.Done()
			for i := 0; i < per; i++ {
				p := g.path(filepath.Join(fmt.Sprint(r), fmt.Sprintf("f%d", i)))
				fd, err := openFd(p, unix.O_RDONLY, 0)
				if err != nil {
					t.Error(err)
					return
				}
				got, err := readAllFd(fd, p)
				unix.Close(fd)
				if err != nil || len(got) != 100+i {
					t.Errorf("%s: read %d bytes, %v", p, len(got), err)
					return
				}
			}
		}(r)
	}
	wg.Wait()
	kept := g.sess.attrSkips.Load() - skips
	t.Logf("%d parallel cold reads: %d opens kept the attributes", readers*per, kept)
	if kept < readers*per*9/10 {
		t.Fatalf("%d of %d opens kept the attributes, want nearly all", kept, readers*per)
	}
}
