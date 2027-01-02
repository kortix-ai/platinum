package client2

import (
	"bytes"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/access"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// lateRig: mount a, whose saves can be made to fail, and another mount b.
type lateRig struct {
	*testing.T
	a, b   *Client
	fail   atomic.Value // string: what becomes of a's saves
	before atomic.Value // func(): runs ahead of each save of a's that goes out
	sent   atomic.Int64 // a's tries to save a file while they fail
	last   sync.Map     // ino -> when its last request went out
	n      int
	dir    uint64 // a's programs write under the lease for it, unless it is the root
}

func newLateRig(t *testing.T) *lateRig { return lateRigOf(t, false) }

func lateRigOf(t *testing.T, lease bool) *lateRig {
	r, _, _ := realPair(t, func(c *metad.Config) { c.Cool = time.Millisecond }) // a lease may come back at once
	x := &lateRig{T: t, b: mkLeases(t, r, "lb", false), dir: wire2.RootIno}
	x.fail.Store("")
	x.before.Store(func() {})
	var tap *callTap
	x.a = mkLeases(t, r, "la", lease, func(c *Client) {
		tap = newCallTap(c)
		c.cfg.Exp = "pubfault"
		c.cfg.ReqTimeout = 600 * time.Millisecond // what a close without an answer takes
	})
	tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
		how := x.fail.Load().(string)
		if q.Op != wire2.OPublish && q.Op != wire2.OAppend {
			return send()
		}
		if how == "" {
			x.before.Load().(func())()
			return send()
		}
		// one without an answer is sent again until its deadline: one try
		if t, _ := x.last.Swap(q.Ino, time.Now()); t == nil || time.Since(t.(time.Time)) > time.Second {
			x.sent.Add(1)
		}
		switch how {
		case "its answer is lost":
			send()
			return nil, syscall.ETIMEDOUT
		case "no room":
			return &wire2.Resp{Errno: wire2.ENOSPC}, syscall.ENOSPC
		}
		return nil, syscall.ETIMEDOUT // "it does not get there"
	})
	if lease {
		x.dir = sharedMkdir(t, x.a, wire2.RootIno, "d")
	}
	return x
}

// failing: what becomes of a's saves from now on. Under the lease they are not
// sent one by one, so they fail before that (pubfault).
func (x *lateRig) failing(how string) {
	x.Helper()
	x.fail.Store(how)
	fault := filepath.Join(x.a.cfg.Cache, "pubfault")
	os.Remove(fault)
	if how != "" && x.dir != wire2.RootIno {
		if err := os.WriteFile(fault, nil, 0o600); err != nil {
			x.Fatal(err)
		}
	}
}

func (x *lateRig) lease() {
	x.Helper()
	if x.dir == wire2.RootIno {
		return
	}
	inTime(x.T, func() bool {
		x.a.dl.lmu.Lock()
		delete(x.a.dl.hot, x.dir)
		delete(x.a.dl.backoff, x.dir)
		x.a.dl.lmu.Unlock()
		x.a.requestLease(x.dir, "test")
		time.Sleep(10 * time.Millisecond)
		return x.a.leaseFor(x.dir) != nil
	})
}

func (x *lateRig) must(what string, errno syscall.Errno) {
	x.Helper()
	if errno != 0 {
		x.Fatalf("%s: %v", what, errno)
	}
}

// file is a new one with content, which both mounts have read.
func (x *lateRig) file(content []byte) string {
	x.Helper()
	x.n++
	name := fmt.Sprintf("f%d", x.n)
	f, _, errno := x.b.Create(x.dir, name, 0o644, true, false)
	x.must("create", errno)
	x.must("write", f.WriteAt(content, 0))
	x.must("close", f.Close())
	for _, c := range []*Client{x.a, x.b} {
		if got := x.read(c, name); !bytes.Equal(got, content) {
			x.Fatalf("%s starts as %d bytes, not %d", name, len(got), len(content))
		}
	}
	return name
}

func (x *lateRig) read(c *Client, name string) []byte {
	x.Helper()
	f, errno := c.OpenName(x.dir, name, false)
	x.must("open to read", errno)
	defer f.Close()
	b, _, errno := f.ReadAll()
	x.must("read", errno)
	return b
}

func (x *lateRig) late(name string) *fileData {
	x.Helper()
	in, errno := x.a.lookup(x.dir, name)
	x.must("lookup", errno)
	return x.a.fileIf(in.Ino)
}

// edit is what a program does to a file between its open and its close.
type edit struct {
	kind string // in place, append, rewrite, cut, extend
	off  int64
	data []byte
}

func (e edit) play(b []byte) []byte {
	out := append([]byte(nil), b...)
	switch e.kind {
	case "in place":
		if d := e.off + int64(len(e.data)) - int64(len(out)); d > 0 {
			out = append(out, make([]byte, d)...)
		}
		copy(out[e.off:], e.data)
	case "append":
		out = append(out, e.data...)
	case "rewrite":
		out = e.data
	case "cut":
		out = out[:e.off]
	case "extend":
		out = append(out, make([]byte, e.off-int64(len(out)))...)
	}
	return out
}

func (x *lateRig) program(c *Client, name string, e edit) syscall.Errno {
	x.Helper()
	f, errno := c.OpenName(x.dir, name, true)
	x.must("open to write", errno)
	x.edit(f.fd, e)
	return f.Close()
}

func (x *lateRig) edit(fd *fileData, e edit) {
	x.Helper()
	var err error
	switch e.kind {
	case "in place":
		_, err = fd.write(e.data, e.off)
	case "append":
		_, err = fd.appendWrite(e.data)
	case "rewrite":
		if err = fd.truncate(0); err == nil {
			_, err = fd.write(e.data, 0)
		}
	case "cut", "extend":
		err = fd.truncate(e.off)
	}
	if err != nil {
		x.Fatalf("%s: %v", e.kind, err)
	}
}

func (fd *fileData) isLate() bool {
	fd.mu.Lock()
	defer fd.mu.Unlock()
	return fd.late
}

// The last close of a file on a could not save it. Then b saves the file, or
// not, and a program on a writes it again, or not. What a had not saved is in the
// file in the end, unless that would undo what was saved after it.
func TestLateSaves(t *testing.T) {
	fill := func(c byte, n int) []byte { return bytes.Repeat([]byte{c}, n) }
	for _, size := range []int{5000, 2<<20 + 5000} {
		at := int64(size - 3000)
		for _, mine := range []edit{{"in place", at, fill('m', 700)}, {"in place", int64(size) + 100, fill('m', 700)}, {"append", 0, fill('m', 700)},
			{"append", 0, fill('m', appendChunkMax+500)}, {"rewrite", 0, fill('m', 900)}, {"cut", at, nil}, {"extend", int64(size) + 2000, nil}} {
			for _, fail := range []string{"it does not get there", "its answer is lost", "no room", "under a lease"} {
				t.Run(fmt.Sprintf("%d bytes/%s %d at %d/%s", size, mine.kind, len(mine.data), mine.off, fail), func(t *testing.T) {
					t.Parallel()
					x := lateRigOf(t, fail == "under a lease")
					for _, theirs := range []*edit{nil, {"in place", at + 100, fill('t', 700)}, {"in place", 10, fill('t', 20)}, {"append", 0, fill('t', 300)}, {"rewrite", 0, fill('t', 1200)},
						{"in place", at + 200, digits(size)[at+200:][:700]}} { // the last one saves what was there before
						for _, again := range []*edit{nil, {"in place", at + 200, fill('a', 100)}, {"append", 0, fill('a', 200)}} {
							name := "late"
							if theirs != nil {
								name += ", then there " + theirs.kind + fmt.Sprint(theirs.off)
							}
							if again != nil {
								name += ", then here " + again.kind
							}
							t.Run(name, func(t *testing.T) {
								x.T = t
								x.play(size, mine, fail, theirs, again)
							})
						}
					}
				})
			}
		}
	}
}

func digits(n int) []byte { return bytes.Repeat([]byte("0123456789"), n/10+1)[:n] }

func (x *lateRig) play(size int, mine edit, fail string, theirs, again *edit) {
	base := digits(size)
	name := x.file(base)
	r := x.open(name) // a program that reads all the while
	defer r.Close()
	x.lease()
	x.failing(fail)
	errno := x.program(x.a, name, mine)
	x.failing("")
	if errno == 0 {
		x.Fatal("the close says that it has saved")
	}
	if got := x.read(x.a, name); !bytes.Equal(got, mine.play(base)) {
		x.Fatal("a does not read what was written there")
	}
	wants := [][]byte{mine.play(base)}
	if theirs != nil {
		x.must("the other mount's close", x.program(x.b, name, *theirs))
		after := theirs.play(mine.play(base))
		switch {
		case fail == "its answer is lost": // it was saved
			wants = [][]byte{after}
		case mine.kind == "append":
			wants = [][]byte{mine.play(theirs.play(base))}
		default:
			wants = [][]byte{theirs.play(base)}
		}
		if fail == "under a lease" { // saved first where the lease went for theirs, or not
			wants = append(wants, after)
		}
	}
	if again != nil {
		x.must("the next program's close", x.program(x.a, name, *again))
		for i := range wants {
			wants[i] = again.play(wants[i])
		}
	} else if errno := x.late(name).saveLate(); errno != 0 {
		x.Fatalf("the late save: %v", errno)
	}
	got := x.read(x.b, name)
	if !slices.ContainsFunc(wants, func(w []byte) bool { return bytes.Equal(got, w) }) {
		x.Fatalf("the other mount reads: %s", diff(got, wants[0]))
	}
	if here := x.read(x.a, name); !bytes.Equal(here, got) {
		x.Fatalf("this mount reads: %s", diff(here, got))
	}
	waitFor(x.T, func() bool { b, _, _ := r.ReadAll(); return bytes.Equal(b, got) })
	if n, b := x.a.late.held(); n != 0 || b != 0 {
		x.Fatalf("still late: %d files, %d bytes", n, b)
	}
	if n, _ := x.a.unflushed(); n != 0 {
		x.Fatalf("%d files are unsaved", n)
	}
}

func (x *lateRig) open(name string) *File {
	x.Helper()
	f, errno := x.a.OpenName(x.dir, name, false)
	x.must("open to read", errno)
	return f
}

// The other mount saves the file in the very moment of the late save, which is
// refused then, and not done on top of it.
func TestLateSavesMeetAnotherSave(t *testing.T) {
	t.Parallel()
	x := newLateRig(t)
	for _, size := range []int{5000, 2<<20 + 5000} {
		for _, mine := range []edit{{"in place", 100, []byte("mine")}, {"rewrite", 0, []byte("mine")}, {"cut", 100, nil}, {"extend", int64(size) + 100, nil}} {
			name := x.file(digits(size))
			x.failing("no room")
			if errno := x.program(x.a, name, mine); errno != syscall.ENOSPC {
				t.Fatalf("close: %v", errno)
			}
			x.failing("")
			theirs := edit{"in place", 2000, []byte("theirs")}
			var met atomic.Bool
			x.before.Store(func() {
				if !met.Swap(true) {
					x.must("the other mount's close", x.program(x.b, name, theirs))
				}
			})
			if errno := x.late(name).saveLate(); errno != 0 || !met.Load() {
				t.Errorf("%d bytes, %s: %v, met %v", size, mine.kind, errno, met.Load())
			}
			x.before.Store(func() {})
			for _, c := range []*Client{x.a, x.b} {
				if got, want := x.read(c, name), theirs.play(digits(size)); !bytes.Equal(got, want) {
					t.Errorf("%d bytes, %s, %s: %s", size, mine.kind, c.cfg.ID, diff(got, want))
				}
			}
		}
	}
}

// A sandbox's program closes its file, which cannot be saved. Right behind come the
// host's own close and the release, and the mount's background saves whenever they
// get a turn. None of them tries once more: the other mount may have saved the file
// by then. It is late from the program's close on.
func TestAFileIsLateFromTheCloseThatFailed(t *testing.T) {
	t.Parallel()
	x := newLateRig(t)
	open := func(name string, e edit) *handle {
		in, errno := x.a.lookup(x.dir, name)
		x.must("lookup", errno)
		h := openH(t, x.a, in.Ino)
		x.failing("it does not get there")
		x.edit(h.fd, e)
		if errno := h.Flush(bg); errno != syscall.ETIMEDOUT {
			t.Fatalf("the program's close: %v", errno)
		}
		return h
	}
	for _, size := range []int{5000, 2<<20 + 5000} {
		for _, mine := range []edit{{"in place", 100, []byte("mine")}, {"rewrite", 0, []byte("mine")}, {"cut", 100, nil}, {"append", 0, []byte("mine")}} {
			name := x.file(digits(size))
			h := open(name, mine)
			theirs := edit{"in place", 50, bytes.Repeat([]byte("t"), 100)}
			x.must("the other mount's close", x.program(x.b, name, theirs))
			x.failing("")
			for who, save := range map[string]func() syscall.Errno{
				"the background saves": func() syscall.Errno { return h.fd.publishFor(background) },
				"the background asks":  h.fd.askAgain,
				"the host's close":     func() syscall.Errno { return h.Flush(bg) },
			} {
				if errno := save(); errno != syscall.ETIMEDOUT {
					t.Errorf("%d bytes, %s: %s: %v", size, mine.kind, who, errno)
				}
			}
			h.Release(bg)
			want := theirs.play(digits(size))
			if mine.kind == "append" {
				want = mine.play(want)
			}
			inTime(t, func() bool { return !x.a.fileIf(h.fd.ino).isLate() })
			for _, c := range []*Client{x.a, x.b} {
				if got := x.read(c, name); !bytes.Equal(got, want) {
					t.Errorf("%d bytes, %s, %s: %s", size, mine.kind, c.cfg.ID, diff(got, want))
				}
			}
		}
	}
	// A file that is written after the close that failed is saved by the next one,
	// and so is one that a program closes again later.
	for _, more := range []bool{true, false} {
		name := x.file(digits(5000))
		want := edit{"in place", 100, []byte("mine")}
		h := open(name, want)
		x.failing("")
		if more {
			want.data = []byte("more")
			x.edit(h.fd, want)
		} else {
			time.Sleep(openPubAfter)
		}
		x.must("the next close", h.Flush(bg))
		if got := x.read(x.b, name); !bytes.Equal(got, want.play(digits(5000))) {
			t.Errorf("written since %v: %s", more, diff(got, want.play(digits(5000))))
		}
		h.Release(bg)
	}
}

// The mount has the lease again by the time of the late save, and nobody to ask:
// it knows itself that the other mount saved the file in between.
func TestLateSavesUnderANewLease(t *testing.T) {
	t.Parallel()
	for _, mine := range []edit{{"in place", 100, []byte("mine")}, {"rewrite", 0, []byte("mine")}, {"cut", 100, nil}} {
		t.Run(mine.kind, func(t *testing.T) {
			t.Parallel()
			x := lateRigOf(t, true)
			name := x.file(digits(5000))
			x.lease()
			x.failing("under a lease")
			if errno := x.program(x.a, name, mine); errno != syscall.EIO {
				t.Fatalf("close: %v", errno)
			}
			fd := x.late(name)
			for range 10 { // not by itself before the lease is back
				x.a.late.failed(fd, syscall.EIO)
			}
			theirs := edit{"in place", 2000, []byte("theirs")}
			x.must("the other mount's close", x.program(x.b, name, theirs))
			x.lease()
			x.failing("")
			if errno := fd.saveLate(); errno != 0 {
				t.Errorf("the late save: %v", errno)
			}
			for _, c := range []*Client{x.a, x.b} {
				if got, want := x.read(c, name), theirs.play(digits(5000)); !bytes.Equal(got, want) {
					t.Errorf("%s: %s", c.cfg.ID, diff(got, want))
				}
			}
		})
	}
}

// inTime waits for what the mount does by itself, which has its pauses.
func inTime(t *testing.T, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(15 * time.Second); !ok(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("not within 15 s")
		}
	}
}

// The mount saves it by itself, soon after its saves can be done again.
func TestLateFilesAreSavedByThemselves(t *testing.T) {
	t.Parallel()
	x := newLateRig(t)
	base := bytes.Repeat([]byte{'0'}, 1<<20+5000)
	var names []string
	edits := []edit{{"in place", 1 << 20, []byte("mine")}, {"append", 0, []byte("mine")}, {"rewrite", 0, []byte("mine")}, {"cut", 4, nil}}
	for range edits {
		names = append(names, x.file(base))
	}
	x.failing("no room")
	for i, e := range edits {
		if errno := x.program(x.a, names[i], e); errno != syscall.ENOSPC {
			t.Fatalf("close: %v", errno)
		}
	}
	if n, b := x.a.late.held(); n != len(edits) || b <= 0 {
		t.Fatalf("held: %d files, %d bytes", n, b)
	}
	time.Sleep(5 * time.Second)
	x.fail.Store("")
	t0 := time.Now()
	inTime(t, func() bool { n, _ := x.a.late.held(); return n == 0 })
	t.Logf("saved %v after it was possible again", time.Since(t0).Round(time.Millisecond))
	for i, e := range edits {
		if got, want := x.read(x.b, names[i]), e.play(base); !bytes.Equal(got, want) {
			t.Errorf("%s: %s", e.kind, diff(got, want))
		}
	}
	if n := x.a.stats.lateSaved.Load(); n != int64(len(edits)) {
		t.Errorf("counted %d saves", n)
	}
}

// It ends with the file, with the right to write, and with the mount.
func TestLateSavesEnd(t *testing.T) {
	late := func(t *testing.T) (*lateRig, string) {
		t.Parallel()
		x := newLateRig(t)
		name := x.file([]byte("before"))
		x.failing("it does not get there")
		if errno := x.program(x.a, name, edit{"in place", 0, []byte("mine")}); errno != syscall.ETIMEDOUT {
			t.Fatalf("close: %v", errno)
		}
		return x, name
	}
	ended := func(t *testing.T, x *lateRig) {
		t.Helper()
		inTime(t, func() bool { n, b := x.a.late.held(); return n == 0 && b == 0 })
		if n, _ := x.a.unflushed(); n != 0 {
			t.Errorf("%d files are unsaved", n)
		}
		n := x.sent.Load()
		time.Sleep(3 * time.Second)
		if d := x.sent.Load() - n; d != 0 {
			t.Errorf("%d more saves went out", d)
		}
	}
	t.Run("deleted here", func(t *testing.T) {
		x, name := late(t)
		x.must("unlink", x.a.Unlink(wire2.RootIno, name))
		ended(t, x)
	})
	t.Run("deleted by another mount", func(t *testing.T) {
		x, name := late(t)
		x.must("unlink", x.b.Unlink(wire2.RootIno, name))
		ended(t, x)
	})
	t.Run("replaced by another mount", func(t *testing.T) {
		x, name := late(t)
		other := x.file([]byte("another one"))
		x.must("rename", x.b.Rename(wire2.RootIno, other, wire2.RootIno, name, 0))
		ended(t, x)
		for _, c := range []*Client{x.a, x.b} {
			if got := x.read(c, name); string(got) != "another one" {
				t.Errorf("%s reads %q", c.cfg.ID, got)
			}
		}
	})
	t.Run("the unmount saves it", func(t *testing.T) {
		x, name := late(t)
		time.AfterFunc(1500*time.Millisecond, func() { x.fail.Store("") })
		t0 := time.Now()
		x.a.drain(nil)
		x.a.Close()
		if d := time.Since(t0); d < time.Second {
			t.Errorf("the unmount ended after %v, before it could save", d)
		}
		if got := x.read(x.b, name); string(got) != "minere" {
			t.Errorf("after the unmount: %q", got)
		}
		n := x.sent.Load()
		time.Sleep(3 * time.Second)
		if d := x.sent.Load() - n; d != 0 {
			t.Errorf("%d more saves went out", d)
		}
	})
}

// A mount whose credential allows only reading from now on: what is late is
// given up, and the unmount does not wait for it.
func TestLateSavesEndWithTheRightToWrite(t *testing.T) {
	t.Parallel()
	for _, e := range []edit{{"in place", 0, []byte("mine")}, {"append", 0, []byte("mine")}} {
		t.Run(e.kind, func(t *testing.T) {
			_, ops, http := credMetad(t, true)
			keys := access.NewKeyring(credTestSecret)
			src, nonces := &credSource{}, make(chan string, 8)
			src.set(keys.Mint("h1", "va", access.RW, time.Minute))
			c := credClient(t, ops, http, src, nonces)
			waitNonce(t, nonces, "the first one")
			x := &lateRig{T: t, a: c, b: c, dir: wire2.RootIno}
			name := x.file([]byte("before"))
			src.set(keys.Mint("h1", "va", access.RO, 2*time.Minute))
			waitNonce(t, nonces, "the one to read with")
			if errno := x.program(c, name, e); errno != syscall.EROFS {
				t.Fatalf("close: %v", errno)
			}
			if got := x.read(c, name); string(got) != string(e.play([]byte("before"))) {
				t.Errorf("before it is given up: %q", got)
			}
			inTime(t, func() bool { n, _ := c.late.held(); return n == 0 })
			if got := x.read(c, name); string(got) != "before" {
				t.Errorf("it reads %q", got)
			}
			if n := c.stats.lateGivenUp.Load(); n != 1 {
				t.Errorf("counted %d files given up", n)
			}
			done := make(chan bool)
			go func() { c.drain(nil); close(done) }()
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Error("the unmount waits")
			}
		})
	}
}

// The tries get rarer, also for a save without an answer.
func TestLateSavesBackOff(t *testing.T) {
	t.Parallel()
	for _, fail := range []string{"no room", "it does not get there"} {
		t.Run(fail, func(t *testing.T) {
			t.Parallel()
			x := newLateRig(t)
			for i := range 3 {
				name := x.file([]byte("before"))
				x.failing(fail)
				if x.program(x.a, name, []edit{{"append", 0, []byte("mine")}, {"in place", 0, []byte("mine")}, {"rewrite", 0, []byte("mine")}}[i]) == 0 {
					t.Fatal("the close says that it has saved")
				}
				x.failing("")
			}
			x.failing(fail)
			x.sent.Store(0)
			time.Sleep(16 * time.Second) // tries after 2, 4 more and 8 more seconds: 3 for each file
			if n := x.sent.Load(); n < 6 || n > 9 {
				t.Errorf("%d tries for 3 files in 16 s", n)
			}
			l := &x.a.late
			for range 10 {
				for fd := range l.files {
					l.failed(fd, syscall.ENOSPC)
				}
			}
			l.mu.Lock()
			for _, f := range l.files {
				if f.wait != lateMost {
					t.Errorf("the longest pause: %v", f.wait)
				}
			}
			l.mu.Unlock()
		})
	}
}

// While metad does not answer, one file is tried at a time: each try takes as long
// as a request may, and the others wait for the next round.
func TestLateSavesDoNotQueueUp(t *testing.T) {
	t.Parallel()
	x := newLateRig(t)
	for range 20 {
		name := x.file([]byte("before"))
		x.failing("no room")
		if errno := x.program(x.a, name, edit{"append", 0, []byte("mine")}); errno != syscall.ENOSPC {
			t.Fatalf("close: %v", errno)
		}
		x.failing("")
	}
	x.failing("it does not get there")
	inTime(t, func() bool { return x.sent.Load() > 20 }) // the first of them is out
	n := x.sent.Load()
	time.Sleep(5 * time.Second)
	if d := x.sent.Load() - n; d < 3 || d > 6 { // rounds are a second apart
		t.Errorf("%d tries in 5 s", d)
	}
}

func TestLateSavesWithoutAConnection(t *testing.T) {
	t.Parallel()
	m := newMetadSet(t, 1)
	c, err := New(Config{Metad: m.ops[0], HTTP: m.htp[0], Vol: "rs", Cache: t.TempDir(), ID: "a", Mountpoint: "/x", NoLeases: true, ReqTimeout: time.Second})
	if err != nil {
		t.Fatal(err)
	}
	var tries atomic.Int64
	newCallTap(c).onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
		if q.Op != wire2.OQuota { // the mount asks for that on its own
			tries.Add(1)
		}
		return send()
	})
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	b := m.client(t, "b")
	x := &lateRig{T: t, a: c, b: b, dir: wire2.RootIno}
	edits := []edit{{"in place", 0, []byte("mine")}, {"append", 0, []byte("mine")}, {"rewrite", 0, []byte("mine")}}
	var names []string
	var open []*File
	for range edits {
		name := x.file([]byte("before"))
		f, errno := c.OpenName(wire2.RootIno, name, true)
		x.must("open", errno)
		names, open = append(names, name), append(open, f)
	}
	m.kill(0)
	x.must("write", open[0].WriteAt([]byte("mine"), 0))
	x.must("append", open[1].Append([]byte("mine")))
	x.must("truncate", open[2].Truncate(0))
	x.must("write", open[2].WriteAt([]byte("mine"), 0))
	for _, f := range open {
		if errno := f.Close(); errno != syscall.ETIMEDOUT {
			t.Fatalf("close: %v", errno)
		}
	}
	inTime(t, func() bool { return !c.k.connected() })
	time.Sleep(time.Second) // a try that has begun
	for _, f := range open {
		for range 10 { // the longest pause, which ends with the connection
			c.late.failed(f.fd, syscall.ETIMEDOUT)
		}
	}
	tries.Store(0)
	time.Sleep(6 * time.Second)
	if n := tries.Load(); n != 0 {
		t.Errorf("%d requests while there was no connection", n)
	}
	m.start(0)
	t0 := time.Now()
	inTime(t, func() bool { n, _ := c.late.held(); return n == 0 })
	t.Logf("saved %v after the service was back", time.Since(t0).Round(time.Millisecond))
	for i, e := range edits {
		if got, want := x.read(b, names[i]), e.play([]byte("before")); !bytes.Equal(got, want) {
			t.Errorf("%s: %q, want %q", e.kind, got, want)
		}
	}
}

// At the limit no file is opened for writing, and the error is the one the saves
// had. Nothing is thrown away: what is held is saved later, all of it. Deleting a
// file makes room, and reading goes on.
func TestLateFilesAreBounded(t *testing.T) {
	keepB, keepN := lateBytes, lateFiles
	t.Cleanup(func() { lateBytes, lateFiles = keepB, keepN })
	for _, by := range []string{"bytes", "files"} {
		t.Run(by, func(t *testing.T) {
			lateBytes, lateFiles = keepB, keepN
			if by == "bytes" {
				lateBytes = 3 << 20
			} else {
				lateFiles = 3
			}
			x := newLateRig(t)
			data := bytes.Repeat([]byte{'m'}, 1<<20)
			other := x.file([]byte("another one"))
			w, errno := x.a.OpenName(wire2.RootIno, other, true)
			x.must("open", errno)
			var names []string
			for range 3 {
				names = append(names, x.file([]byte("before")))
			}
			x.failing("no room")
			for _, name := range names {
				if errno := x.program(x.a, name, edit{"rewrite", 0, data}); errno != syscall.ENOSPC {
					t.Fatalf("close: %v", errno)
				}
			}
			for _, name := range []string{other, names[0]} {
				if _, errno := x.a.OpenName(wire2.RootIno, name, true); errno != syscall.ENOSPC {
					t.Errorf("open to write at the limit: %v", errno)
				}
			}
			if _, _, errno := x.a.Create(wire2.RootIno, "new", 0o644, true, false); errno != syscall.ENOSPC {
				t.Errorf("create at the limit: %v", errno)
			}
			if _, errno := x.b.lookup(wire2.RootIno, "new"); errno != syscall.ENOENT {
				t.Errorf("the refused create left a file: %v", errno)
			}
			if got := x.read(x.a, names[0]); !bytes.Equal(got, data) {
				t.Errorf("a reads %d bytes", len(got))
			}
			x.must("unlink", x.a.Unlink(wire2.RootIno, names[2]))
			inTime(t, func() bool { n, _ := x.a.late.held(); return n == 2 })
			f, errno := x.a.OpenName(wire2.RootIno, other, true)
			x.must("open to write once there is room", errno)
			x.fail.Store("")
			x.must("close", f.Close())
			x.must("close of the one that was open before", w.Close())
			inTime(t, func() bool { n, b := x.a.late.held(); return n == 0 && b == 0 })
			for _, name := range names[:2] {
				if got := x.read(x.b, name); !bytes.Equal(got, data) {
					t.Errorf("%s: %d bytes are saved", name, len(got))
				}
			}
		})
	}
}

// Random closes that fail on both mounts, with the saves of the other and of later
// programs in between: what was reported as saved is never undone.
func TestLateSavesNeverUndoASave(t *testing.T) {
	t.Parallel()
	r := rand.New(rand.NewSource(time.Now().UnixNano()))
	x := newLateRig(t)
	const slots, slot = 8, 700
	for round := range 40 {
		base := make([]byte, slots*slot*(1+r.Intn(2)*200))
		name := x.file(base)
		saved := make([]byte, slots) // by either, as reported
		for i := range 30 {
			s, v := r.Intn(slots), byte(1+i)
			c := x.a
			if r.Intn(2) == 0 {
				c = x.b
			} else if r.Intn(2) == 0 {
				x.fail.Store([]string{"it does not get there", "its answer is lost", "no room"}[r.Intn(3)])
			}
			f, errno := c.OpenName(wire2.RootIno, name, true)
			if errno == 0 {
				x.must("write", f.WriteAt(bytes.Repeat([]byte{v}, slot), int64(s*slot)))
				if errno = f.Close(); errno == 0 {
					saved[s] = v
				}
			}
			x.fail.Store("")
			if fd := x.late(name); fd != nil && r.Intn(3) == 0 {
				fd.saveLate()
			}
			if got := x.read(x.b, name); errno == 0 && !bytes.Equal(got[s*slot:(s+1)*slot], bytes.Repeat([]byte{v}, slot)) {
				t.Fatalf("round %d: slot %d is %d right after %d was saved", round, s, got[s*slot], v)
			}
			for k, v := range saved {
				if got := x.read(x.b, name)[k*slot]; got < v { // later values are higher
					t.Fatalf("round %d step %d: slot %d goes back from %d to %d", round, i, k, v, got)
				}
			}
		}
	}
}
