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
	newest atomic.Value // string: the name of the file made last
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
	x.newest.Store(name)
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
	kind string // in place, append, both, rewrite, cut, extend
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
	case "both":
		out = append(edit{"in place", e.off, e.data}.play(out), e.data...)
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
	if x.fail.Load() == "" {
		x.save(f.fd)
	}
	return f.Close()
}

// save publishes fd, once more if a slow machine takes longer than a's 600 ms.
func (x *lateRig) save(fd *fileData) (errno syscall.Errno) {
	for range 20 {
		if errno = fd.publish(); errno != syscall.ETIMEDOUT {
			break
		}
	}
	return errno
}

func (x *lateRig) edit(fd *fileData, e edit) {
	x.Helper()
	var err error
	switch e.kind {
	case "in place":
		_, err = fd.write(e.data, e.off)
	case "append":
		_, err = fd.appendWrite(e.data)
	case "both":
		if _, err = fd.write(e.data, e.off); err == nil {
			_, err = fd.appendWrite(e.data)
		}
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
			{"both", at, fill('m', 700)}, {"append", 0, fill('m', appendChunkMax+500)}, {"rewrite", 0, fill('m', 900)}, {"cut", at, nil}, {"extend", int64(size) + 2000, nil}} {
			for _, fail := range []string{"it does not get there", "its answer is lost", "no room", "under a lease"} {
				if mine.kind == "both" && (size == 5000 || fail == "under a lease") {
					continue // one after the other
				}
				t.Run(fmt.Sprintf("%d bytes/%s %d at %d/%s", size, mine.kind, len(mine.data), mine.off, fail), func(t *testing.T) {
					t.Parallel()
					x := lateRigOf(t, fail == "under a lease")
					for _, theirs := range []*edit{nil, {"in place", at + 100, fill('t', 700)}, {"in place", 10, fill('t', 20)}, {"append", 0, fill('t', 300)}, {"cut", 0, nil}, {"rewrite", 0, fill('t', 1200)},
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
	} else if errno := x.save(x.late(name)); errno != 0 && errno != syscall.ESTALE { // as the unmount does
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
		for _, mine := range []edit{{"in place", 100, []byte("mine")}, {"rewrite", 0, []byte("mine")}, {"cut", 100, nil}, {"extend", int64(size) + 100, nil},
			{"append", 0, []byte("mine")}, {"both", 100, []byte("mine")}} {
			if mine.kind == "both" && size == 5000 {
				continue // one after the other
			}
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
			if errno := x.late(name).publish(); errno != syscall.ESTALE || !met.Load() {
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
// host's own close and the release. None of them tries once more: the other mount may
// have saved the file by then. It is late from the program's close on.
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
			if errno := h.Flush(bg); errno != syscall.ETIMEDOUT {
				t.Errorf("%d bytes, %s: the host's close: %v", size, mine.kind, errno)
			}
			h.Release(bg)
			if !h.fd.isLate() {
				t.Errorf("%d bytes, %s: the release saves it", size, mine.kind)
			}
			want := theirs.play(digits(size))
			if got := x.read(x.b, name); !bytes.Equal(got, want) {
				t.Errorf("%d bytes, %s: %s", size, mine.kind, diff(got, want))
			}
			inTime(t, func() bool { return bytes.Equal(x.read(x.a, name), want) })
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

// A program reads the file while the service is asked what became of the late save,
// and the other mount has saved it since. Ours are given up with the answer, not
// under the one that asks.
func TestAReadWhileALateSaveIsAskedFor(t *testing.T) {
	t.Parallel()
	x := newLateRig(t)
	for _, size := range []int{9000, 2<<20 + 5000} {
		name := x.file(digits(size))
		x.failing("it does not get there")
		if errno := x.program(x.a, name, edit{"in place", 100, []byte("mine")}); errno != syscall.ETIMEDOUT {
			t.Fatalf("close: %v", errno)
		}
		x.failing("")
		theirs := edit{"in place", 200, []byte("theirs")}
		x.must("the other mount's close", x.program(x.b, name, theirs))
		fd, read := x.late(name), false
		x.before.Store(func() {
			if !read {
				read = true
				x.read(x.a, name)
			}
		})
		if errno := fd.askAgain(); errno != 0 || !read {
			t.Errorf("%d bytes: asked: %v, read meanwhile: %v", size, errno, read)
		}
		x.before.Store(func() {})
		for _, c := range []*Client{x.a, x.b} {
			if got, want := x.read(c, name), theirs.play(digits(size)); !bytes.Equal(got, want) {
				t.Errorf("%d bytes, %s: %s", size, c.cfg.ID, diff(got, want))
			}
		}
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
			theirs := edit{"in place", 2000, []byte("theirs")}
			x.must("the other mount's close", x.program(x.b, name, theirs))
			x.lease()
			x.failing("")
			if errno := fd.publish(); errno != syscall.ESTALE {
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

// reader is a program on a that reads the newest file all the while.
func (x *lateRig) reader() {
	stop, done := make(chan struct{}), make(chan struct{})
	x.Cleanup(func() { close(stop); <-done })
	go func() {
		defer close(done)
		for {
			select {
			case <-stop:
				return
			case <-time.After(3 * time.Millisecond):
			}
			name, _ := x.newest.Load().(string)
			if f, errno := x.a.OpenName(x.dir, name, false); errno == 0 {
				f.ReadAll()
				f.Close()
			}
		}
	}()
}

// Random closes that fail on both mounts, with the saves of the other and of later
// programs in between: what was reported as saved is never undone.
func TestLateSavesNeverUndoASave(t *testing.T) {
	t.Parallel()
	r := rand.New(rand.NewSource(time.Now().UnixNano()))
	x := newLateRig(t)
	x.reader()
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
				fd.publish()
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

// The same with appends, and with either mount emptying the file at times: a record
// whose close said so is there once, no other twice, and none of before comes back
// into an emptied file.
func TestLateAppendsDoNotComeBack(t *testing.T) {
	t.Parallel()
	r := rand.New(rand.NewSource(time.Now().UnixNano()))
	x := newLateRig(t)
	x.reader()
	for round := range 3 {
		name := x.file(make([]byte, 1+r.Intn(2)*(2<<20)))
		want := map[int]int{} // of each record: 1 there, 0 there or not, -1 not there
		for i := range 30 {
			c, e := x.a, edit{"append", 0, fmt.Appendf(nil, "<%02d>", i)}
			if r.Intn(2) == 0 {
				c = x.b
			} else if r.Intn(2) == 0 {
				x.fail.Store([]string{"it does not get there", "its answer is lost", "no room"}[r.Intn(3)])
			}
			if r.Intn(8) == 0 {
				x.fail.Store("")
				e = edit{"cut", 0, nil}
				if len(x.read(c, name)) == 0 {
					continue // nothing to save: what is late is still on its own version
				}
			}
			f, errno := c.OpenName(wire2.RootIno, name, true)
			if errno == 0 { // else metad does not say what became of the one before
				x.edit(f.fd, e)
				errno = f.Close()
			}
			x.fail.Store("")
			switch {
			case e.kind == "cut":
				x.must("the close of the one that empties it", errno)
				for k := range i {
					want[k] = -1
				}
			case errno == 0:
				want[i] = 1
			}
			if fd := x.late(name); fd != nil && r.Intn(3) == 0 {
				fd.publish()
			}
			got := x.read(x.b, name)
			for k, w := range want {
				if n := bytes.Count(got, fmt.Appendf(nil, "<%02d>", k)); w == 1 && n != 1 || w == -1 && n != 0 || n > 1 {
					t.Fatalf("round %d step %d: record %d is there %d times, want %d: %q", round, i, k, n, w, bytes.Trim(got, "\x00"))
				}
			}
		}
	}
}
