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
	before atomic.Value // func(): runs ahead of each save of a's
	looks  atomic.Value // func(): and ahead of each question of a's for a file's version
	sent   atomic.Int64 // a's tries to save a file while they fail
	last   sync.Map     // ino -> when its last request went out
	newest atomic.Value // string: the name of the file made last
	n      int
	dir    uint64 // a's programs write under the lease for it, unless it is the root
}

func newLateRig(t *testing.T) *lateRig { return lateRigOf(t, false, 600*time.Millisecond) }

// lateRigOf: patience is what a's close takes that gets no answer.
func lateRigOf(t *testing.T, lease bool, patience time.Duration) *lateRig {
	r, _, _ := realPair(t, func(c *metad.Config) { c.Cool = time.Millisecond }) // a lease may come back at once
	x := &lateRig{T: t, b: mkLeases(t, r, "lb", false), dir: wire2.RootIno}
	x.fail.Store("")
	x.before.Store(func() {})
	x.looks.Store(func() {})
	var tap *callTap
	x.a = mkLeases(t, r, "la", lease, func(c *Client) {
		tap = newCallTap(c)
		c.cfg.Exp = "pubfault"
		c.cfg.ReqTimeout = patience
	})
	tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
		how := x.fail.Load().(string)
		if q.Op == wire2.OGetattr {
			x.looks.Load().(func())()
		}
		if q.Op != wire2.OPublish && q.Op != wire2.OAppend {
			r, errno := send()
			for i := 0; errno == syscall.ETIMEDOUT && i < 20; i++ { // a slow machine takes longer than that
				r, errno = send()
			}
			return r, errno
		}
		x.before.Load().(func())()
		if how == "" {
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
	for i := 0; errno != 0 && i < 20; i++ { // a slow machine
		b, _, errno = f.ReadAll()
	}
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
	return x.end(x.begin(c, name), e)
}

func (x *lateRig) begin(c *Client, name string) *File {
	x.Helper()
	f, errno := c.OpenName(x.dir, name, true)
	x.must("open to write", errno)
	return f
}

func (x *lateRig) end(f *File, e edit) syscall.Errno {
	x.Helper()
	x.edit(f, e)
	if x.fail.Load() == "" {
		x.save(f.fd)
	}
	return f.Close()
}

// save publishes fd, once more on a slow machine.
func (x *lateRig) save(fd *fileData) (errno syscall.Errno) {
	for range 20 {
		if errno = fd.publish(); errno != syscall.ETIMEDOUT {
			break
		}
	}
	return errno
}

// edit: a program changes the file through by, a *File or a *handle.
func (x *lateRig) edit(by any, e edit) {
	x.Helper()
	if err := e.through(by); err != nil {
		x.Fatalf("%s: %v", e.kind, err)
	}
}

func (e edit) through(by any) (err error) {
	fd := (*fileData)(nil)
	switch f := by.(type) {
	case *File:
		fd = f.fd
	case *handle:
		fd = f.fd
	}
	switch e.kind {
	case "in place":
		_, err = fd.writeBy(by, e.data, e.off)
	case "append":
		_, err = fd.appendBy(by, e.data)
	case "both":
		if _, err = fd.writeBy(by, e.data, e.off); err == nil {
			_, err = fd.appendBy(by, e.data)
		}
	case "rewrite":
		if err = fd.truncateBy(by, 0); err == nil {
			_, err = fd.writeBy(by, e.data, 0)
		}
	case "cut", "extend":
		err = fd.truncateBy(by, e.off)
	}
	return err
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
		for m, mine := range []edit{{"in place", at, fill('m', 700)}, {"in place", int64(size) + 100, fill('m', 700)}, {"append", 0, fill('m', 700)},
			{"both", at, fill('m', 700)}, {"append", 0, fill('m', appendChunkMax+500)}, {"rewrite", 0, fill('m', 900)}, {"cut", at, nil}, {"extend", int64(size) + 2000, nil}} {
			for f, fail := range []string{"it does not get there", "its answer is lost", "no room", "under a lease"} {
				if mine.kind == "both" && (size == 5000 || fail == "under a lease") {
					continue // one after the other
				}
				t.Run(fmt.Sprintf("%d bytes/%s %d at %d/%s", size, mine.kind, len(mine.data), mine.off, fail), func(t *testing.T) {
					t.Parallel()
					x := lateRigOf(t, fail == "under a lease", 600*time.Millisecond)
					for k, theirs := range []*edit{nil, {"in place", at + 100, fill('t', 700)}, {"in place", 10, fill('t', 20)}, {"append", 0, fill('t', 300)}, {"cut", 0, nil}, {"rewrite", 0, fill('t', 1200)},
						{"in place", at + 200, digits(size)[at+200:][:700]}} { // the last one saves what was there before
						for i, again := range []*edit{nil, {"in place", at + 200, fill('a', 100)}, {"append", 0, fill('a', 200)}, {"in place", at + 200, fill('a', 100)}, {"append", 0, fill('a', 200)}, {"rewrite", 0, fill('a', 200)}} {
							if size > 1<<20 && raceOn && (m+f+k+i)%6 != 0 {
								continue
							}
							name, early := "late", i > 2
							if early {
								name += ", and opened again"
							}
							if theirs != nil {
								name += ", then there " + theirs.kind + fmt.Sprint(theirs.off)
							}
							if again != nil {
								name += ", then here " + again.kind
							}
							t.Run(name, func(t *testing.T) {
								x.T = t
								x.play(size, mine, fail, theirs, again, early)
							})
						}
					}
				})
			}
		}
	}
}

func digits(n int) []byte { return bytes.Repeat([]byte("0123456789"), n/10+1)[:n] }

func (x *lateRig) play(size int, mine edit, fail string, theirs, again *edit, early bool) {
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
	var next *File
	if early {
		next = x.begin(x.a, name)
	}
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
		if next == nil {
			next = x.begin(x.a, name)
		}
		x.must("the next program's close", x.end(next, *again))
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
		x.edit(h, e)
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
			x.edit(h, want)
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
			x := lateRigOf(t, true, 600*time.Millisecond)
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
	rounds := 40
	if raceOn {
		rounds = 12
	}
	for round := range rounds {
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
			f := x.begin(c, name)
			errno := f.WriteAt(bytes.Repeat([]byte{v}, slot), int64(s*slot))
			if e := f.Close(); errno == 0 { // else what is late could not be saved before it
				errno = e
			}
			if errno == 0 {
				saved[s] = v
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
			c, e, fail := x.a, edit{"append", 0, fmt.Appendf(nil, "<%02d>", i)}, ""
			if r.Intn(2) == 0 {
				c = x.b
			} else if r.Intn(2) == 0 {
				fail = []string{"it does not get there", "its answer is lost", "no room"}[r.Intn(3)]
			}
			if r.Intn(8) == 0 {
				fail, e = "", edit{"cut", 0, nil}
				if len(x.read(c, name)) == 0 {
					continue // nothing to save: what is late is still on its own version
				}
			}
			f := x.begin(c, name)
			if fail == "no room" { // for what is late, too
				x.fail.Store(fail)
			}
			err := e.through(f)
			x.fail.Store(fail)
			errno := f.Close()
			if err != nil { // what is late could not be saved before it
				errno = ioErrno(err)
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

// Two programs here, one of them runs twice, and the other mount empties the file and
// saves that, in every order. Some closes here fail. A record whose close says that it
// is saved is there, and no record of a close that failed comes back into a file that
// the other mount has saved since.
func TestLateSavesInEveryOrder(t *testing.T) {
	t.Parallel()
	const first, second, other, there = 0, 1, 2, 3 // whose steps: the first program's two runs, the other one's, the other mount's
	var orders [][]int
	var order func(done []int, left [4]int)
	order = func(done []int, left [4]int) {
		if left == [4]int{} {
			orders = append(orders, slices.Clone(done))
		}
		for who := range left {
			if left[who] > 0 && (who != second || left[first] == 0) {
				l := left
				l[who]--
				order(append(done, who), l)
			}
		}
	}
	order(nil, [4]int{3, 3, 3, 1})
	for _, kind := range []string{"append", "in place", "both"} {
		for _, size := range []int{5000, 2<<20 + 5000} {
			if kind == "both" && size == 5000 {
				continue // a small file has never both unsaved
			}
			every := 2
			if size > 1<<20 && raceOn {
				every = 30
			}
			for part := range 2 {
				t.Run(fmt.Sprintf("%s, %d bytes, %d", kind, size, part), func(t *testing.T) {
					t.Parallel()
					x := lateRigOf(t, false, time.Minute) // every close here gets an answer
					for i, o := range orders {
						if i%every != part {
							continue
						}
						for _, fails := range [][3]bool{{first: true}, {second: true}, {first: true, other: true}, {other: true, second: i%4 < 2}} {
							x.T = t
							x.inOrder(kind, size, o, fails)
							if t.Failed() {
								return
							}
						}
					}
				})
			}
		}
	}
}

func (x *lateRig) inOrder(kind string, size int, order []int, fails [3]bool) {
	name := x.file(digits(size))
	type run struct {
		f                            *File
		steps, opened, wrote, closed int
		failed                       bool
		saved                        int // by the close of whichever program
	}
	var rs [3]run
	emptied := 0
	rec := func(who int) edit {
		return edit{kind, int64(10 * who), fmt.Appendf(nil, "<record%d>", who)}
	}
	for i, who := range order {
		i++
		if who == 3 {
			emptied = i
			x.must("the other mount's close", x.program(x.b, name, edit{"rewrite", 0, bytes.Repeat([]byte("t"), 50)}))
			continue
		}
		r := &rs[who]
		switch r.steps++; r.steps {
		case 1:
			r.f, r.opened = x.begin(x.a, name), i
		case 2:
			x.edit(r.f, rec(who))
			r.wrote = i
		case 3:
			if fails[who] {
				x.failing("no room")
			}
			errno := r.f.Close()
			x.failing("")
			r.closed = i
			if r.failed = errno != 0; r.failed {
				if !fails[who] {
					x.Fatalf("%v, failing %v: close of %d: %v", order, fails, who, errno)
				}
				break
			}
			for k := range rs {
				if o := &rs[k]; o.wrote > 0 && o.saved == 0 && !o.failed {
					o.saved = i
				}
			}
		}
	}
	if errno := x.save(x.late(name)); errno != 0 && errno != syscall.ESTALE {
		x.Fatalf("%v, failing %v: the late save: %v", order, fails, errno)
	}
	// What a close could not save goes with the next close, if another program has
	// something unsaved then. The one it ends with saves all of that, or has failed too.
	end := func(who int) int {
		for rs[who].failed {
			at, next, more := rs[who].closed, -1, false
			for q, o := range rs {
				more = more || o.wrote > 0 && o.wrote < at && at < o.closed && (o.saved == 0 || o.saved > at)
				if o.closed > at && (next < 0 || o.closed < rs[next].closed) {
					next = q
				}
			}
			if !more {
				break
			}
			who = next
		}
		return who
	}
	got := x.read(x.b, name)
	for who, r := range rs {
		saved, late := r.saved, false
		if saved == 0 {
			saved, late = rs[end(who)].closed, rs[end(who)].failed
		}
		want := 1
		if saved < emptied {
			want = 0
		} else if late { // it is on the version that the first of them opened
			for q, o := range rs {
				if o.failed && end(q) == end(who) && o.opened < emptied {
					want = -1 // either: that is the one of before, or the other mount's
				}
			}
		}
		n := bytes.Count(got, rec(who).data)
		if kind == "both" { // there twice, or not at all
			n = n/2 + 2*(n%2)
		}
		if want >= 0 && n != want || n > 1 {
			x.Errorf("%v (0 and 1: one program, 2: another one, 3: the other mount), failing %v: the record of %d is there %d times, want %d: %.120q", order, fails, who, n, want, got)
		}
	}
	if here := x.read(x.a, name); !bytes.Equal(here, got) {
		x.Errorf("%v, failing %v: this mount reads: %s", order, fails, diff(here, got))
	}
}

// Two programs open the file again and write, while the service is asked what became
// of the late save. The other mount saves as soon as one of them has written. That
// one's bytes are its own, and not late: they stay.
func TestTwoProgramsWaitForALateSave(t *testing.T) {
	t.Parallel()
	for range 4 {
		t.Run("", func(t *testing.T) {
			t.Parallel()
			x := newLateRig(t)
			for round := range 10 {
				name := x.file(digits(2<<20 + 5000)) // its saves leave the file to others while they are out
				x.failing("it does not get there")
				if errno := x.program(x.a, name, edit{"in place", 100, []byte("late")}); errno != syscall.ETIMEDOUT {
					t.Fatalf("close: %v", errno)
				}
				x.failing("")
				var asked, saved atomic.Bool
				var wrote atomic.Int32
				theirs := edit{"in place", 5000, []byte("theirs")}
				save := func() {
					if !saved.Swap(true) {
						x.must("the other mount's close", x.program(x.b, name, theirs))
					}
				}
				x.before.Store(func() {
					if !asked.Swap(true) {
						time.Sleep(50 * time.Millisecond) // both wait for the answer by then
					}
				})
				x.looks.Store(func() {
					if wrote.Load() > 0 {
						save()
					}
				})
				want := theirs.play(digits(2<<20 + 5000))
				var wg sync.WaitGroup
				for i := range 2 {
					e := edit{"in place", int64(1000 * (i + 1)), fmt.Appendf(nil, "program %d", i)}
					want = e.play(want)
					wg.Go(func() {
						f, errno := x.a.OpenName(x.dir, name, true)
						if errno == 0 {
							errno = f.WriteAt(e.data, e.off)
						}
						wrote.Add(1)
						for end := time.Now().Add(5 * time.Second); wrote.Load() < 2 && time.Now().Before(end); {
							time.Sleep(time.Millisecond)
						}
						if errno == 0 {
							save()
							errno = f.Close()
						}
						if errno != 0 {
							t.Errorf("round %d, program %d: %v", round, i, errno)
						}
					})
				}
				wg.Wait()
				x.before.Store(func() {})
				x.looks.Store(func() {})
				got := x.read(x.b, name)
				if copy(want[100:], got[100:104]); !bytes.Equal(got, want) { // the late ones are there, or not
					t.Fatalf("round %d: %s", round, diff(got, want))
				}
			}
		})
	}
}

// The kernel hands a close on and its release behind it, and a program may have the
// file open again before that one is here, or have had it open all the time.
func TestTheReleaseComesAfterTheNextWrite(t *testing.T) {
	t.Parallel()
	x := newLateRig(t)
	for _, size := range []int{5000, 2<<20 + 5000} {
		for _, kind := range []string{"append", "in place"} {
			for _, before := range []bool{false, true} {
				name := x.file(digits(size))
				in, errno := x.a.lookup(x.dir, name)
				x.must("lookup", errno)
				var next *handle
				if before {
					next = openH(t, x.a, in.Ino)
				}
				h := openH(t, x.a, in.Ino)
				x.failing("no room")
				x.edit(h, edit{kind, 100, []byte("mine")})
				if errno := h.Flush(bg); errno != syscall.ENOSPC {
					t.Fatalf("the close: %v", errno)
				}
				x.failing("")
				if !before {
					next = openH(t, x.a, in.Ino)
				}
				theirs := edit{"rewrite", 0, bytes.Repeat([]byte("t"), 200)}
				x.must("the other mount's close", x.program(x.b, name, theirs))
				released := make(chan struct{})
				go func() {
					defer close(released)
					time.Sleep(50 * time.Millisecond)
					h.Release(bg)
				}()
				again := edit{kind, 50, []byte("next")}
				x.edit(next, again)
				x.must("the next close", next.Flush(bg))
				next.Release(bg)
				<-released
				if got, want := x.read(x.b, name), again.play(theirs.play(nil)); !bytes.Equal(got, want) {
					t.Errorf("%s, %d bytes, open before: %v: %.220q", kind, size, before, got)
				}
			}
		}
	}
}

// A program closes the file and waits for another one's append, which fails. The other
// mount saves the file before the release of that one comes, so its bytes are given
// up. That is not what the waiting close says: nothing of it was its own.
func TestACloseThatWaitedForAnothersAppend(t *testing.T) {
	t.Parallel()
	for _, size := range []int{5000, 2<<20 + 5000} {
		t.Run(fmt.Sprint(size), func(t *testing.T) {
			t.Parallel()
			x := newLateRig(t)
			name := x.file(digits(size))
			in, errno := x.a.lookup(x.dir, name)
			x.must("lookup", errno)
			h, waits := openH(t, x.a, in.Ino), openH(t, x.a, in.Ino)
			x.edit(h, edit{"append", 0, []byte("mine")})
			out, goOn, once := make(chan struct{}), make(chan struct{}), sync.Once{}
			x.failing("no room")
			x.before.Store(func() { once.Do(func() { close(out); <-goOn }) })
			first, second := make(chan syscall.Errno, 1), make(chan syscall.Errno, 1)
			go func() { first <- h.Flush(bg) }()
			<-out
			go func() { second <- waits.Flush(bg) }()
			time.Sleep(50 * time.Millisecond) // it waits for the append
			close(goOn)
			if errno := <-first; errno != syscall.ENOSPC {
				t.Fatalf("the close of the append: %v", errno)
			}
			x.failing("")
			theirs := edit{"rewrite", 0, bytes.Repeat([]byte("t"), 200)}
			x.must("the other mount's close", x.program(x.b, name, theirs))
			h.Release(bg)
			if errno := <-second; errno != 0 {
				t.Errorf("the close that had nothing to save: %v", errno)
			}
			waits.Release(bg)
			for _, c := range []*Client{x.b, x.a} {
				if got := x.read(c, name); !bytes.Equal(got, theirs.data) {
					t.Errorf("%s reads %.220q", c.cfg.ID, got)
				}
			}
		})
	}
}

// A program puts a copy of a file into an empty one. Another one that has it open closes
// it, which fails, and has changed nothing. What is unsaved is the first one's, and not
// late.
func TestACopyIsNotLate(t *testing.T) {
	t.Parallel()
	x := newLateRig(t)
	want := digits(3<<20 + 5000)
	from, to := x.file(want), x.file(nil)
	open := func(name string) *handle {
		in, errno := x.a.lookup(x.dir, name)
		x.must("lookup", errno)
		return openH(t, x.a, in.Ino)
	}
	src, dst, other := open(from), open(to), open(to)
	if n, ok := cfrClone(src, dst, 0, 0, 1<<30); !ok || int(n) != len(want) {
		t.Fatalf("the copy: %d bytes, %v", n, ok)
	}
	x.failing("no room")
	if errno := other.Flush(bg); errno != syscall.ENOSPC {
		t.Fatalf("the close: %v", errno)
	}
	x.failing("")
	other.Release(bg)
	x.must("the other mount's close", x.program(x.b, to, edit{"append", 0, []byte("theirs")}))
	x.must("the close", dst.Flush(bg))
	dst.Release(bg)
	src.Release(bg)
	if got := x.read(x.b, to); !bytes.HasPrefix(got, want) {
		t.Errorf("the other mount reads %s", diff(got, want))
	}
}

// The volume is full, so a close cannot save its bytes, and nothing can be saved after
// it. A program empties the file to make room: that does not need the late bytes
// saved first.
func TestAFullVolumeDoesNotKeepAFileFromBeingEmptied(t *testing.T) {
	t.Parallel()
	x := newLateRig(t)
	for _, size := range []int{5000, 2<<20 + 5000} {
		for _, kind := range []string{"append", "in place"} {
			name := x.file(digits(size))
			x.failing("no room")
			if errno := x.program(x.a, name, edit{kind, 100, []byte("mine")}); errno != syscall.ENOSPC {
				t.Fatalf("the close: %v", errno)
			}
			f := x.begin(x.a, name)
			if err := (edit{"cut", 0, nil}).through(f); err != nil {
				t.Errorf("%s, %d bytes: emptied: %v", kind, size, err)
			}
			if fd := x.late(name); fd.isLate() {
				t.Errorf("%s, %d bytes: it is late still", kind, size)
			}
			x.failing("")
			x.must("the close", x.end(f, edit{kind, 0, []byte("next")}))
			if got := x.read(x.b, name); string(got) != "next" {
				t.Errorf("%s, %d bytes: %.220q", kind, size, got)
			}
		}
	}
}

// The other mount saves the file between the two, and somebody here looks at what is
// unsaved. It is not saved after all, though another program here has the file open
// for writing.
func TestSomebodyComesBeforeTheRelease(t *testing.T) {
	t.Parallel()
	reads := func(x *lateRig, name string, fd *fileData) {
		fd.mu.Lock()
		fd.have = false // as after an append that metad did and this mount could not take over (appended)
		fd.mu.Unlock()
		x.read(x.a, name)
	}
	waits := func(x *lateRig, name string, fd *fileData) { // the publisher in the background
		fd.mu.Lock()
		defer fd.mu.Unlock()
		fd.mergeWait()
	}
	syncs := func(x *lateRig, name string, fd *fileData) { fd.publish() } // any save, of a program that has changed nothing
	round := func(x *lateRig, name string, fd *fileData) {                // and a round of appends that runs again
		fd.mu.Lock()
		defer fd.mu.Unlock()
		fd.appendRound()
	}
	saves := func(x *lateRig, name string, fd *fileData) { // and with much to save
		fd.mu.Lock()
		fd.bgRun++
		fd.mu.Unlock()
		fd.bgMerge()
	}
	for _, c := range []struct {
		who   string
		size  int
		kind  string
		fail  string
		want  syscall.Errno
		does  func(*lateRig, string, *fileData)
		after bool // the release
	}{
		{"reads", 5000, "append", "no room", syscall.ENOSPC, reads, false}, {"reads", 2<<20 + 5000, "append", "no room", syscall.ENOSPC, reads, false},
		{"reads", 5000, "append", "it does not get there", syscall.ETIMEDOUT, reads, false}, {"reads", 2<<20 + 5000, "append", "it does not get there", syscall.ETIMEDOUT, reads, false},
		{"waits", 2<<20 + 5000, "in place", "it does not get there", syscall.ETIMEDOUT, waits, false}, {"appends", 5000, "append", "no room", syscall.ENOSPC, round, false},
		{"syncs", 5000, "in place", "no room", syscall.ENOSPC, syncs, false}, {"syncs", 2<<20 + 5000, "in place", "no room", syscall.ENOSPC, syncs, false},
		{"saves", (mergeKick + 1) << 20, "in place", "no room", syscall.ENOSPC, saves, false}, {"saves after it", (mergeKick + 1) << 20, "in place", "no room", syscall.ENOSPC, saves, true},
	} {
		t.Run(fmt.Sprintf("%s, %d bytes, %s, %s", c.who, c.size, c.kind, c.fail), func(t *testing.T) {
			t.Parallel()
			x := newLateRig(t)
			name := x.file(digits(c.size))
			in, errno := x.a.lookup(x.dir, name)
			x.must("lookup", errno)
			stays, h := openH(t, x.a, in.Ino), openH(t, x.a, in.Ino)
			x.failing(c.fail)
			mine := []byte("mine")
			if c.size > mergeKick<<20 {
				mine = bytes.Repeat(mine, mergeKick<<18)
			}
			x.edit(h, edit{c.kind, 100, mine})
			if errno := h.Flush(bg); errno != c.want {
				t.Fatalf("the close: %v", errno)
			}
			x.failing("")
			theirs := edit{"rewrite", 0, bytes.Repeat([]byte("t"), 200)}
			x.must("the other mount's close", x.program(x.b, name, theirs))
			waitFor(t, func() bool { return x.a.cachedInode(in.Ino).Size == 200 })
			released := make(chan struct{})
			go func() {
				defer close(released)
				time.Sleep(50 * time.Millisecond)
				h.Release(bg)
			}()
			if c.after {
				<-released
			}
			c.does(x, name, h.fd)
			<-released
			stays.Release(bg)
			if errno := x.save(x.late(name)); errno != 0 && errno != syscall.ESTALE {
				t.Fatalf("the late save: %v", errno)
			}
			for _, c := range []*Client{x.b, x.a} {
				if got := x.read(c, name); !bytes.Equal(got, theirs.data) {
					t.Errorf("%s reads %.220q", c.cfg.ID, got)
				}
			}
		})
	}
}
