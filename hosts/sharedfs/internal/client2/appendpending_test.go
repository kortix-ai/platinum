package client2

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// away is a client's way to the chunk store. While on, it answers that a chunk
// is not there.
type away struct {
	http.RoundTripper
	on   atomic.Bool
	only atomic.Pointer[string] // this chunk alone (nil: all)
	hits atomic.Int64
}

func (a *away) RoundTrip(r *http.Request) (*http.Response, error) {
	sha, get := strings.CutPrefix(r.URL.Path, "/chunk/")
	if only := a.only.Load(); a.on.Load() && get && r.Method == "GET" && (only == nil || *only == sha) {
		a.hits.Add(1)
		return &http.Response{StatusCode: 404, Body: io.NopCloser(strings.NewReader("")), Request: r, Header: http.Header{}}, nil
	}
	return a.RoundTripper.RoundTrip(r)
}

// mkAway is another client of the service of mk's.
func mkAway(t *testing.T, mk func(string) *Client, id string, before ...func(*Client)) (*Client, *away) {
	t.Helper()
	c0 := mk(id + "-probe")
	c, err := New(Config{Metad: c0.cfg.Metad, HTTP: c0.cfg.HTTP, Vol: c0.cfg.Vol, Cache: t.TempDir(), ID: id, Mountpoint: "/x"})
	if err != nil {
		t.Fatal(err)
	}
	aw := &away{RoundTripper: c.st.hc.Transport}
	c.st.hc.Transport = aw
	c.cfg.ReqTimeout = 500 * time.Millisecond // an answer that is lost
	for _, set := range before {              // hooks, before it runs
		set(c)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c, aw
}

// Bytes appended while an append is on its way are laid behind that one once it
// is committed. If that fails they must stay pending, whatever the program does
// next. They used to be dropped: the next fsync had nothing to send, and
// reported success.
func TestBytesAppendedMeanwhileStayPending(t *testing.T) {
	for _, late := range []bool{false, true} { // the append's answer is lost, and it is asked again
		for _, then := range []string{"fsync", "read", "write", "truncate", "append"} {
			name := "answered, then " + then
			if late {
				name = "answer lost, then " + then
			}
			t.Run(name, func(t *testing.T) {
				a, _, mk := realPair(t, nil)
				b, store := mkAway(t, mk, "appender")
				b.noMerge.Store(true) // appended bytes are laid on the last piece of the file, not beside it
				ino := create(t, a, "f")
				base := rnd(int(cs) + 5000)
				writeAll(t, a, ino, 0, base)
				waitFor(t, func() bool { return bytes.Equal(readAll(t, b, "f"), base) })
				fb, _ := b.file(ino)
				first, second, theirs := rnd(100), rnd(70), rnd(300)
				appendTo := func(p []byte) {
					if _, err := fb.appendWrite(p); err != nil {
						t.Error(err)
					}
				}
				appendTo(first)
				writeAll(t, a, ino, int64(len(base)), theirs) // so the last piece is another one now
				want := bytes.Join([][]byte{base, theirs, first, second}, nil)
				b.testDropPublish.Store(late)
				testBeforeShared = func(c *Client, _ []uint64) {
					if c == b { // the first append is about to go out
						testBeforeShared = nil
						appendTo(second)
					}
				}
				defer func() { testBeforeShared = nil }()
				store.on.Store(true)
				if late {
					if errno := fb.publish(); errno == 0 {
						t.Fatal("the append's answer was not lost")
					}
				}
				if errno := fb.publish(); errno != 0 {
					t.Errorf("the committed append reports %v", errno)
				}
				if store.hits.Load() == 0 {
					t.Fatal("nothing was fetched: the test did not make it fail")
				}
				store.on.Store(false)
				switch then {
				case "read":
					got := make([]byte, len(second))
					if n, err := fb.read(got, int64(len(want)-len(second))); err != nil || !bytes.Equal(got[:n], second) {
						t.Errorf("a read does not find the appended bytes (%d, %v)", n, err)
					}
				case "write":
					p := rnd(10)
					copy(want[7:], p)
					if _, err := fb.write(p, 7); err != nil {
						t.Fatal(err)
					}
				case "truncate":
					want = append(want, make([]byte, 50)...)
					if err := fb.truncate(int64(len(want))); err != nil {
						t.Fatal(err)
					}
				case "append":
					p := rnd(10)
					want = append(want, p...)
					appendTo(p)
				}
				if errno := fb.publish(); errno != 0 {
					t.Fatal(errno)
				}
				got := readAll(t, mk("c"), "f")
				if !bytes.Equal(got, want) {
					t.Fatalf("the file has %d bytes, want %d; the second append is in it: %v", len(got), len(want), bytes.Contains(got, second))
				}
			})
		}
	}
}

// An append is in the file, and its mount does not know that yet: the answer is
// on its way, or lost. A program there that reads the file finds the bytes once.
// When this mount had no version of the file to lay them on, it took the newest
// one, which had them already.
func TestAppendWithoutItsAnswerIsReadOnce(t *testing.T) {
	for _, lost := range []bool{false, true} {
		t.Run(map[bool]string{false: "the answer is on its way", true: "the answer is lost"}[lost], func(t *testing.T) {
			a, _, mk := realPair(t, nil)
			var done atomic.Pointer[func()] // runs once an append is in the file, before its answer is here
			b, store := mkAway(t, mk, "appender", func(c *Client) {
				c.testCall = func(req *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
					r, errno := send()
					if f := done.Load(); f != nil && req.Op == wire2.OAppend {
						(*f)()
					}
					return r, errno
				}
			})
			b.noMerge.Store(true) // appended bytes are laid on the last piece of the file, not beside it
			ino := create(t, a, "f")
			want := rnd(int(cs) + 5000)
			writeAll(t, a, ino, 0, want)
			waitFor(t, func() bool { return bytes.Equal(readAll(t, b, "f"), want) })
			fb, _ := b.file(ino)
			add := func(p []byte) {
				want = append(want, p...)
				if _, err := fb.appendWrite(p); err != nil {
					t.Error(err)
				}
			}
			theirs, first, second := rnd(300), rnd(100), rnd(70)
			writeAll(t, a, ino, int64(len(want)), theirs) // so the last piece is another one now
			want = append(want, theirs...)
			add(first)
			testBeforeShared = func(c *Client, _ []uint64) {
				if c == b { // the first append is about to go out
					testBeforeShared = nil
					add(second)
				}
			}
			defer func() { testBeforeShared = nil }()
			store.on.Store(true)
			if errno := fb.publish(); errno != 0 {
				t.Fatal(errno)
			}
			store.on.Store(false)
			fb.mu.Lock()
			have, pending := fb.have, len(fb.appendBuf)
			fb.mu.Unlock()
			if have || pending != len(second) {
				t.Fatalf("the test did not get there: a version is here %v, %d bytes are pending", have, pending)
			}

			got := make(chan []byte, 1)
			read := func() {
				buf := make([]byte, len(want)+1000)
				n, err := fb.read(buf[:cs], 0)
				for k := n; err == nil && k > 0; n += k {
					k, err = fb.read(buf[n:], int64(n))
				}
				if err != nil {
					t.Errorf("the read: %v", err)
				}
				got <- buf[:n]
			}
			if lost {
				b.testDropPublish.Store(true)
				if errno := fb.publish(); errno == 0 {
					t.Fatal("the append's answer was not lost")
				}
				read()
			} else {
				hook := func() {
					done.Store(nil)
					b.getattr(ino, true) // it hears of the version that has the append
					go read()
					time.Sleep(100 * time.Millisecond)
				}
				done.Store(&hook)
				if errno := fb.publish(); errno != 0 {
					t.Fatal(errno)
				}
			}
			if g := <-got; !bytes.Equal(g, want) {
				t.Errorf("reads %d bytes, want %d; the append is there %d times", len(g), len(want), bytes.Count(g, second))
			}
			if errno := fb.publish(); errno != 0 {
				t.Fatal(errno)
			}
			if g := readAll(t, mk("c"), "f"); !bytes.Equal(g, want) {
				t.Errorf("the file has %d bytes, want %d", len(g), len(want))
			}
		})
	}
}

// mkLeases is another client of r's service, with leases or without.
func mkLeases(t *testing.T, r *Client, id string, leases bool, before ...func(*Client)) *Client {
	t.Helper()
	c, err := New(Config{Metad: r.cfg.Metad, HTTP: r.cfg.HTTP, Vol: r.cfg.Vol, Cache: t.TempDir(), ID: id, Mountpoint: "/x", NoLeases: !leases})
	if err != nil {
		t.Fatal(err)
	}
	for _, set := range before { // hooks, before it runs
		set(c)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c
}

// An append goes behind what another mount appended meanwhile, also beside
// unsaved changes that have their place in the file. The two used to be saved
// as one, the append at the end this mount knew: over the other's bytes, though
// both had been told that theirs were saved.
func TestAppendsBesideOtherUnsavedChanges(t *testing.T) {
	for _, what := range []string{"write, append", "append, write", "truncate, append", "append, truncate", "write, append, write"} {
		for _, size := range []int{3000, int(cs) + 5000} { // in the inode, in chunks
			for _, leases := range []bool{true, false} {
				t.Run(fmt.Sprintf("%s, %d bytes, leases %v", what, size, leases), func(t *testing.T) {
					r, _, _ := realPair(t, nil)
					mk := func(id string) *Client { return mkLeases(t, r, id, leases) }
					a, b := mk("m0"), mk("m1")
					ino := create(t, a, "f")
					want := rnd(size)
					writeAll(t, a, ino, 0, want)
					waitFor(t, func() bool { return bytes.Equal(readAll(t, b, "f"), want) })
					fa, _ := a.file(ino)
					fb, _ := b.file(ino)
					var last []byte // appended and not saved
					for i, do := range strings.Split(what, ", ") {
						p := rnd(100)
						var err error
						switch do {
						case "write":
							copy(want[7+i*200:], p)
							_, err = fa.write(p, int64(7+i*200))
						case "append":
							last = p
							_, err = fa.appendWrite(p)
						case "truncate":
							n := len(want) - 50
							if last != nil {
								n = len(want) + len(last) + 50
							}
							want = want[:min(n, len(want))]
							err = fa.truncate(int64(n))
						}
						if err != nil {
							t.Fatal(err)
						}
						if do == "truncate" || do == "write" && size < wire2.InlineMax { // it saved the append before it
							want, last = append(want, last...), nil
						}
					}
					theirs := rnd(100)
					if _, err := fb.appendWrite(theirs); err != nil {
						t.Fatal(err)
					}
					for _, fd := range []*fileData{fb, fa} {
						if errno := fd.publish(); errno != 0 {
							t.Fatal(errno)
						}
					}
					want = append(append(want, theirs...), last...)
					if got := readAll(t, mk("m2"), "f"); !bytes.Equal(got, want) {
						t.Errorf("the other mount's append is in the file: %v, ours: %v; %d bytes, want %d",
							bytes.Contains(got, theirs), last == nil || bytes.Contains(got, last), len(got), len(want))
					}
				})
			}
		}
	}
}

// A write waits for the save of what was appended before it, not for a program
// that goes on appending meanwhile.
func TestWriteIsNotHeldUpByAppends(t *testing.T) {
	r, _, _ := realPair(t, nil)
	a := mkLeases(t, r, "m0", false)
	ino := create(t, a, "f")
	writeAll(t, a, ino, 0, rnd(3000))
	fd, _ := a.file(ino)
	var appends, saves, before atomic.Int64 // before: the saves when the write was made
	appended := func() {                    // until there is one more, if there may be
		for n, end := appends.Load(), time.Now().Add(20*time.Millisecond); appends.Load() == n && time.Now().Before(end); {
			time.Sleep(time.Millisecond)
		}
	}
	testBeforeShared = func(*Client, []uint64) { // a save leaves
		saves.Add(1)
		appended()
	}
	defer func() { testBeforeShared = nil }()
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		for p := rnd(10); saves.Load()-before.Load() < 20; appends.Add(1) {
			select {
			case <-stop:
				return
			default:
			}
			if _, err := fd.appendWrite(p); err != nil {
				t.Error(err)
				return
			}
			time.Sleep(time.Millisecond)
		}
	}()
	for range 10 {
		appended()
		before.Store(saves.Load())
		if _, err := fd.write(rnd(10), 7); err != nil {
			t.Fatal(err)
		}
		if n := saves.Load() - before.Load(); n < 1 || n > 3 {
			t.Errorf("a write waited for %d saves", n)
			break
		}
	}
	close(stop)
	<-done
}

// The same where the appended bytes go out as a publish (more than one append
// takes), and the version to publish them on cannot be fetched.
func TestAppendAfterAFailedRebaseIsNotDropped(t *testing.T) {
	for _, then := range []string{"fsync", "read, then fsync", "write, then fsync", "append, then fsync"} {
		t.Run(then, func(t *testing.T) {
			a, _, mk := realPair(t, nil)
			b, store := mkAway(t, mk, "appender")
			ino := create(t, a, "f")
			base := rnd(int(cs) + 5000)
			writeAll(t, a, ino, 0, base)
			waitFor(t, func() bool { return bytes.Equal(readAll(t, b, "f"), base) })
			fb, _ := b.file(ino)
			ours := rnd(appendChunkMax + 1000)
			if _, err := fb.appendWrite(ours); err != nil {
				t.Fatal(err)
			}
			theirs := rnd(300)
			writeAll(t, a, ino, int64(len(base)), theirs)
			want := append(append(append([]byte(nil), base...), theirs...), ours...)

			store.on.Store(true)
			fb.mu.Lock()
			errno := fb.publishLocked()
			fb.mu.Unlock()
			if errno == 0 {
				t.Fatal("the publish went through: the test did not make it fail")
			}
			store.on.Store(false)
			switch then {
			case "read, then fsync":
				if _, err := fb.read(make([]byte, 100), 0); err != nil {
					t.Fatal(err)
				}
			case "write, then fsync":
				p := rnd(10)
				copy(want[7:], p)
				if _, err := fb.write(p, 7); err != nil {
					t.Fatal(err)
				}
			case "append, then fsync":
				p := rnd(10)
				want = append(want, p...)
				if _, err := fb.appendWrite(p); err != nil {
					t.Fatal(err)
				}
			}
			if errno := fb.publish(); errno != 0 {
				t.Fatalf("second publish: %v", errno)
			}
			for _, c := range []*Client{mk("c"), a, b} {
				waitFor(t, func() bool { return bytes.Equal(readAll(t, c, "f"), want) })
			}
		})
	}
}

// A write or a truncate after an append whose answer was lost: once the append
// is known to be in the file, only what came after it is pending, and that is
// not to be taken for a part of it.
func TestChangeAfterAnUnansweredAppendIsNotDropped(t *testing.T) {
	for _, committed := range []bool{true, false} {
		for _, then := range []string{"write", "truncate up", "truncate down"} {
			t.Run(fmt.Sprintf("%s, committed %v", then, committed), func(t *testing.T) {
				a, _, mk := realPair(t, nil)
				b, _ := mkAway(t, mk, "appender")
				ino := create(t, a, "f")
				base := rnd(5000)
				writeAll(t, a, ino, 0, base)
				waitFor(t, func() bool { return bytes.Equal(readAll(t, b, "f"), base) })
				fb, _ := b.file(ino)
				ours := rnd(100)
				if _, err := fb.appendWrite(ours); err != nil {
					t.Fatal(err)
				}
				want := append(append([]byte(nil), base...), ours...)
				if committed {
					b.testDropPublish.Store(true)
					if errno := fb.publish(); errno == 0 {
						t.Fatal("the append's answer was not lost")
					}
				}
				fb.mu.Lock()
				if !committed { // it never reached the service
					fb.unk = &wire2.Req{Op: wire2.OAppend, Ino: ino, Size: 100, Mtime: fb.mtime, Data: ours, ID: b.k.nextID.Add(1)}
					fb.unkLen = 100
				}
				if fb.unk == nil {
					t.Error("no append without an answer")
				}
				fb.mu.Unlock()
				switch then {
				case "write":
					p := rnd(10)
					copy(want[7:], p)
					if _, err := fb.write(p, 7); err != nil {
						t.Fatal(err)
					}
				case "truncate up":
					want = append(want, make([]byte, 50)...)
					if err := fb.truncate(int64(len(want))); err != nil {
						t.Fatal(err)
					}
				case "truncate down":
					want = want[:4000]
					if err := fb.truncate(4000); err != nil {
						t.Fatal(err)
					}
				}
				if errno := fb.publish(); errno != 0 {
					t.Fatal(errno)
				}
				if got := readAll(t, mk("c"), "f"); !bytes.Equal(got, want) {
					t.Fatalf("the file has %d bytes, want %d, or others than were written", len(got), len(want))
				}
			})
		}
	}
}

// Once an append whose answer was lost is known to be in the file, its bytes
// are the file's, not this mount's: the next save must not write them again
// over what another mount put there since.
func TestSaveAfterAnUnansweredAppendBringsOnlyItsOwn(t *testing.T) {
	for _, size := range []int{5000, int(cs) + 5000} {
		t.Run(fmt.Sprintf("%d bytes", size), func(t *testing.T) {
			a, _, mk := realPair(t, nil)
			b, _ := mkAway(t, mk, "appender")
			ino := create(t, a, "f")
			base := rnd(size)
			writeAll(t, a, ino, 0, base)
			waitFor(t, func() bool { return bytes.Equal(readAll(t, b, "f"), base) })
			fb, _ := b.file(ino)
			want := append(append([]byte(nil), base...), rnd(100)...)
			if _, err := fb.appendWrite(want[size:]); err != nil {
				t.Fatal(err)
			}
			b.testDropPublish.Store(true)
			if errno := fb.publish(); errno == 0 {
				t.Fatal("the append's answer was not lost")
			}
			if errno := fb.publish(); errno != 0 { // asked again: it is in the file
				t.Fatal(errno)
			}
			ours, theirs := rnd(10), rnd(20)
			if _, err := fb.write(ours, int64(size)-30); err != nil {
				t.Fatal(err)
			}
			waitFor(t, func() bool { return len(readAll(t, a, "f")) == len(want) })
			writeAll(t, a, ino, int64(size)+40, theirs)
			copy(want[size-30:], ours)
			copy(want[size+40:], theirs)
			if errno := fb.publish(); errno != 0 {
				t.Fatal(errno)
			}
			if got := readAll(t, mk("c"), "f"); !bytes.Equal(got, want) {
				t.Fatalf("the other mount's bytes are in the file: %v", bytes.Contains(got, theirs))
			}
		})
	}
}

// A write or a truncate that fails changes nothing: the bytes appended before
// it are in the file once, and what another mount appends then goes behind them.
func TestAppendBeforeAChangeThatFailsIsKept(t *testing.T) {
	for _, then := range []string{"write", "truncate"} {
		t.Run(then, func(t *testing.T) {
			a, _, mk := realPair(t, nil)
			b, store := mkAway(t, mk, "appender")
			b.noMerge.Store(true) // a write into a piece that is not here fetches it first
			ino := create(t, a, "f")
			base := rnd(int(cs) + 5000)
			writeAll(t, a, ino, 0, base)
			waitFor(t, func() bool { in, errno := b.getattr(ino, true); return errno == 0 && in.Size == int64(len(base)) })
			fb, _ := b.file(ino)
			ours, theirs := rnd(100), rnd(300)
			if _, err := fb.appendWrite(ours); err != nil {
				t.Fatal(err)
			}
			store.on.Store(true)
			var err error
			if then == "write" {
				_, err = fb.write([]byte("x"), 10)
			} else {
				err = fb.truncate(10)
			}
			if err == nil {
				t.Fatal("it went through: the test did not make it fail")
			}
			store.on.Store(false)
			fa, _ := a.file(ino)
			if _, err := fa.appendWrite(theirs); err != nil {
				t.Fatal(err)
			}
			if errno := fa.publish(); errno != 0 {
				t.Fatal(errno)
			}
			if errno := fb.publish(); errno != 0 {
				t.Fatal(errno)
			}
			want := bytes.Join([][]byte{base, ours, theirs}, nil)
			for _, c := range []*Client{mk("c"), a, b} {
				waitFor(t, func() bool { return bytes.Equal(readAll(t, c, "f"), want) })
			}
		})
	}
}
