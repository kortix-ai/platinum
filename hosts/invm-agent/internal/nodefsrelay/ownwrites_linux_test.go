package nodefsrelay

import (
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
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
	how  uint32 // the flags OPENs are answered with
	reqs chan fileReq
	asks chan uint64 // GETATTRs and SETATTRs go here, if there is one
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
	case op == opGetattr && node == fileNode && f.asks != nil:
		f.asks <- unique
	case op == opGetattr && node == fileNode:
		f.answerSize(unique, len(f.data))
	case op == opSetattr && node == fileNode:
		if binary.LittleEndian.Uint32(body)&(1<<3) != 0 /* FATTR_SIZE */ {
			n := int(binary.LittleEndian.Uint64(body[16:]))
			f.data = append(f.data, make([]byte, max(n-len(f.data), 0))...)[:n]
		} else if f.asks != nil {
			f.asks <- unique
			break
		}
		f.answerSize(unique, len(f.data))
	case op == opOpen:
		f.fhs++
		out := make([]byte, 16)
		binary.LittleEndian.PutUint64(out, f.fhs)
		binary.LittleEndian.PutUint32(out[8:], f.how)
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

// answerSize answers a GETATTR or SETATTR with size.
func (f *stubFile) answerSize(unique uint64, size int) {
	out := make([]byte, 16)
	binary.LittleEndian.PutUint64(out, 3600)
	a := f.attr()
	binary.LittleEndian.PutUint64(a[8:], uint64(size))
	f.s.reply(unique, 0, append(out, a...))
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
	mnt    string
	writer int
	reader int
}

func newOwnWriteGuest(t *testing.T, size int) *ownWriteGuest {
	t.Helper()
	needFuse(t)
	mnt := t.TempDir()
	s := newStub()
	f := &stubFile{s: s, data: bytes.Repeat([]byte("o"), size), how: 2 /* FOPEN_KEEP_CACHE */, reqs: make(chan fileReq, 16)}
	s.file = f.handle
	r, err := Mount(Options{Target: mnt, Attachment: "a", Dial: s.dial})
	if err != nil {
		t.Fatal(err)
	}
	g := &ownWriteGuest{t: t, r: r, f: f, mnt: mnt}
	if os.Getenv("NODEFSRELAY_OWN_NS") != "" { // a handle is for root only
		g.openAs(func() (int, error) { return unix.Open(filepath.Join(mnt, "f"), unix.O_PATH, 0) })
	}
	for _, fd := range []*int{&g.writer, &g.reader} {
		if *fd, err = unix.Open(filepath.Join(mnt, "f"), unix.O_RDWR, 0); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		// The programs first: where fusectl is not mounted, a connection ends
		// with its last user only.
		unix.Close(g.writer)
		unix.Close(g.reader)
		r.Close()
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
	g.notify(invalPages(fileNode, uint64(off), uint64(size)))
}

// notify sends the kernel a notification, and returns when it has it.
func (g *ownWriteGuest) notify(msg []byte) {
	g.t.Helper()
	was := g.r.notesW.Load()
	g.f.s.mu.Lock()
	g.f.s.conn.Write(nodefswire.AppendFrame(nil, nodefswire.Reply, 0, g.f.s.recvSeq, msg))
	g.f.s.mu.Unlock()
	for t := time.Now().Add(5 * time.Second); g.r.notesW.Load() == was; time.Sleep(time.Millisecond) {
		if time.Now().After(t) {
			g.t.Fatal("the kernel does not get a notification")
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

// writeBesideARead has a program write mine at off while another one reads from
// before it: the page is dropped once the write is in it. It returns when the
// write is done, and the read may not be.
func (g *ownWriteGuest) writeBesideARead(mine []byte, off, readOff, readSize int, readFirst bool) (read chan struct{}) {
	g.t.Helper()
	g.f.hold(true)
	wrote := background(func() {
		if n, err := unix.Pwrite(g.writer, mine, int64(off)); n != len(mine) || err != nil {
			g.t.Errorf("write: %d, %v", n, err)
		}
	})
	w := g.f.next(g.t, opWrite)
	g.drop(readOff, readSize)
	read = background(func() { g.read(g.reader, int64(readOff), readSize) })
	rd := g.f.next(g.t, opRead)
	g.f.mu.Lock()
	old := g.f.at(rd)
	g.f.held = false
	if readFirst {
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
	return read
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
				mine := bytes.Repeat([]byte(c.with), c.size)
				read := g.writeBesideARead(mine, c.off, c.readOff, c.readSize, order == "the read is answered first")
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

// What a program makes of the bytes it reads goes back to the file. If they are
// from before its last write, that write is lost there too.
func TestOldBytesAreNotSavedBack(t *testing.T) {
	if os.Getenv("NODEFSRELAY_MAPPING") != "" { // the process below
		m, err := unix.Mmap(3, 0, 4096, unix.PROT_READ|unix.PROT_WRITE, unix.MAP_SHARED)
		if err != nil {
			t.Fatal(err)
		}
		m[3000] = '+'
		if err := unix.Msync(m, unix.MS_SYNC); err != nil {
			t.Fatal(err)
		}
		return
	}
	if ownNamespace(t) {
		return
	}
	for _, c := range []struct {
		name string
		then func(g *ownWriteGuest) error
		want string // the file's first bytes, after "b" was written over "o"
	}{
		{"it adds to what it reads", func(g *ownWriteGuest) error {
			b := g.read(g.writer, 0, 1)
			_, err := unix.Pwrite(g.writer, append(b, '+'), 0)
			return err
		}, "b+"},
		{"it changes the page elsewhere, through a mapping", func(g *ownWriteGuest) error {
			// In a process of its own: a thread that waits for its page in a
			// fault keeps others of its process from serving that page.
			fd, err := unix.Dup(g.writer)
			if err != nil {
				return err
			}
			f := os.NewFile(uintptr(fd), "f")
			defer f.Close()
			cmd := exec.Command(os.Args[0], "-test.run=^TestOldBytesAreNotSavedBack$")
			cmd.Env = append(os.Environ(), "NODEFSRELAY_MAPPING=1")
			cmd.ExtraFiles = []*os.File{f}
			if out, err := cmd.CombinedOutput(); err != nil {
				return fmt.Errorf("%v\n%s", err, out)
			}
			return nil
		}, "bo"},
	} {
		for _, order := range []string{"the read is answered first", "the write is answered first"} {
			t.Run(c.name+"/"+order, func(t *testing.T) {
				g := newOwnWriteGuest(t, 4096)
				read := g.writeBesideARead([]byte("b"), 0, 0, 4096, order == "the read is answered first")
				if err := c.then(g); err != nil {
					t.Error(err)
				}
				g.await(read, "the read")
				g.f.mu.Lock()
				defer g.f.mu.Unlock()
				if got := string(g.f.data[:2]); got != c.want {
					t.Errorf("the file has %q, want %q", got, c.want)
				}
			})
		}
	}
}

// A READ that is out keeps its pages locked in the kernel. So a write to one of
// them is not even sent before the READ is answered, whatever was written elsewhere
// in the file meanwhile, and its bytes go over the READ's. forget relies on it.
func TestAReadKeepsItsPageFromLaterWrites(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	const size = 64 << 10
	g := newOwnWriteGuest(t, size)
	if err := unix.Fadvise(g.reader, 0, 0, unix.FADV_RANDOM); err != nil { // no read-ahead
		t.Fatal(err)
	}
	for _, c := range []struct {
		name  string
		first int // where the program writes first
		n     int
	}{{"the next page", 4096, 100}, {"a page further on, whole", 32 << 10, 4096}, {"twice, small", 8192, 4096}} {
		t.Run(c.name, func(t *testing.T) {
			g.f.hold(false)
			g.drop(0, size)
			g.f.hold(true)
			write := func(b string, off, n int) chan struct{} {
				return background(func() {
					if k, err := unix.Pwrite(g.writer, bytes.Repeat([]byte(b), n), int64(off)); k != n || err != nil {
						t.Errorf("write: %d, %v", k, err)
					}
				})
			}
			read := background(func() { g.read(g.reader, 0, 4096) })
			rd := g.f.next(t, opRead)
			if rd.off != 0 || rd.size != 4096 {
				t.Fatalf("the read is of %d at %d", rd.size, rd.off)
			}
			old := make([]byte, 4096)
			copy(old, g.f.data)
			for i := range 2 { // the second may be answered by the relay
				done := write("x", c.first+i*c.n, c.n)
				w := g.f.next(t, opWrite)
				g.f.mu.Lock()
				g.f.answerWrite(w)
				g.f.mu.Unlock()
				g.await(done, "the write elsewhere")
			}
			mine := write(c.name[:1], 0, 100)
			select {
			case q := <-g.f.reqs:
				t.Errorf("request %d at %d is sent while the read of the page is out", q.op, q.off)
				g.f.mu.Lock()
				g.f.answerWrite(q)
				g.f.mu.Unlock()
				g.f.answerRead(rd, old)
			case <-mine:
				t.Error("the write is answered while the read of its page is out")
				g.f.answerRead(rd, old)
			case <-time.After(300 * time.Millisecond):
				g.f.answerRead(rd, old)
				w := g.f.next(t, opWrite)
				g.f.mu.Lock()
				g.f.answerWrite(w)
				g.f.mu.Unlock()
			}
			g.await(mine, "the write")
			g.await(read, "the read")
			g.f.hold(false)
			if got := g.read(g.writer, 0, 100); !bytes.Equal(got, bytes.Repeat([]byte(c.name[:1]), 100)) {
				t.Errorf("the program reads %q", got)
			}
		})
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

// A file that is only written, or read somewhere else or past the cache, costs
// nothing more.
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
	g.f.mu.Lock()
	g.f.how = 1 // FOPEN_DIRECT_IO, as for a program that appends
	g.f.mu.Unlock()
	fd, err := unix.Open(filepath.Join(g.mnt, "f"), unix.O_RDONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	before := g.r.Writes().Checked
	for i := range 8 {
		if _, err := unix.Pwrite(g.writer, b, int64(i*4096)); err != nil {
			t.Fatal(err)
		}
		if got := g.read(fd, int64(i*4096), 4096); !bytes.Equal(got, b) {
			t.Errorf("read %q", got[:8])
		}
	}
	if n := g.r.Writes().Checked - before; n > 0 {
		t.Errorf("%d writes looked at beside reads past the cache", n)
	}
}

// overtaken has the first page of the file written while another program reads
// it from before the write, and returns how the write ended.
func (g *ownWriteGuest) overtaken(answered bool) (wrote chan struct{}, err *error, rd fileReq) {
	g.f.hold(true)
	err = new(error)
	wrote = background(func() { _, *err = unix.Pwrite(g.writer, bytes.Repeat([]byte("n"), 4096), 0) })
	w := g.f.next(g.t, opWrite)
	g.drop(0, 4096)
	read := background(func() { unix.Pread(g.reader, make([]byte, 4096), 0) })
	rd = g.f.next(g.t, opRead)
	g.f.mu.Lock()
	old := g.f.at(rd)
	g.f.held = false
	if answered {
		g.f.answerRead(rd, old)
	}
	g.f.answerWrite(w)
	g.f.mu.Unlock()
	if answered {
		g.await(read, "the read")
	}
	return wrote, err, rd
}

func isNotify(code uint32) func([]byte) bool {
	return func(m []byte) bool { return binary.LittleEndian.Uint32(m[4:]) == code }
}

// A read past the cache brings no page: it does not show that the kernel has let
// go of the old one.
func TestADirectReadIsNoProof(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, c := range []struct {
		name  string
		flags int
		how   uint32
	}{
		{"asked for by the program", unix.O_DIRECT, 2},
		{"asked for by the server", 0, 1}, // FOPEN_DIRECT_IO
	} {
		t.Run(c.name, func(t *testing.T) {
			g := newOwnWriteGuest(t, 4096)
			g.f.mu.Lock()
			g.f.how = c.how
			g.f.mu.Unlock()
			fd, err := unix.Open(filepath.Join(g.mnt, "f"), unix.O_RDONLY|c.flags, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer unix.Close(fd)
			drop, n := isNotify(notifyInvalInode), 0
			g.r.own.testNotify = func(m []byte) (error, bool) {
				if !drop(m) {
					return nil, false
				}
				n++
				g.read(fd, 0, 4096)
				return nil, true // the kernel keeps the page
			}
			wrote, werr, _ := g.overtaken(true)
			g.await(wrote, "the write")
			if got := g.read(g.writer, 0, 1); *werr != unix.EIO {
				t.Errorf("the write ends with %v, and the program reads %q", *werr, got)
			}
			if n != askTries {
				t.Errorf("tried %d times", n)
			}
		})
	}
}

// An answer that never comes ends in an error, and holds up no end of the relay.
func TestACheckEndsInTime(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	question, drop := isNotify(notifyRetrieve), isNotify(notifyInvalInode)
	for _, c := range []struct {
		name string
		stop func(r *Relay, m []byte) (error, bool)
	}{
		{"the read before it is not answered", nil},
		{"the kernel does not answer", func(_ *Relay, m []byte) (error, bool) { return nil, question(m) }},
		{"the kernel waits for a page", func(r *Relay, m []byte) (error, bool) {
			if drop(m) {
				<-r.done // as in the kernel, whose wait ends with the connection
			}
			return nil, false
		}},
		{"the size does not get through", func(_ *Relay, m []byte) (error, bool) {
			return unix.ENOMEM, question(m) && binary.LittleEndian.Uint32(m[40:]) == 1
		}},
	} {
		for _, closed := range []bool{false, true} {
			t.Run(c.name+map[bool]string{true: ", and the relay ends"}[closed], func(t *testing.T) {
				if closed {
					needAbort(t)
				}
				var g *ownWriteGuest
				var wrote chan struct{}
				var err *error
				stop := func(m []byte) (error, bool) { return c.stop(g.r, m) }
				step := map[bool]time.Duration{false: 5 * time.Millisecond}[closed]
				if c.name == "the size does not get through" {
					// The write holds its page, which the kernel had not.
					g = newOwnWriteGuest(t, 100)
					g.r.own.testNotify, g.r.own.testStep = stop, step
					g.drop(0, 4096)
					err = new(error)
					wrote = background(func() { _, *err = unix.Pwrite(g.writer, bytes.Repeat([]byte("n"), 50), 100) })
				} else {
					g = newOwnWriteGuest(t, 4096)
					g.r.own.testStep = step
					if c.stop != nil {
						g.r.own.testNotify = stop
					}
					var rd fileReq
					wrote, err, rd = g.overtaken(c.stop != nil)
					if c.stop == nil && !closed {
						defer func() { g.f.answerRead(rd, nil) }()
					}
				}
				if closed {
					time.Sleep(20 * time.Millisecond)
					g.await(background(func() { g.r.Close() }), "the relay")
				}
				g.await(wrote, "the write")
				if *err == nil || !closed && *err != unix.EIO {
					t.Errorf("the write ends with %v", *err)
				}
			})
		}
	}
}

// The kernel does not take a drop. What the server asks it next is not answered
// on the same connection: the server would take that for the end of the pages.
func TestADropTheKernelDidNotTake(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, fails := range []error{nil, unix.ENOENT, unix.ENOMEM} {
		t.Run(errName(fails), func(t *testing.T) {
			g := newOwnWriteGuest(t, 4096)
			drop := isNotify(notifyInvalInode)
			g.r.own.testNote = func(m []byte) error {
				if drop(m) {
					return fails
				}
				return nil
			}
			ask := make([]byte, nodefswire.FuseOutHeaderLen+32)
			binary.LittleEndian.PutUint32(ask, uint32(len(ask)))
			binary.LittleEndian.PutUint32(ask[4:], notifyRetrieve)
			binary.LittleEndian.PutUint64(ask[16:], 1) // the server's first question
			binary.LittleEndian.PutUint64(ask[24:], 1) // about the root
			s := g.f.s
			s.mu.Lock()
			for _, m := range [][]byte{invalPages(fileNode, 0, 4096), ask} {
				s.conn.Write(nodefswire.AppendFrame(nil, nodefswire.Reply, 0, s.recvSeq, m))
			}
			s.mu.Unlock()
			for from := time.Now(); fails == unix.ENOMEM && len(s.answers) == 0 && time.Since(from) < 5*time.Second; time.Sleep(time.Millisecond) {
				s.mu.Lock()
				again := s.conns > 1
				if again { // the question may be lost with the connection: a server sends it again
					s.conn.Write(nodefswire.AppendFrame(nil, nodefswire.Reply, 0, s.recvSeq, ask))
				}
				s.mu.Unlock()
				if again {
					break
				}
			}
			select {
			case on := <-s.answers:
				if again := on > 1; again != (fails == unix.ENOMEM) {
					t.Errorf("the drop ended with %v, and the question after it is answered on connection %d", fails, on)
				}
			case <-time.After(10 * time.Second):
				t.Fatal("the question is not answered")
			}
		})
	}
}

func errName(err error) string {
	if err == nil {
		return "taken"
	}
	return err.Error()
}

// The kernel cannot be asked for its page, or keeps it: that is tried again, and
// a program is not told that its write is done while the page from before it can
// be read.
func TestAPageThatIsNotDropped(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	question, drop := isNotify(notifyRetrieve), isNotify(notifyInvalInode)
	for _, c := range []struct {
		name  string
		which func([]byte) bool
		err   error // nil: as if it were done
		times int
		fails bool
	}{
		{"cannot be asked at first", question, unix.ENOMEM, 3, false},
		{"cannot be asked", question, unix.ENOMEM, 1 << 30, true},
		{"cannot be told at first", drop, unix.ENOMEM, 3, false},
		{"keeps the page at first", drop, nil, 3, false},
		{"keeps the page", drop, nil, 1 << 30, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			g := newOwnWriteGuest(t, 4096)
			var n atomic.Int64
			g.r.own.testNotify = func(m []byte) (error, bool) {
				if !c.which(m) || n.Add(1) > int64(c.times) {
					return nil, false
				}
				return c.err, true
			}
			wrote, err, _ := g.overtaken(true)
			g.await(wrote, "the write")
			if want := map[bool]error{true: unix.EIO}[c.fails]; *err != want {
				t.Errorf("the write: %v, want %v", *err, want)
			}
			if got := g.read(g.writer, 0, 4096); *err == nil && bytes.Count(got, []byte("n")) != len(got) {
				t.Errorf("the write is done, and the program reads %q", got[:8])
			}
			if n.Load() < int64(min(c.times, askTries)) {
				t.Errorf("tried %d times", n.Load())
			}
		})
	}
}

// The page is dropped, and another program reads it again: what it shows then
// need not be the write's bytes, for another client writes there too.
func TestAPageThatIsReadAgain(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	g := newOwnWriteGuest(t, 4096)
	question, drop := isNotify(notifyRetrieve), isNotify(notifyInvalInode)
	var drops atomic.Int64
	g.r.own.testNotify = func(m []byte) (error, bool) {
		if drop(m) {
			drops.Add(1)
		} else if question(m) && drops.Load() > 0 {
			g.f.mu.Lock()
			copy(g.f.data, "another client's")
			g.f.mu.Unlock()
			g.read(g.reader, 0, 4096)
		}
		return nil, false
	}
	wrote, err, _ := g.overtaken(true)
	g.await(wrote, "the write")
	if *err != nil || drops.Load() != 1 {
		t.Errorf("the write ends with %v, and the page was dropped %d times", *err, drops.Load())
	}
	if got := g.read(g.writer, 0, 7); string(got) != "another" {
		t.Errorf("the program reads %q", got)
	}
}

// The kernel does not take the size a write makes the file, so it does not say
// what it holds there: the program is not told that its write is done.
func TestASizeTheKernelDoesNotTake(t *testing.T) {
	if ownNamespace(t) {
		return
	}
	for _, fails := range []bool{false, true} {
		t.Run(errName(map[bool]error{true: unix.EINVAL}[fails]), func(t *testing.T) {
			g := newOwnWriteGuest(t, 100)
			store := isNotify(notifyStore)
			g.r.own.testNotify = func(m []byte) (error, bool) { return unix.EINVAL, fails && store(m) }
			g.f.hold(true)
			mine := bytes.Repeat([]byte("n"), 50)
			var err error
			wrote := background(func() { _, err = unix.Pwrite(g.writer, mine, 100) })
			w := g.f.next(t, opWrite)
			g.drop(0, 4096)
			read := background(func() { g.read(g.reader, 0, 100) })
			rd := g.f.next(t, opRead)
			g.f.mu.Lock()
			g.f.held = false
			g.f.answerRead(rd, g.f.at(rd)) // the page has zeros where the write goes
			g.f.answerWrite(w)
			g.f.mu.Unlock()
			g.await(read, "the read")
			g.await(wrote, "the write")
			if want := map[bool]error{true: unix.EIO}[fails]; err != want {
				t.Errorf("the write ends with %v, want %v, and the program reads %q", err, want, g.read(g.writer, 100, 50))
			}
			if want := map[bool]uint64{false: 150, true: 100}[fails]; g.known() != want {
				t.Errorf("the kernel is taken to have %d bytes of the file, want %d", g.known(), want)
			}
		})
	}
}

// Mounts that fail leave no mapping behind.
func TestAFailedMountKeepsNothing(t *testing.T) {
	maps := func() int {
		b, err := os.ReadFile("/proc/self/smaps")
		if err != nil {
			t.Skip(err)
		}
		n := 0
		for _, l := range strings.Split(string(b), "\n") {
			if f := strings.Fields(l); len(f) == 5 && f[1] == "---p" && f[4] == "0" { // anonymous, and not to be read
				lo, hi, _ := strings.Cut(f[0], "-")
				a, _ := strconv.ParseUint(lo, 16, 64)
				z, _ := strconv.ParseUint(hi, 16, 64)
				if z-a < 1<<20 {
					n += int(z-a) / pageSize
				}
			}
		}
		return n
	}
	try := func() {
		if _, err := Mount(Options{Target: t.TempDir(), Dial: func(context.Context) (net.Conn, error) { return nil, unix.ECONNREFUSED }}); err == nil {
			t.Fatal("mounted without a server")
		}
	}
	try()
	was := maps()
	for range 50 {
		try()
	}
	if now := maps(); now >= was+50 {
		t.Errorf("%d pages before 50 mounts that failed, %d after them", was, now)
	}
}
