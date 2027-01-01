package nodefsrelay

import (
	"bytes"
	"context"
	"encoding/binary"
	"net"
	"os"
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
		if binary.LittleEndian.Uint32(body)&fattrSize != 0 {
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
			if want := map[bool]uint64{false: 150, true: 100}[fails]; g.least().least != want {
				t.Errorf("the kernel is taken to have %d bytes of the file, want %d", g.least().least, want)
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
