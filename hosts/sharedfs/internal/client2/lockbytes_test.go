package client2

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/netfault"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A mount is cut off with bytes written under a lock and not published. Its
// lock expires, and another mount may lock the file and change it. When the
// mount is back, its bytes must not undo that change: they go. The program is
// told that it lost the lock, whether they went or not. Nothing else goes: not what was written without a lock,
// and not a byte if nobody else has changed the file.
func TestBytesWrittenUnderAnExpiredLock(t *testing.T) {
	e := newLockHost(t)
	a, px := e.host("hostA", true)
	b, _ := e.host("hostB", false)
	lockAt := func(h *handle, owner uint64) syscall.Errno { return h.Setlkw(bg, owner, posixW(0, 9), 0) }
	type tcase struct {
		name   string
		size   int                // of the file, all '.'
		write  func(h *handle)    // by a program on A, under the lock
		plain  func(h *handle)    // by another program on A, without a lock, after it
		unlock bool               // the program on A unlocks while it is cut off
		after  func(h *handle)    // by the first program on A again
		other  func(h *handle)    // by a program on B, under the lock ("nil": it takes none)
		holds  bool               // B still has the lock when A is back
		want   func(f []byte)     // what the file has to be, from its '.' start
		end    int                // and its size (0: unchanged)
		eio    bool               // the program on A is told
		whole  bool               // though none of its bytes went
		ino    uint64             //
		h, h2  *handle            //
		unl    chan syscall.Errno //
	}
	at := func(s string, off int) func([]byte) { return func(f []byte) { copy(f[off:], s) } }
	put := func(s string, off int64) func(*handle) {
		return func(h *handle) {
			if _, errno := h.Write(bg, []byte(s), off); errno != 0 {
				t.Errorf("write: %v", errno)
			}
		}
	}
	rewrite := func(h *handle) {
		if err := h.fd.truncateBy(h, 0); err != nil {
			t.Error(err)
		}
		put("short", 0)(h)
	}
	cut := func(n int64) func(*handle) {
		return func(h *handle) {
			if err := h.fd.truncateBy(h, n); err != nil {
				t.Error(err)
			}
		}
	}
	none := func(*handle) {}
	const big = 3<<20 + 5000
	var cases []*tcase
	for _, sz := range []int{100, 200 << 10, big} {
		n := map[int]string{100: "small ", 200 << 10: "one chunk ", big: "four chunks "}[sz]
		far := int64(sz - 40)
		cases = append(cases,
			&tcase{name: n + "changed", size: sz, write: put("AAAA", 0), other: put("BBBB", 0), want: at("BBBB", 0), eio: true},
			&tcase{name: n + "changed elsewhere", size: sz, write: put("AAAA", 0), other: put("BBBB", far), want: at("BBBB", int(far)), eio: true},
			&tcase{name: n + "changed beside bytes without a lock", size: sz, write: put("AAAA", 0), plain: put("PPPP", 20), other: put("BBBB", 0),
				want: func(f []byte) { copy(f, "BBBB"); copy(f[20:], "PPPP") }, eio: true},
			&tcase{name: n + "written over without a lock, changed elsewhere", size: sz, write: put("AAAA", 0), plain: put("PPPP", 0), other: put("BBBB", far),
				want: func(f []byte) { copy(f, "PPPP"); copy(f[far:], "BBBB") }, eio: true, whole: true},
			&tcase{name: n + "half written over without a lock, changed", size: sz, write: put("AAAA", 0), plain: put("PP", 2), other: put("BBBB", 0), want: at("BBPP", 0), eio: true},
			&tcase{name: n + "written over without a lock and once more with it, changed", size: sz, plain: put("PPPP", 0), other: put("BBBB", 0), want: at("BBPP", 0), eio: true,
				write: put("AAAA", 0), after: put("AA", 0)},
			&tcase{name: n + "rewritten from nothing, cut without a lock", size: sz, write: rewrite, plain: cut(3), other: put("BBBB", 0), want: at("BBB", 0), eio: true, whole: true, end: 3},
			&tcase{name: n + "cut without a lock, then written", size: sz, plain: cut(50), after: put("AAAA", 60), write: none, other: put("BBBB", 0), want: at("BBBB", 0), eio: true, end: 50},
			&tcase{name: n + "cut, changed elsewhere", size: sz, write: cut(10), other: put("BBBB", far), want: at("BBBB", int(far)), eio: true},
			&tcase{name: n + "rewritten from nothing, changed elsewhere", size: sz, write: rewrite, other: put("BBBB", far), want: at("BBBB", int(far)), eio: true},
			&tcase{name: n + "changed, unlocked while cut off", size: sz, write: put("AAAA", 0), unlock: true, other: put("BBBB", 0), want: at("BBBB", 0), eio: true},
			&tcase{name: n + "rewritten from nothing", size: sz, write: rewrite, other: put("BBBB", 0), want: at("BBBB", 0), eio: true},
			&tcase{name: n + "made longer", size: sz, write: put("AAAA", int64(sz)+10), other: put("BBBB", 0), want: at("BBBB", 0), eio: true},
			&tcase{name: n + "locked, not changed", size: sz, write: put("AAAA", 0), other: none, want: at("AAAA", 0), eio: true, whole: true},
			&tcase{name: n + "locked still, not changed", size: sz, write: put("AAAA", 0), other: none, holds: true, want: at("", 0), eio: true},
			&tcase{name: n + "left alone", size: sz, write: put("AAAA", 0), want: at("AAAA", 0), eio: true, whole: true},
			&tcase{name: n + "left alone, unlocked while cut off", size: sz, write: put("AAAA", 0), unlock: true, want: at("AAAA", 0), eio: true, whole: true},
		)
	}
	for i, c := range cases {
		name := strings.ReplaceAll(strings.ReplaceAll(c.name, " ", "-"), ",", "")
		ino, errno := b.LibCreateFile(1, name, bytes.Repeat([]byte("."), c.size))
		if errno != 0 {
			t.Fatal(errno)
		}
		if errno := b.flushFor(ino); errno != 0 {
			t.Fatal(errno)
		}
		c.ino, c.h, c.h2 = ino, openH(t, a, ino), openH(t, a, ino)
		if errno := lockAt(c.h, uint64(100+i)); errno != 0 {
			t.Fatalf("%s: lock: %v", c.name, errno)
		}
	}
	for _, c := range cases {
		if _, errno := c.h.Read(bg, make([]byte, c.size), 0); errno != 0 { // A has all of it
			t.Fatal(errno)
		}
		c.write(c.h)
		if c.plain != nil {
			c.plain(c.h2)
		}
		if c.after != nil {
			c.after(c.h)
		}
	}
	gone := crash(px, false)
	for i, c := range cases {
		if c.unlock {
			c.unl = make(chan syscall.Errno, 1)
			go func() { c.unl <- c.h.Setlk(bg, uint64(100+i), posixU(0, 9), 0) }()
		}
	}
	for i, c := range cases {
		if c.other == nil {
			continue
		}
		h := openH(t, b, c.ino)
		if errno := lockAt(h, uint64(200+i)); errno != 0 {
			t.Fatalf("%s: the other mount's lock: %v", c.name, errno)
		}
		c.other(h)
		if c.holds {
			defer closeH(h, uint64(200+i))
			continue
		}
		if errno := h.Setlk(bg, uint64(200+i), posixU(0, 9), 0); errno != 0 {
			t.Fatalf("%s: the other mount's unlock: %v", c.name, errno)
		}
		closeH(h)
	}
	if d := time.Since(gone); d < e.ttl+time.Second {
		time.Sleep(e.ttl + time.Second - d) // every lock of A has expired
	}
	t.Logf("cut off for %v", time.Since(gone).Round(100*time.Millisecond))
	px.Heal()
	for _, c := range cases {
		// each is published by the first who asks, and the one who wrote the
		// bytes is told whoever that was
		if errno := c.h2.Flush(bg); errno != 0 && c.unl == nil {
			t.Errorf("%s: close of a file nothing was lost through: %v", c.name, errno)
		}
		var told []syscall.Errno
		if c.unl != nil {
			told = append(told, <-c.unl)
		}
		told = append(told, c.h.Flush(bg))
		if got := told[len(told)-1] == syscall.EIO; got != c.eio {
			t.Errorf("%s: the program is told %v, want EIO %v", c.name, told, c.eio)
		}
		if c.eio {
			if errno := c.h.Fsync(bg, 0); errno != syscall.EIO {
				t.Errorf("%s: fsync: %v, want EIO", c.name, errno)
			}
			if errno := c.h.Setlk(bg, 300, posixW(0, 9), 0); errno != syscall.EIO {
				t.Errorf("%s: the next lock: %v, want EIO", c.name, errno)
			}
		}
		if c.unl == nil {
			if errno := c.h2.Fsync(bg, 0); errno != 0 {
				t.Errorf("%s: fsync of a file nothing was lost through: %v", c.name, errno)
			}
		}
	}
	lost := map[uint64]int{}
	for _, l := range a.Losses() {
		if l.Op != wire2.OPublish || l.Size == 0 && !strings.Contains(l.Reason, "lock") {
			t.Errorf("reported: %+v", l)
		}
		lost[l.Ino]++
	}
	end := time.Now().Add(5 * time.Second) // until then every mount has heard of every change
	for _, c := range cases {
		want := bytes.Repeat([]byte("."), c.size)
		c.want(want)
		if c.end > 0 {
			want = want[:c.end]
		}
		for _, m := range []*Client{a, b} {
			fd, err := m.file(c.ino)
			if err != nil {
				t.Fatal(err)
			}
			got := make([]byte, c.size+100)
			var n int
			for ; ; time.Sleep(20 * time.Millisecond) {
				if n, err = fd.read(got, 0); err != nil {
					t.Fatalf("%s: read: %v", c.name, err)
				}
				if bytes.Equal(got[:n], want) || time.Now().After(end) {
					break
				}
			}
			if !bytes.Equal(got[:n], want) {
				t.Errorf("%s: %s reads %d bytes, %q ... %q, want %d, %q ... %q", c.name, m.cfg.ID, n, got[:30], got[max(n-45, 0):n],
					len(want), want[:min(len(want), 30)], want[max(len(want)-45, 0):])
			}
		}
		if (lost[c.ino] == 1) != (c.eio && !c.whole) || lost[c.ino] > 1 {
			t.Errorf("%s: reported lost %d times", c.name, lost[c.ino])
		}
		// closed and opened again, the file is as good as any
		closeH(c.h, 0)
		closeH(c.h2)
		if c.holds {
			continue
		}
		h := openH(t, a, c.ino)
		if errno := lockAt(h, 400); errno != 0 {
			t.Errorf("%s: a lock after a new open: %v", c.name, errno)
		}
		put("again", 0)(h)
		if errno := h.Setlk(bg, 400, posixU(0, 9), 0); errno != 0 {
			t.Errorf("%s: an unlock after a new open: %v", c.name, errno)
		}
		closeH(h)
	}
}

// Bytes that a cut takes away are no lock's any more, whoever cuts.
func TestACutTakesTheMarksBehindIt(t *testing.T) {
	for name, by := range map[string]*writeLock{"under another lock": {gen: 2}, "under no lock": nil} {
		fd, w := &fileData{}, &writeLock{gen: 1}
		fd.noteLocked(w, 0, 10)
		fd.noteLocked(w, cs+20, 2*cs+5)
		fd.noteLockedSize(by, cs+30)
		got := map[int][]span{}
		for _, b := range fd.locked {
			if b.writeLock == *w {
				got = b.spans
			}
		}
		if want := (map[int][]span{0: {{0, 10}}, 1: {{20, 30}}}); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: marked %v, want %v", name, got, want)
		}
	}
}

// A program's bytes, written under a lock, are on their way in the background.
// Another one writes over some of them without a lock, and that save fails: only
// the others are still the lock's.
func TestMarksOfABackgroundSaveThatFails(t *testing.T) {
	u := newUnderWay(t, mergeKick+2)
	h, plain := openH(t, u.c, u.fd.ino), openH(t, u.c, u.fd.ino)
	if errno := h.Setlkw(bg, 1, posixW(0, 9), 0); errno != 0 {
		t.Fatal(errno)
	}
	u.writers(1)
	if errno := hwrite(h, "AAAA"); errno != 0 {
		t.Fatal(errno)
	}
	for i := 1; i < mergeKick; i++ {
		u.write([]byte("a"), i*int(cs))
	}
	time.Sleep(mergeCold + 10*time.Millisecond)
	u.writers(2)
	x := u.h.next("publish")
	u.write([]byte("a"), mergeKick*int(cs)) // starts it
	<-x.here
	if errno := hwrite(plain, "PP"); errno != 0 {
		t.Fatal(errno)
	}
	x.goOn <- false
	u.out(0)
	u.fd.mu.Lock()
	defer u.fd.mu.Unlock()
	if l := u.fd.locked; len(l) != 1 || !slices.Equal(l[0].spans[0], []span{{2, 4}}) {
		t.Errorf("written under the lock: %+v, want the bytes 2 and 3", l)
	}
}

// Which lock a publish names, and when it may go into a directory lease
// without asking metad.
func TestWhatAPublishSaysOfItsLocks(t *testing.T) {
	a, b, _ := realPair(t, nil)
	d := sharedMkdir(t, b, 1, "d")
	ino, errno := b.LibCreateFile(d, "f", []byte("x"))
	if errno != 0 || b.flushFor(ino) != 0 {
		t.Fatal(errno)
	}
	h, plain := openH(t, a, ino), openH(t, a, ino)
	fd := h.fd
	lock := func(typ *fuse.FileLock) {
		t.Helper()
		if errno := h.Setlkw(bg, 1, typ, 0); errno != 0 {
			t.Fatal(errno)
		}
	}
	marks := func(w *handle) int {
		t.Helper()
		if _, errno := w.Write(bg, []byte("y"), 0); errno != 0 {
			t.Fatal(errno)
		}
		fd.mu.Lock()
		n := len(fd.locked)
		fd.mu.Unlock()
		if errno := fd.publish(); errno != 0 {
			t.Fatal(errno)
		}
		return n
	}
	lock(posixW(0, 9))
	if n := marks(plain); n != 0 {
		t.Errorf("a write beside the lock: %d marks", n)
	}
	if n := marks(h); n != 1 {
		t.Errorf("a write under the lock: %d marks", n)
	}
	lock(posixU(0, 9))
	if n := marks(h); n != 0 {
		t.Errorf("a write after the unlock: %d marks", n)
	}
	lock(&fuse.FileLock{Typ: fRdlck, End: 9})
	if n := marks(h); n != 0 {
		t.Errorf("a write under a read lock: %d marks", n)
	}

	lock(posixW(0, 9))
	w := a.writeLock(h)
	if w == nil || w.gen == 0 || w.lease != nil {
		t.Fatalf("a lock at metad: %+v", w)
	}
	l, other := &lease{}, &lease{}
	old, gone, served, lost := *w, *w, *w, *w
	old.gen--
	gone.gen = 0
	served.gen, served.lease = 0, l
	lost.h = &handle{}
	lost.h.lockLost.Store(true)
	for _, c := range []struct {
		name    string
		locks   []writeLock
		ver     uint64
		gen     int64
		journal bool // into lease l
	}{
		{"none", nil, 0, 0, true},
		{"a lock at metad", []writeLock{*w}, 10, w.gen, true},
		{"one of an older lock lease beside it", []writeLock{*w, old}, 11, 0, false},
		{"one that is gone beside it", []writeLock{*w, gone}, 11, 0, false},
		{"one that was lost", []writeLock{lost}, 10, 0, false},
		{"one served under the lease", []writeLock{served}, 10, 0, true},
		{"one served under another", []writeLock{{h: h, lease: other}}, 10, 0, false},
	} {
		fd.mu.Lock()
		fd.locked = nil
		for i, w := range c.locks {
			fd.locked = append(fd.locked, &lockedBytes{writeLock: w, ver: uint64(10 + i)})
		}
		if ok := fd.journalOK(l); ok != c.journal {
			t.Errorf("%s: into the lease %v, want %v", c.name, ok, c.journal)
		}
		ver, gen := fd.heldBy()
		fd.locked = nil
		fd.mu.Unlock()
		if ver != c.ver || gen != c.gen {
			t.Errorf("%s: names version %d, lease %d, want %d, %d", c.name, ver, gen, c.ver, c.gen)
		}
	}
	a.locks.mu.Lock()
	for _, e := range a.locks.held {
		e.until = time.Now().Add(-time.Millisecond) // it may have expired
	}
	a.locks.mu.Unlock()
	fd.mu.Lock()
	fd.locked = []*lockedBytes{{writeLock: *w, ver: 10}}
	if fd.journalOK(l) {
		t.Error("into the lease under a lock that may have expired")
	}
	fd.locked = nil
	fd.mu.Unlock()
}

// An unlock goes through although the publish before it failed: from then on
// the bytes have no lock, however long its lease still lives.
func TestBytesLeftOverByAnUnlock(t *testing.T) {
	for _, size := range []int{100, 200 << 10} {
		for _, closed := range []bool{false, true} {
			t.Run(fmt.Sprintf("%d, by a close: %v", size, closed), func(t *testing.T) {
				e := newLockHost(t)
				b, _ := e.host("hostB", false)
				cache := t.TempDir()
				a, err := New(Config{Metad: e.ops, HTTP: e.hl, Vol: "lockhost", Cache: cache, ID: "hostA", Mountpoint: "/x", Exp: "pubfault"})
				if err == nil {
					err = a.Start()
				}
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(a.Close)
				ino, errno := b.LibCreateFile(1, "f", bytes.Repeat([]byte("."), size))
				if errno != 0 || b.flushFor(ino) != 0 {
					t.Fatal(errno)
				}
				lock := func(h *handle, owner uint64) {
					t.Helper()
					if errno := h.Setlkw(bg, owner, posixW(0, 9), 0); errno != 0 {
						t.Fatal(errno)
					}
				}
				other, errno := b.LibCreateFile(1, "other", []byte("x"))
				if errno != 0 || b.flushFor(other) != 0 {
					t.Fatal(errno)
				}
				lock(openH(t, a, other), 3) // A's lock lease lives on after the unlock
				h := openH(t, a, ino)
				lock(h, 1)
				if _, errno := h.Write(bg, []byte("AAAA"), 0); errno != 0 {
					t.Fatal(errno)
				}
				fault := filepath.Join(cache, "pubfault") // while it is there, no publish of A's works
				if err := os.WriteFile(fault, nil, 0o600); err != nil {
					t.Fatal(err)
				}
				a.noMerge.Store(true) // a merge would not look
				if closed {
					a.dropLocks(ino, 1, "p")
				} else if errno := h.Setlk(bg, 1, posixU(0, 9), 0); errno != syscall.EIO {
					t.Errorf("unlock: %v, want EIO", errno)
				}
				hb := openH(t, b, ino)
				lock(hb, 2)
				if _, errno := hb.Write(bg, []byte("BBBB"), 0); errno != 0 {
					t.Fatal(errno)
				}
				if errno := hb.Setlk(bg, 2, posixU(0, 9), 0); errno != 0 {
					t.Fatal(errno)
				}
				a.noMerge.Store(false)
				os.Remove(fault)
				if errno := h.Flush(bg); errno != syscall.EIO {
					t.Errorf("close: %v, want EIO", errno)
				}
				got := make([]byte, 4)
				hb2 := openH(t, b, ino)
				if _, err := hb2.fd.read(got, 0); err != nil || string(got) != "BBBB" {
					t.Errorf("the file reads %q, %v, want BBBB", got, err)
				}
			})
		}
	}
}

// The last close of a file could not save it. Some of its bytes were written under a
// lock that is gone, and another mount has the lock now, and has not changed the file.
// Those bytes go, and the others are saved later (lateclose.go).
func TestLateBytesWithAndWithoutALock(t *testing.T) {
	for _, size := range []int{100, 200 << 10} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			e := newLockHost(t)
			b, _ := e.host("hostB", false)
			cache := t.TempDir()
			a, err := New(Config{Metad: e.ops, HTTP: e.hl, Vol: "lockhost", Cache: cache, ID: "hostA", Mountpoint: "/x", Exp: "pubfault"})
			if err == nil {
				err = a.Start()
			}
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(a.Close)
			want := bytes.Repeat([]byte("."), size)
			ino, errno := b.LibCreateFile(1, "f", want)
			if errno != 0 || b.flushFor(ino) != 0 {
				t.Fatal(errno)
			}
			h, plain := openH(t, a, ino), openH(t, a, ino)
			if errno := h.Setlkw(bg, 1, posixW(0, 9), 0); errno != 0 {
				t.Fatal(errno)
			}
			for h, at := range map[*handle]int64{h: 0, plain: 20} {
				if _, errno := h.Write(bg, []byte("mine"), at); errno != 0 {
					t.Fatal(errno)
				}
			}
			copy(want[20:], "mine")
			fault := filepath.Join(cache, "pubfault") // while it is there, no publish of A's works
			if err := os.WriteFile(fault, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			closeH(h, 1)
			if errno := plain.Flush(bg); errno != syscall.EIO {
				t.Errorf("close: %v, want EIO", errno)
			}
			closeH(plain)
			hb := openH(t, b, ino)
			if errno := hb.Setlkw(bg, 2, posixW(0, 9), 0); errno != 0 {
				t.Fatal(errno)
			}
			defer closeH(hb, 2)
			os.Remove(fault)
			if !h.fd.isLate() {
				t.Error("it is not late")
			}
			if errno := h.fd.publish(); errno != 0 { // as the unmount does
				t.Errorf("the late save: %v", errno)
			}
			for _, c := range []*Client{a, b} {
				if got := readAll(t, c, "f"); !bytes.Equal(got, want) {
					t.Errorf("%s reads %q ..., want %q ...", c.cfg.ID, got[:30], want[:30])
				}
			}
		})
	}
}

// The same for a lock served under a directory lease: what was written under
// it goes with the lease, published into the lease or not.
func TestBytesWrittenUnderALockOfALostLease(t *testing.T) {
	e := newLockHost(t, func(c *metad.Config) { c.LeaseTTL = 2 * time.Second })
	a, px := e.host("hostA", true)
	b, _ := e.host("hostB", false)
	d := sharedMkdir(t, a, 1, "d")
	a.requestLease(d, "test")
	waitLease(t, a, d)
	ino, errno := a.LibCreateFile(d, "leased", bytes.Repeat([]byte("."), 200<<10))
	if errno != 0 {
		t.Fatal(errno)
	}
	if errno := a.flushFor(ino); errno != 0 {
		t.Fatal(errno)
	}
	h := openH(t, a, ino)
	if errno := h.Setlkw(bg, 1, flockW, fuse.FUSE_LK_FLOCK); errno != 0 {
		t.Fatal(errno)
	}
	if !h.served.Load() {
		t.Fatal("the lock was not served under the directory's lease")
	}
	crash(px, false)
	stop, done := make(chan struct{}), make(chan int)
	go func() { // the program on A works on, until a write fails
		n := 0
		defer func() { done <- n }()
		for ; ; n++ {
			select {
			case <-stop:
				return
			case <-time.After(20 * time.Millisecond):
			}
			if _, errno := h.Write(bg, []byte("AAAA"), 0); errno != 0 {
				return
			}
		}
	}()
	hb := openH(t, b, ino)
	if errno := hb.Setlkw(bg, 2, flockW, fuse.FUSE_LK_FLOCK); errno != 0 {
		t.Fatal(errno)
	}
	if _, errno := hb.Write(bg, []byte("BBBB"), 0); errno != 0 {
		t.Fatal(errno)
	}
	if errno := hb.Setlk(bg, 2, flockU, fuse.FUSE_LK_FLOCK); errno != 0 {
		t.Fatal(errno)
	}
	close(stop)
	n := <-done
	h.fd.mu.Lock()
	t.Logf("%d writes; unpublished: %v, marks %d", n, h.fd.isDirty(), len(h.fd.locked))
	h.fd.mu.Unlock()
	px.Heal()
	if errno := h.Fsync(bg, 0); errno != syscall.EIO {
		t.Errorf("fsync: %v, want EIO", errno)
	}
	if errno := h.Flush(bg); errno != syscall.EIO {
		t.Errorf("close: %v, want EIO", errno)
	}
	if errno := h.Setlk(bg, 1, flockU, fuse.FUSE_LK_FLOCK); errno != syscall.EIO {
		t.Errorf("unlock: %v, want EIO", errno)
	}
	time.Sleep(3 * time.Second) // the publisher of open files had its turn
	for _, c := range []*Client{a, b} {
		fd, err := c.file(ino)
		if err != nil {
			t.Fatal(err)
		}
		fd.mu.Lock()
		err = fd.ensureCurrent()
		fd.mu.Unlock()
		got := make([]byte, 4)
		if _, rerr := fd.read(got, 0); err != nil || rerr != nil || string(got) != "BBBB" {
			t.Errorf("%s reads %q, %v, %v, want BBBB", c.cfg.ID, got, err, rerr)
		}
	}
}

// A renewal finds that metad has no lock of the mount any more, and the mount
// forgets the lock its program still has. What was written under it is dropped
// as the unlock saves it, and the unlock says so.
func TestUnlockOfAForgottenLockTellsOfDroppedBytes(t *testing.T) {
	r, _, _ := realPair(t, nil)
	a, b := mkLeases(t, r, "a", false), mkLeases(t, r, "b", false)
	ino := create(t, r, "f")
	writeAll(t, r, ino, 0, make([]byte, 200<<10))
	ha, hb := openH(t, a, ino), openH(t, b, ino)
	defer closeH(hb, 2)
	k := lockKey{ino, 1, "p"}
	if errno := ha.Setlk(bg, 1, posixW(0, 9), 0); errno != 0 {
		t.Fatalf("lock: %v", errno)
	}
	if errno := hwrite(ha, "AAAA"); errno != 0 {
		t.Fatalf("write: %v", errno)
	}
	gone := unlockAll(k)
	gone.ID = a.k.nextID.Add(1)
	if _, errno := a.callLNow(gone, time.Now().Add(5*time.Second)); errno != 0 {
		t.Fatalf("the end of the lock at metad: %v", errno)
	}
	if errno := hb.Setlk(bg, 2, posixW(0, 9), 0); errno != 0 {
		t.Fatalf("the other mount's lock: %v", errno)
	}
	if errno := hwrite(hb, "BBBB"); errno != 0 {
		t.Fatalf("the other mount's write: %v", errno)
	}
	if errno := hb.Fsync(bg, 0); errno != 0 {
		t.Fatalf("the other mount's save: %v", errno)
	}
	a.renewOnce(nil, 5*time.Second)
	if held, lost := a.lockState(k); held || lost {
		t.Fatalf("after the renewal the lock is held: %v, lost: %v", held, lost)
	}
	if errno := ha.Setlk(bg, 1, posixU(0, 9), 0); errno != syscall.EIO {
		t.Errorf("unlock: %v, want EIO", errno)
	}
	if errno := ha.Flush(bg); errno != syscall.EIO {
		t.Errorf("close: %v, want EIO", errno)
	}
	closeH(ha, 1)
	if got := readAll(t, r, "f"); string(got[:4]) != "BBBB" {
		t.Errorf("the file has %q, want the other mount's", got[:4])
	}
}

// A publish that metad refused waits for the background publishes of the file
// before it drops the bytes. Another program's publish may do both meanwhile.
func TestRefusedPublishFindsItsBytesDropped(t *testing.T) {
	a, _, _ := realPair(t, nil)
	ino := create(t, a, "f")
	writeAll(t, a, ino, 0, make([]byte, 100<<10))
	fd, _ := a.file(ino)
	fl := &mflight{out: true}
	fd.mu.Lock()
	fd.flights, fd.refused = append(fd.flights, fl), &refusal{in: fd.last}
	fd.mu.Unlock()
	done := make(chan syscall.Errno)
	go func() {
		fd.mu.Lock()
		defer fd.mu.Unlock()
		done <- fd.dropLocked()
	}()
	waitFor(t, func() bool { fd.mu.Lock(); defer fd.mu.Unlock(); return fd.mergeCond != nil })
	fd.mu.Lock()
	fd.flights, fd.refused = nil, nil
	fd.mergeCond.Broadcast()
	fd.mu.Unlock()
	if errno := <-done; errno != 0 {
		t.Errorf("dropLocked: %v", errno)
	}
}

// A save of bytes written without a lock is under way when the mount is cut off.
// It names no lock, and arrives after another mount's change. What was written
// under a lock meanwhile, over the version before that change, must not pass for
// bytes that only this mount's own saves came after.
func TestASaveUnderWayDoesNotHideAnothersChange(t *testing.T) {
	for _, changed := range []bool{true, false} {
		t.Run(fmt.Sprintf("changed %v", changed), func(t *testing.T) {
			const size = 200 << 10
			e := newLockHost(t, func(c *metad.Config) { c.LeaseTTL = 2 * time.Second })
			a, px := e.host("hostA", true)
			b, _ := e.host("hostB", false)
			want := bytes.Repeat([]byte("."), size)
			ino, errno := b.LibCreateFile(1, "f", want)
			if errno != 0 || b.flushFor(ino) != 0 {
				t.Fatal(errno)
			}
			h, plain, hb := openH(t, a, ino), openH(t, a, ino), openH(t, b, ino)
			if _, errno := h.Read(bg, make([]byte, size), 0); errno != 0 {
				t.Fatal(errno)
			}
			if errno := h.Setlkw(bg, 1, posixW(0, 9), 0); errno != 0 {
				t.Fatal(errno)
			}
			gone := crash(px, false)
			if _, errno := plain.Write(bg, []byte("PPPP"), 100<<10); errno != 0 {
				t.Fatal(errno)
			}
			copy(want[100<<10:], "PPPP")
			saved := make(chan syscall.Errno, 1)
			go func() { saved <- plain.Fsync(bg, 0) }()
			waitFor(t, func() bool {
				h.fd.mu.Lock()
				defer h.fd.mu.Unlock()
				return len(h.fd.flights) > 0 && h.fd.flights[0].out
			})
			if errno := hwrite(h, "AAAA"); errno != 0 {
				t.Fatal(errno)
			}
			time.Sleep(time.Until(gone.Add(e.ttl + 500*time.Millisecond)))
			if changed {
				if errno := hb.Setlkw(bg, 2, posixW(0, 9), 0); errno != 0 {
					t.Fatal(errno)
				}
				if errno := hwrite(hb, "BBBB"); errno != 0 {
					t.Fatal(errno)
				}
				if errno := hb.Setlk(bg, 2, posixU(0, 9), 0); errno != 0 {
					t.Fatal(errno)
				}
				copy(want, "BBBB")
			} else {
				copy(want, "AAAA")
			}
			px.Heal()
			if errno := <-saved; errno != 0 {
				t.Errorf("the save under way: %v", errno)
			}
			if errno := h.Flush(bg); errno != syscall.EIO {
				t.Errorf("the close of the one that lost its lock: %v, want EIO", errno)
			}
			if n := len(a.Losses()); n != map[bool]int{true: 1}[changed] {
				t.Errorf("reported lost %d times", n)
			}
			for _, c := range []*Client{a, b} {
				fd, err := c.file(ino)
				if err != nil {
					t.Fatal(err)
				}
				got := make([]byte, size+10)
				var n int
				for end := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
					if n, err = fd.read(got, 0); err != nil {
						t.Fatal(err)
					}
					if bytes.Equal(got[:n], want) || time.Now().After(end) {
						break
					}
				}
				if !bytes.Equal(got[:n], want) {
					t.Errorf("%s reads %d bytes: %q and %q, want %q and %q", c.cfg.ID, n, got[:6], got[100<<10:100<<10+6], want[:6], want[100<<10:100<<10+6])
				}
			}
		})
	}
}

// Under a directory lease a mount counts the versions of its files itself, and
// it publishes without asking metad. Neither may cost a byte that nobody else
// has written over, nor undo one that somebody has.
func TestLateBytesOfAFileUnderADirectoryLease(t *testing.T) {
	type env struct {
		*testing.T
		a, b   *Client
		px     *netfault.Proxy
		d, ino uint64
		h      *handle
	}
	write := func(t *testing.T, h *handle, s string) {
		t.Helper()
		if _, errno := h.Write(bg, []byte(s), 0); errno != 0 {
			t.Fatal(errno)
		}
	}
	lock := func(t *testing.T, h *handle, owner uint64, lk *fuse.FileLock) {
		t.Helper()
		if errno := h.Setlkw(bg, owner, lk, fuse.FUSE_LK_FLOCK); errno != 0 {
			t.Fatal(errno)
		}
	}
	lease := func(e *env) {
		waitFor(e.T, func() bool {
			e.a.dl.lmu.Lock()
			delete(e.a.dl.hot, e.d)
			delete(e.a.dl.backoff, e.d)
			e.a.dl.lmu.Unlock()
			e.a.requestLease(e.d, "test")
			time.Sleep(10 * time.Millisecond)
			return e.a.leaseFor(e.d) != nil
		})
	}
	change := func(e *env) { // by a program on B, under the lock
		hb := openH(e.T, e.b, e.ino)
		lock(e.T, hb, 2, flockW)
		write(e.T, hb, "BBBB")
		if errno := hb.Setlk(bg, 2, flockU, fuse.FUSE_LK_FLOCK); errno != 0 {
			e.Fatal(errno)
		}
		closeH(hb)
	}
	// A's lease is recalled and its lock goes on at metad
	recall := func(e *env) {
		hb := openH(e.T, e.b, e.ino)
		if errno := hb.Setlk(bg, 2, flockW, fuse.FUSE_LK_FLOCK); errno != syscall.EAGAIN {
			e.Fatal(errno)
		}
		closeH(hb)
		waitFor(e.T, func() bool { return e.a.leaseFor(e.d) == nil })
	}
	for _, c := range []struct {
		name string
		run  func(e *env)
		want string
		lost bool // the lock is, and nothing else
	}{
		{"the lock moved to metad, left alone", func(e *env) {
			recall(e)
			write(e.T, e.h, "AAAA")
			crash(e.px, false)
			time.Sleep(3 * time.Second)
			e.px.Heal()
		}, "AAAA", true},
		{"the lock moved to metad, changed", func(e *env) {
			recall(e)
			write(e.T, e.h, "AAAA")
			crash(e.px, false)
			change(e)
			e.px.Heal()
		}, "BBBB", false},
		{"the lease lost to a change of another file", func(e *env) {
			l := e.a.leaseFor(e.d)
			crash(e.px, false)
			waitFor(e.T, func() bool { return !l.usableNow() })
			write(e.T, e.h, "AAAA") // not into the lease any more
			if ino, errno := e.b.LibCreateFile(e.d, "other", []byte("x")); errno != 0 || e.b.flushFor(ino) != 0 {
				e.Fatal(errno)
			}
			e.px.Heal()
		}, "AAAA", false},
		{"changed, and a lease again before the publish", func(e *env) {
			recall(e)
			write(e.T, e.h, "AAAA")
			crash(e.px, false)
			change(e)
			e.h.fd.mu.Lock() // no publisher comes first
			e.px.Heal()
			lease(e)
			e.h.fd.mu.Unlock()
		}, "BBBB", false},
	} {
		for _, saves := range []int{0, 1, 3} { // of the file before the lock is taken
			for _, size := range []int{100, 200 << 10} {
				t.Run(fmt.Sprintf("%s/%d saves of %d", c.name, saves, size), func(t *testing.T) {
					lh := newLockHost(t, func(c *metad.Config) { c.LeaseTTL, c.Cool = 2*time.Second, time.Millisecond })
					e := &env{T: t}
					e.a, e.px = lh.host("hostA", true)
					e.b, _ = lh.host("hostB", false)
					e.d = sharedMkdir(t, e.a, 1, "d")
					lease(e)
					in, _, handled, errno := e.a.leasedNew(wire2.OCreate, e.d, "f", 0o644, 0, 0, true, "")
					if !handled || errno != 0 {
						t.Fatalf("create: handled=%v %v", handled, errno)
					}
					e.ino = in.Ino
					fd, _ := e.a.file(e.ino)
					fd.observe(in)
					e.h = openH(t, e.a, e.ino)
					body := bytes.Repeat([]byte("."), size)
					for i := range saves {
						body[50] = byte('0' + i)
						if _, errno := e.h.Write(bg, body, 0); errno != 0 {
							t.Fatal(errno)
						}
						if errno := e.h.fd.publish(); errno != 0 {
							t.Fatal(errno)
						}
					}
					lock(t, e.h, 1, flockW)
					if !e.h.served.Load() {
						t.Fatal("the lock was not served under the directory's lease")
					}
					c.run(e)
					lost := e.a.stats.locksLost.Load() > 0
					told := e.h.Flush(bg)
					// Without a change of this file its lock moves to metad, or
					// is lost with the lease if that is what A hears of first.
					lost = c.lost || c.want != "BBBB" && (lost || told != 0 && e.a.stats.locksLost.Load() > 0)
					if errno := e.a.flushFor(e.ino); errno != 0 {
						t.Errorf("flush: %v", errno)
					}
					if gone := c.want == "BBBB"; (told == syscall.EIO) != (gone || lost) || len(e.a.Losses()) > 0 != gone {
						t.Errorf("close: %v, reported %+v; want EIO %v, reported %v", told, e.a.Losses(), gone || lost, gone)
					}
					// an open on the other mount asks metad for the version (Open)
					in, errno = e.b.getattrAt(e.ino, true, true)
					if errno != 0 {
						t.Fatal(errno)
					}
					fd, _ = e.b.file(e.ino)
					fd.observe(in)
					got := make([]byte, 4)
					if n, err := fd.read(got, 0); err != nil || string(got[:n]) != c.want {
						t.Errorf("the file reads %q, %v, want %q", got[:n], err, c.want)
					}
				})
			}
		}
	}
}
