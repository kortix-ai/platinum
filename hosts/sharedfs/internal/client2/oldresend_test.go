package client2

import (
	"bufio"
	"encoding/json"
	"errors"
	"net"
	"runtime/debug"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/netfault"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A mount is cut off for longer than metad keeps the records of its requests
// (metad TrimOps), and one of them has had no answer. No time passes for the
// mount in these tests: what is old is metad's to say.

type cutOff struct {
	*testing.T
	kv     metad.KV
	c, see *Client
	line   *netfault.Proxy // c's
	tap    *callTap        // c's
}

func newCutOff(t *testing.T, wait time.Duration) *cutOff { // wait: for an answer to c
	keep := metad.OpRetain
	metad.OpRetain = 0
	t.Cleanup(func() { metad.OpRetain = keep })
	return newCutOffOn(t, wait, metad.NewMemKV())
}

func newCutOffOn(t *testing.T, wait time.Duration, kv metad.KV) *cutOff {
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", t.TempDir(), false
	cfg.LeaseTTL, cfg.Cool = time.Second, 500*time.Millisecond
	x := &cutOff{T: t, kv: kv}
	s, err := metad.New(cfg, x.kv)
	if err != nil {
		t.Fatal(err)
	}
	ol, _ := net.Listen("tcp", "127.0.0.1:0")
	hl, _ := net.Listen("tcp", "127.0.0.1:0")
	s.Serve(ol, hl)
	if x.line, err = netfault.Listen("127.0.0.1:0", ol.Addr().String()); err != nil {
		t.Fatal(err)
	}
	mk := func(id, addr string, d time.Duration) *Client {
		c, err := New(Config{Metad: addr, HTTP: hl.Addr().String(), Vol: "cut", Cache: t.TempDir(), ID: id, Mountpoint: "/x", ReqTimeout: d})
		if err == nil {
			x.tap = newCallTap(c) // the last one's: c's
			err = c.Start()
		}
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	x.see = mk("see", ol.Addr().String(), 10*time.Second)
	x.c = mk("c", x.line.Addr(), wait)
	t.Cleanup(func() { x.c.Close(); x.see.Close(); x.line.Close(); s.Close() })
	return x
}

// trim: metad deletes every record there is.
func (x *cutOff) trim() {
	x.Helper()
	cut, err := metad.StampAtAge(x.kv, 0)
	if err != nil {
		x.Fatal(err)
	}
	if n, err := metad.TrimOps(x.kv, "sfstest", "cut", cut); err != nil || n == 0 {
		x.Fatalf("deleted %d records, %v", n, err)
	}
}

func (x *cutOff) content(ino uint64) string {
	x.Helper()
	r, errno := x.see.call(wire2.Req{Op: wire2.OGetattr, Ino: ino})
	if errno != 0 {
		x.Fatal(errno)
	}
	return string(r.Inode.Inline)
}

func (x *cutOff) append(h *handle, s string) {
	x.Helper()
	if _, errno := h.Write(bg, []byte(s), h.fd.size); errno != 0 {
		x.Fatalf("append: %v", errno)
	}
}

func TestAppendWithoutAnAnswerAfterItsRecordIsDeleted(t *testing.T) {
	for _, tc := range []struct {
		name       string
		done       bool // it is in the file
		kept       bool // metad still has its records
		oldService bool // metad does not know Since
		fsync      syscall.Errno
		want       string
	}{
		{"applied, records kept", true, true, false, 0, "a;b;"},
		{"applied, records deleted", true, false, false, syscall.EIO, "a;b;"},
		{"not applied, records kept", false, true, false, 0, "a;b;"},
		{"not applied, records deleted", false, false, false, syscall.EIO, "a;"},
		{"applied, records deleted, an older service", true, false, true, 0, "a;b;b;"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			x := newCutOff(t, 300*time.Millisecond)
			ino := create(t, x.see, "log")
			waitFor(t, func() bool { _, e := x.c.getattr(ino, true); return e == 0 })
			h := openAppend(t, x.c, ino)
			x.append(h, "a;")
			if errno := h.Fsync(bg, 0); errno != 0 {
				t.Fatal(errno)
			}
			var away atomic.Bool // metad, for c
			away.Store(true)
			sent := !tc.done
			x.tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
				if q.Op == wire2.OAppend && away.Load() {
					if !sent {
						send()
					}
					sent = true
					q.First.Note(x.c.knownHead()) // it was sent, at any rate
					return nil, syscall.ETIMEDOUT
				}
				if tc.oldService {
					q.First = nil
				}
				return send()
			})
			x.append(h, "b;")
			if errno := h.Fsync(bg, 0); errno != syscall.ETIMEDOUT {
				t.Fatalf("the fsync without an answer: %v", errno)
			}
			if !tc.kept {
				create(t, x.see, "another") // later than what c has seen as it sent the append
				x.trim()
			}
			away.Store(false)
			if errno := h.Fsync(bg, 0); errno != tc.fsync {
				t.Fatalf("the next fsync: %v, want %v", errno, tc.fsync)
			}
			if got := x.content(ino); got != tc.want {
				t.Fatalf("the file: %q, want %q", got, tc.want)
			}
			if tc.fsync == 0 {
				closeH(h, 1)
				return
			}
			// told until it is closed, and nothing of it comes later
			if errno := h.Fsync(bg, 0); errno != syscall.EIO {
				t.Fatalf("one more fsync: %v", errno)
			}
			if _, errno := h.Write(bg, []byte("c;"), 0); errno != syscall.EIO {
				t.Fatalf("a write: %v", errno)
			}
			h2 := openAppend(t, x.c, ino)
			if errno := h.Flush(bg); errno != syscall.EIO {
				t.Fatalf("close: %v", errno)
			}
			closeH(h, 1)
			x.append(h2, "d;")
			if errno := h2.Fsync(bg, 0); errno != 0 {
				t.Fatalf("the file opened anew: %v", errno)
			}
			closeH(h2, 1)
			if got := x.content(ino); got != tc.want+"d;" {
				t.Fatalf("the file: %q, want %q", got, tc.want+"d;")
			}
			if len(x.c.Losses()) != 1 {
				t.Fatalf("reported: %+v", x.c.Losses())
			}
		})
	}
}

// Every request that a new connection sends again names what was known as it was
// sent first: here an unlink, and another mount has made the name anew.
func TestUnlinkSentAgainByANewConnection(t *testing.T) {
	x := newCutOff(t, 20*time.Second)
	create(t, x.see, "f")
	waitFor(t, func() bool { _, e := x.c.call(wire2.Req{Op: wire2.OLookup, Parent: 1, Name: "f"}); return e == 0 })
	x.line.SetDelay(200 * time.Millisecond) // the cut comes before the answer
	x.line.Reset()
	waitFor(t, func() bool { _, e := x.c.call(wire2.Req{Op: wire2.OPing}); return e == 0 })
	got := make(chan syscall.Errno, 1)
	go func() {
		_, errno := x.c.call(wire2.Req{Op: wire2.OUnlink, Parent: 1, Name: "f"})
		got <- errno
	}()
	waitFor(t, func() bool {
		_, e := x.see.call(wire2.Req{Op: wire2.OLookup, Parent: 1, Name: "f"})
		return e == syscall.ENOENT
	})
	x.line.Cut()
	x.line.Reset()
	x.line.SetDelay(0)
	create(t, x.see, "f")
	x.trim()
	x.line.Heal()
	if errno := <-got; errno != syscall.EIO {
		t.Errorf("the unlink: %v, want EIO", errno)
	}
	if _, errno := x.see.call(wire2.Req{Op: wire2.OLookup, Parent: 1, Name: "f"}); errno != 0 {
		t.Errorf("the other mount's file is gone: %v", errno)
	}
}

// A mount is cut off, and what a program saves meanwhile waits in it. None of that
// has been sent: when the line is back after longer than metad keeps records, it
// is as good as new, and nothing of it is given up.
func TestWhatWasNeverSentIsNotForgotten(t *testing.T) {
	for _, op := range []string{"append", "save", "unlink"} {
		for _, when := range []string{"waiting as the line is back", "given up before, and asked for again", "waiting, and then without an answer"} {
			if op == "unlink" && when != "waiting as the line is back" {
				continue // a program hears how it ended, and that was it
			}
			t.Run(op+", "+when, func(t *testing.T) {
				x := newCutOff(t, map[string]time.Duration{"waiting as the line is back": 20 * time.Second}[when]+time.Second)
				ino := create(t, x.see, "f")
				waitFor(t, func() bool {
					_, e := x.c.call(wire2.Req{Op: wire2.OLookup, Parent: 1, Name: "f"})
					return e == 0
				})
				h := openH(t, x.c, ino)
				h.append = op == "append"
				if _, errno := h.Write(bg, []byte("a;"), 0); errno != 0 || h.Fsync(bg, 0) != 0 {
					t.Fatal(errno)
				}
				x.line.Cut()
				x.line.Reset()
				waitFor(t, func() bool { return !x.c.k.connected() })
				done := make(chan syscall.Errno, 1)
				if op == "unlink" {
					go func() {
						_, errno := x.c.call(wire2.Req{Op: wire2.OUnlink, Parent: 1, Name: "f"})
						done <- errno
					}()
				} else {
					if _, errno := h.Write(bg, []byte("b;"), 2); errno != 0 {
						t.Fatal(errno)
					}
					go func() { done <- h.Fsync(bg, 0) }()
				}
				waitFor(t, func() bool {
					x.c.k.pmu.Lock()
					defer x.c.k.pmu.Unlock()
					for _, cl := range x.c.k.inflight {
						switch cl.req.Op {
						case wire2.OAppend, wire2.OPublish, wire2.OUnlink:
							return true
						}
					}
					return false
				})
				create(t, x.see, "another")
				x.trim()
				want := syscall.Errno(0)
				switch when {
				case "given up before, and asked for again":
					if errno := <-done; errno != syscall.ETIMEDOUT {
						t.Fatalf("while it is cut off: %v", errno)
					}
				case "waiting, and then without an answer":
					x.c.testDropPublish.Store(true)
					want = syscall.ETIMEDOUT
				}
				x.line.Heal()
				if when != "given up before, and asked for again" {
					if errno := <-done; errno != want {
						t.Errorf("as the line is back: %v, want %v", errno, want)
					}
				}
				x.c.testDropPublish.Store(false)
				if op == "unlink" {
					if _, errno := x.see.call(wire2.Req{Op: wire2.OLookup, Parent: 1, Name: "f"}); errno != syscall.ENOENT {
						t.Errorf("the file is there still: %v", errno)
					}
					return
				}
				if errno := h.Fsync(bg, 0); errno != 0 {
					t.Errorf("fsync: %v", errno)
				}
				if errno := h.Flush(bg); errno != 0 {
					t.Errorf("close: %v", errno)
				}
				closeH(h, 1)
				if got := x.content(ino); got != "a;b;" {
					t.Errorf("the file: %q, want %q", got, "a;b;")
				}
				if l := x.c.Losses(); len(l) != 0 {
					t.Errorf("reported lost: %+v", l)
				}
			})
		}
	}
}

// A service whose clock is ahead finds the time of every request over. One that is
// sent again is not sent as fast as it goes until the mount's own clock says so too.
func TestASentAgainRequestAtAServiceWhoseClockIsAhead(t *testing.T) {
	r, _, _ := realPair(t, nil)
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	var sent atomic.Int64
	pass := func(from, to net.Conn) {
		defer from.Close()
		defer to.Close()
		for br := bufio.NewReader(from); ; {
			typ, js, data, err := wire.ReadFrame(br)
			if err != nil {
				return
			}
			var m map[string]json.RawMessage
			if typ == wire2.FReq && json.Unmarshal(js, &m) == nil && string(m["op"]) == `"`+wire2.OPublish+`"` {
				sent.Add(1)
				m["dln"] = json.RawMessage("1")
				js, _ = json.Marshal(m)
			}
			if wire.WriteFrame(to, typ, json.RawMessage(js), data) != nil {
				return
			}
		}
	}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			s, err := net.Dial("tcp", r.cfg.Metad)
			if err != nil {
				c.Close()
				continue
			}
			go pass(c, s)
			go pass(s, c)
		}
	}()
	a, err := New(Config{Metad: l.Addr().String(), HTTP: r.cfg.HTTP, Vol: r.cfg.Vol, Cache: t.TempDir(), ID: "ahead", Mountpoint: "/x", ReqTimeout: 3 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	if err := a.Start(); err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	q := wire2.Req{Op: wire2.OPublish, Ino: create(t, r, "f"), Size: 1, Data: []byte("x"), ID: a.k.nextID.Add(1), First: new(wire2.Sent)}
	q.First.Note("0")
	if _, errno := a.call(q); errno != syscall.ETIMEDOUT {
		t.Errorf("the answer: %v, want ETIMEDOUT", errno)
	}
	if n := sent.Load(); n < 3 || n > 10 {
		t.Errorf("sent %d times in 3 s", n)
	}
}

// An append has no answer, and the file is closed. What becomes of it is asked for
// until it is known, and not for ever: not when the file is gone, and ever more
// seldom when the mount may not ask any more.
func TestAnAppendIsNotAskedForForEver(t *testing.T) {
	for _, why := range []syscall.Errno{syscall.ENOENT, syscall.EROFS} {
		t.Run(why.Error(), func(t *testing.T) {
			t.Parallel()
			r, _, _ := realPair(t, nil)
			var tap *callTap
			c := mkLeases(t, r, "c", false, func(c *Client) {
				tap = newCallTap(c)
				c.cfg.ReqTimeout = 500 * time.Millisecond
			})
			ino := create(t, r, "f")
			waitFor(t, func() bool { _, e := c.getattr(ino, true); return e == 0 })
			h := openAppend(t, c, ino)
			if _, errno := h.Write(bg, []byte("a;"), 0); errno != 0 || h.Fsync(bg, 0) != 0 {
				t.Fatal(errno)
			}
			var asked atomic.Int64 // since the close
			var closed atomic.Bool
			tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
				if q.Op != wire2.OAppend && q.Op != wire2.OPublish { // once it is closed it is only asked for
					return send()
				}
				if !closed.Load() {
					q.First.Note(c.knownHead())
					return nil, syscall.ETIMEDOUT
				}
				if asked.Add(1); why == syscall.ENOENT { // the mount has not heard of it yet
					return &wire2.Resp{Errno: wire2.ENOENT}, why
				}
				return &wire2.Resp{Errno: int(why)}, why
			})
			if _, errno := h.Write(bg, []byte("b;"), 2); errno != 0 {
				t.Fatal(errno)
			}
			if errno := h.Flush(bg); errno != syscall.ETIMEDOUT {
				t.Fatalf("the close: %v", errno)
			}
			closed.Store(true)
			closeH(h, 1)
			time.Sleep(13 * time.Second)
			if n, most := asked.Load(), map[syscall.Errno]int64{syscall.ENOENT: 1, syscall.EROFS: 4}[why]; n < 1 || n > most {
				t.Errorf("sent %d more times in 13 s, want at most %d", n, most)
			}
		})
	}
}

// A mount that has a directory to itself keeps the records of what it did there
// (metad TrimOps), but for as long as it has it. One request of its batch is sent
// by itself (sendAround), and has no answer.
func TestRequestOfADirectorysHolderAfterRecordsAreDeleted(t *testing.T) {
	for _, tc := range []struct {
		name    string
		applied bool
		gone    bool // another mount has changed the directory
		mode    uint32
	}{
		{"applied", true, false, 0o600},
		{"not applied", false, false, 0o600},
		{"applied, and the directory is another's", true, true, 0o640},
		{"not applied, and the directory is another's", false, true, 0o640},
	} {
		t.Run(tc.name, func(t *testing.T) {
			x := newCutOff(t, 2*time.Second)
			a, b := x.c, x.see
			out, d := sharedMkdir(t, a, 1, "outside"), sharedMkdir(t, a, 1, "inside")
			fi, errno := a.call(wire2.Req{Op: wire2.OCreate, Parent: out, Name: "f", Mode: 0o644, Excl: true})
			if errno != 0 {
				t.Fatal(errno)
			}
			f := fi.Inode.Ino
			li, errno := a.call(wire2.Req{Op: wire2.OLink, Ino: f, Parent: d, Name: "g"})
			if errno != 0 {
				t.Fatal(errno)
			}
			a.settle(li.Stamp)
			a.requestLease(d, "test")
			waitLease(t, a, d)
			a.mu.Lock()
			a.inodes[f] = li.Inode
			a.mu.Unlock()
			a.setParent(f, d)

			asked := 0
			x.tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
				if q.Op != wire2.OSetattr {
					return send()
				}
				if asked++; asked > 1 {
					return send()
				}
				q.First.Note(a.knownHead())
				if tc.applied {
					if _, errno := send(); errno != 0 {
						t.Errorf("the first time: %v", errno)
					}
				}
				if tc.gone {
					create(t, b, "else")
					if _, errno := b.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "x", Mode: 0o644}); errno != 0 {
						t.Errorf("the other mount in the directory: %v", errno)
					}
				}
				if _, errno := b.call(wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetMtime, Mtime: 5}); errno != 0 {
					t.Errorf("the other mount: %v", errno)
				}
				if tc.gone {
					if _, errno := b.call(wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetMode, Mode: 0o640}); errno != 0 {
						t.Errorf("the other mount: %v", errno)
					}
				}
				x.trim()
				return nil, syscall.ETIMEDOUT
			})
			if tc.gone {
				a.testNoRenew = true
			}
			if _, h, errno := a.leasedSetattr(wire2.Req{Op: wire2.OSetattr, Ino: f, Set: wire2.SetMode, Mode: 0o600}); !h || errno != 0 {
				t.Fatal(h, errno)
			}
			if errno := a.flushFor(d); (errno != 0) != tc.gone {
				t.Errorf("flush: %v", errno)
			}
			if tc.gone {
				waitFor(t, func() bool { return len(a.Losses()) == 1 }) // reported
			} else if len(a.Losses()) > 0 {
				t.Errorf("reported lost: %+v", a.Losses())
			}
			if in, errno := b.getattr(f, true); errno != 0 || in.Mode&0o777 != tc.mode {
				t.Errorf("the mode is %o (%v), want %o", in.Mode&0o777, errno, tc.mode)
			}
			t.Logf("asked %d times", asked)
		})
	}
}

func openAppend(t *testing.T, c *Client, ino uint64) *handle {
	h := openH(t, c, ino)
	h.append = true
	return h
}

// fullStore takes no writes while it is full, and says so at once. A client may
// still connect.
type fullStore struct {
	metad.KV
	full atomic.Bool
}

func (f *fullStore) Update(fn func(metad.Tx) (any, error)) (any, []byte, int, error) {
	if f.full.Load() && !strings.Contains(string(debug.Stack()), ").handshake(") {
		return nil, nil, 1, errors.New("no space left")
	}
	return f.KV.Update(fn)
}

// An append is in the file, and its answer is lost with the connection. It goes out
// again, and now the service fails before it can look for its record. That says
// nothing about the first time: the bytes may not go out as another append.
func TestAnAppendWhoseRepeatFailsIsNotDoneTwice(t *testing.T) {
	for _, tc := range []struct {
		name string
		rec  int
	}{{"placed by the service", 10}, {"published by the mount", appendChunkMax + 10}} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			kv := &fullStore{KV: metad.NewMemKV()}
			x := newCutOffOn(t, 30*time.Second, kv)
			ino := create(t, x.see, "log")
			waitFor(t, func() bool { _, e := x.c.getattr(ino, true); return e == 0 })
			h := openAppend(t, x.c, ino)
			x.append(h, "a;")
			if errno := h.Fsync(bg, 0); errno != 0 {
				t.Fatal(errno)
			}
			x.c.testDropPublish.Store(true)
			go func() {
				for x.c.testDropPublish.Load() {
					time.Sleep(time.Millisecond)
				}
				kv.full.Store(true) // it is done
				x.line.Reset()
			}()
			var failed atomic.Bool
			x.tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
				r, errno := send()
				if kv.full.Load() && errno == syscall.EIO && r != nil && r.Resent && (q.Op == wire2.OAppend || q.Op == wire2.OPublish) {
					failed.Store(true)
					kv.full.Store(false)
				}
				return r, errno
			})
			want := "a;" + strings.Repeat("b", tc.rec-1) + ";"
			x.append(h, want[2:])
			if errno := h.Fsync(bg, 0); errno != 0 {
				t.Errorf("fsync: %v", errno)
			}
			if !failed.Load() {
				t.Fatal("no repeat was answered with an error")
			}
			f, errno := x.see.OpenIno(ino, false)
			if errno != 0 {
				t.Fatal(errno)
			}
			defer f.Close()
			if got, _, err := f.ReadAll(); err != 0 || string(got) != want {
				t.Errorf("the file has %d bytes, want %d (%v)", len(got), len(want), err)
			}
		})
	}
}
