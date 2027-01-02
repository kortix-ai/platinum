package client2

import (
	"bytes"
	"fmt"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// both is a file that a mount writes in place and appends to, and what it is to
// have: in place, and the appended bytes behind whatever else there is.
type both struct {
	*testing.T
	r, c, other *Client
	tap         *callTap
	mk          func(string) *Client
	ino         uint64
	fd          *fileData
	want, tail  []byte
	saves       atomic.Int64 // requests that change the file
	tails       atomic.Int64 // those that take appended bytes and other changes
	older       bool         // the service does not know wire2.Req.Void
}

func newBoth(t *testing.T, size int) *both {
	r, _, mk := realPair(t, nil)
	b := &both{T: t, r: r, mk: mk, other: mkLeases(t, r, "other", false), want: rnd(size)}
	b.c, b.tap = tapped(t, r, "c")
	b.ino = create(t, r, "f")
	writeAll(t, r, b.ino, 0, b.want)
	waitFor(t, func() bool {
		return bytes.Equal(readAll(t, b.c, "f"), b.want) && bytes.Equal(readAll(t, b.other, "f"), b.want)
	})
	b.fd, _ = b.c.file(b.ino)
	b.tap.onCall(b.count)
	return b
}

func (b *both) count(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
	if q.Op == wire2.OPublish || q.Op == wire2.OAppend {
		b.saves.Add(1)
	}
	if q.Tail > 0 {
		b.tails.Add(1)
	}
	q.Void = q.Void && !b.older
	return send()
}

func (b *both) write(off, n int) {
	b.Helper()
	p := rnd(n)
	if _, err := b.fd.write(p, int64(off)); err != nil {
		b.Fatal(err)
	}
	copy(b.want[off:], p)
}

func (b *both) append(n int) {
	b.Helper()
	p := rnd(n)
	if _, err := b.fd.appendWrite(p); err != nil {
		b.Fatal(err)
	}
	b.tail = append(b.tail, p...)
}

// theirs: the other mount appends n bytes, and saves them.
func (b *both) theirs(n int) {
	b.Helper()
	p, fd := rnd(n), must2(b.other.file(b.ino))
	if _, err := fd.appendWrite(p); err != nil {
		b.Fatal(err)
	}
	if errno := fd.publish(); errno != 0 {
		b.Fatal(errno)
	}
	b.want = append(b.want, p...)
}

func must2[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

// sees: the mount reads what it is to have, before the save and after it, and
// says how long it is.
func (b *both) sees(want []byte) {
	b.Helper()
	got := make([]byte, len(want)+100)
	n, err := 0, error(nil)
	for k := 1; k > 0 && err == nil; n += k {
		k, err = b.fd.read(got[n:min(n+100<<10, len(got))], int64(n))
	}
	if err != nil || !bytes.Equal(got[:n], want) {
		b.Errorf("the mount reads %d bytes (%v), and not the %d it is to read", n, err, len(want))
	}
	in := &wire2.Inode{Ino: b.ino, Type: "f"}
	if b.fd.localAttr(in); b.fd.isDirty() && in.Size != int64(len(want)) {
		b.Errorf("the file is %d bytes long, want %d", in.Size, len(want))
	}
}

// saved: one save puts the file into its state, for every mount.
func (b *both) saved(requests int64) {
	b.Helper()
	before := b.saves.Load()
	if errno := b.fd.publish(); errno != 0 {
		b.Fatal(errno)
	}
	if n := b.saves.Load() - before; requests > 0 && n != requests {
		b.Errorf("the save made %d requests, want %d", n, requests)
	}
	b.inFile()
}

func (b *both) inFile() {
	b.Helper()
	b.want, b.tail = append(b.want, b.tail...), nil
	for _, c := range []*Client{b.mk("reader"), b.c, b.other} {
		if got := readAll(b.T, c, "f"); !bytes.Equal(got, b.want) {
			b.Fatalf("%s reads %d bytes, want %d; %s", c.cfg.ID, len(got), len(b.want), diff(got, b.want))
		}
	}
}

// A program that writes in place and appends by turns saves nothing between its
// turns, and its save is one request: the appended bytes are behind what another
// mount appended meanwhile, as if they had been saved by themselves, and the other
// changes where they belong.
func TestWritesAndAppendsAreSavedTogether(t *testing.T) {
	for _, size := range []int{20 << 10, int(cs) - 150, int(cs), 2*int(cs) + 5000} { // the second: the appended bytes go over the end of a piece
		for _, writers := range []int{1, 2} { // the lock is held while the save is out, or not
			for _, first := range []string{"write", "append"} {
				for _, more := range []int{0, 70, 300} { // the other mount appends
					t.Run(fmt.Sprintf("%d bytes, %d writers, first %s, %d of the other mount", size, writers, first, more), func(t *testing.T) {
						b := newBoth(t, size)
						b.fd.writers = writers
						for k := range 6 {
							if (k%2 == 0) == (first == "write") {
								b.write([]int{100, size - 50, size / 2}[k/2], 40)
							} else {
								b.append(100)
							}
							b.sees(append(b.want[:len(b.want):len(b.want)], b.tail...))
						}
						if n := b.saves.Load(); n != 0 {
							t.Errorf("%d saves before the program asked for one", n)
						}
						if more > 0 {
							b.theirs(more)
						}
						b.saved(1)
						b.append(100) // and it goes on
						b.write(3, 10)
						b.saved(1)
						if b.tails.Load() != 2 {
							t.Errorf("%d saves took both, want 2", b.tails.Load())
						}
					})
				}
			}
		}
	}
}

// What depends on where the appended bytes end up, or cannot go with them, comes
// after their save.
func TestWhatDoesNotGoWithAppendedBytes(t *testing.T) {
	const size = 100 << 10
	over := func(b *both) { // it writes over its own appended bytes, before anything of others is there
		b.want, b.tail = append(b.want, b.tail...), nil
		b.write(size+50, 100)
	}
	for _, c := range []struct {
		name string
		ends bool // what is unsaved then says how long the file is
		do   func(*both)
	}{
		{"a write over them", false, func(b *both) { b.append(200); over(b) }},
		{"a write over them, beside another one", false, func(b *both) { b.write(7, 10); b.append(200); over(b) }},
		{"a write behind them", true, func(b *both) {
			b.append(200)
			b.want, b.tail = append(append(b.want, b.tail...), make([]byte, 100)...), nil
			b.write(size+200, 100)
		}},
		{"a cut", true, func(b *both) {
			b.write(7, 10)
			b.append(200)
			if err := b.fd.truncate(size + 50); err != nil {
				b.Fatal(err)
			}
			b.want, b.tail = append(b.want, b.tail[:50]...), nil
		}},
		{"more than one append takes", false, func(b *both) {
			b.write(7, 10)
			b.append(appendChunkMax - 10)
			b.want, b.tail = append(b.want, b.tail...), nil
			b.append(20)
			b.write(9, 10)
		}},
		{"a write of more than a piece", true, func(b *both) {
			b.append(200)
			b.want, b.tail = append(b.want, b.tail...), nil
			p := rnd(int(cs) + 1)
			if _, err := b.fd.write(p, 0); err != nil {
				b.Fatal(err)
			}
			b.want = p
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			b := newBoth(t, size)
			c.do(b)
			if b.saves.Load() == 0 {
				t.Error("nothing was saved first")
			}
			if !c.ends {
				b.theirs(70)
			}
			b.saved(0)
		})
	}
}

// The save's answer is lost: the program is told so. Meanwhile the other mount
// writes the same place and appends. The next save must not do the first one once
// more: the appended bytes are there once, and the other mount's write stays.
func TestSaveOfBothWithoutItsAnswerIsNotDoneTwice(t *testing.T) {
	for i := range 4 {
		done, open := i&1 == 0, i&2 == 0 // for writing: else it is only asked for, and then saved anew
		t.Run(fmt.Sprintf("it was done: %v, the file is open: %v", done, open), func(t *testing.T) {
			b := newBoth(t, 100<<10)
			if open {
				b.fd.mu.Lock()
				b.fd.writers = 1
				b.fd.mu.Unlock()
			}
			b.write(100, 40)
			b.append(100)
			b.tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
				if q.Op == wire2.OPublish {
					if done {
						send()
					}
					return nil, syscall.ETIMEDOUT
				}
				return send()
			})
			if errno := b.fd.publish(); errno == 0 {
				t.Fatal("the answer was not lost")
			}
			b.sees(append(b.want[:len(b.want):len(b.want)], b.tail...))
			if _, err := b.fd.appendWrite([]byte("x")); err == nil {
				t.Error("an append goes on a file whose length is not known")
			}
			if done {
				b.want, b.tail = append(b.want, b.tail...), nil
			}
			p, fd := rnd(40), must2(b.other.file(b.ino))
			b.other.getattr(b.ino, true)
			if _, err := fd.write(p, 100); err != nil {
				t.Fatal(err)
			}
			b.theirs(70)
			if done { // it was there before; else ours is the later one
				copy(b.want[100:], p)
			}
			b.tap.onCall(b.count)
			b.append(30)
			b.write(5, 10)
			b.saved(0)
		})
	}
}

// The service is still at the save when the mount asks for it, and has no record of
// it yet, or has no room for it when it comes again. That does not mean that it is
// never done: the appended bytes are saved under no other request until it can not
// be done any more.
func TestSaveOfBothIsDoneAfterItWasAskedFor(t *testing.T) {
	for _, tc := range []struct {
		name          string
		refused, done bool
		older         bool
	}{{"asked for, then it comes", false, true, false}, {"asked for, never done", false, false, false},
		{"refused, then it comes", true, true, false}, {"refused, never done", true, false, false},
		{"asked for, then done by an older service", false, true, true}, {"asked for, never done by an older service", false, false, true},
		{"refused, then done by an older service", true, true, true}, {"refused, never done by an older service", true, false, true}} {
		t.Run(tc.name, func(t *testing.T) {
			b := newBoth(t, 100<<10)
			b.older = tc.older
			writers := func(n int) {
				b.fd.mu.Lock()
				b.fd.writers = n
				b.fd.mu.Unlock()
			}
			b.write(100, 40)
			b.append(100)
			var first func() (*wire2.Resp, syscall.Errno)
			b.tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
				switch {
				case q.Op != wire2.OPublish:
				case first == nil:
					q.First.Note(b.c.knownHead()) // it was sent
					first = send
					return nil, syscall.ETIMEDOUT
				case tc.refused && q.Tail > 0:
					return &wire2.Resp{Errno: wire2.ENOSPC, Resent: true}, syscall.ENOSPC
				}
				q.Void = q.Void && !tc.older
				return send()
			})
			if errno := b.fd.publish(); errno == 0 {
				t.Fatal("the answer was not lost")
			}
			if tc.refused { // an open file's is sent again, and not only asked for
				writers(1)
				if errno := b.fd.publish(); errno != syscall.ENOSPC {
					t.Errorf("the save there is no room for: %v", errno)
				}
				writers(0)
			}
			if errno := b.fd.askAgain(); (errno == 0) == tc.older {
				t.Errorf("asked what became of it: %v", errno)
			}
			if tc.done {
				switch _, errno := first(); {
				case !tc.older && errno != syscall.ESTALE, tc.older && errno != 0:
					t.Fatalf("the save comes late: %v", errno)
				case tc.older:
					b.want, b.tail = append(b.want, b.tail...), nil
				}
			}
			b.theirs(70)
			b.tap.onCall(b.count)
			if !tc.done && tc.older {
				if errno := b.fd.publish(); errno == 0 || b.tails.Load() > 0 {
					t.Errorf("saved anew (%v) while the first one may still be done", errno)
				}
				b.fd.mu.Lock()
				for _, fl := range b.fd.flights {
					fl.final = time.Now()
				}
				b.fd.mu.Unlock()
			}
			if errno := b.fd.askAgain(); errno != 0 {
				t.Fatal(errno)
			}
			writers(1)
			b.append(30)
			b.write(5, 10)
			b.saved(0)
		})
	}
}

// The close of a program could not save both, and has no answer. Both are saved
// once, before what the next program here writes. With an older service, which may
// still be at it, that one waits until it can not be done any more.
func TestTheNextProgramComesAfterASaveOfBoth(t *testing.T) {
	for _, older := range []bool{false, true} {
		t.Run(fmt.Sprintf("an older service: %v", older), func(t *testing.T) {
			b := newBoth(t, 100<<10)
			b.older = older
			b.write(100, 40)
			b.append(100)
			b.tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
				if q.Tail > 0 {
					q.First.Note(b.c.knownHead()) // it was sent
					return nil, syscall.ETIMEDOUT
				}
				return send()
			})
			who := new(int)
			if errno := b.fd.publishClose(who); errno == 0 {
				t.Fatal("the answer was not lost")
			}
			b.tap.onCall(b.count)
			until := time.Now().Add(time.Second)
			b.fd.mu.Lock()
			b.fd.left(who)
			for _, fl := range b.fd.flights {
				fl.final = until
			}
			b.fd.mu.Unlock()
			b.write(5, 10)
			if d := time.Until(until); d > 0 == older {
				t.Errorf("the next program writes %v before the save can not be done any more", d)
			}
			b.want, b.tail = append(b.want, b.tail...), nil
			b.append(30)
			b.saved(1)
		})
	}
}

// A metad that does not know of it refuses, and the two go one after the other
// from then on. It may take the place of one that does while both are unsaved.
func TestSaveOfBothAtAnOlderService(t *testing.T) {
	t.Run("it does not say that it knows", func(t *testing.T) {
		b := newBoth(t, 100<<10)
		b.c.k.tails.Store(false)
		b.write(100, 40)
		b.append(100)
		if n := b.saves.Load(); n != 1 {
			t.Errorf("%d saves before the append, want that of the write", n)
		}
		b.theirs(70)
		b.saved(1)
		if b.tails.Load() > 0 {
			t.Error("it was asked all the same")
		}
	})
	for _, merges := range []bool{true, false} {
		t.Run(fmt.Sprintf("it takes ranges: %v", merges), func(t *testing.T) {
			b := newBoth(t, 100<<10)
			b.tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
				if q.Tail > 0 || q.Merge && !merges {
					return &wire2.Resp{Errno: wire2.EINVAL, Detail: "merge publish: 140 data bytes, ranges take 40"}, syscall.EINVAL
				}
				return b.count(q, send)
			})
			for range 3 {
				b.write(100, 40)
				b.append(100)
				b.theirs(70)
				b.saved(0)
			}
			if !b.c.noTails.Load() {
				t.Error("the next ones are tried again")
			}
			if b.c.noMerge.Load() == merges {
				t.Errorf("saves of ranges are off: %v", merges)
			}
		})
	}
}

// Both are unsaved when this mount gets the lease of the directory, or when the
// other one takes the file's name away: the open file still has them.
func TestBothUnsavedWhenTheDirectoryChanges(t *testing.T) {
	t.Run("a lease", func(t *testing.T) {
		r, _, _ := realPair(t, nil)
		c, other := mkLeases(t, r, "c", true), mkLeases(t, r, "other", false)
		d := sharedMkdir(t, r, 1, "d")
		want := rnd(100 << 10)
		ino, errno := r.LibCreateFile(d, "f", want)
		if errno != 0 {
			t.Fatal(errno)
		}
		file := func(c *Client) []byte { return readAll2(t, c, d, "f") }
		waitFor(t, func() bool { return bytes.Equal(file(c), want) && bytes.Equal(file(other), want) })
		fd, fo := must2(c.file(ino)), must2(other.file(ino))
		var tail []byte
		both := func() {
			p, q := rnd(40), rnd(100)
			if _, err := fd.write(p, 100); err != nil {
				t.Fatal(err)
			}
			if _, err := fd.appendWrite(q); err != nil {
				t.Fatal(err)
			}
			copy(want[100:], p)
			tail = append(tail, q...)
		}
		save := func() {
			if errno := fd.publish(); errno != 0 {
				t.Fatal(errno)
			}
			want, tail = append(want, tail...), nil
			for _, c := range []*Client{c, other} {
				if got := file(c); !bytes.Equal(got, want) {
					t.Fatalf("%s reads %s", c.cfg.ID, diff(got, want))
				}
			}
		}
		both()
		theirs := rnd(70)
		if _, err := fo.appendWrite(theirs); err != nil {
			t.Fatal(err)
		}
		if errno := fo.publish(); errno != 0 {
			t.Fatal(errno)
		}
		want = append(want, theirs...)
		c.requestLease(d, "test")
		waitLease(t, c, d)
		if fd.mu.Lock(); len(fd.tail) != 100 {
			t.Error("they are not unsaved together")
		}
		fd.mu.Unlock()
		both() // saves what there is
		want, tail = append(want, tail[:100]...), tail[100:]
		merges := c.stats.merges.Load()
		both() // and from now on all goes into the lease's queue, no save waits for metad
		save()
		if n := c.stats.merges.Load() - merges; n != 0 {
			t.Errorf("%d saves past the lease", n)
		}
	})
	for _, heard := range []bool{true, false} { // before the save, or by its answer
		t.Run(fmt.Sprintf("the last name goes, heard of it: %v", heard), func(t *testing.T) {
			b := newBoth(t, 100<<10)
			h := openH(t, b.c, b.ino)
			b.write(100, 40)
			b.append(100)
			if heard {
				if errno := b.other.Unlink(1, "f"); errno != 0 {
					t.Fatal(errno)
				}
				waitFor(t, func() bool { b.fd.mu.Lock(); defer b.fd.mu.Unlock(); return b.fd.gone })
			} else {
				b.tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
					if q.Tail > 0 {
						return &wire2.Resp{Errno: wire2.ENOENT, Detail: "ino"}, syscall.ENOENT
					}
					return send()
				})
			}
			for range 2 {
				if errno := b.fd.publish(); errno != 0 {
					t.Fatal(errno)
				}
				b.sees(append(b.want[:len(b.want):len(b.want)], b.tail...))
			}
			closeH(h)
		})
	}
}

// What was written under a lock that is lost goes, and the bytes appended beside
// it stay: they undo nothing.
func TestAppendedBytesStayWhenALockIsLost(t *testing.T) {
	for _, more := range []bool{true, false} {
		t.Run(fmt.Sprintf("beside a write that stays too: %v", more), func(t *testing.T) { appendedUnderALostLock(t, more) })
	}
}

func appendedUnderALostLock(t *testing.T, more bool) {
	b := newBoth(t, 100<<10)
	h, o := openH(t, b.c, b.ino), openH(t, b.other, b.ino)
	defer closeH(o, 1)
	if errno := h.Setlk(bg, 1, posixW(0, 9), 0); errno != 0 {
		t.Fatal(errno)
	}
	if _, errno := h.Write(bg, rnd(40), 100); errno != 0 {
		t.Fatal(errno)
	}
	b.append(100)
	if more {
		b.write(3000, 40) // without the lock
	}
	if n := b.saves.Load(); n != 0 {
		t.Fatalf("%d saves before the program asked for one", n)
	}
	q := unlockAll(lockKey{b.ino, 1, "p"})
	q.ID = b.c.k.nextID.Add(1)
	if _, errno := b.c.callLNow(q, time.Now().Add(5*time.Second)); errno != 0 {
		t.Fatal(errno)
	}
	if errno := o.Setlk(bg, 1, posixW(0, 9), 0); errno != 0 {
		t.Fatal(errno)
	}
	p := rnd(40)
	if _, errno := o.Write(bg, p, 100); errno != 0 {
		t.Fatal(errno)
	}
	if errno := o.Fsync(bg, 0); errno != 0 {
		t.Fatal(errno)
	}
	copy(b.want[100:], p)
	b.fd.publish() // the program is told, here or at its next request
	if !h.writeLost() {
		t.Error("the program is not told that its bytes are gone")
	}
	if errno := b.fd.publish(); errno != 0 {
		t.Fatal(errno)
	}
	b.inFile()
	closeH(h, 1)
}

// While the save of both is out, this mount reads what it has written, and what a
// program appends then waits for the answer: it goes behind.
func TestReadsAndAppendsWhileBothAreSaved(t *testing.T) {
	b := newBoth(t, int(cs)+5000)
	b.fd.writers = 2
	b.write(100, 40)
	b.append(100)
	out, goOn := make(chan struct{}), make(chan struct{})
	b.tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
		if q.Tail > 0 && b.tails.Load() == 0 {
			close(out)
			<-goOn
		}
		return b.count(q, send)
	})
	saved, added, written := make(chan syscall.Errno), make(chan error, 1), make(chan error, 1)
	go func() { saved <- b.fd.publish() }()
	<-out
	p, x := rnd(50), rnd(10)
	go func() { _, err := b.fd.appendWrite(p); added <- err }()
	go func() { _, err := b.fd.write(x, 9); written <- err }()
	b.sees(append(b.want[:len(b.want):len(b.want)], b.tail...))
	b.theirs(70) // gets in before it
	select {
	case err := <-added:
		added <- err
		t.Error("an append did not wait for the answer")
	case err := <-written:
		written <- err
		t.Error("a write did not wait for the answer")
	case <-time.After(50 * time.Millisecond):
	}
	close(goOn)
	if errno := <-saved; errno != 0 {
		t.Fatal(errno)
	}
	for _, c := range []chan error{added, written} {
		if err := <-c; err != nil {
			t.Fatal(err)
		}
	}
	b.tail = append(b.tail, p...)
	copy(b.want[9:], x)
	b.saved(0)
}
