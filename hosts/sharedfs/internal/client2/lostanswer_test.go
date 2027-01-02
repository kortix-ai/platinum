package client2

import (
	"bytes"
	"fmt"
	"io"
	"net"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A save is done, its answer is lost, and its program is told of the error. Then
// another mount writes the same place, and is told that it is saved. When the
// first program saves once more, its old bytes used to go out as a new save, over
// the other's. The save without an answer is asked for again as it was, and the
// service answers what became of it. Only one that was never done is done then.
func TestASaveWithoutAnAnswerIsNotDoneTwice(t *testing.T) {
	big := 2*int(cs) + 5000
	for _, tc := range []struct {
		name     string
		size     int
		whole    bool // saves name whole pieces
		cut      int  // the program cuts the file to this first (0: not, -1: to nothing)
		refused  bool // the save never got there
		then     int  // what the program writes before it saves again: at this place (0: nothing)
		theirs   bool // the other's bytes are to stay
		noSaving bool // nobody saves again: the mount does it by itself
	}{
		{name: "in the inode", size: 3000, theirs: true},
		{name: "in the inode, more is written", size: 3000, then: 2000, theirs: true},
		{name: "in the inode, the same place is written again", size: 3000, then: 100},
		{name: "in the inode, never done", size: 3000, refused: true},
		{name: "in the inode, cut", size: 3000, cut: 1500, theirs: true},
		{name: "in the inode, cut to nothing", size: 3000, cut: -1, theirs: true},
		{name: "in the inode, cut to nothing, never done", size: 3000, cut: -1, refused: true},
		{name: "pieces", size: big, theirs: true},
		{name: "pieces, more is written to the same one", size: big, then: 2000, theirs: true},
		{name: "pieces, more is written to another one", size: big, then: int(cs) + 9, theirs: true},
		{name: "pieces, more is written behind the end", size: big, then: big + 100, theirs: true},
		{name: "pieces, the same place is written again", size: big, then: 100},
		{name: "pieces, never done", size: big, refused: true},
		{name: "pieces, cut", size: big, cut: big - 700, theirs: true},
		{name: "pieces, cut to nothing", size: big, cut: -1, theirs: true},
		{name: "pieces, closed", size: big, theirs: true, noSaving: true},
		{name: "whole pieces", size: big, whole: true, theirs: true},
		{name: "whole pieces, more is written to the same one", size: big, whole: true, then: 2000, theirs: true},
		{name: "whole pieces, more is written to another one", size: big, whole: true, then: int(cs) + 9, theirs: true},
		{name: "whole pieces, more is written behind the end", size: big, whole: true, then: big + 100, theirs: true},
		{name: "whole pieces, the same place is written again", size: big, whole: true, then: 100},
		{name: "whole pieces, never done", size: big, whole: true, refused: true},
		{name: "whole pieces, cut", size: big, whole: true, cut: big - 700, theirs: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, _, mk := realPair(t, nil)
			var tap *callTap
			a := mkLeases(t, r, "a", false, func(c *Client) { tap = newCallTap(c) })
			b := mkLeases(t, r, "b", false)
			a.noMerge.Store(tc.whole)
			ino := create(t, r, "f")
			want := rnd(tc.size)
			writeAll(t, r, ino, 0, want)
			waitFor(t, func() bool { return bytes.Equal(readAll(t, a, "f"), want) && bytes.Equal(readAll(t, b, "f"), want) })
			ha := openH(t, a, ino)
			write := func(p []byte, at int) {
				t.Helper()
				if _, errno := ha.Write(bg, p, int64(at)); errno != 0 {
					t.Fatal(errno)
				}
				if at+len(p) > len(want) {
					want = append(want, make([]byte, at+len(p)-len(want))...)
				}
				copy(want[at:], p)
			}
			if tc.cut != 0 {
				want = want[:max(0, tc.cut)]
				if err := ha.fd.truncate(int64(len(want))); err != nil {
					t.Fatal(err)
				}
			}
			write(bytes.Repeat([]byte("a"), 50), 100)

			saves := 0
			tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
				if q.Op != wire2.OPublish {
					return send()
				}
				if saves++; saves > 1 {
					return nil, syscall.ETIMEDOUT // the service is away for a while
				}
				if !tc.refused {
					if _, errno := send(); errno != 0 {
						t.Errorf("the save: %v", errno)
					}
				}
				return nil, syscall.ETIMEDOUT
			})
			if errno := ha.Fsync(bg, 0); errno != syscall.ETIMEDOUT {
				t.Fatalf("a save without an answer: %v", errno)
			}
			if !tc.refused {
				waitFor(t, func() bool { return bytes.Equal(readAll(t, b, "f"), want) })
			}

			theirs := bytes.Repeat([]byte("b"), 20)
			writeAll(t, b, ino, 120, theirs) // b is told that it is saved
			if tc.theirs {
				copy(want[120:], theirs)
			}
			if tc.then > 0 {
				write(bytes.Repeat([]byte("c"), 60), tc.then)
			}
			if got, errno := ha.fd.readAt(0, len(want)); errno != nil || !bytes.Equal(got[100:120], want[100:120]) {
				t.Errorf("before it is known, the mount reads (%v) %q", errno, got[100:150])
			}
			if errno := ha.Fsync(bg, 0); errno != syscall.ETIMEDOUT { // no new save goes out before
				t.Errorf("the service is away, and a save says %v", errno)
			}
			tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
				return send()
			})
			if tc.noSaving {
				ha.fd.mu.Lock()
				ha.fd.dropOpen()
				ha.fd.writers--
				ha.fd.mu.Unlock()
				for t0, dirty := time.Now(), true; dirty; time.Sleep(10 * time.Millisecond) {
					ha.fd.mu.Lock()
					dirty = ha.fd.isDirty()
					ha.fd.mu.Unlock()
					if time.Since(t0) > 20*time.Second {
						t.Fatal("nobody asks what became of it")
					}
				}
			} else if errno := ha.Fsync(bg, 0); errno != 0 {
				t.Fatalf("the second save: %v", errno)
			}
			if got := readAll(t, mk("then"), "f"); !bytes.Equal(got, want) {
				t.Errorf("the file: %s\n[100, 150): %q", diff(got, want), got[100:150])
			}
			for t0 := time.Now(); ; time.Sleep(5 * time.Millisecond) {
				got := readAll(t, a, "f")
				if bytes.Equal(got, want) {
					break
				}
				if time.Since(t0) > 10*time.Second {
					t.Fatalf("the mount itself reads: %s\n[100, 150): %q", diff(got, want), got[100:150])
				}
			}
		})
	}
}

// A save went out and had no answer, its close failed, and nobody has the file open
// there any more. The save had never arrived. It is not done later by itself: that
// would undo what the other mount has saved meanwhile. It is given up, and the mount
// reads the other's (lateclose.go).
func TestASaveOfAClosedFileIsNotDoneLate(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name           string
		size           int
		rewrite, whole bool
	}{
		{"small, rewritten", 5000, true, false},
		{"small, in place", 5000, false, false},
		{"large, rewritten", 2<<20 + 5000, true, false},
		{"large, in place", 2<<20 + 5000, false, false},
		{"large, in place, by whole pieces", 2<<20 + 5000, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			r, _, _ := realPair(t, nil)
			var tap *callTap
			a := mkLeases(t, r, "a", false, func(c *Client) { tap = newCallTap(c) })
			b := mkLeases(t, r, "b", false)
			a.noMerge.Store(tc.whole)
			ino := create(t, r, "f")
			writeAll(t, r, ino, 0, rnd(tc.size))
			program := func(c *Client, s string) syscall.Errno {
				t.Helper()
				f, errno := c.OpenName(wire2.RootIno, "f", true)
				if errno != 0 {
					t.Fatal(errno)
				}
				if tc.rewrite {
					f.Truncate(0)
				}
				if errno := f.WriteAt([]byte(s), 0); errno != 0 {
					t.Fatal(errno)
				}
				return f.Close()
			}
			starts := func(c *Client, s string) bool { return bytes.HasPrefix(readAll(t, c, "f"), []byte(s)) }
			tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
				if q.Op == wire2.OPublish {
					return nil, syscall.ETIMEDOUT
				}
				return send()
			})
			if errno := program(a, "here"); errno != syscall.ETIMEDOUT {
				t.Fatalf("a close without an answer: %v", errno)
			}
			if errno := program(b, "there"); errno != 0 {
				t.Fatal(errno)
			}
			tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
				return send()
			})
			fd := a.fileIf(ino)
			known := time.Time{} // since when a knows what became of its save
			for t0 := time.Now(); known.IsZero() || time.Since(known) < 2*openPubAfter; time.Sleep(50 * time.Millisecond) {
				fd.mu.Lock()
				if ask, _ := fd.asks(); !ask && known.IsZero() {
					known = time.Now()
				}
				fd.mu.Unlock()
				if !starts(b, "there") {
					t.Fatal("what the other mount has saved is undone")
				}
				if time.Since(t0) > 20*time.Second {
					t.Fatal("nobody asks what became of it")
				}
			}
			if !starts(a, "there") {
				t.Error("the mount does not read what the other one has saved")
			}
			if errno := program(a, "anew"); errno != 0 || !starts(b, "anew") {
				t.Errorf("the next program's save: %v", errno)
			}
		})
	}
}

// readAt is n bytes of the file at off, as the mount has them.
func (fd *fileData) readAt(off int64, n int) ([]byte, error) {
	b := make([]byte, n)
	k, err := fd.read(b, off)
	return b[:k], err
}

// door is a way to the service that can be shut: what a mount sends waits in it.
type door struct {
	sync.Mutex // held while it is shut
	addr       string
}

func newDoor(t *testing.T, to string) *door {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	g := &door{addr: l.Addr().String()}
	t.Cleanup(func() { l.Close() })
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			s, err := net.Dial("tcp", to)
			if err != nil {
				c.Close()
				continue
			}
			go func() { io.Copy(c, s); c.Close() }()
			go func() {
				defer s.Close()
				for b := make([]byte, 1<<16); ; {
					n, err := c.Read(b)
					if err != nil {
						return
					}
					g.Lock()
					g.Unlock()
					s.Write(b[:n])
				}
			}()
		}
	}()
	return g
}

// A save comes to the service only after its program has given up, and is asked
// for again by then. The service does nothing with the first copy, and its answer
// arrives while the program waits for the second one's.
func TestAnswerToAnEarlierCopyOfASave(t *testing.T) {
	for _, size := range []int{3000, 2*int(cs) + 5000} {
		for _, whole := range []bool{true, false} {
			t.Run(fmt.Sprintf("%d bytes, whole pieces %v", size, whole), func(t *testing.T) {
				r, _, _ := realPair(t, nil)
				g := newDoor(t, r.cfg.Metad)
				a, err := New(Config{Metad: g.addr, HTTP: r.cfg.HTTP, Vol: r.cfg.Vol, Cache: t.TempDir(), ID: "a", Mountpoint: "/x", NoLeases: true, ReqTimeout: time.Second})
				if err != nil {
					t.Fatal(err)
				}
				if err := a.Start(); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(a.Close)
				a.noMerge.Store(whole)
				ino := create(t, r, "f")
				want := rnd(size)
				writeAll(t, r, ino, 0, want)
				waitFor(t, func() bool { return bytes.Equal(readAll(t, a, "f"), want) })
				h := openH(t, a, ino)
				for i := range 3 {
					p := rnd(50)
					if _, errno := h.Write(bg, p, 100); errno != 0 {
						t.Fatal(errno)
					}
					copy(want[100:], p)
					waiting := func() (n int) {
						a.k.pmu.Lock()
						defer a.k.pmu.Unlock()
						for _, c := range a.k.inflight {
							if c.req.Op == wire2.OPublish {
								n++
							}
						}
						return n
					}
					g.Lock()
					errno := h.Fsync(bg, 0)
					waitFor(t, func() bool { return waiting() == 0 })
					again := make(chan syscall.Errno, 1)
					go func() { again <- h.Fsync(bg, 0) }()
					waitFor(t, func() bool { return waiting() > 0 })
					g.Unlock()
					if errno == 0 {
						t.Fatal("saved without the service")
					}
					if errno := <-again; errno != 0 {
						t.Fatalf("save %d: the service is back, and it says %v", i, errno)
					}
					if got := readAll(t, r, "f"); !bytes.Equal(got, want) {
						t.Fatalf("save %d is not in the file", i)
					}
				}
			})
		}
	}
}

// An append went out and had no answer, its close failed, and nobody has the file
// open there any more. It had never arrived. The other mount empties the file, and
// saves that. The append is not done later by itself.
func TestAnAppendOfAClosedFileIsNotDoneLate(t *testing.T) {
	t.Parallel()
	for _, size := range []int{5000, 2<<20 + 5000} {
		r, _, _ := realPair(t, nil)
		var tap *callTap
		a := mkLeases(t, r, "a", false, func(c *Client) {
			tap = newCallTap(c)
			c.cfg.ReqTimeout = 600 * time.Millisecond
		})
		b := mkLeases(t, r, "b", false)
		ino := create(t, r, "f")
		writeAll(t, r, ino, 0, rnd(size))
		open := func(c *Client) *File {
			f, errno := c.OpenName(wire2.RootIno, "f", true)
			if errno != 0 {
				t.Fatal(errno)
			}
			return f
		}
		tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
			if q.Op == wire2.OPublish || q.Op == wire2.OAppend {
				q.First.Note(a.knownHead()) // it was sent
				return nil, syscall.ETIMEDOUT
			}
			return send()
		})
		f := open(a)
		if _, err := f.fd.appendWrite([]byte("mine")); err != nil {
			t.Fatal(err)
		}
		if errno := f.Close(); errno != syscall.ETIMEDOUT {
			t.Fatalf("a close without an answer: %v", errno)
		}
		f = open(b)
		f.Truncate(0)
		if errno := f.Close(); errno != 0 {
			t.Fatal(errno)
		}
		tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
			return send()
		})
		for t0 := time.Now(); time.Since(t0) < 2*openPubAfter; time.Sleep(50 * time.Millisecond) {
			if got := readAll(t, b, "f"); !bytes.Equal(got, nil) {
				t.Errorf("%d bytes: after %v the emptied file has %q", size, time.Since(t0).Round(100*time.Millisecond), got)
				break
			}
		}
	}
}

// The mount asks what became of an append, and the service has no record of it. The
// append is still on its way, and its deadline does not stop it (the service's clock
// was set back): it comes after the mount has saved the bytes anew. They are there
// once. An older service does not say that it will refuse it: the mount waits then.
func TestAnAppendOfAClosedFileComesAfterItWasAskedFor(t *testing.T) {
	t.Parallel()
	for _, older := range []bool{false, true} {
		t.Run(fmt.Sprintf("an older service: %v", older), func(t *testing.T) {
			t.Parallel()
			anAppendComesLate(t, older)
		})
	}
}

func anAppendComesLate(t *testing.T, older bool) {
	r, _, _ := realPair(t, nil)
	var tap *callTap
	a := mkLeases(t, r, "a", false, func(c *Client) {
		tap = newCallTap(c)
		c.cfg.ReqTimeout = 600 * time.Millisecond
	})
	writeAll(t, r, create(t, r, "f"), 0, []byte("before;"))
	first, done := (func() (*wire2.Resp, syscall.Errno))(nil), false
	tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
		if q.Op == wire2.OAppend && !done {
			if first == nil {
				q.First.Note(a.knownHead()) // it was sent
				first = send
			}
			return nil, syscall.ETIMEDOUT
		}
		q.Void = q.Void && !older
		return send()
	})
	open := func(s string) *File {
		f, errno := a.OpenName(wire2.RootIno, "f", true)
		if errno != 0 {
			t.Fatal(errno)
		}
		if _, err := f.fd.appendWrite([]byte(s)); err != nil {
			t.Fatal(err)
		}
		return f
	}
	f := open("mine;")
	if errno := f.Close(); errno != syscall.ETIMEDOUT {
		t.Fatalf("a close without an answer: %v", errno)
	}
	done = true
	if errno := f.fd.askAgain(); (errno == 0) == older {
		t.Errorf("asked what became of it: %v", errno)
	}
	comes := func(want syscall.Errno) {
		t.Helper()
		if _, errno := first(); errno != want {
			t.Errorf("the append comes late: %v, want %v", errno, want)
		}
	}
	if older {
		comes(0)
	}
	next := open("next;")
	if !older {
		comes(syscall.ESTALE)
	}
	if errno := next.Close(); errno != 0 {
		t.Fatal(errno)
	}
	if got := readAll(t, r, "f"); string(got) != "before;mine;next;" {
		t.Errorf("the file has %q", got)
	}
}

// The service has never had the append of a file that is closed by now. An older one
// can still get it for a while, and what a program there does to the file next waits
// until then, and does not fail. The append comes before it, or is given up if the other
// mount has saved the file.
func TestWhatComesAfterAnAppendWithoutAnAnswer(t *testing.T) {
	t.Parallel()
	for i := range 8 {
		cut, theirs, older := i&1 > 0, i&2 > 0, i&4 > 0
		{
			t.Run(fmt.Sprintf("a truncate by path: %v, the other mount saves: %v, an older service: %v", cut, theirs, older), func(t *testing.T) {
				t.Parallel()
				r, _, _ := realPair(t, nil)
				var tap *callTap
				a := mkLeases(t, r, "a", false, func(c *Client) {
					tap = newCallTap(c)
					c.cfg.ReqTimeout = 600 * time.Millisecond
				})
				ino := create(t, r, "f")
				writeAll(t, r, ino, 0, []byte("before;"))
				program := func(c *Client, s string) syscall.Errno {
					f, errno := c.OpenName(wire2.RootIno, "f", true)
					if errno != 0 {
						t.Fatalf("open: %v", errno)
					}
					if _, err := f.fd.appendWrite([]byte(s)); err != nil {
						t.Fatal(err)
					}
					return f.Close()
				}
				tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
					if q.Op == wire2.OAppend {
						q.First.Note(a.knownHead()) // it was sent
						return nil, syscall.ETIMEDOUT
					}
					return send()
				})
				if errno := program(a, "mine;"); errno != syscall.ETIMEDOUT {
					t.Fatalf("a close without an answer: %v", errno)
				}
				tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
					q.Void = q.Void && !older
					return send()
				})
				want := "before;mine;"
				if theirs {
					want = "before;there;"
					if errno := program(r, "there;"); errno != 0 {
						t.Fatal(errno)
					}
				}
				if cut {
					want = want[:9]
					sa := &fuse.SetAttrIn{SetAttrInCommon: fuse.SetAttrInCommon{Valid: fuse.FATTR_SIZE, Size: 9}}
					if errno := (&node{c: a, ino: ino}).Setattr(bg, nil, sa, &fuse.AttrOut{}); errno != 0 {
						t.Fatalf("the truncate: %v", errno)
					}
				} else {
					want += "next;"
					if errno := program(a, "next;"); errno != 0 {
						t.Fatal(errno)
					}
				}
				for _, c := range []*Client{a, r} {
					if got := readAll(t, c, "f"); string(got) != want {
						t.Errorf("%s reads %q, want %q", c.cfg.ID, got, want)
					}
				}
			})
		}
	}
}
