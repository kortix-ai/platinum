package nodefsrelay

import (
	"bytes"
	"encoding/binary"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/invm-agent/internal/nodefswire"
	"golang.org/x/sys/unix"
)

// A file that another guest made shorter: the kernel holds the size it had,
// the server the one it has, which lies inside a READ.
const (
	fileWas = 1 << 20
	fileIs  = 200_000
)

type readReq struct {
	unique    uint64
	off, size int
}

// shorter serves the file "f". It answers a READ that ends before the file
// does; the others go to the test.
type shorter struct {
	*stub
	reads chan readReq
}

func newShorter() *shorter {
	f := &shorter{stub: newStub(), reads: make(chan readReq, 64)}
	f.stub.file = func(op uint32, unique uint64, p []byte) bool {
		attr := func(b []byte, size uint64) {
			binary.LittleEndian.PutUint64(b[0:], 2)                      // ino
			binary.LittleEndian.PutUint64(b[8:], size)                   // size
			binary.LittleEndian.PutUint32(b[60:], syscall.S_IFREG|0o644) // mode
			binary.LittleEndian.PutUint32(b[64:], 1)                     // nlink
		}
		switch {
		case op == opLookup:
			out := make([]byte, 40+88) // fuse_entry_out
			binary.LittleEndian.PutUint64(out[0:], 2)
			binary.LittleEndian.PutUint64(out[16:], 3600)
			binary.LittleEndian.PutUint64(out[24:], 3600)
			attr(out[40:], fileWas)
			f.reply(unique, 0, out)
		case op == opOpen:
			f.reply(unique, 0, make([]byte, 16))
		case op == opRelease || op == opFlush:
			f.reply(unique, 0, nil)
		case op == opGetattr && binary.LittleEndian.Uint64(p[16:]) == 2:
			out := make([]byte, 16+88)
			attr(out[16:], fileIs)
			f.reply(unique, 0, out)
		case op == opRead:
			q := readReq{unique, int(binary.LittleEndian.Uint64(p[inHdrLen+8:])), int(binary.LittleEndian.Uint32(p[inHdrLen+16:]))}
			if q.off+q.size <= fileIs {
				f.answerRead(q)
			} else {
				f.reads <- q
			}
		default:
			return false
		}
		return true
	}
	return f
}

func (f *shorter) answerRead(q readReq) {
	n := min(q.size, max(0, fileIs-q.off))
	f.reply(q.unique, 0, bytes.Repeat([]byte{'x'}, n))
}

// answerAll answers what the kernel still asks for.
func (f *shorter) answerAll() {
	go func() {
		for q := range f.reads {
			f.answerRead(q)
		}
	}()
}

// readAhead waits until the READ the file ends in and one past the end are
// both out.
func (f *shorter) readAhead(t *testing.T) (tail, past readReq) {
	t.Helper()
	for tail.unique == 0 || past.unique == 0 {
		select {
		case q := <-f.reads:
			if q.off < fileIs {
				tail = q
			} else {
				past = q
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("no READ past the end next to the last one: %+v, %+v", tail, past)
		}
	}
	return tail, past
}

type readResult struct {
	got []byte
	err error
}

// readToEnd reads path as a program does that never asks for the size.
func readToEnd(path string) chan readResult {
	done := make(chan readResult, 1)
	go func() {
		fd, err := unix.Open(path, unix.O_RDONLY|unix.O_CLOEXEC, 0)
		if err != nil {
			done <- readResult{nil, err}
			return
		}
		defer unix.Close(fd)
		var got []byte
		buf := make([]byte, 64<<10)
		for {
			n, err := unix.Read(fd, buf)
			if n <= 0 || err != nil {
				done <- readResult{got, err}
				return
			}
			got = append(got, buf[:n]...)
		}
	}()
	return done
}

func wantWhole(t *testing.T, done chan readResult) {
	t.Helper()
	select {
	case r := <-done:
		if r.err != nil || !bytes.Equal(r.got, bytes.Repeat([]byte{'x'}, fileIs)) {
			t.Fatalf("read %d bytes, %d of them zeros after the end, want %d (%v)", len(r.got), bytes.Count(r.got, []byte{0}), fileIs, r.err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the read never ended")
	}
}

func (o *readOrder) counts() (out, held int) {
	o.mu.Lock()
	defer o.mu.Unlock()
	return len(o.out), o.held
}

// wantCounts waits until out READs have no answer in the kernel and held of
// them wait here.
func wantCounts(t *testing.T, o *readOrder, out, held int) {
	t.Helper()
	end := time.Now().Add(10 * time.Second)
	for {
		a, b := o.counts()
		if a == out && b == held {
			return
		}
		if time.Now().After(end) {
			t.Fatalf("%d READs without an answer, %d held, want %d and %d", a, b, out, held)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestShorterFileHasNoZerosAfterItsEnd(t *testing.T) {
	needFuse(t)
	f := newShorter()
	r, _, mnt := mountOn(t, f.stub, time.Minute)
	done := readToEnd(filepath.Join(mnt, "f"))
	tail, past := f.readAhead(t)
	f.answerRead(past) // the later one first
	time.Sleep(50 * time.Millisecond)
	f.answerRead(tail)
	f.answerAll()
	wantWhole(t, done)
	wantCounts(t, &r.reads, 0, 0)
}

// An answer that waits is the relay's: the server does not send it again.
func TestHeldAnswerOutlivesTheConnection(t *testing.T) {
	needFuse(t)
	f := newShorter()
	r, s, mnt := mountOn(t, f.stub, time.Minute)
	done := readToEnd(filepath.Join(mnt, "f"))
	tail, past := f.readAhead(t)
	f.answerRead(past)
	wantCounts(t, &r.reads, 2, 1)
	time.Sleep(20 * time.Millisecond) // the relay has acknowledged it
	s.cut()
	f.answerRead(tail)
	f.answerAll()
	wantWhole(t, done)
	wantCounts(t, &r.reads, 0, 0)
	if r.reconnects.Load() == 0 {
		t.Error("the connection was never cut")
	}
}

func TestHeldAnswerEndsWithTheMount(t *testing.T) {
	needFuse(t)
	f := newShorter()
	r, s, mnt := mountOn(t, f.stub, time.Minute)
	done := readToEnd(filepath.Join(mnt, "f"))
	_, past := f.readAhead(t)
	f.answerRead(past)
	wantCounts(t, &r.reads, 2, 1)
	s.mu.Lock()
	s.refuse = true // a host agent that started again knows no session
	s.mu.Unlock()
	s.cut()
	select {
	case got := <-done:
		if got.err == nil {
			t.Errorf("read %d bytes and no error from a server that is gone", len(got.got))
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the read hangs after the server is gone")
	}
	r.Close()
	wantCounts(t, &r.reads, 0, 0)
}

func TestHeldAnswerEndsWithAKilledProgram(t *testing.T) {
	needFuse(t)
	f := newShorter()
	r, _, mnt := mountOn(t, f.stub, time.Minute)
	cmd := exec.Command("head", "-c", "1048576", filepath.Join(mnt, "f"))
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	tail, past := f.readAhead(t)
	f.answerRead(past)
	wantCounts(t, &r.reads, 2, 1)
	cmd.Process.Kill()
	gone := make(chan struct{})
	go func() { cmd.Wait(); close(gone) }()
	select {
	case <-gone:
	case <-time.After(10 * time.Second):
		t.Fatal("a killed reader does not end")
	}
	f.reply(tail.unique, syscall.EINTR, nil) // as the server answers what was interrupted
	wantCounts(t, &r.reads, 0, 0)
	f.answerAll()
	wantWhole(t, readToEnd(filepath.Join(mnt, "f")))
}

func TestEmptyAnswerWaitsForEarlierReadsOfItsFileOnly(t *testing.T) {
	var o readOrder
	ask := func(unique, node, off uint64, flags uint32) {
		p := make([]byte, readInLen)
		binary.LittleEndian.PutUint32(p[4:], opRead)
		binary.LittleEndian.PutUint64(p[8:], unique)
		binary.LittleEndian.PutUint64(p[16:], node)
		binary.LittleEndian.PutUint64(p[inHdrLen+8:], off)
		binary.LittleEndian.PutUint32(p[inHdrLen+32:], flags)
		o.note(p)
	}
	answer := func(unique uint64, n int, errno syscall.Errno, want ...uint64) {
		t.Helper()
		p := make([]byte, nodefswire.FuseOutHeaderLen+n)
		binary.LittleEndian.PutUint32(p[4:], uint32(-int32(errno)))
		binary.LittleEndian.PutUint64(p[8:], unique)
		var got []uint64
		for _, m := range o.next(p) {
			got = append(got, binary.LittleEndian.Uint64(m[8:]))
		}
		if len(got) != len(want) {
			t.Fatalf("after the answer to %d the kernel got %v, want %v", unique, got, want)
		}
		for i := range got {
			if got[i] != want[i] {
				t.Fatalf("after the answer to %d the kernel got %v, want %v", unique, got, want)
			}
		}
	}
	const f, other = 2, 3
	ask(10, other, 0, 0)
	ask(12, f, 0, 0)
	ask(14, f, 100, 0)
	ask(16, f, 200, 0)
	ask(18, f, 300, 0)
	answer(18, 0, 0)               // waits for 12, 14 and 16
	answer(16, 7, 0, 16)           // bytes never wait
	answer(14, 0, 0)               // waits for 12, and 18 for it
	ask(20, f, 50, 0)              // asked for later: nothing waits for it
	answer(12, 100, 0, 12, 14, 18) // in the file's order
	answer(20, 0, syscall.EINTR, 20)
	ask(22, f, 0, unix.O_DIRECT)
	ask(24, f, 100, 0)
	answer(24, 0, 0, 24) // direct I/O does not touch the size
	answer(22, 5, 0, 22)
	ask(26, f, 0, 0)
	ask(28, f, 100, 0)
	answer(28, 0, 0)
	answer(26, 0, syscall.EIO, 26, 28) // an error is an answer
	ask(32, f, 100, 0)
	go func() {
		time.Sleep(time.Millisecond)
		ask(30, f, 0, 0) // a worker had it in hand
	}()
	answer(32, 0, 0)
	answer(30, 5, 0, 30, 32)
	ask(36, f, 100, 0) // 34 never comes
	answer(36, 0, 0, 36)
	answer(10, 0, 0, 10)
	answer(99, 0, 0, 99) // not a READ
	if out, held := o.counts(); out != 0 || held != 0 {
		t.Errorf("%d READs and %d held answers left", out, held)
	}
}
