package nodefsrelay

import (
	"encoding/binary"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/invm-agent/internal/nodefswire"
	"golang.org/x/sys/unix"
)

// wbRelay is a relay with no server and no mount: its kernel end is a pipe
// the test reads the answers from, and what it sends is only retained.
type wbRelay struct {
	*Relay
	rd int
	t  *testing.T
}

func newWBRelay(t *testing.T) *wbRelay {
	t.Helper()
	var p [2]int
	if err := unix.Pipe2(p[:], unix.O_CLOEXEC|unix.O_NONBLOCK); err != nil {
		t.Fatal(err)
	}
	r := &Relay{done: make(chan struct{}), notes: make(chan []byte, 1024)}
	r.wb.init()
	if err := r.own.init(); err != nil {
		t.Fatal(err)
	}
	r.wb.on.Store(true)
	r.dev = p[1]
	r.wg.Add(2)
	go r.writeSender()
	go r.invalidator()
	t.Cleanup(func() {
		close(r.done)
		r.wb.wake()
		r.wg.Wait()
		unix.Close(p[0])
		unix.Close(p[1])
	})
	return &wbRelay{Relay: r, rd: p[0], t: t}
}

const wbNode, wbFh = 7, 1

func wbWrite(unique, off uint64, size int) []byte {
	m := make([]byte, writeHdr+size)
	binary.LittleEndian.PutUint32(m, uint32(len(m)))
	binary.LittleEndian.PutUint32(m[4:], opWrite)
	binary.LittleEndian.PutUint64(m[8:], unique)
	binary.LittleEndian.PutUint64(m[16:], wbNode)
	in := m[nodefswire.FuseInHeaderLen:]
	binary.LittleEndian.PutUint64(in, wbFh)
	binary.LittleEndian.PutUint64(in[8:], off)
	binary.LittleEndian.PutUint32(in[16:], uint32(size))
	return m
}

// out is what the relay wrote to the kernel: answers and notifications.
type out struct {
	unique uint64
	errno  int32 // a notification's code for one with unique 0
	node   uint64
}

func (w *wbRelay) drain() []out {
	var got []out
	buf := make([]byte, 1<<16)
	for {
		n, err := unix.Read(w.rd, buf)
		if n <= 0 || err != nil {
			return got
		}
		for b := buf[:n]; len(b) >= nodefswire.FuseOutHeaderLen; {
			l := binary.LittleEndian.Uint32(b)
			o := out{unique: binary.LittleEndian.Uint64(b[8:]), errno: int32(binary.LittleEndian.Uint32(b[4:]))}
			if o.unique == 0 && len(b) >= nodefswire.FuseOutHeaderLen+8 {
				o.node = binary.LittleEndian.Uint64(b[nodefswire.FuseOutHeaderLen:])
			}
			got = append(got, o)
			b = b[l:]
		}
	}
}

func (w *wbRelay) answered(unique uint64) (int32, bool) {
	for _, o := range w.drain() {
		if o.unique == unique {
			return o.errno, true
		}
	}
	return 0, false
}

// out is the unique of the WRITE at the server now.
func (w *wbRelay) out() uint64 {
	w.wb.mu.Lock()
	defer w.wb.mu.Unlock()
	if run := w.wb.runs[wbFh]; run != nil && run.out != ^uint64(0) {
		return run.out
	}
	return 0
}

// reply answers WRITE unique as the server: errno, or all its bytes.
func (w *wbRelay) reply(unique uint64, errno syscall.Errno) {
	w.t.Helper()
	w.wb.mu.Lock()
	var size int
	for _, x := range w.wb.runs {
		if x.out == unique {
			size = len(x.cur) - writeHdr
		}
	}
	w.wb.mu.Unlock()
	p := make([]byte, nodefswire.FuseOutHeaderLen+8)
	binary.LittleEndian.PutUint32(p, uint32(len(p)))
	e := -int32(errno)
	binary.LittleEndian.PutUint32(p[4:], uint32(e))
	binary.LittleEndian.PutUint64(p[8:], unique)
	binary.LittleEndian.PutUint32(p[nodefswire.FuseOutHeaderLen:], uint32(size))
	if !w.writeReply(p) {
		w.t.Fatalf("reply to %#x not taken", unique)
	}
}

// waitOut waits for a WRITE to be at the server.
func (w *wbRelay) waitOut() uint64 {
	w.t.Helper()
	for t := time.Now().Add(2 * time.Second); time.Now().Before(t); time.Sleep(time.Millisecond) {
		if u := w.out(); u != 0 {
			return u
		}
	}
	w.t.Fatal("no WRITE at the server")
	return 0
}

// start makes a handle with one write at the server: the first write of
// the handle (to the server), then one after it (answered here).
func (w *wbRelay) start() uint64 {
	w.t.Helper()
	if w.writeLocally(wbWrite(2, 0, 4096)) {
		w.t.Fatal("the first write of a handle was answered here")
	}
	if !w.writeLocally(wbWrite(4, 4096, 4096)) {
		w.t.Fatal("the write after it was not answered here")
	}
	w.drain()
	return w.waitOut()
}

// Async runs writeLocally and reports what it returned once it does.
func (w *wbRelay) async(msg []byte) chan bool {
	done := make(chan bool, 1)
	go func() { done <- w.writeLocally(msg) }()
	return done
}

func notYet(t *testing.T, done chan bool, what string) {
	t.Helper()
	select {
	case v := <-done:
		t.Fatalf("%s returned %v while the write before it was out", what, v)
	case <-time.After(50 * time.Millisecond):
	}
}

// A write elsewhere in the file while the handle's writes are out is never
// answered here: it waits for them and then for the server, and a failure
// of theirs is its answer.
func TestWriteBehindElsewhereWaitsForTheServer(t *testing.T) {
	for _, c := range []struct {
		name string
		off  uint64
		next bool // a write joined to the next WRITE first
	}{
		{"forward", 1 << 20, false},
		{"back", 0, false},
		{"overlap", 6000, false},
		{"after a growing next", 1 << 20, true},
	} {
		for _, fail := range []bool{false, true} {
			name := c.name
			if fail {
				name += "/the one out fails"
			}
			t.Run(name, func(t *testing.T) {
				w := newWBRelay(t)
				u := w.start()
				if c.next && !w.writeLocally(wbWrite(6, 8192, 4096)) {
					t.Fatal("the next write in the file was not answered here")
				}
				done := w.async(wbWrite(8, c.off, 4096))
				notYet(t, done, "a write elsewhere")
				if _, ok := w.answered(8); ok {
					t.Fatal("a write elsewhere was answered here before the one out")
				}
				if fail {
					w.reply(u, unix.ENOSPC)
					if !<-done {
						t.Fatal("not answered with the failure")
					}
					if e, ok := w.answered(8); !ok || e != -int32(unix.ENOSPC) {
						t.Fatalf("answer %v %v, want ENOSPC", e, ok)
					}
					return
				}
				w.reply(u, 0)
				if c.next {
					notYet(t, done, "a write elsewhere")
					w.reply(w.waitOut(), 0)
				}
				if <-done {
					t.Fatal("a write elsewhere was answered here")
				}
				if _, ok := w.answered(8); ok {
					t.Fatal("a write elsewhere was answered here")
				}
			})
		}
	}
}

// The next write in the file is taken while one is out: the grouping
// still works.
func TestWriteBehindTakesTheNextWrite(t *testing.T) {
	w := newWBRelay(t)
	w.start()
	if !w.writeLocally(wbWrite(6, 8192, 4096)) {
		t.Fatal("the next write was not answered here")
	}
	if e, ok := w.answered(6); !ok || e != 0 {
		t.Fatalf("answer %v %v", e, ok)
	}
}

// A first write the server fails or cuts short leaves no end behind: the
// write after it waits for the server too.
func TestWriteBehindForgetsAFailedFirstWrite(t *testing.T) {
	for _, short := range []bool{false, true} {
		w := newWBRelay(t)
		if w.writeLocally(wbWrite(2, 0, 4096)) {
			t.Fatal("first write answered here")
		}
		p := make([]byte, nodefswire.FuseOutHeaderLen+8)
		binary.LittleEndian.PutUint32(p, uint32(len(p)))
		binary.LittleEndian.PutUint64(p[8:], 2)
		if short {
			binary.LittleEndian.PutUint32(p[nodefswire.FuseOutHeaderLen:], 100)
		} else {
			e := -int32(unix.ENOSPC)
			binary.LittleEndian.PutUint32(p[4:], uint32(e))
		}
		w.writeReply(p)
		if w.writeLocally(wbWrite(4, 4096, 4096)) {
			t.Fatalf("short=%v: the write after a failed first one was answered here", short)
		}
	}
}

// A failed write's pages are dropped even when the notification queue is
// full: they hold bytes the file does not have.
func TestWriteBehindDropsAFailedWritesPagesWithAFullQueue(t *testing.T) {
	w := newWBRelay(t)
	for len(w.notes) < cap(w.notes) {
		w.notify(invalInode(99))
	}
	u := w.start()
	w.reply(u, unix.ENOSPC)
	for t0 := time.Now(); ; time.Sleep(time.Millisecond) {
		for _, o := range w.drain() {
			if o.unique == 0 && o.errno == 2 && o.node == wbNode {
				if s := w.Writes(); s.Dropped != 1 || s.Pending != 0 {
					t.Fatalf("stats %+v", s)
				}
				return
			}
		}
		if time.Since(t0) > 2*time.Second {
			t.Fatalf("no invalidation of node %d with a full queue (%+v)", wbNode, w.Writes())
		}
	}
}

func wbReq(op uint32, unique, node uint64) []byte {
	m := make([]byte, nodefswire.FuseInHeaderLen+16)
	binary.LittleEndian.PutUint32(m, uint32(len(m)))
	binary.LittleEndian.PutUint32(m[4:], op)
	binary.LittleEndian.PutUint64(m[8:], unique)
	binary.LittleEndian.PutUint64(m[16:], node)
	return m
}

// A request about another file goes on while a file's write is out; one
// about that file, or about a directory, waits for it.
func TestWriteBehindHoldsUpOnlyItsOwnFile(t *testing.T) {
	w := newWBRelay(t)
	u := w.start()
	for _, op := range []uint32{opRead, opWrite, opFlush, opFsync, opGetattr, opSetattr, opOpen} {
		done := make(chan struct{})
		go func() { w.writeBarrier(wbReq(op, 100, wbNode+1)); close(done) }()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatalf("op %d on another file waited for this file's write", op)
		}
	}
	var held []chan struct{}
	for _, c := range []struct {
		op   uint32
		node uint64
	}{{opFsync, wbNode}, {opGetattr, wbNode}, {opOpen, wbNode}, {opLookup, wbNode + 1}, {opRename, wbNode + 1}, {opGetlk, wbNode + 1}} {
		done := make(chan struct{})
		go func() { w.writeBarrier(wbReq(c.op, 102, c.node)); close(done) }()
		select {
		case <-done:
			t.Fatalf("op %d on node %d went before the write it must follow", c.op, c.node)
		case <-time.After(30 * time.Millisecond):
		}
		held = append(held, done)
	}
	w.reply(u, 0)
	for i, done := range held {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatalf("request %d still held once the write was answered", i)
		}
	}
}

// A READ asked for before a write may bring bytes from before it into its page,
// so the write is not answered here. One asked for after it waits for it.
func TestWriteBehindLeavesAWriteWithAReadOutToTheServer(t *testing.T) {
	w := newWBRelay(t)
	open := make([]byte, nodefswire.FuseInHeaderLen+8)
	binary.LittleEndian.PutUint32(open[4:], opOpen)
	binary.LittleEndian.PutUint64(open[8:], 100)
	binary.LittleEndian.PutUint64(open[16:], wbNode)
	binary.LittleEndian.PutUint32(open[nodefswire.FuseInHeaderLen:], unix.O_RDWR)
	w.own.request(open)
	opened := make([]byte, nodefswire.FuseOutHeaderLen+16)
	binary.LittleEndian.PutUint64(opened[8:], 100)
	binary.LittleEndian.PutUint64(opened[nodefswire.FuseOutHeaderLen:], wbFh)
	w.own.opened(opened)
	read := func(unique, off uint64) []byte {
		m := make([]byte, nodefswire.FuseInHeaderLen+40)
		binary.LittleEndian.PutUint32(m[4:], opRead)
		binary.LittleEndian.PutUint64(m[8:], unique)
		binary.LittleEndian.PutUint64(m[16:], wbNode)
		binary.LittleEndian.PutUint64(m[nodefswire.FuseInHeaderLen+8:], off)
		binary.LittleEndian.PutUint32(m[nodefswire.FuseInHeaderLen+16:], 4096)
		return m
	}

	out := w.start()
	w.own.request(read(102, 1<<20)) // elsewhere in the file
	if !w.writeLocally(wbWrite(6, 8192, 4096)) {
		t.Fatal("a READ elsewhere in the file kept a write from being answered here")
	}
	w.own.request(read(104, 12288))
	done := w.async(wbWrite(8, 12288, 4096))
	notYet(t, done, "a write")
	w.reply(out, 0)
	w.reply(w.waitOut(), 0)
	if <-done {
		t.Fatal("answered here, with a READ of its page out")
	}
	w.own.request(wbWrite(8, 12288, 4096)) // the server answers it
	w.own.readDone(104)
	p := make([]byte, nodefswire.FuseOutHeaderLen+8)
	binary.LittleEndian.PutUint64(p[8:], 8)
	binary.LittleEndian.PutUint32(p[4:], ^uint32(uint32(syscall.EIO))+1)
	if w.holdWrite(p) {
		t.Fatal("the answer to a write that failed was held")
	}
	if !w.writeLocally(wbWrite(10, 16384, 4096)) {
		t.Fatal("the write after it was not answered here")
	}
}
