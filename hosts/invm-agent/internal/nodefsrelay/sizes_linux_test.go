package nodefsrelay

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/invm-agent/internal/nodefswire"
	"golang.org/x/sys/unix"
)

// newGrownFile is a file of size bytes that the kernel holds, and that another
// client has made more bytes longer since (shorter, if more is negative). The
// test answers its GETATTRs, and the kernel has been told that its attributes
// are old.
func newGrownFile(t *testing.T, size, more int) (*ownWriteGuest, chan uint64) {
	g := newOwnWriteGuest(t, size)
	return g, g.grown(more)
}

func (g *ownWriteGuest) grown(more int) chan uint64 {
	asks := make(chan uint64, 16)
	g.f.mu.Lock()
	g.f.data = append(g.f.data[:len(g.f.data)+min(more, 0)], bytes.Repeat([]byte("n"), max(more, 0))...)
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

// forgetName has the server say that the name may be another file's now.
func (g *ownWriteGuest) forgetName() {
	g.t.Helper()
	b := make([]byte, nodefswire.FuseOutHeaderLen+16)
	binary.LittleEndian.PutUint32(b, uint32(len(b)+2))
	binary.LittleEndian.PutUint32(b[4:], 3) // FUSE_NOTIFY_INVAL_ENTRY
	binary.LittleEndian.PutUint64(b[16:], 1)
	binary.LittleEndian.PutUint32(b[24:], 1)
	g.notify(append(b, 'f', 0))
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

// known is the size the relay takes the kernel to have.
func (g *ownWriteGuest) known() uint64 {
	g.r.sizes.mu.Lock()
	defer g.r.sizes.mu.Unlock()
	return g.r.sizes.files[fileNode].size
}

// openAs has the relay open the file with f.
func (g *ownWriteGuest) openAs(f func() (int, error)) {
	g.r.sizes.mu.Lock()
	defer g.r.sizes.mu.Unlock()
	g.r.sizes.testOpen = f
}

// end is where a program finds the file's end.
func (g *ownWriteGuest) end() int {
	n, err := unix.Seek(g.reader, 0, io.SeekEnd)
	if err != nil {
		g.t.Error(err)
	}
	return int(n)
}

// A program looks for the end of a file that another client changed. The kernel
// asks for the size, and is told that the file changed before it has the answer.
func TestAProgramFindsTheEndOfAFileThatChanged(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, c := range []struct {
		name       string
		size, more int
		told       func(g *ownWriteGuest)
	}{
		{"longer, another program opens it", 100, 50, (*ownWriteGuest).opened},
		{"many pages longer, another program opens it", 5000, 50000, (*ownWriteGuest).opened},
		{"whole pages longer, another program opens it", 4096, 8192, (*ownWriteGuest).opened},
		{"it was empty, another program opens it", 0, 5000, (*ownWriteGuest).opened},
		{"longer, and it changes", 100, 5000, func(g *ownWriteGuest) { g.drop(0, 0) }},
		{"longer, and nothing else", 100, 5000, func(*ownWriteGuest) {}},
		{"shorter, another program opens it", 5000, -4900, (*ownWriteGuest).opened},
		{"shorter, and it changes", 9000, -4000, func(g *ownWriteGuest) { g.drop(0, 0) }},
		{"empty, another program opens it", 5000, -5000, (*ownWriteGuest).opened},
	} {
		for _, how := range []string{"read", "seek"} {
			t.Run(c.name+"/"+how, func(t *testing.T) {
				g, asks := newGrownFile(t, c.size, c.more)
				var got []byte
				end := -1
				done := background(func() {
					if how == "read" {
						got = g.read(g.reader, 0, 1<<16)
					} else {
						end = g.end()
					}
				})
				u := g.asked(asks)
				c.told(g)
				g.askNoMore()
				g.answer(u, len(g.f.data))
				g.await(done, "the "+how)
				if how == "read" && !bytes.Equal(got, g.f.data) {
					t.Errorf("read %d bytes of %d, %d of them zeros", len(got), len(g.f.data), bytes.Count(got, []byte{0}))
				}
				if how == "seek" && end != len(g.f.data) {
					t.Errorf("the end is at %d of %d", end, len(g.f.data))
				}
				if n := g.r.sizes.anew.Load(); n != 1 {
					t.Errorf("asked anew %d times", n)
				}
				// It has the size now.
				g.opened()
				g.read(g.reader, 0, 1<<16)
				if n := g.r.sizes.anew.Load(); n != 1 || g.known() != uint64(len(g.f.data)) {
					t.Errorf("asked anew %d times after another read, and the kernel is taken to have %d bytes", n, g.known())
				}
			})
		}
	}
}

// The kernel waits for the page with the old end, which a READ holds.
func TestTheEndIsRightAfterALongRead(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, d := range []time.Duration{700 * time.Millisecond, 1500 * time.Millisecond} {
		t.Run(d.String(), func(t *testing.T) {
			g, asks := newGrownFile(t, 100, 5000)
			g.drop(0, 0)
			g.f.hold(true)
			read := background(func() { g.read(g.writer, 0, 10) })
			rd := g.f.next(t, opRead)
			end := 0
			seek := background(func() { end = g.end() })
			u := g.asked(asks)
			g.askNoMore()
			g.answer(u, 5100)
			time.Sleep(d)
			g.f.hold(false)
			g.f.answerRead(rd, bytes.Repeat([]byte("o"), 100))
			g.await(read, "the read")
			g.await(seek, "the seek")
			if end != 5100 {
				t.Errorf("the end is at %d of 5100", end)
			}
			if got := g.read(g.reader, 0, 1<<16); !bytes.Equal(got, g.f.data) {
				t.Errorf("read %d bytes of %d, %d of them zeros", len(got), len(g.f.data), bytes.Count(got, []byte{0}))
			}
		})
	}
}

// An answer that comes late, after the kernel has taken a newer one, does not
// bring its size back.
func TestALateSizeIsNotTaken(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, c := range []struct {
		name string
		told func(g *ownWriteGuest)
	}{
		{"another program opens the file", (*ownWriteGuest).opened},
		{"the file changes", func(g *ownWriteGuest) { g.drop(0, 0) }},
		{"nothing", func(*ownWriteGuest) {}},
	} {
		for _, size := range []int{100, 5000} { // that the kernel has at first
			t.Run(fmt.Sprintf("%s/%d", c.name, size), func(t *testing.T) {
				g, asks := newGrownFile(t, size, 8000-size)
				var got []byte
				read := background(func() { got = g.read(g.reader, 0, 1<<16) })
				late := g.asked(asks)
				g.askNoMore()
				g.f.mu.Lock()
				g.f.data = g.f.data[:3000]
				g.f.mu.Unlock()
				c.told(g)
				if st, err := os.Stat(g.mnt + "/f"); err != nil || st.Size() != 3000 {
					t.Fatal(st, err)
				}
				g.f.hold(true)
				g.answer(late, 8000)
				rd := g.f.next(t, opRead)
				g.opened() // so the kernel does not learn from this READ where the file ends
				g.f.mu.Lock()
				g.f.held = false
				g.f.answerRead(rd, g.f.at(rd))
				g.f.mu.Unlock()
				g.await(read, "the read")
				if !bytes.Equal(got, g.f.data) {
					t.Errorf("read %d bytes of %d, %d of them zeros", len(got), len(g.f.data), bytes.Count(got, []byte{0}))
				}
				if n := g.end(); n != 3000 {
					t.Errorf("the end is at %d of 3000", n)
				}
			})
		}
	}
}

// A program of this guest cuts the file while the answer with the size from
// before is on its way, or takes an older size from the answer to a chmod.
func TestTheEndIsRightBesideOwnChanges(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	t.Run("a cut", func(t *testing.T) {
		g, asks := newGrownFile(t, 100, 5000)
		var got []byte
		read := background(func() { got = g.read(g.reader, 0, 1<<16) })
		u := g.asked(asks)
		g.askNoMore()
		if err := unix.Ftruncate(g.writer, 50); err != nil {
			t.Fatal(err)
		}
		g.answer(u, 5100)
		g.await(read, "the read")
		if n := g.end(); n != 50 || len(got) != 50 {
			t.Errorf("read %d bytes, and the end is at %d, of 50", len(got), n)
		}
	})
	t.Run("a cut, and as long as before", func(t *testing.T) {
		g := newOwnWriteGuest(t, 100)
		if err := unix.Ftruncate(g.writer, 50); err != nil {
			t.Fatal(err)
		}
		asks := g.grown(50)
		end := 0
		seek := background(func() { end = g.end() })
		u := g.asked(asks)
		g.opened()
		g.askNoMore()
		g.answer(u, 100)
		g.await(seek, "the seek")
		if end != 100 {
			t.Errorf("the end is at %d of 100", end)
		}
	})
	t.Run("a chmod", func(t *testing.T) {
		g, asks := newGrownFile(t, 100, 5000)
		chmod := background(func() {
			if err := unix.Fchmod(g.writer, 0o600); err != nil {
				t.Error(err)
			}
		})
		u := g.asked(asks)
		g.askNoMore()
		if got := g.read(g.reader, 0, 1<<16); len(got) != 5100 { // a seek waits for the chmod
			t.Errorf("read %d bytes of 5100", len(got))
		}
		g.answer(u, 100)
		g.await(chmod, "the chmod")
		if n := g.known(); n != 100 {
			t.Errorf("the kernel is taken to have %d bytes, and took 100 from the answer", n)
		}
		g.opened()
		if n := g.end(); n != 5100 {
			t.Errorf("after the chmod the end is at %d of 5100", n)
		}
	})
}

// Another client cuts the file after the kernel asked for its size. The READ
// that ends early takes the kernel's size with it, and the file grows again.
func TestTheEndIsRightAfterAReadThatEndedEarly(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, c := range []struct {
		name      string
		cut, more int
		told      bool // that the file changed, before the kernel has the answer
	}{
		{"longer than before", 1000, 5000, true},
		{"longer than before, nothing told", 1000, 5000, false},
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

// The kernel took the end of a READ that ended early for the file's, and has no
// reason to ask: the relay has it ask all the same.
func TestTheKernelIsAskedWhenItNeedNotAsk(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	g, asks := newGrownFile(t, 5000, 3000)
	var got []byte
	read := background(func() { got = g.read(g.reader, 0, 1<<16) })
	u := g.asked(asks)
	g.askNoMore()
	if st, err := os.Stat(g.mnt + "/f"); err != nil || st.Size() != 8000 {
		t.Fatal(st, err)
	}
	cut := func(size, more int) {
		g.f.mu.Lock()
		g.f.data = append(g.f.data[:size], bytes.Repeat([]byte("n"), more)...)
		g.f.mu.Unlock()
	}
	cut(1000, 0)
	g.read(g.writer, 0, 1<<16)
	cut(1000, 8000)
	g.answer(u, 9000)
	g.await(read, "the read")
	if !bytes.Equal(got, g.f.data) {
		t.Errorf("read %d bytes of %d, %d of them zeros", len(got), len(g.f.data), bytes.Count(got, []byte{0}))
	}
}

// The file goes on changing: the kernel does not take the answer to the relay's
// question either. The relay asks again, but not for ever.
func TestTheKernelIsMadeToAskAgain(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, c := range []struct {
		refused, asks, end int
	}{
		{0, 1, 5100},
		{1, 2, 5100},
		{sizeTries - 1, sizeTries, 5100},
		{1 << 30, sizeTries, 100}, // as without the relay's question
	} {
		t.Run(fmt.Sprint(c.refused), func(t *testing.T) {
			g, asks := newGrownFile(t, 100, 5000)
			end := 0
			seek := background(func() { end = g.end() })
			u := g.asked(asks)
			g.opened()
			g.answer(u, 5100)
			for n := range c.asks {
				u := g.asked(asks)
				if n < c.refused {
					g.opened()
				}
				g.answer(u, 5100)
			}
			g.await(seek, "the seek")
			if end != c.end {
				t.Errorf("the end is at %d, want %d", end, c.end)
			}
			if n := g.r.sizes.tries.Load(); n != uint64(c.asks) {
				t.Errorf("asked %d times, want %d", n, c.asks)
			}
			// The next one finds it, whatever the relay took the kernel to have.
			g.opened()
			g.askNoMore()
			if n := g.end(); n != 5100 {
				t.Errorf("then the end is at %d of 5100", n)
			}
		})
	}
}

// The file changes after the program's answer and before the relay's question:
// that answer does not do for it.
func TestTheProgramsAnswerIsTooOld(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, c := range []struct {
		name   string
		change func(g *ownWriteGuest)
	}{
		{"another client's", func(g *ownWriteGuest) { g.drop(0, 0) }},
		{"a write answered here", func(g *ownWriteGuest) { g.r.sizes.grew(fileNode, 0) }},
	} {
		t.Run(c.name, func(t *testing.T) {
			g, asks := newGrownFile(t, 100, 1000)
			fd, err := unix.Open(filepath.Join(g.mnt, "f"), unix.O_PATH, 0)
			if err != nil {
				t.Fatal(err)
			}
			g.openAs(func() (int, error) { // it asks the server for nothing
				g.f.mu.Lock()
				g.f.data = append(g.f.data, bytes.Repeat([]byte("n"), 1000)...)
				g.f.mu.Unlock()
				c.change(g)
				return fd, nil
			})
			end := 0
			seek := background(func() { end = g.end() })
			u := g.asked(asks)
			g.askNoMore()
			g.answer(u, 1100)
			g.await(seek, "the seek")
			if end != 2100 {
				t.Errorf("the end is at %d of 2100", end)
			}
		})
	}
}

// The relay's question is not answered: nothing else waits for it, and it ends
// with the relay.
func TestAQuestionWithoutAnAnswer(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	needAbort(t)
	g, asks := newGrownFile(t, 100, 5000)
	seek := background(func() { unix.Seek(g.reader, 0, io.SeekEnd) })
	u := g.asked(asks)
	g.opened()
	g.answer(u, 5100)
	g.asked(asks)
	from := time.Now()
	g.opened()
	if got := g.read(g.writer, 0, 100); len(got) != 100 {
		t.Errorf("read %d bytes", len(got))
	}
	if d := time.Since(from); d > time.Second {
		t.Errorf("other requests took %v", d)
	}
	g.await(background(func() { g.r.Close() }), "the relay")
	g.await(seek, "the seek")
}

// The relay may not find the file by its handle, or not know it. The answer goes
// on as it is.
func TestTheAnswerGoesOnWithoutTheHandle(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, c := range []struct {
		name string
		lose func(g *ownWriteGuest)
	}{
		{"not allowed", func(g *ownWriteGuest) { g.openAs(func() (int, error) { return -1, unix.EPERM }) }},
		{"another file is there", func(g *ownWriteGuest) { g.openAs(func() (int, error) { return unix.Open("/", unix.O_PATH, 0) }) }},
		{"not known", func(g *ownWriteGuest) {
			g.r.sizes.mu.Lock()
			clear(g.r.sizes.files)
			g.r.sizes.mu.Unlock()
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			g, _ := newGrownFile(t, 100, 5000)
			c.lose(g)
			g.askNoMore()
			if got := g.read(g.reader, 0, 1<<16); !bytes.Equal(got, g.f.data) {
				t.Errorf("read %d bytes of %d", len(got), len(g.f.data))
			}
			if n := g.r.sizes.tries.Load(); n != 0 {
				t.Errorf("asked %d times", n)
			}
		})
	}
}

// A file that goes on changing keeps its descriptor for a moment, and is looked
// at also when the relay takes the kernel to have its size. The server is asked
// again only if the kernel heard something since the program asked.
func TestAFileThatGoesOnChanging(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	g, asks := newGrownFile(t, 100, 1000)
	var opens atomic.Int64
	g.openAs(func() (int, error) { opens.Add(1); return unix.Open(filepath.Join(g.mnt, "f"), unix.O_PATH, 0) })
	look := func(wrong, quiet bool) {
		t.Helper()
		end, here := 0, g.r.sizes.here.Load()
		seek := background(func() { end = g.end() })
		u := g.asked(asks)
		if wrong {
			g.r.sizes.mu.Lock()
			g.r.sizes.has(fileNode, uint64(len(g.f.data)))
			g.r.sizes.mu.Unlock()
		}
		if !quiet {
			g.opened() // so the kernel does not take the answer
		}
		g.askNoMore()
		g.answer(u, len(g.f.data))
		g.await(seek, "the seek")
		if end != len(g.f.data) {
			t.Errorf("the end is at %d of %d", end, len(g.f.data))
		}
		if got := g.r.sizes.here.Load() > here; got != quiet {
			t.Errorf("the relay answers its own question: %v, want %v", got, quiet)
		}
		asks = g.grown(1000)
	}
	for i := range 6 {
		look(i == 3, i > 3)
	}
	if n := opens.Load(); n != 1 {
		t.Errorf("opened %d times", n)
	}
	kept := func() int {
		g.r.sizes.mu.Lock()
		defer g.r.sizes.mu.Unlock()
		return len(g.r.sizes.handles)
	}
	if n := kept(); n != 1 {
		t.Errorf("%d descriptors kept", n)
	}
	for by := time.Now().Add(5 * time.Second); kept() != 0; time.Sleep(time.Millisecond) {
		if time.Now().After(by) {
			t.Fatal("the descriptor is not closed")
		}
	}
	look(false, false)
	if n := opens.Load(); n != 2 {
		t.Errorf("opened %d times", n)
	}
}

// The relay keeps a descriptor only on a file that it found changed, and only so
// many.
func TestDescriptorsThatAreNotKept(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	kept := func(g *ownWriteGuest) int {
		n := -2 // the programs'
		fds, _ := filepath.Glob("/proc/self/fd/*")
		for _, fd := range fds {
			if to, _ := os.Readlink(fd); strings.HasPrefix(to, g.mnt) {
				n++
			}
		}
		return n
	}
	t.Run("the kernel has the size", func(t *testing.T) {
		// It has it from a program that looked the file up by its name. The
		// relay does not know that.
		g := newOwnWriteGuest(t, 100)
		var opens atomic.Int64
		g.openAs(func() (int, error) { opens.Add(1); return unix.Open(filepath.Join(g.mnt, "f"), unix.O_PATH, 0) })
		g.f.mu.Lock()
		g.f.data = append(g.f.data, bytes.Repeat([]byte("n"), 5000)...)
		g.f.mu.Unlock()
		g.forgetName()
		if st, err := os.Stat(g.mnt + "/f"); err != nil || st.Size() != 5100 {
			t.Fatal(st, err)
		}
		for range 2 {
			g.opened()
			if n := g.end(); n != 5100 {
				t.Errorf("the end is at %d of 5100", n)
			}
			if n := kept(g); n != 0 {
				t.Errorf("%d descriptors kept", n)
			}
		}
		if n := g.r.sizes.tries.Load(); opens.Load() != 1 || n != 0 {
			t.Errorf("opened %d times, asked %d times", opens.Load(), n)
		}
	})
	t.Run("there are too many", func(t *testing.T) {
		g, _ := newGrownFile(t, 100, 5000)
		g.askNoMore()
		g.openAs(func() (int, error) { return unix.Open(filepath.Join(g.mnt, "f"), unix.O_PATH, 0) })
		others := func(n int) {
			g.r.sizes.mu.Lock()
			defer g.r.sizes.mu.Unlock()
			clear(g.r.sizes.handles)
			for i := range uint64(n) {
				g.r.sizes.handles[fileNode+1+i] = &sizeHandle{}
			}
		}
		others(sizeAsks)
		if n := g.end(); n != 5100 || kept(g) != 0 {
			t.Errorf("the end is at %d of 5100, %d descriptors kept", n, kept(g))
		}
		others(sizeAsks - 1)
		g.grown(1000)
		g.askNoMore()
		if n := g.end(); n != 6100 || kept(g) != 1 {
			t.Errorf("one less: the end is at %d of 6100, %d descriptors kept", n, kept(g))
		}
	})
}

// Each question of the relay's own takes a thread. When there are too many, a
// program's answer goes on as it is.
func TestSoManyQuestionsAtATime(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	const more = 50
	g, _ := newGrownFile(t, 100, 5000)
	asks := make(chan uint64, 2*sizeAsks+2*more)
	g.f.mu.Lock()
	g.f.asks = asks
	g.f.mu.Unlock()
	ended := make(chan int64, sizeAsks+more)
	for range sizeAsks + more {
		go func() {
			var st unix.Stat_t
			unix.Fstat(g.reader, &st)
			ended <- st.Size
		}()
	}
	var programs []uint64
	for range sizeAsks + more {
		programs = append(programs, g.asked(asks))
	}
	g.opened() // the kernel takes none of the answers
	for _, u := range programs {
		g.answer(u, 5100)
	}
	for n := range more {
		select {
		case <-ended:
		case <-time.After(5 * time.Second):
			t.Fatalf("%d of %d programs have their answer", n, more)
		}
	}
	var own []uint64
	for range sizeAsks {
		own = append(own, g.asked(asks))
	}
	select {
	case <-asks:
		t.Errorf("the relay asks more than %d questions", sizeAsks)
	case <-ended:
		t.Error("a program does not wait for the relay's question")
	case <-time.After(100 * time.Millisecond):
	}
	if n := g.known(); n != noSize {
		t.Errorf("the kernel is taken to have %d bytes, and may have taken an answer", n)
	}
	g.askNoMore()
	for _, u := range own {
		g.answer(u, 5100)
	}
	for range sizeAsks {
		if n := <-ended; n != 5100 {
			t.Errorf("%d bytes of 5100", n)
		}
	}
	// It asks again for the next.
	was := g.r.sizes.tries.Load()
	g.grown(1000)
	g.askNoMore()
	if n := g.end(); n != 6100 || g.r.sizes.tries.Load() == was {
		t.Errorf("then the end is at %d of 6100, asked %d times", n, g.r.sizes.tries.Load()-was)
	}
}

// The relay finds the file by its handle, and does not keep the mount from being
// removed.
func TestTheHandleOfAFile(t *testing.T) {
	needFuse(t)
	g, _ := newGrownFile(t, 100, 5000)
	g.askNoMore()
	fd, err := g.r.openNode(fileNode, 0)
	if err == unix.EPERM {
		t.Skip("for root only: ", err)
	} else if err != nil {
		t.Fatal(err)
	}
	unix.Close(fd)
	var opened sync.WaitGroup
	for range 500 { // so many at once that every thread does it, the main one too
		opened.Add(1)
		go func() {
			defer opened.Done()
			if fd, err := g.r.openNode(fileNode, 0); err != nil {
				t.Error(err)
			} else {
				unix.Close(fd)
			}
		}()
	}
	opened.Wait()
	threads, _ := filepath.Glob("/proc/self/task/*/cwd")
	for _, dir := range threads {
		var own, st unix.Stat_t
		unix.Stat(".", &own)
		switch err := unix.Stat(dir, &st); {
		case err == unix.ENOENT || err == unix.ESRCH || err == unix.EACCES: // it has ended
		case err != nil || st.Dev != own.Dev:
			t.Fatalf("%s is on device %x, the process on %x, %v: the mount cannot go", dir, st.Dev, own.Dev, err)
		}
	}
	if fd, err := g.r.openNode(fileNode, 1); err != unix.ESTALE {
		t.Errorf("a file that had the node before: %d, %v", fd, err)
	}
	if n := g.end(); n != 5100 || g.r.sizes.anew.Load() != 1 {
		t.Errorf("the end is at %d, asked anew %d times", n, g.r.sizes.anew.Load())
	}
	unix.Close(g.reader)
	unix.Close(g.writer)
	g.reader, g.writer = -1, -1
	if err := unix.Unmount(g.mnt, 0); err != nil {
		t.Errorf("the mount is not free: %v", err)
	}
	select {
	case <-g.r.Done():
	case <-time.After(5 * time.Second):
		t.Error("the relay does not hear that the mount is gone")
	}
}

// Who has a file alone waits for nothing.
func TestTheOwnFileGrowsAsBefore(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	g := newOwnWriteGuest(t, 100)
	g.openAs(func() (int, error) { t.Error("the relay looks at the file"); return -1, unix.EPERM })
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
	if n := g.r.sizes.anew.Load(); n != 0 {
		t.Errorf("asked anew %d times", n)
	}
}

func TestSizesAreKeptForSoManyFiles(t *testing.T) {
	var z sizes
	z.init()
	mode := uint32(syscall.S_IFDIR | 0o755)
	name := func(node, gen, size uint64) {
		b := make([]byte, entryOut)
		binary.LittleEndian.PutUint64(b, node)
		binary.LittleEndian.PutUint64(b[8:], gen)
		binary.LittleEndian.PutUint64(b[entryOut-nodefswire.AttrLen+8:], size)
		binary.LittleEndian.PutUint32(b[entryOut-nodefswire.AttrLen+60:], mode)
		z.named(b)
	}
	name(3, 1, 4096)
	if len(z.files) != 0 {
		t.Error("a directory is kept")
	}
	mode = syscall.S_IFREG | 0o644
	name(5, 0, 3) // the node was another file's
	for n := range uint64(sizeFiles) {
		name(n, 1, 7)
	}
	if f := z.files[5]; len(z.files) != sizeFiles || f != (kernelFile{1, 7}) {
		t.Errorf("%d kept, %+v", len(z.files), f)
	}
	name(5, 1, 8) // the kernel need not take this one
	if f := z.files[5]; f != (kernelFile{1, 7}) {
		t.Errorf("named again: %+v", f)
	}
	name(sizeFiles, 1, 7) // the kernel may know it, with another size
	if f := z.files[sizeFiles]; len(z.files) != sizeFiles || f != (kernelFile{1, noSize}) {
		t.Errorf("%d kept, %+v", len(z.files), f)
	}
}
