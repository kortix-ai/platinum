package client2

import (
	"bytes"
	"fmt"
	"syscall"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A small file (no list of chunks) that grew here by more than anybody wants
// to hold in memory, and another mount saved it meanwhile: the save brings
// both.
func TestSaveOfMuchOnAnotherMountsSave(t *testing.T) {
	a, b, mk := realPair(t, nil)
	ino := create(t, a, "f")
	want := rnd(4096)
	_ = readAll(t, b, "f")
	writeAll(t, b, ino, 0, want)
	waitFor(t, func() bool { return len(readAll(t, a, "f")) == len(want) })
	fb, _ := b.file(ino)
	ours := rnd(80 << 20)
	if _, err := fb.write(ours, cs+100); err != nil {
		t.Fatal(err)
	}
	theirs := rnd(50)
	writeAll(t, a, ino, 4000, theirs)
	want = append(want, make([]byte, cs+100-4096)...)
	want = append(want, ours...)
	copy(want[4000:], theirs)
	if errno := fb.publish(); errno != 0 {
		t.Fatal(errno)
	}
	for _, c := range []*Client{mk("c"), a, b} {
		waitFor(t, func() bool { return bytes.Equal(readAll(t, c, "f"), want) })
	}
}

// A chunk of the version our bytes lie on is gone for good (it is replaced,
// and its history is over): the save goes on with the newer version.
func TestSaveWhenTheOldVersionIsGone(t *testing.T) {
	a, _, mk := realPair(t, nil)
	b, store := mkAway(t, mk, "b")
	ino := create(t, a, "f")
	want := rnd(3 * int(cs))
	writeAll(t, a, ino, 0, want)
	fb, _ := b.file(ino)
	in, errno := b.getattr(ino, true)
	if errno != 0 {
		t.Fatal(errno)
	}
	fb.observe(in)
	ours, theirs := rnd(100), rnd(int(cs))
	if _, err := fb.write(ours, cs+500); err != nil { // nothing fetched: the chunk is unfilled
		t.Fatal(err)
	}
	fb.mu.Lock()
	gone := fb.shas[1]
	fb.mu.Unlock()
	writeAll(t, a, ino, cs, theirs)
	copy(want[cs:], theirs)
	copy(want[cs+500:], ours)
	b.noMerge.Store(true)
	store.only.Store(&gone)
	store.on.Store(true)
	if errno := fb.publish(); errno != 0 {
		t.Fatal(errno)
	}
	if store.hits.Load() == 0 {
		t.Fatal("nothing asked for the old chunk: the test shows nothing")
	}
	if got := readAll(t, mk("c"), "f"); !bytes.Equal(got, want) {
		t.Fatal(diff(got, want))
	}
}

// failingFile is a cache file on a disk that fails.
type failingFile struct{ cacheFile }

func (failingFile) Truncate(int64) error { return syscall.EIO }

// The local disk fails while our bytes are laid on another mount's save:
// nobody knows then what the cache file holds, so it is never saved, and the
// program is told so.
func TestSaveFailsForGoodWhenTheCacheFileFails(t *testing.T) {
	a, b, mk := realPair(t, nil)
	ino := create(t, a, "f")
	writeAll(t, a, ino, 0, rnd(4000))
	waitFor(t, func() bool { return len(readAll(t, b, "f")) == 4000 })
	fb, _ := b.file(ino)
	if _, err := fb.write(rnd(10), 0); err != nil {
		t.Fatal(err)
	}
	theirs := rnd(5000)
	writeAll(t, a, ino, 0, theirs)
	fb.mu.Lock()
	fb.f = failingFile{fb.f}
	fb.mu.Unlock()
	for range 2 {
		if errno := fb.publish(); errno != syscall.EIO {
			t.Fatalf("publish: %v", errno)
		}
	}
	if !fb.isLost() {
		t.Fatal("the file still counts as good")
	}
	if got := readAll(t, mk("c"), "f"); !bytes.Equal(got, theirs) {
		t.Fatalf("the other mount's save is not what is in the file: %s", diff(got, theirs))
	}
}

// Alone under a lease, no save looks for another mount's: the versions this
// mount counts itself are the service's.
func TestSavesUnderALeaseAreNotRebased(t *testing.T) {
	a, b, _ := realPair(t, nil)
	dir := sharedMkdir(t, a, 1, "d")
	r, errno := a.call(wire2.Req{Op: wire2.OCreate, Parent: dir, Name: "f", Mode: 0o644, NewIno: func() uint64 { i, _ := a.allocIno(); return i }()})
	if errno != 0 {
		t.Fatal(errno)
	}
	ino := r.Inode.Ino
	a.putInode(r.Inode)
	a.setParent(ino, dir)
	fd, _ := a.file(ino)
	fd.observe(r.Inode)
	a.requestLease(dir, "test")
	a.awaitGrant(dir)
	if a.leaseFor(dir) == nil {
		t.Fatal("no lease")
	}
	var want []byte
	for i := range 60 {
		p := rnd([]int{100, 9000, int(cs) + 7}[i%3])
		if i%10 == 9 { // so the next ones start a new chunk list
			if err := fd.truncate(50); err != nil {
				t.Fatal(err)
			}
			want = want[:50]
		}
		off := int64(len(want) / 2)
		if _, err := fd.write(p, off); err != nil {
			t.Fatal(err)
		}
		want = play(want, []change{{kind: 'w', off: off, data: p}})
		if errno := fd.publish(); errno != 0 {
			t.Fatal(errno)
		}
		if i%7 == 0 { // the queue commits, and the service's record comes back
			if errno := a.flushFor(ino); errno != 0 {
				t.Fatal(errno)
			}
			in, errno := a.getattr(ino, true)
			if errno != 0 {
				t.Fatal(errno)
			}
			fd.observe(in)
		}
	}
	if n := a.stats.patchStale.Load(); n != 0 {
		t.Errorf("%d of 60 saves were rebased", n)
	}
	if errno := a.flushFor(ino); errno != 0 {
		t.Fatal(errno)
	}
	fb, _ := b.file(ino)
	for _, w := range []*writer{{c: a, fd: fd}, {c: b, fd: fb}} {
		if got, err := w.all(); err != nil || !bytes.Equal(got, want) {
			t.Fatal(w.c.cfg.ID, err, diff(got, want))
		}
	}
}

// A mount cuts a file to nothing and writes it anew, another one saves the file
// meanwhile, and then the first gets the lease of the directory. Its save goes out
// in the lease's queue, where the service refuses one that lies on an older version,
// and all that is behind it.
func TestSaveUnderALeaseTakenAfterAnothersSave(t *testing.T) {
	for _, whole := range []bool{false, true} {
		for name, first := range map[string][]step{
			"cut to nothing": {{who: 1, do: "append", n: 5000}, {who: 1, do: "truncate"}},
			"cut to a part":  {{who: 1, do: "append", n: 3 * cs}, {who: 1, do: "truncate", n: cs + 100}},
			"not cut":        {{who: 1, do: "append", n: 3 * cs}, {who: 1, do: "save"}},
		} {
			t.Run(fmt.Sprintf("%s, whole chunks %v", name, whole), func(t *testing.T) {
				tr := newTruth(t, true)
				for _, w := range tr.w {
					w.c.noMerge.Store(whole)
				}
				if _, err := tr.run(append(first,
					step{do: "write", off: 8192, n: cs + 100},
					step{do: "save"},
					step{who: 1, do: "write", off: 8192, n: cs + 100},
					step{who: 1, do: "lease"},
					step{who: 1, do: "save"},
				)); err != nil {
					t.Error(err)
				}
			})
		}
	}
}

// A save's answer is lost, another mount cuts the file, and this one writes behind
// the cut. As the first save is settled the file moves to the shorter version: from
// its end to the new write there are zeros, not what this mount's cache holds of
// the file before.
func TestCutByAnotherWhileASaveHasNoAnswer(t *testing.T) {
	for _, whole := range []bool{false, true} {
		for _, cut := range []int64{5000, cs, 2*cs - 50} { // in the first piece, between two, in one that the save changed
			for _, refused := range []bool{false, true} {
				t.Run(fmt.Sprintf("whole chunks %v, cut at %d, refused %v", whole, cut, refused), func(t *testing.T) {
					tr := newTruth(t, false)
					for _, w := range tr.w {
						w.c.noMerge.Store(whole)
					}
					for k := range 4 { // the last save: goes through, or fails at its k-th request
						if _, err := tr.run([]step{
							{do: "write", n: 3*cs + 5000},
							{do: "save"},
							{do: "write", off: 100, n: cs + 100},
							{do: "save", failAt: 1, refused: refused},
							{who: 1, do: "truncate", n: cut},
							{who: 1, do: "save"},
							{do: "write", off: 3*cs + 700, n: 60},
							{do: "save", failAt: k, refused: true},
							{do: "read", n: 1 << 30},
							{do: "write", off: cut + 10, n: 5},
							{do: "truncate", n: 3*cs + 300},
						}); err != nil {
							t.Error(err)
						}
					}
				})
			}
		}
	}
}

// A mount hears late that its save is in the file, has written more meanwhile, and
// saves that too. In between another mount put back what the first save changed: by
// writing it, or by cutting the file there. The first one's cache has the piece it
// saved, the file has the one of before.
func TestAnotherPutsBackWhatASaveChanged(t *testing.T) {
	for _, whole := range []bool{false, true} {
		for _, back := range []step{
			{who: 1, do: "write", off: cs, n: cs, old: true},
			{who: 1, do: "truncate", n: cs / 2},
		} {
			t.Run(fmt.Sprintf("whole chunks %v, %v", whole, back), func(t *testing.T) {
				tr := newTruth(t, false)
				for _, w := range tr.w {
					w.c.noMerge.Store(whole)
				}
				for k := range 5 { // the first save: goes through, or has no answer from its k-th request on
					if _, err := tr.run([]step{
						{do: "write", off: 3*cs + 50, n: 1}, // zeros before it
						{do: "save"},
						{who: 1, do: "read", n: 1 << 30},
						{do: "write", off: cs / 2, n: 2 * cs},
						{do: "save", failAt: k},
						{do: "write", off: 3*cs + 50, n: 60},
						{do: "ask"},
						back,
						{who: 1, do: "save"},
						{do: "save"},
						{do: "read", n: 1 << 30},
					}); err != nil {
						t.Error(k, err)
					}
				}
			})
		}
	}
}

// Two saves of a mount are out at once, and the answer to the later one is here
// first. Another mount's change came between them: it is in that version, and the
// late answer to the earlier save does not undo it.
func TestEarlierOfTwoSavesIsAnsweredLast(t *testing.T) {
	for _, cut := range []bool{false, true} {
		t.Run(fmt.Sprintf("cut %v", cut), func(t *testing.T) {
			b, _, _ := realPair(t, nil)
			var tap *callTap
			a := mkLeases(t, b, "w", false, func(c *Client) { tap = newCallTap(c) })
			ino := create(t, b, "f")
			want := rnd(3*int(cs) + 5000)
			writeAll(t, b, ino, 0, want)
			waitFor(t, func() bool { return bytes.Equal(readAll(t, a, "f"), want) })
			fa, _ := a.file(ino)
			first, last := rnd(int(cs)), rnd(100)

			done, answer := make(chan struct{}), make(chan struct{})
			held := false
			tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
				r, errno := send()
				if q.Op == wire2.OPublish && !held {
					held = true
					close(done)
					<-answer
				}
				return r, errno
			})
			if _, err := fa.write(first, cs); err != nil {
				t.Fatal(err)
			}
			save := func(i int) syscall.Errno {
				fa.mu.Lock()
				defer fa.mu.Unlock()
				return fa.mergeOnce([]int{i}, false)
			}
			ended := make(chan syscall.Errno)
			go func() { ended <- save(1) }()
			<-done
			copy(want[cs:], first)
			if cut {
				fb, _ := b.file(ino)
				if err := fb.truncate(cs / 2); err != nil {
					t.Fatal(err)
				}
				if errno := fb.publish(); errno != 0 {
					t.Fatal(errno)
				}
				want = want[:cs/2]
			} else {
				theirs := rnd(300)
				writeAll(t, b, ino, cs+40, theirs)
				copy(want[cs+40:], theirs)
			}
			if _, err := fa.write(last, 70); err != nil {
				t.Fatal(err)
			}
			copy(want[70:], last)
			if errno := save(0); errno != 0 {
				t.Fatal(errno)
			}
			got := make([]byte, len(want)+100)
			if _, err := fa.read(got[:50], 0); err != nil {
				t.Fatal(err)
			}
			close(answer)
			if errno := <-ended; errno != 0 {
				t.Fatal(errno)
			}
			if n, err := fa.read(got, 0); err != nil || !bytes.Equal(got[:n], want) {
				t.Errorf("the mount that saved reads: %v, %s", err, diff(got[:n], want))
			}
			waitFor(t, func() bool { return bytes.Equal(readAll(t, b, "f"), want) })
		})
	}
}

// A write that reaches the end of the file is uploaded ahead, with the rest of its
// piece as the cache has it. If an earlier save is settled only then, the other
// sandbox's bytes in that piece are in the version, not in the upload: a save under
// a lease, which names whole pieces, does not name the upload.
func TestUploadAheadOfALateAnswer(t *testing.T) {
	for _, first := range []int64{3000, 2*cs + 3000} { // the save without an answer: in another piece, in the same
		for _, refused := range []bool{false, true} {
			t.Run(fmt.Sprintf("first save at %d, refused %v", first, refused), func(t *testing.T) {
				tr := newTruth(t, true)
				if _, err := tr.run([]step{
					{who: 1, do: "write", n: 3*cs + 5000},
					{who: 1, do: "save"},
					{do: "read", n: 1 << 30},
					{do: "write", off: first, n: 60},
					{do: "save", failAt: 1, refused: refused},
					{who: 1, do: "write", off: 2 * cs, n: 100},
					{who: 1, do: "save"},
					{do: "write", off: 3*cs - 50, n: 5050},
					{do: "lease"},
					{do: "save"},
				}); err != nil {
					t.Error(err)
				}
			})
		}
	}
}

// A truncate makes the file longer, and the answer to its save is lost. The other
// sandbox cuts the file before the next save here. That one asks for the end of its
// own bytes, not for the length of the truncate again: this would undo the cut.
func TestALengthIsAskedForOnce(t *testing.T) {
	for _, whole := range []bool{false, true} {
		for _, n := range []int64{2*cs + 20, 2*cs + 700, 3 * cs} { // the last piece longer, one more
			for _, refused := range []bool{false, true} {
				t.Run(fmt.Sprintf("whole chunks %v, made %d long, refused %v", whole, n, refused), func(t *testing.T) {
					tr := newTruth(t, false)
					for _, w := range tr.w {
						w.c.noMerge.Store(whole)
					}
					for k := range 4 { // the last save: goes through, or fails at its k-th request
						if _, err := tr.run([]step{
							{who: 1, do: "write", n: 2*cs + 10},
							{who: 1, do: "save"},
							{do: "truncate", n: n},
							{do: "save", failAt: 1, refused: refused},
							{who: 1, do: "truncate", n: cs + 50},
							{who: 1, do: "save"},
							{do: "write", off: cs + 70, n: 60},
							{do: "save", failAt: k, refused: true},
						}); err != nil {
							t.Error(err)
						}
					}
				})
			}
		}
	}
}

// While a save has no answer the other sandbox makes the file longer, and this one
// writes to the end that it knows. That is a part of the last piece now: the rest
// of it is the other sandbox's.
func TestLastPieceGrowsWhileASaveHasNoAnswer(t *testing.T) {
	for _, whole := range []bool{false, true} {
		for _, end := range []int64{cs + 100, 3*cs + 5000} { // the other makes the last piece longer, or more of them
			for _, refused := range []bool{false, true} {
				t.Run(fmt.Sprintf("whole chunks %v, made %d long, refused %v", whole, end, refused), func(t *testing.T) {
					tr := newTruth(t, false)
					for _, w := range tr.w {
						w.c.noMerge.Store(whole)
					}
					for k := range 4 { // the last save: goes through, or fails at its k-th request
						if _, err := tr.run([]step{
							{who: 1, do: "write", n: cs + 50},
							{who: 1, do: "save"},
							{do: "write", off: 700, n: 60},
							{do: "save", failAt: 1, refused: refused},
							{who: 1, do: "write", off: 3000, n: end - 3000},
							{who: 1, do: "save"},
							{do: "write", off: cs - 50, n: 100},
							{do: "save", failAt: k, refused: true},
							{do: "read", n: 1 << 30},
						}); err != nil {
							t.Error(err)
						}
					}
				})
			}
		}
	}
}

// A program makes the file longer, and another sandbox's version is that long
// already: the save has nothing to do. The next one does not ask for that length
// again, which would undo a cut that comes between.
func TestALengthThatWasThereIsForgotten(t *testing.T) {
	for _, whole := range []bool{false, true} {
		for _, n := range []int64{3000, cs + 50} { // one piece, two
			tr := newTruth(t, false)
			for _, w := range tr.w {
				w.c.noMerge.Store(whole)
			}
			if _, err := tr.run([]step{
				{do: "truncate", n: n},
				{who: 1, do: "write", off: n, n: 200},
				{who: 1, do: "save"},
				{do: "save"},
				{do: "write", off: 2950, n: 20},
				{who: 1, do: "truncate", n: n / 2},
				{who: 1, do: "save"},
				{do: "save"},
			}); err != nil {
				t.Errorf("whole chunks %v, %d long: %v", whole, n, err)
			}
		}
	}
}

// Appended bytes fill a piece up, which is uploaded ahead. The service places them
// in the version of another sandbox, which has cut the file. A later write leaves a
// gap over the same place: it is zeros, and does not name that upload.
func TestUploadAheadOfAnAppendPlacedElsewhere(t *testing.T) {
	for _, whole := range []bool{false, true} {
		for _, more := range []bool{false, true} { // appended while the first is under way
			tr := newTruth(t, false)
			for _, w := range tr.w {
				w.c.noMerge.Store(whole)
			}
			if _, err := tr.run([]step{
				{do: "write", n: 2*cs - 600},
				{do: "save"},
				{who: 1, do: "truncate", n: 0},
				{who: 1, do: "save"},
				{do: "append", n: 5000},
				{do: "save", more: more},
				{do: "write", off: 3*cs + 700, n: 4300},
				{do: "save"},
			}); err != nil {
				t.Errorf("whole chunks %v, more %v: %v", whole, more, err)
			}
		}
	}
}
