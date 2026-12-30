package nodefsrelay

import (
	"bytes"
	"os"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/invm-agent/internal/nodefswire"
	"golang.org/x/sys/unix"
)

// newGrownFile is a file of size bytes that the kernel holds, and that has
// become more bytes longer since. The test answers its GETATTRs, and the kernel
// has been told that its attributes are old.
func newGrownFile(t *testing.T, size, more int) (*ownWriteGuest, chan uint64) {
	g := newOwnWriteGuest(t, size)
	asks := make(chan uint64, 16)
	g.f.mu.Lock()
	g.f.data = append(g.f.data, bytes.Repeat([]byte("n"), more)...)
	g.f.asks = asks
	g.f.mu.Unlock()
	g.opened()
	return g, asks
}

// opened has the server say that another program opens the file.
func (g *ownWriteGuest) opened() {
	g.t.Helper()
	g.f.s.mu.Lock()
	g.f.s.conn.Write(nodefswire.AppendFrame(nil, nodefswire.Reply, 0, g.f.s.recvSeq, invalPages(fileNode, 1<<64-1, 0)))
	g.f.s.mu.Unlock()
	if _, err := os.Stat(g.mnt); err != nil { // answered after it
		g.t.Error(err)
	}
}

func (g *ownWriteGuest) asked(asks chan uint64) uint64 {
	g.t.Helper()
	select {
	case u := <-asks:
		return u
	case <-time.After(5 * time.Second):
		g.t.Fatal("the kernel does not ask for the size")
	}
	return 0
}

func (g *ownWriteGuest) answer(unique uint64, size int) {
	g.f.mu.Lock()
	defer g.f.mu.Unlock()
	g.f.answerSize(unique, size)
}

// askNoMore: the next question is answered at once.
func (g *ownWriteGuest) askNoMore() {
	g.f.mu.Lock()
	g.f.asks = nil
	g.f.mu.Unlock()
}

// telling is how many sizes are being told.
func (g *ownWriteGuest) telling() int {
	g.r.sizes.mu.Lock()
	defer g.r.sizes.mu.Unlock()
	return len(g.r.sizes.tells)
}

func (g *ownWriteGuest) until(what string, f func() bool) time.Duration {
	g.t.Helper()
	from := time.Now()
	for ; !f(); time.Sleep(time.Millisecond) {
		if time.Since(from) > 10*time.Second {
			g.t.Fatal("not yet: ", what)
		}
	}
	return time.Since(from)
}

// A program reads a file that has grown. The kernel asks for the size, and is
// told that the file changed before it has the answer.
func TestAReadGoesToTheEndOfAFileThatGrew(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, c := range []struct {
		name       string
		size, more int
		told       func(g *ownWriteGuest)
	}{
		{"another program opens it", 100, 50, (*ownWriteGuest).opened},
		{"another program opens it, many pages", 5000, 50000, (*ownWriteGuest).opened},
		{"another program opens it, whole pages", 4096, 8192, (*ownWriteGuest).opened},
		{"it was empty", 0, 5000, (*ownWriteGuest).opened},
		{"it changes", 100, 5000, func(g *ownWriteGuest) { g.drop(0, 0) }},
		{"nothing", 100, 5000, func(*ownWriteGuest) {}},
	} {
		t.Run(c.name, func(t *testing.T) {
			g, asks := newGrownFile(t, c.size, c.more)
			var got []byte
			read := background(func() { got = g.read(g.reader, 0, 1<<16) })
			u := g.asked(asks)
			c.told(g)
			g.askNoMore()
			g.answer(u, len(g.f.data))
			g.await(read, "the read")
			if !bytes.Equal(got, g.f.data) {
				t.Errorf("read %d bytes of %d, %d of them zeros", len(got), len(g.f.data), bytes.Count(got, []byte{0}))
			}
			if n := g.r.sizes.told.Load(); n != 1 {
				t.Errorf("told %d sizes", n)
			}
			// It has the size now.
			g.opened()
			g.read(g.reader, 0, 1<<16)
			if n := g.r.sizes.told.Load(); n != 1 {
				t.Errorf("told %d sizes after another read", n)
			}
		})
	}
}

// An answer from before a program of this guest cut the file does not bring the
// old size back.
func TestASizeFromBeforeACutIsNotTold(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, name := range []string{"the answer comes after the cut", "the file is cut while the size is told"} {
		t.Run(name, func(t *testing.T) {
			g, asks := newGrownFile(t, 100, 5000)
			var rd fileReq
			read := background(func() {})
			telling := name == "the file is cut while the size is told"
			if telling {
				g.drop(0, 0)
				g.f.hold(true) // a READ keeps the page of the old end
				read = background(func() { g.read(g.reader, 0, 10) })
				rd = g.f.next(t, opRead)
			}
			var st unix.Stat_t
			stat := background(func() { unix.Fstat(g.writer, &st) })
			u := g.asked(asks)
			g.askNoMore()
			cut := func() {
				if err := unix.Ftruncate(g.writer, 0); err != nil {
					t.Error(err)
				}
			}
			if telling {
				g.answer(u, 5100)
				g.until("the size is being told", func() bool { return g.telling() == 1 })
				done := background(cut)
				g.until("the file is cut", func() bool { g.f.mu.Lock(); defer g.f.mu.Unlock(); return len(g.f.data) == 0 })
				g.f.hold(false)
				g.f.answerRead(rd, bytes.Repeat([]byte("o"), 100))
				g.await(done, "the cut")
			} else {
				cut()
				g.answer(u, 5100)
			}
			g.await(stat, "the question for the size")
			g.await(read, "the read")
			if n := g.r.sizes.told.Load(); n != 0 {
				t.Errorf("told %d sizes", n)
			}
			if got := g.read(g.reader, 0, 10); len(got) != 0 {
				t.Errorf("read %q from an empty file", got)
			}
		})
	}
}

// The kernel takes the size in the answer to a chmod too. One from before the
// file grew takes the size it was told away again.
func TestASizeIsToldAgainAfterAnOlderAnswer(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, name := range []string{"told before the answer comes", "told while the answer comes"} {
		t.Run(name, func(t *testing.T) {
			g, asks := newGrownFile(t, 100, 5000)
			telling := name == "told while the answer comes"
			read := background(func() {})
			var rd fileReq
			if telling {
				g.drop(0, 0)
				g.f.hold(true)
				read = background(func() { g.read(g.reader, 0, 10) })
				rd = g.f.next(t, opRead)
			}
			chmod := background(func() {
				if err := unix.Fchmod(g.writer, 0o600); err != nil {
					t.Error(err)
				}
			})
			c := g.asked(asks)
			var st unix.Stat_t
			stat := background(func() { unix.Fstat(g.reader, &st) })
			g.answer(g.asked(asks), 5100)
			if telling {
				g.until("the size is being told", func() bool { return g.telling() == 1 })
				g.answer(c, 100)
				g.f.hold(false)
				g.f.answerRead(rd, bytes.Repeat([]byte("o"), 100))
			} else {
				g.await(stat, "the question for the size")
				g.answer(c, 100)
			}
			g.await(stat, "the question for the size")
			g.await(chmod, "the chmod")
			g.await(read, "the read")
			g.opened()
			var got []byte
			read = background(func() { got = g.read(g.reader, 0, 1<<16) })
			u := g.asked(asks)
			g.opened()
			g.askNoMore()
			g.answer(u, 5100)
			g.await(read, "the read")
			if len(got) != 5100 {
				t.Errorf("read %d bytes of 5100", len(got))
			}
			if n := g.r.sizes.told.Load(); n != 2 {
				t.Errorf("told %d sizes", n)
			}
		})
	}
}

// A READ that is not answered keeps the page of the old end. The answer with
// the size waits for it, but not for long, and holds up nothing else.
func TestAnAnswerWaitsForItsSizeInTime(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	g, asks := newGrownFile(t, 100, 5000)
	g.drop(0, 0)
	g.f.hold(true)
	read := background(func() { g.read(g.reader, 0, 10) })
	rd := g.f.next(t, opRead)
	var st unix.Stat_t
	stat := background(func() { unix.Fstat(g.writer, &st) })
	u := g.asked(asks)
	g.askNoMore()
	g.answer(u, len(g.f.data))
	g.until("the size is being told", func() bool { return g.telling() == 1 })
	from := time.Now()
	g.opened()
	if d := time.Since(from); d > sizeStep {
		t.Errorf("another request took %v", d)
	}
	if d := g.until("the answer goes on", func() bool { return g.telling() == 0 }); d < sizeSteps*sizeStep/2 || d > 4*sizeSteps*sizeStep {
		t.Errorf("the answer waited for %v", d)
	}
	g.f.hold(false)
	g.f.answerRead(rd, bytes.Repeat([]byte("o"), 100))
	g.await(read, "the read")
	g.await(stat, "the question for the size")
	if st.Size != 5100 {
		t.Errorf("size %d", st.Size)
	}
	if got := g.read(g.reader, 0, 1<<16); !bytes.Equal(got, g.f.data) {
		t.Errorf("read %d bytes of %d, %d of them zeros", len(got), len(g.f.data), bytes.Count(got, []byte{0}))
	}
}

// Who has a file alone waits for nothing.
func TestTheOwnFileGrowsAsBefore(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	g := newOwnWriteGuest(t, 100)
	line := bytes.Repeat([]byte("n"), 1000)
	var st unix.Stat_t
	for i := range 20 {
		end := 100 + 1000*(i+1)
		if _, err := unix.Pwrite(g.writer, line, int64(end-1000)); err != nil {
			t.Fatal(err)
		}
		if err := unix.Fstat(g.reader, &st); err != nil || st.Size != int64(end) {
			t.Fatalf("size %d after %d bytes, %v", st.Size, end, err)
		}
		if got := g.read(g.reader, 0, 1<<16); len(got) != end {
			t.Fatalf("read %d bytes of %d", len(got), end)
		}
	}
	if n := g.r.sizes.told.Load(); n != 0 {
		t.Errorf("told %d sizes", n)
	}
}

func TestSizesAreKeptForSoManyFiles(t *testing.T) {
	var z sizes
	z.init()
	for n := range uint64(sizeFiles + 100) {
		z.keep(n, n)
	}
	if len(z.least) != sizeFiles || z.least[sizeFiles+99] != sizeFiles+99 {
		t.Errorf("%d kept", len(z.least))
	}
}
