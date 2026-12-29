package nodefsrelay

import (
	"bytes"
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/invm-agent/internal/nodefswire"
	"golang.org/x/sys/unix"
)

type readReq struct {
	unique    uint64
	off, size int
}

// shorter serves the file "f", which another guest made shorter: the kernel
// holds the size it was, the server the one it is. It answers a READ that ends
// before the file does; the others go to the test.
type shorter struct {
	*stub
	was, is int
	open    uint32 // open_flags
	reads   chan readReq
}

// pageAlone are sizes where the last READ is of one page and is out together
// with the one the file ends in.
const pageAloneWas, pageAloneIs = 1<<20 + 100, 1<<20 - 50_000

func newShorter(was, is int) *shorter {
	f := &shorter{stub: newStub(), was: was, is: is, reads: make(chan readReq, 64)}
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
			attr(out[40:], uint64(f.was))
			f.reply(unique, 0, out)
		case op == opOpen:
			out := make([]byte, 16)
			binary.LittleEndian.PutUint32(out[8:], f.open)
			f.reply(unique, 0, out)
		case op == opRelease || op == opFlush:
			f.reply(unique, 0, nil)
		case op == opGetattr && binary.LittleEndian.Uint64(p[16:]) == 2:
			out := make([]byte, 16+88)
			attr(out[16:], uint64(f.is))
			f.reply(unique, 0, out)
		case op == opRead:
			q := readReq{unique, int(binary.LittleEndian.Uint64(p[inHdrLen+8:])), int(binary.LittleEndian.Uint32(p[inHdrLen+16:]))}
			if q.off+q.size <= f.is {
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
	n := min(q.size, max(0, f.is-q.off))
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

// next is the next READ that the test has to answer.
func (f *shorter) next(t *testing.T) (q readReq) {
	t.Helper()
	select {
	case q = <-f.reads:
	case <-time.After(10 * time.Second):
		t.Fatal("no READ")
	}
	return q
}

// readAhead waits until the READ the file ends in and one past the end are
// both out.
func (f *shorter) readAhead(t *testing.T) (tail, past readReq) {
	t.Helper()
	for tail.unique == 0 || past.unique == 0 {
		if q := f.next(t); q.off < f.is {
			tail = q
		} else {
			past = q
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
		done <- <-readFrom(fd)
	}()
	return done
}

func readFrom(fd int) chan readResult {
	done := make(chan readResult, 1)
	go func() {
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

func (f *shorter) wantWhole(t *testing.T, done chan readResult) {
	t.Helper()
	select {
	case r := <-done:
		if r.err != nil || !bytes.Equal(r.got, bytes.Repeat([]byte{'x'}, f.is)) {
			t.Fatalf("read %d bytes, %d of them zeros after the end, want %d (%v)", len(r.got), bytes.Count(r.got, []byte{0}), f.is, r.err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the read never ended")
	}
}

func (o *readEnds) counts() (out, held int) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, r := range o.out {
		if r.answer != nil {
			held++
		}
	}
	return len(o.out), held
}

// wantCounts waits until out READs have no answer in the kernel and held of
// them wait here.
func wantCounts(t *testing.T, o *readEnds, out, held int) {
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
	for _, c := range []struct {
		name    string
		was, is int
	}{
		{"read ahead", 1 << 20, 200_000},
		{"one page past the end", pageAloneWas, pageAloneIs},
		{"the end where a READ begins", 1 << 20, 256 << 10},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := newShorter(c.was, c.is)
			r, _, mnt := mountOn(t, f.stub, time.Minute)
			done := readToEnd(filepath.Join(mnt, "f"))
			if c.is%(128<<10) != 0 {
				tail, past := f.readAhead(t)
				f.answerRead(past) // the later one first
				time.Sleep(50 * time.Millisecond)
				f.answerRead(tail)
			}
			f.answerAll()
			f.wantWhole(t, done)
			wantCounts(t, &r.reads, 0, 0)
		})
	}
}

// A program that waits for the page the file ends in takes the answer only
// when it runs again. The answer to read-ahead past the end, for a program
// that reads the file through another open, does not wait for that.
func TestShorterFileReadByPageAndAhead(t *testing.T) {
	needFuse(t)
	page := os.Getpagesize()
	for range 20 {
		f := newShorter(1<<20, 200_000)
		_, _, mnt := mountOn(t, f.stub, time.Minute)
		var fds [2]int
		for i := range fds {
			fd, err := unix.Open(filepath.Join(mnt, "f"), unix.O_RDONLY|unix.O_CLOEXEC, 0)
			if err != nil {
				t.Fatal(err)
			}
			defer unix.Close(fd)
			fds[i] = fd
		}
		m, err := unix.Mmap(fds[0], 0, f.was, unix.PROT_READ, unix.MAP_SHARED)
		if err != nil {
			t.Fatal(err)
		}
		defer unix.Munmap(m)
		if err := unix.Madvise(m, unix.MADV_RANDOM); err != nil {
			t.Fatal(err)
		}
		sink, err := unix.MemfdCreate("page", unix.MFD_CLOEXEC)
		if err != nil {
			t.Fatal(err)
		}
		defer unix.Close(sink)
		faulted := make(chan error, 1)
		go func() {
			// The page fault is inside a system call, so it holds up nothing
			// else of this process.
			_, err := unix.Write(sink, m[f.is&^(page-1):][:1])
			faulted <- err
		}()
		tail := f.next(t)
		if tail.off != f.is&^(page-1) || tail.size != page {
			t.Fatalf("the page fault asked for %+v", tail)
		}
		done := readFrom(fds[1])
		past := f.next(t)
		if past.off < f.is || past.size <= page {
			t.Fatalf("the program that reads on asked for %+v", past)
		}
		f.answerRead(tail)
		f.answerRead(past)
		f.answerAll()
		if err := <-faulted; err != nil {
			t.Fatal(err)
		}
		f.wantWhole(t, done)
		f.wantWhole(t, readFrom(fds[0]))
	}
}

// Direct I/O gives the answer to the program: no error at the end of the file.
func TestDirectReadPastTheEndIsEmpty(t *testing.T) {
	needFuse(t)
	f := newShorter(1<<20, 200_000)
	f.open = 1 // FOPEN_DIRECT_IO, which the server sets for O_APPEND
	r, _, mnt := mountOn(t, f.stub, time.Minute)
	f.answerAll()
	f.wantWhole(t, readToEnd(filepath.Join(mnt, "f")))
	wantCounts(t, &r.reads, 0, 0)
}

// An answer that waits is the relay's: the server does not send it again.
func TestHeldAnswerOutlivesTheConnection(t *testing.T) {
	needFuse(t)
	f := newShorter(pageAloneWas, pageAloneIs)
	r, s, mnt := mountOn(t, f.stub, time.Minute)
	done := readToEnd(filepath.Join(mnt, "f"))
	tail, past := f.readAhead(t)
	f.answerRead(past)
	wantCounts(t, &r.reads, 2, 1)
	time.Sleep(20 * time.Millisecond) // the relay has acknowledged it
	s.cut()
	f.answerRead(tail)
	f.answerAll()
	f.wantWhole(t, done)
	wantCounts(t, &r.reads, 0, 0)
	if r.reconnects.Load() == 0 {
		t.Error("the connection was never cut")
	}
}

func TestHeldAnswerEndsWithTheMount(t *testing.T) {
	needFuse(t)
	f := newShorter(pageAloneWas, pageAloneIs)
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
	f := newShorter(pageAloneWas, pageAloneIs)
	r, _, mnt := mountOn(t, f.stub, time.Minute)
	cmd := exec.Command("dd", "if="+filepath.Join(mnt, "f"), "of=/dev/null", "bs=64k")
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
	f.wantWhole(t, readToEnd(filepath.Join(mnt, "f")))
}

func TestEmptyAnswers(t *testing.T) {
	t.Run("a page that is waited for is read alone", func(t *testing.T) { testEmptyAnswers(t, true) })
	t.Run("or it is not", func(t *testing.T) { testEmptyAnswers(t, false) })
}

func testEmptyAnswers(t *testing.T, alone bool) {
	const page, direct = 4096, readLockOwner
	const f, other = 2, 3
	type answer struct {
		unique uint64
		errno  syscall.Errno
	}
	gave := make(chan answer, 256) // what the kernel got
	o := readEnds{ahead: page + 1}
	if !alone {
		o.ahead = ^uint64(0)
	}
	o.send = func(p []byte) {
		gave <- answer{binary.LittleEndian.Uint64(p[8:]), syscall.Errno(-int32(binary.LittleEndian.Uint32(p[4:])))}
	}
	ask := func(unique, node, off uint64, size, flags uint32) {
		p := make([]byte, readInLen)
		binary.LittleEndian.PutUint32(p[4:], opRead)
		binary.LittleEndian.PutUint64(p[8:], unique)
		binary.LittleEndian.PutUint64(p[16:], node)
		binary.LittleEndian.PutUint64(p[inHdrLen+8:], off)
		binary.LittleEndian.PutUint32(p[inHdrLen+16:], size)
		binary.LittleEndian.PutUint32(p[inHdrLen+20:], flags)
		o.note(p)
	}
	reply := func(unique uint64, n int, errno syscall.Errno) {
		p := make([]byte, nodefswire.FuseOutHeaderLen+n)
		binary.LittleEndian.PutUint32(p[4:], uint32(-int32(errno)))
		binary.LittleEndian.PutUint64(p[8:], unique)
		if a := o.take(p); a != nil {
			o.send(a)
			o.answered(a)
		}
	}
	want := func(name string, answers ...answer) {
		t.Helper()
		for _, w := range answers {
			select {
			case got := <-gave:
				if got != w {
					t.Fatalf("%s: the kernel got %+v, want %+v", name, got, w)
				}
			case <-time.After(10 * time.Second):
				t.Fatalf("%s: the kernel never got %+v", name, w)
			}
		}
	}
	quiet := func(name string) {
		t.Helper()
		select {
		case got := <-gave:
			t.Fatalf("%s: the kernel got %+v, want nothing yet", name, got)
		case <-time.After(3 * endWait):
		}
	}

	for i := range uint64(3) {
		ask(10+2*i, f, i*page, page, 0)
	}
	ask(16, other, 0, page, 0)
	reply(14, 0, 0) // waits for 10 and 12
	reply(12, 0, 0) // waits for 10, and 14 for it
	quiet("one page past the end")
	reply(10, 100, 0)
	want("one page past the end", answer{10, 0}, answer{12, 0}, answer{14, 0})

	ask(20, f, 0, page, 0)
	ask(22, f, page, page, 0)
	reply(22, 0, 0)
	reply(20, 0, syscall.EINTR) // of a killed program: an error is an answer
	want("after an error", answer{20, syscall.EINTR}, answer{22, 0})

	for _, late := range []uint64{24, 28} { // a worker had it in hand, or it was asked for meanwhile
		ask(26, f, page, page, 0)
		reply(26, 0, 0)
		ask(late, f, 0, page, 0)
		quiet("a READ that comes up while the answer waits")
		reply(late, 5, 0)
		want("a READ that comes up while the answer waits", answer{late, 0})
		ask(30, f, 0, page, 0) // the next one: the answer does not wait for ever
		want("a file read over and over", answer{26, 0})
		reply(30, 5, 0)
		want("a file read over and over", answer{30, 0})
	}

	ask(40, f, 32*page, 32*page, 0)
	reply(40, 0, 0)
	if alone {
		want("read-ahead past the end", answer{40, syscall.EIO}) // at once
	}
	ask(38, f, 0, 32*page, 0)
	if !alone {
		quiet("several pages past the end")
	}
	reply(38, 5, 0)
	want("the READ with the end", answer{38, 0})
	if !alone {
		want("several pages past the end", answer{40, 0})
	}

	const many = 100
	start := time.Now()
	for i := range uint64(many) {
		ask(200+i, f, (1+i)*page, page, 0)
	}
	for i := range uint64(many) {
		reply(200+many-1-i, 0, 0)
	}
	want("many pages past the end", answer{200, 0}) // the first of the file, then all others
	for range many - 1 {
		<-gave
	}
	if took := time.Since(start); took > 500*time.Millisecond {
		t.Errorf("%d pages past the end took %v", many, took)
	}

	ask(32, f, 0, page, 0)
	ask(34, f, page, 32*page, direct)
	reply(34, 0, 0)
	want("direct I/O", answer{34, 0})
	reply(32, 5, 0)
	reply(16, 7, 0)
	reply(99, 0, 0)
	want("not held", answer{32, 0}, answer{16, 0}, answer{99, 0})
	wantCounts(t, &o, 0, 0)

	// The answers come one after the other for all files: none holds up the
	// next, also when the kernel took back requests (of killed programs) that
	// no worker had read.
	start = time.Now()
	for i := range uint64(200) {
		ask(1000+100*i, f, i*page, page, 0)
		reply(1000+100*i, 0, 0)
	}
	if took := time.Since(start); took > 2*time.Second {
		t.Errorf("200 answers took %v", took)
	}
	o.drop()
	for len(gave) > 0 {
		<-gave
	}
	quiet("after the mount is gone")
}
