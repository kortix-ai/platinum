package nodefsrelay

import (
	"bytes"
	"encoding/binary"
	"math"
	"os"
	"path/filepath"
	"sync/atomic"
	"syscall"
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
	return g, g.grown(more)
}

func (g *ownWriteGuest) grown(more int) chan uint64 {
	asks := make(chan uint64, 16)
	g.f.mu.Lock()
	g.f.data = append(g.f.data, bytes.Repeat([]byte("n"), more)...)
	g.f.asks = asks
	g.f.mu.Unlock()
	g.opened()
	return asks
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

// store has the server store b as the file's first bytes in the kernel.
func (g *ownWriteGuest) store(b []byte) {
	g.t.Helper()
	m := make([]byte, nodefswire.FuseOutHeaderLen+24)
	binary.LittleEndian.PutUint32(m, uint32(len(m)+len(b)))
	binary.LittleEndian.PutUint32(m[4:], notifyStore)
	binary.LittleEndian.PutUint64(m[16:], fileNode)
	binary.LittleEndian.PutUint32(m[32:], uint32(len(b)))
	g.f.s.mu.Lock()
	g.f.s.conn.Write(nodefswire.AppendFrame(nil, nodefswire.Reply, 0, g.f.s.recvSeq, append(m, b...)))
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

func (g *ownWriteGuest) least() kernelSize {
	g.r.sizes.mu.Lock()
	defer g.r.sizes.mu.Unlock()
	return g.r.sizes.known[fileNode]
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

// The page with the old end stays in the kernel, or the kernel does not take the
// size. It is told no size then, for it would show the zeros after the old end.
func TestASizeIsNotToldBesideTheOldEnd(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	drop, store, ask := isNotify(notifyInvalInode), isNotify(notifyStore), isNotify(notifyRetrieve)
	for _, c := range []struct {
		name  string
		which func([]byte) bool
		err   error // nil: as if it were done
		times int
		told  uint64
	}{
		{"the drop fails at first", drop, unix.ENOMEM, 2, 1},
		{"the drop fails", drop, unix.ENOMEM, 1 << 30, 0},
		{"the page stays at first", drop, nil, 2, 1},
		{"the page stays", drop, nil, 1 << 30, 0},
		{"the kernel cannot be asked", ask, unix.ENOMEM, 1 << 30, 0},
		{"the size is not taken", store, unix.EINVAL, 1 << 30, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			g, asks := newGrownFile(t, 100, 5000)
			var n atomic.Int64
			g.r.own.testNotify = func(m []byte) (error, bool) {
				if !c.which(m) || n.Add(1) > int64(c.times) {
					return nil, false
				}
				return c.err, true
			}
			reads := func() (got []byte) {
				read := background(func() { got = g.read(g.reader, 0, 1<<16) })
				u := g.asked(asks)
				g.opened() // so the kernel does not take the answer
				g.answer(u, len(g.f.data))
				g.await(read, "the read")
				return got
			}
			got := reads()
			if want := g.f.data[:100+5000*c.told]; !bytes.Equal(got, want) {
				t.Errorf("read %d bytes, %d of them zeros, want %d", len(got), bytes.Count(got, []byte{0}), len(want))
			}
			if n := g.r.sizes.told.Load(); n != c.told {
				t.Errorf("told %d sizes", n)
			}
			if c.told > 0 {
				return
			}
			if k := g.least(); k != (kernelSize{least: 100, most: 5100}) {
				t.Errorf("the kernel is taken to have %+v", k)
			}
			c.times = 0
			if got := reads(); !bytes.Equal(got, g.f.data) {
				t.Errorf("then read %d bytes of %d, %d of them zeros", len(got), len(g.f.data), bytes.Count(got, []byte{0}))
			}
		})
	}
}

// The relay knows nothing of the file, and the kernel refuses the first answer
// about it. The next one still finds the page with the kernel's old end.
func TestASizeTheKernelMayHaveRefused(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	g, asks := newGrownFile(t, 100, 5000)
	g.r.sizes.mu.Lock()
	clear(g.r.sizes.known)
	g.r.sizes.mu.Unlock()
	var got []byte
	for _, size := range []int{5000, 5100} {
		read := background(func() { got = g.read(g.reader, 0, 1<<16) })
		u := g.asked(asks)
		g.opened()
		g.answer(u, size)
		g.await(read, "the read")
		g.opened()
	}
	if !bytes.Equal(got, g.f.data) {
		t.Errorf("read %d bytes of %d, %d of them zeros", len(got), len(g.f.data), bytes.Count(got, []byte{0}))
	}
	if k := g.least(); k != (kernelSize{least: 5100, most: math.MaxUint64}) {
		t.Errorf("the kernel is taken to have %+v", k)
	}
}

// Another client cuts the file after the kernel asked for its size. The READ
// that ends early takes the kernel's size with it, and the file grows again.
func TestAReadThatEndsEarlyMovesTheOldEnd(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, c := range []struct {
		name      string
		cut, more int
		told      bool // that the file changed, before the kernel has the answer
	}{
		{"longer than before", 1000, 5000, true},
		{"longer than before, the kernel takes the answer", 1000, 5000, false},
		{"as long as before", 1000, 4000, true},
		{"a whole page", 4096, 5000, true},
		{"to nothing", 0, 6000, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			g := newOwnWriteGuest(t, 5000)
			asks := make(chan uint64, 16)
			g.f.mu.Lock()
			g.f.asks = asks
			g.f.mu.Unlock()
			g.drop(0, 0)
			g.f.hold(true)
			read := background(func() { g.read(g.reader, 0, 1<<16) })
			g.answer(g.asked(asks), 5000)
			rd := g.f.next(t, opRead)
			g.f.mu.Lock()
			g.f.data, g.f.held = g.f.data[:c.cut], false
			g.f.answerRead(rd, g.f.at(rd))
			g.f.mu.Unlock()
			g.await(read, "the read of the cut file")

			g.f.mu.Lock()
			g.f.data = append(g.f.data, bytes.Repeat([]byte("n"), c.more)...)
			g.f.mu.Unlock()
			g.opened()
			var got []byte
			read = background(func() { got = g.read(g.reader, 0, 1<<16) })
			u := g.asked(asks)
			if c.told {
				g.opened()
			}
			g.askNoMore()
			g.answer(u, len(g.f.data))
			g.await(read, "the read")
			if !bytes.Equal(got, g.f.data) {
				t.Errorf("read %d bytes of %d, %d of them zeros", len(got), len(g.f.data), bytes.Count(got, []byte{0}))
			}
		})
	}
}

// The kernel's old end is further on than the last answer brought: it refused a
// smaller size, or the server stored more bytes there. The page with it stays at
// first, or for good.
func TestTheOldEndIsWhereTheKernelHasIt(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	drop := isNotify(notifyInvalInode)
	for _, c := range []struct {
		name   string
		stored bool
		times  int
		told   uint64
	}{
		{"the page goes", false, 0, 1},
		{"the page stays at first", false, 2, 1},
		{"the page stays", false, 1 << 30, 0},
		{"stored, the page stays at first", true, 2, 1},
		{"stored, the page stays", true, 1 << 30, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			g, asks := newGrownFile(t, 9000, 0)
			sizes := []int{4000, 12000}
			if c.stored {
				g, asks = newGrownFile(t, 4000, 5000)
				g.store(g.f.data)
				sizes = sizes[1:]
			}
			var n atomic.Int64
			g.r.own.testNotify = func(m []byte) (error, bool) {
				if !drop(m) || n.Add(1) > int64(c.times) {
					return nil, false
				}
				// All pages but the one with the end at 9000.
				_, err := unix.Write(g.r.dev, invalPages(fileNode, 0, 8192))
				return err, true
			}
			var got []byte
			for _, size := range sizes {
				g.f.mu.Lock()
				g.f.data = append(g.f.data[:4000:4000], bytes.Repeat([]byte("n"), size-4000)...)
				g.f.mu.Unlock()
				g.opened()
				read := background(func() { got = g.read(g.reader, 0, 1<<16) })
				u := g.asked(asks)
				g.opened() // so the kernel does not take the answer
				g.answer(u, size)
				g.await(read, "the read")
			}
			if n := bytes.Count(got, []byte{0}); n != 0 || c.told > 0 && !bytes.Equal(got, g.f.data) {
				t.Errorf("read %d bytes of %d, %d of them zeros", len(got), len(g.f.data), n)
			}
			if n := g.r.sizes.told.Load(); n != c.told {
				t.Errorf("told %d sizes, want %d", n, c.told)
			}
		})
	}
}

// The kernel's old end can be anywhere. A page can only stay if a program may
// change it through a mapping, so only then the kernel is asked for them all. If
// they are too many it is told nothing, and nothing waits.
func TestPagesAreOnlyAskedForIfTheyCanStay(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, c := range []struct {
		name          string
		pages, writes int
		told, asked   uint64
	}{
		{"few pages", 3, 2, 1, 3},
		{"as many as can be", askPages, 1, 1, askPages},
		{"too many pages", askPages + 1, 1, 0, 0},
		{"nobody writes", 3, 0, 1, 0},
		{"nobody writes, many pages", askPages + 1, 0, 1, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			g := newOwnWriteGuest(t, 100)
			fd, err := unix.Open(filepath.Join(g.mnt, "f"), unix.O_RDONLY, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer unix.Close(fd)
			for _, w := range []*int{&g.writer, &g.reader}[c.writes:] {
				unix.Close(*w)
				*w = -1
			}
			g.until("the handles are closed", func() bool {
				g.r.own.mu.Lock()
				defer g.r.own.mu.Unlock()
				return len(g.r.own.fhs) == c.writes
			})
			asks := g.grown(c.pages*pageSize - 101)
			g.r.sizes.mu.Lock()
			g.r.sizes.known[fileNode] = firstSize(100)
			g.r.sizes.mu.Unlock()
			var asked atomic.Uint64
			ask := isNotify(notifyRetrieve)
			g.r.own.testNotify = func(m []byte) (error, bool) {
				if ask(m) {
					asked.Add(1)
				}
				return nil, false
			}
			got := make([]byte, 1<<16)
			read := background(func() { got = g.read(fd, 0, len(got)) })
			u := g.asked(asks)
			if c.told > 0 {
				g.opened() // so the kernel does not take the answer
			}
			g.askNoMore()
			g.answer(u, len(g.f.data))
			g.await(read, "the read")
			if !bytes.Equal(got, g.f.data[:len(got)]) || len(got) != min(1<<16, len(g.f.data)) {
				t.Errorf("read %d bytes, %d of them zeros", len(got), bytes.Count(got, []byte{0}))
			}
			if n := g.r.sizes.told.Load(); n != c.told {
				t.Errorf("told %d sizes, want %d", n, c.told)
			}
			if n := asked.Load(); n < c.asked || n > c.asked+2 { // and when it is told (grow)
				t.Errorf("asked for %d pages, want %d", n, c.asked)
			}
		})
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
		z.keep(n, kernelSize{least: n})
	}
	if len(z.known) != sizeFiles || z.known[sizeFiles+99].least != sizeFiles+99 || !z.full {
		t.Errorf("%d kept", len(z.known))
	}
	name := make([]byte, entryOut) // the kernel may know this one, with a size from before
	binary.LittleEndian.PutUint64(name, sizeFiles+100)
	binary.LittleEndian.PutUint64(name[entryOut-nodefswire.AttrLen+8:], 7)
	binary.LittleEndian.PutUint32(name[entryOut-nodefswire.AttrLen+60:], syscall.S_IFREG|0o644)
	z.named(name)
	if k := z.known[sizeFiles+100]; k != (kernelSize{7, math.MaxUint64, true}) {
		t.Errorf("the kernel is taken to have %+v", k)
	}
}
