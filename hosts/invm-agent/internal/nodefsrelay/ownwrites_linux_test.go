package nodefsrelay

import (
	"bytes"
	"encoding/binary"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/invm-agent/internal/nodefswire"
	"golang.org/x/sys/unix"
)

// stubFile is a file "f" in the stub's root. The test answers its READs and
// WRITEs one by one once it holds them.
type stubFile struct {
	s    *stub
	mu   sync.Mutex
	data []byte
	held bool
	reqs chan fileReq
	fhs  uint64
}

type fileReq struct {
	op          uint32
	unique, off uint64
	size        uint32
	data        []byte
}

const fileNode = 2

func (f *stubFile) attr() []byte {
	a := make([]byte, nodefswire.AttrLen)
	binary.LittleEndian.PutUint64(a, fileNode)
	binary.LittleEndian.PutUint64(a[8:], uint64(len(f.data)))
	binary.LittleEndian.PutUint32(a[60:], syscall.S_IFREG|0o644)
	binary.LittleEndian.PutUint32(a[64:], 1)
	return a
}

func (f *stubFile) handle(op uint32, unique uint64, p []byte) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	body := p[nodefswire.FuseInHeaderLen:]
	node := binary.LittleEndian.Uint64(p[16:])
	switch {
	case op == opLookup && cstring(body) == "f":
		out := make([]byte, 40)
		binary.LittleEndian.PutUint64(out, fileNode)
		binary.LittleEndian.PutUint64(out[16:], 3600)
		binary.LittleEndian.PutUint64(out[24:], 3600)
		f.s.reply(unique, 0, append(out, f.attr()...))
	case op == opGetattr && node == fileNode:
		out := make([]byte, 16)
		binary.LittleEndian.PutUint64(out, 3600)
		f.s.reply(unique, 0, append(out, f.attr()...))
	case op == opOpen:
		f.fhs++
		out := make([]byte, 16)
		binary.LittleEndian.PutUint64(out, f.fhs)
		binary.LittleEndian.PutUint32(out[8:], 2) // FOPEN_KEEP_CACHE
		f.s.reply(unique, 0, out)
	case op == opRead || op == opWrite:
		q := fileReq{op: op, unique: unique, off: binary.LittleEndian.Uint64(body[8:]), size: binary.LittleEndian.Uint32(body[16:])}
		if op == opWrite {
			q.data = p[writeHdr:]
		}
		if f.held {
			f.reqs <- q
		} else if op == opRead {
			f.answerRead(q, f.at(q))
		} else {
			f.answerWrite(q)
		}
	default:
		return false
	}
	return true
}

func cstring(b []byte) string {
	s, _, _ := cstr(b)
	return s
}

// at is what READ q brings now. mu held.
func (f *stubFile) at(q fileReq) []byte {
	n := uint64(len(f.data))
	return bytes.Clone(f.data[min(q.off, n):min(q.off+uint64(q.size), n)])
}

func (f *stubFile) answerRead(q fileReq, b []byte) { f.s.reply(q.unique, 0, b) }

// answerWrite writes q to the file and answers it. mu held.
func (f *stubFile) answerWrite(q fileReq) {
	if n := int(q.off) + len(q.data); n > len(f.data) {
		f.data = append(f.data, make([]byte, n-len(f.data))...)
	}
	copy(f.data[q.off:], q.data)
	out := make([]byte, 8)
	binary.LittleEndian.PutUint32(out, q.size)
	f.s.reply(q.unique, 0, out)
}

func (f *stubFile) hold(on bool) {
	f.mu.Lock()
	f.held = on
	f.mu.Unlock()
}

func (f *stubFile) next(t *testing.T, op uint32) fileReq {
	t.Helper()
	select {
	case q := <-f.reqs:
		if q.op != op {
			t.Fatalf("request %d, want %d", q.op, op)
		}
		return q
	case <-time.After(5 * time.Second):
		t.Fatalf("no request %d", op)
	}
	return fileReq{}
}

// ownWriteGuest is a mount with one file, two programs that have it open, and
// the file's bytes in the kernel's cache.
type ownWriteGuest struct {
	t      *testing.T
	r      *Relay
	f      *stubFile
	writer int
	reader int
}

func newOwnWriteGuest(t *testing.T, size int) *ownWriteGuest {
	t.Helper()
	needFuse(t)
	mnt := t.TempDir()
	s := newStub()
	s.file = &stubFile{s: s, data: bytes.Repeat([]byte("o"), size), reqs: make(chan fileReq, 16)}
	r, err := Mount(Options{Target: mnt, Attachment: "a", Dial: s.dial})
	if err != nil {
		t.Fatal(err)
	}
	g := &ownWriteGuest{t: t, r: r, f: s.file}
	for _, fd := range []*int{&g.writer, &g.reader} {
		if *fd, err = unix.Open(filepath.Join(mnt, "f"), unix.O_RDWR, 0); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		r.Close()
		unix.Close(g.writer)
		unix.Close(g.reader)
	})
	g.read(g.writer, 0, size)
	return g
}

func (g *ownWriteGuest) read(fd int, off int64, size int) []byte {
	b := make([]byte, size)
	n, err := unix.Pread(fd, b, off)
	if err != nil {
		g.t.Error(err)
	}
	return b[:max(n, 0)]
}

// drop has the server drop pages of the file, as for a change by another client.
func (g *ownWriteGuest) drop(off, size int) {
	g.t.Helper()
	was := g.r.notesW.Load()
	g.f.s.mu.Lock()
	g.f.s.conn.Write(nodefswire.AppendFrame(nil, nodefswire.Reply, 0, g.f.s.recvSeq, invalPages(fileNode, uint64(off), uint64(size))))
	g.f.s.mu.Unlock()
	for t := time.Now().Add(5 * time.Second); g.r.notesW.Load() == was; time.Sleep(time.Millisecond) {
		if time.Now().After(t) {
			g.t.Fatal("the pages are not dropped")
		}
	}
}

func (g *ownWriteGuest) await(done chan struct{}, what string) {
	g.t.Helper()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		g.t.Fatal(what, "does not end")
	}
}

func background(f func()) chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		f()
	}()
	return done
}

// A program writes, and reads back what it wrote, while the page is dropped and
// another program reads it: that READ is answered with the bytes from before.
func TestAProgramReadsWhatItWrote(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, c := range []struct {
		name              string
		file, off, size   int
		readOff, readSize int
		with              string
	}{
		{"a page", 4096, 0, 4096, 0, 4096, "n"},
		{"a page of zeros", 4096, 0, 4096, 0, 4096, "\x00"}, // as one the kernel has not filled yet
		{"part of a page", 4096, 100, 8, 0, 4096, "n"},
		{"one page of many", 64 << 10, 0, 64 << 10, 20 << 10, 4096, "n"},
		{"unaligned", 64 << 10, 5000, 30000, 0, 64 << 10, "n"},
		{"past the end", 100, 100, 50, 0, 100, "n"},
		{"across the end", 5000, 4990, 9000, 4096, 904, "n"},
	} {
		for _, order := range []string{"the read is answered first", "the write is answered first"} {
			t.Run(c.name+"/"+order, func(t *testing.T) {
				g := newOwnWriteGuest(t, c.file)
				g.f.hold(true)
				mine := bytes.Repeat([]byte(c.with), c.size)
				wrote := background(func() {
					if n, err := unix.Pwrite(g.writer, mine, int64(c.off)); n != c.size || err != nil {
						t.Errorf("write: %d, %v", n, err)
					}
				})
				w := g.f.next(t, opWrite)
				g.drop(c.readOff, c.readSize)
				read := background(func() { g.read(g.reader, int64(c.readOff), c.readSize) })
				rd := g.f.next(t, opRead)
				g.f.mu.Lock()
				old := g.f.at(rd)
				g.f.held = false
				if order == "the read is answered first" {
					g.f.answerRead(rd, old)
					g.f.mu.Unlock()
					g.await(read, "the read")
					g.f.mu.Lock()
					g.f.answerWrite(w)
				} else {
					g.f.answerWrite(w)
					time.Sleep(20 * time.Millisecond)
					g.f.answerRead(rd, old)
				}
				g.f.mu.Unlock()
				g.await(wrote, "the write")
				if got := g.read(g.writer, int64(c.off), c.size); !bytes.Equal(got, mine) {
					t.Errorf("the program reads %d of its %d bytes as it wrote them", bytes.Count(got, []byte(c.with)), c.size)
				}
				g.await(read, "the read")
				if st := g.r.Writes(); st.Checked != 1 || st.Older == 0 {
					t.Errorf("%d writes looked at, %d pages with older bytes", st.Checked, st.Older)
				}
			})
		}
	}
}

// The kernel keeps the page of a write locked until its answer if it had only
// part of it. The answer must not wait for that page.
func TestAWriteThatHoldsItsPageIsAnswered(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, c := range []struct {
		name            string
		file, off, size int
	}{
		{"in the middle", 4096, 100, 8},
		{"past the end", 100, 100, 50},
		{"across the end", 100, 90, 50},
		{"the last of many", 64 << 10, 0, 60<<10 + 5},
		{"the last of many, past the end", 50 << 10, 0, 60<<10 + 5},
	} {
		t.Run(c.name, func(t *testing.T) {
			g := newOwnWriteGuest(t, c.file)
			g.drop(0, 1<<20)
			for _, b := range []string{"m", "n"} {
				mine := bytes.Repeat([]byte(b), c.size)
				g.await(background(func() {
					if n, err := unix.Pwrite(g.writer, mine, int64(c.off)); n != c.size || err != nil {
						t.Errorf("write: %d, %v", n, err)
					}
				}), "the write")
				if got := g.read(g.writer, int64(c.off), c.size); !bytes.Equal(got, mine) {
					t.Errorf("the program reads %q and not the %d bytes it wrote", got[:min(len(got), 60)], c.size)
				}
			}
			if st := g.r.Writes(); st.Checked == 0 || st.Older != 0 {
				t.Errorf("%d writes looked at, %d pages with older bytes", st.Checked, st.Older)
			}
		})
	}
}

// A file that is only written, or read somewhere else, costs nothing more.
func TestWritesWithoutAReadAreNotLookedAt(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	g := newOwnWriteGuest(t, 64<<10)
	b := bytes.Repeat([]byte("n"), 4096)
	for i := range 16 {
		if i == 1 {
			g.drop(0, 1<<20)
		}
		if i > 0 {
			g.read(g.reader, int64(64<<10-4096), 4096)
		}
		if _, err := unix.Pwrite(g.writer, b, int64(i%8*4096)); err != nil {
			t.Fatal(err)
		}
	}
	if st := g.r.Writes(); st.Checked > 1 { // the first: the file was read before
		t.Errorf("%d writes looked at", st.Checked)
	}
}
