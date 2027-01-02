package client2

import (
	"bytes"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// holdUp stands between a mount and the service, and holds requests back.
type holdUp struct {
	http.RoundTripper
	mu    sync.Mutex
	holds []*held
}

// held: the next request of its kind waits until it is let go, or refused.
type held struct {
	kind string
	here chan struct{} // closed when it waits
	goOn chan bool     // false: refused
}

func newHoldUp(c *Client) *holdUp {
	h := &holdUp{RoundTripper: c.st.hc.Transport}
	c.st.hc.Transport, c.testCall = h, h.call
	return h
}

func (h *holdUp) next(kind string) *held {
	h.mu.Lock()
	defer h.mu.Unlock()
	x := &held{kind, make(chan struct{}), make(chan bool)}
	h.holds = append(h.holds, x)
	return x
}

func (h *holdUp) pass(kind string) bool {
	h.mu.Lock()
	i := slices.IndexFunc(h.holds, func(x *held) bool { return x.kind == kind })
	if i < 0 {
		h.mu.Unlock()
		return true
	}
	x := h.holds[i]
	h.holds = slices.Delete(h.holds, i, i+1)
	h.mu.Unlock()
	close(x.here)
	return <-x.goOn
}

func (h *holdUp) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Method == "PUT" && !h.pass("upload") {
		return &http.Response{StatusCode: 403, Body: io.NopCloser(strings.NewReader("")), Request: r, Header: http.Header{}}, nil
	}
	return h.RoundTripper.RoundTrip(r)
}

func (h *holdUp) call(req *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
	if req.Op == wire2.OPublish && !h.pass("publish") {
		return &wire2.Resp{Errno: wire2.EIO}, syscall.EIO
	}
	return send()
}

// underWay is a file of pieces 1 MiB long, which programs of the mount c write.
type underWay struct {
	*testing.T
	c    *Client
	h    *holdUp
	fd   *fileData
	want []byte
	mk   func(string) *Client
}

func newUnderWay(t *testing.T, pieces int) *underWay {
	a, _, mk := realPair(t, nil)
	u := &underWay{T: t, mk: mk, want: make([]byte, pieces*int(cs))}
	c := mkLeases(t, a, "c", false, func(c *Client) { u.h = newHoldUp(c) })
	u.c = c
	ino := create(t, a, "f")
	copy(u.want[len(u.want)-3:], "end")
	writeAll(t, a, ino, int64(len(u.want)-3), []byte("end"))
	waitFor(t, func() bool { in, errno := c.getattr(ino, true); return errno == 0 && in.Size == int64(len(u.want)) })
	u.fd, _ = c.file(ino)
	u.fd.mu.Lock()
	u.fd.ensureCurrent()
	u.fd.mu.Unlock()
	return u
}

func (u *underWay) writers(n int) {
	u.fd.mu.Lock()
	defer u.fd.mu.Unlock()
	u.fd.writers = n
}

func (u *underWay) write(b []byte, off int) {
	u.Helper()
	if _, err := u.fd.write(b, int64(off)); err != nil {
		u.Fatal(err)
	}
	copy(u.want[off:], b)
}

func (u *underWay) save() chan syscall.Errno {
	done := make(chan syscall.Errno, 1)
	go func() { done <- u.fd.publish() }()
	return done
}

// out waits until n saves are under way.
func (u *underWay) out(n int) {
	u.Helper()
	for t0 := time.Now(); ; time.Sleep(time.Millisecond) {
		u.fd.mu.Lock()
		k := len(u.fd.flights)
		u.fd.mu.Unlock()
		if k == n {
			return
		}
		if time.Since(t0) > 20*time.Second {
			u.Fatalf("%d saves are under way, want %d", k, n)
		}
	}
}

func (u *underWay) check(when, who string) {
	u.Helper()
	if got := readAll(u.T, u.mk(who), "f"); !bytes.Equal(got, u.want) {
		u.Errorf("%s: %s", when, diff(got, u.want))
	}
}

// Two programs write a file so fast that it is saved in the background, and one
// of those saves takes long. What is written meanwhile is newer: it must not be
// saved ahead of the older bytes of the same piece, which would then land on it.
// And when the older save fails, its bytes are not saved, and no save says so.
func TestSavesOfOnePieceWhileOneIsUnderWay(t *testing.T) {
	for _, tc := range []struct {
		name  string
		late  string // the request of the first save that waits
		first []byte // at 0
		goOn  bool   // the first save goes on, else it fails
		off   int    // of what is written meanwhile
	}{
		{"a whole piece, uploaded late", "upload", bytes.Repeat([]byte("A"), int(cs)), true, 0},
		{"a part, saved late", "publish", []byte("AAAA"), true, 2},
		{"the first save fails", "publish", []byte("AAAA"), false, 5000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			u := newUnderWay(t, mergeKick+2)
			write := func(first []byte, at int, rest string) {
				u.writers(1)
				u.write(first, at)
				for i := 1; i < mergeKick; i++ {
					u.write([]byte(rest), i*int(cs)+at)
				}
				time.Sleep(mergeCold + 10*time.Millisecond)
				u.writers(2)
				u.write([]byte(rest), mergeKick*int(cs)+at) // starts a background save
			}
			x := u.h.next(tc.late)
			write(tc.first, 0, "aaaa")
			<-x.here
			write([]byte("BBBB"), tc.off, "bbbb")
			// the next save goes and is done, unless it waits for the first
			for t0 := time.Now(); time.Since(t0) < 3*mergeCold; time.Sleep(time.Millisecond) {
			}
			x.goOn <- tc.goOn
			if errno := <-u.save(); errno != 0 {
				t.Errorf("the last save: %v", errno)
			}
			u.check("all is saved", "reader")
			if got := readAll(t, u.c, "f"); !bytes.Equal(got, u.want) {
				t.Errorf("the sandbox itself reads: %s", diff(got, u.want))
			}
		})
	}
}

// A program saves more than goes into one save, a background save has the rest,
// and another program writes there again. When the background save fails, the
// program's save has to bring those bytes: they were written before it.
func TestSaveWaitsForTheRestOfItsBytes(t *testing.T) {
	const rest = mergeKick/2 + 1
	u := newUnderWay(t, mergeMaxChunks+rest+1)
	for i := range mergeMaxChunks + rest {
		u.write(bytes.Repeat([]byte{byte(1 + i)}, int(cs)), i*int(cs))
	}
	u.writers(2)
	own, back := u.h.next("publish"), u.h.next("publish")
	saved := u.save()
	<-own.here
	time.Sleep(mergeCold)
	u.write([]byte("x"), (mergeMaxChunks+rest)*int(cs)) // starts the background save
	<-back.here
	own.goOn <- true
	u.out(1)
	u.write([]byte("again"), mergeMaxChunks*int(cs)+7)
	back.goOn <- false
	if errno := <-saved; errno != 0 {
		t.Fatalf("the save: %v", errno)
	}
	before := (mergeMaxChunks + rest) * int(cs) // what was written before the save
	got, at := readAll(t, u.mk("then"), "f"), mergeMaxChunks*int(cs)+7
	copy(got[at:at+5], "again") // written after it: there or not
	if !bytes.Equal(got[:before], u.want[:before]) {
		t.Errorf("the program is told that all is saved: %s", diff(got[:before], u.want[:before]))
	}
	if errno := <-u.save(); errno != 0 {
		t.Fatalf("the last save: %v", errno)
	}
	u.check("all is saved", "reader")
}

// An append without an answer is asked again by the mount itself, long before
// the service forgets that it did it: also when its file is closed by then.
func TestAppendWithoutAnAnswerIsAskedAgainSoon(t *testing.T) {
	for _, open := range []bool{true, false} {
		t.Run(map[bool]string{true: "open", false: "closed"}[open], func(t *testing.T) {
			a, _, mk := realPair(t, nil)
			var asked int
			var mu sync.Mutex
			call := func(req *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
				if req.Op == wire2.OAppend {
					mu.Lock()
					asked++
					lost := asked <= 3
					mu.Unlock()
					if lost {
						send()
						time.Sleep(50 * time.Millisecond)
						return nil, syscall.ETIMEDOUT
					}
				}
				return send()
			}
			c := mkLeases(t, a, "c", false, func(c *Client) { c.cfg.ReqTimeout, c.testCall = 100*time.Millisecond, call })
			ino := create(t, a, "f")
			writeAll(t, a, ino, 0, []byte("begin "))
			waitFor(t, func() bool { return string(readAll(t, c, "f")) == "begin " })
			h := openH(t, c, ino)
			h.append = true
			if _, errno := h.Write(bg, []byte("end"), 0); errno != 0 {
				t.Fatal(errno)
			}
			if errno := h.Flush(bg); errno != syscall.ETIMEDOUT {
				t.Fatalf("a save without an answer: %v", errno)
			}
			if !open {
				h.Release(bg)
			}
			t0 := time.Now()
			for known := false; !known; time.Sleep(10 * time.Millisecond) {
				h.fd.mu.Lock()
				known = h.fd.unk == nil && !h.fd.isDirty()
				h.fd.mu.Unlock()
				if time.Since(t0) > 20*time.Second {
					t.Fatal("nobody asks again")
				}
			}
			t.Logf("known after %v", time.Since(t0).Round(100*time.Millisecond))
			if got := readAll(t, mk("reader"), "f"); string(got) != "begin end" {
				t.Errorf("the file is %q", got)
			}
		})
	}
}
