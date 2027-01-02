package client2

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// oldMetad stands before the metad at addr and has it be one from before: it
// neither looks at the lock a publish names nor knows OLockEnd.
func oldMetad(t *testing.T, addr string) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	pass := func(from, to net.Conn) {
		defer from.Close()
		defer to.Close()
		for br := bufio.NewReader(from); ; {
			typ, js, data, err := wire.ReadFrame(br)
			if err != nil {
				return
			}
			var m map[string]json.RawMessage
			if (typ == wire2.FReq || typ == wire2.FHelloOK) && json.Unmarshal(js, &m) == nil {
				delete(m, "hv")
				delete(m, "hg")
				if string(m["op"]) == `"`+wire2.OLockEnd+`"` {
					m["op"] = json.RawMessage(`"unheard of"`)
				}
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
			s, err := net.Dial("tcp", addr)
			if err != nil {
				c.Close()
				continue
			}
			go pass(c, s)
			go pass(s, c)
		}
	}()
	return l.Addr().String()
}

// A metad from before puts what it is sent in the file, whatever lock the sender
// has lost. So a mount that may have lost its lock does not have it do that: the
// program is told that its bytes are gone, and another's stay. While it has the
// lock all is as ever.
func TestBytesUnderALockBesideAnOlderMetad(t *testing.T) {
	for _, size := range []int{100, 200 << 10} {
		for _, when := range []string{"saved while it has the lock", "saved when it is back", "sent while it is cut off"} {
			for _, changed := range []bool{true, false} {
				t.Run(fmt.Sprintf("%d bytes, %s, changed by another %v", size, when, changed), func(t *testing.T) {
					e := newLockHost(t, func(c *metad.Config) { c.LeaseTTL = 2 * time.Second })
					old := *e
					old.ops = oldMetad(t, e.ops)
					a, px := old.host("hostA", true)
					b, _ := e.host("hostB", false)
					want := bytes.Repeat([]byte("."), size)
					ino, errno := b.LibCreateFile(1, "f", want)
					if errno != 0 || b.flushFor(ino) != 0 {
						t.Fatal(errno)
					}
					h, hb := openH(t, a, ino), openH(t, b, ino)
					if _, errno := h.Read(bg, make([]byte, size), 0); errno != 0 {
						t.Fatal(errno)
					}
					if errno := h.Setlkw(bg, 1, posixW(0, 9), 0); errno != 0 {
						t.Fatal(errno)
					}
					if errno := hwrite(h, "AAAA"); errno != 0 {
						t.Fatal(errno)
					}
					var saved chan syscall.Errno
					save := func() {
						saved = make(chan syscall.Errno, 1)
						go func() { saved <- h.Flush(bg) }()
					}
					if when == "saved while it has the lock" {
						if errno := h.Fsync(bg, 0); errno != 0 {
							t.Fatalf("the save: %v", errno)
						}
						if errno := h.Setlk(bg, 1, posixU(0, 9), 0); errno != 0 {
							t.Fatalf("the unlock: %v", errno)
						}
						copy(want, "AAAA")
					} else {
						gone := crash(px, false)
						if when == "sent while it is cut off" {
							save()
						}
						time.Sleep(time.Until(gone.Add(e.ttl + time.Second)))
					}
					if changed {
						if errno := hb.Setlkw(bg, 2, posixW(0, 9), 0); errno != 0 {
							t.Fatal(errno)
						}
						if _, errno := hb.Write(bg, []byte("BB"), 1); errno != 0 {
							t.Fatal(errno)
						}
						if errno := hb.Setlk(bg, 2, posixU(0, 9), 0); errno != 0 {
							t.Fatal(errno)
						}
						copy(want[1:], "BB")
					}
					if when != "saved while it has the lock" {
						px.Heal()
						if saved == nil {
							save()
						}
						if errno := <-saved; errno != syscall.EIO {
							t.Errorf("the save without the lock: %v, want EIO", errno)
						}
						if n := len(a.Losses()); n != 1 {
							t.Errorf("reported lost %d times", n)
						}
					}
					got := make([]byte, size+10)
					for _, c := range []*Client{a, b} {
						fd, err := c.file(ino)
						if err != nil {
							t.Fatal(err)
						}
						var n int
						for end := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
							if n, err = fd.read(got, 0); err != nil {
								t.Fatal(err)
							}
							if bytes.Equal(got[:n], want) || time.Now().After(end) {
								break
							}
						}
						if !bytes.Equal(got[:n], want) {
							t.Errorf("%s reads %d bytes, %q, want %d, %q", c.cfg.ID, n, got[:10], len(want), want[:10])
						}
					}
				})
			}
		}
	}
}

// Nor is a byte refused whose lock stands. Two locks this mount has for sure, but
// does not find among those that metad granted to the open file: one it serves
// itself under the directory's lease, of a file that is saved at metad all the
// same (it has two names), and one that outlives the open file that took it for a
// moment, until the kernel's pages are here (releaseLater).
func TestALockThatStandsBesideAnOlderMetad(t *testing.T) {
	for _, size := range []int{100, 200 << 10} {
		for _, how := range []string{"served here", "the open file is closed"} {
			t.Run(fmt.Sprintf("%d bytes, %s", size, how), func(t *testing.T) {
				e := newLockHost(t)
				old := *e
				old.ops = oldMetad(t, e.ops)
				a, _ := old.host("hostA", false)
				b, _ := e.host("hostB", false)
				d := sharedMkdir(t, a, 1, "d")
				want := bytes.Repeat([]byte("."), size)
				ino, errno := a.LibCreateFile(d, "f", want)
				if errno != 0 || a.flushFor(ino) != 0 {
					t.Fatal(errno)
				}
				served := how == "served here"
				if served {
					if _, errno := a.linkEntry(ino, d, "g"); errno != 0 {
						t.Fatal(errno)
					}
					a.requestLease(d, "test")
					waitLease(t, a, d)
				}
				h := openH(t, a, ino)
				if errno := h.Setlkw(bg, 1, flockW, fuse.FUSE_LK_FLOCK); errno != 0 {
					t.Fatal(errno)
				}
				if h.served.Load() != served {
					t.Fatalf("the lock is served under the directory's lease: %v", !served)
				}
				if errno := hwrite(h, "AAAA"); errno != 0 {
					t.Fatal(errno)
				}
				copy(want, "AAAA")
				if served {
					if errno := h.Fsync(bg, 0); errno != 0 {
						t.Errorf("fsync: %v", errno)
					}
				}
				h.Release(bg)
				if n := a.Losses(); len(n) != 0 {
					t.Errorf("reported lost: %+v", n)
				}
				if errno := a.flushFor(ino); errno != 0 {
					t.Fatal(errno)
				}
				in, errno := b.getattrAt(ino, true, true)
				if errno != 0 {
					t.Fatal(errno)
				}
				fd, err := b.file(ino)
				if err != nil {
					t.Fatal(err)
				}
				fd.observe(in)
				got := make([]byte, size+10)
				if n, err := fd.read(got, 0); err != nil || !bytes.Equal(got[:n], want) {
					t.Errorf("another mount reads %d bytes, %q, %v, want %d, %q", n, got[:6], err, size, want[:6])
				}
			})
		}
	}
}

// A metad from before cannot say what a lock request took that ended without an
// answer, or whose program is told no. Nobody is left to wait for that lock.
func TestALockNobodyHasBesideAnOlderMetad(t *testing.T) {
	r, _, _ := realPair(t, nil)
	var tap *callTap
	a := mkLeases(t, r, "w", false, func(c *Client) {
		c.cfg.Metad = oldMetad(t, r.cfg.Metad)
		c.cfg.ReqTimeout = 2 * time.Second
		tap = newCallTap(c)
	})
	for i, x := range []struct {
		name   string
		had    *fuse.FileLock // before
		silent bool           // the request has no answer; else what comes before the grant fails
		twice  bool           // it was sent twice, and the answer is the one of a copy that was refused
		lost   bool
	}{
		{"nothing held, no answer", nil, true, false, false},
		{"nothing held, sent twice", nil, false, true, false},
		{"another range held, sent twice", posixW(20, 29), false, true, false},
		{"nothing held", nil, false, false, false},
		{"another range held", posixW(20, 29), false, false, false},
		{"a read lock held there", &fuse.FileLock{Typ: fRdlck, End: 4}, false, false, true},
	} {
		t.Run(x.name, func(t *testing.T) {
			ino, errno := r.LibCreateFile(1, fmt.Sprint("f", i), []byte("x"))
			if errno != 0 {
				t.Fatal(errno)
			}
			h, plain := openH(t, a, ino), openH(t, a, ino)
			if x.had != nil {
				if errno := h.Setlk(bg, 1, x.had, 0); errno != 0 {
					t.Fatal(errno)
				}
			}
			var refuse atomic.Bool
			tap.onCall(func(q *wire2.Req, send func() (*wire2.Resp, syscall.Errno)) (*wire2.Resp, syscall.Errno) {
				if q.Op == wire2.OPublish && refuse.Load() {
					return nil, syscall.EIO
				}
				return send()
			})
			tap.onCallL(func(q wire2.ReqL, send func(wire2.ReqL) (*wire2.RespL, syscall.Errno)) (*wire2.RespL, syscall.Errno) {
				a, errno := send(q)
				if q.Op == wire2.OLock && x.silent && refuse.Load() {
					return nil, syscall.ETIMEDOUT
				}
				if q.Op == wire2.OLock && x.twice && refuse.Load() {
					return &wire2.RespL{Resp: wire2.Resp{Errno: wire2.EAGAIN, Resent: true}}, syscall.EAGAIN
				}
				return a, errno
			})
			if !x.silent && !x.twice { // unsaved bytes, and a change by another that the grant has to look at
				if errno := hwrite(plain, "abc"); errno != 0 {
					t.Fatal(errno)
				}
				hr := openH(t, r, ino)
				if errno := hwrite(hr, "zzzz"); errno != 0 || hr.Fsync(bg, 0) != 0 {
					t.Fatal(errno)
				}
			}
			refuse.Store(true)
			if errno := h.Setlk(bg, 1, posixW(0, 9), 0); errno == 0 {
				t.Fatal("the lock is granted")
			}
			refuse.Store(false)
			errno = syscall.EAGAIN
			for end := time.Now().Add(3 * time.Second); errno == syscall.EAGAIN && time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
				errno = r.setlk(bg, ino, 2, posixW(0, 9), 0, false)
			}
			if errno != 0 {
				t.Errorf("another mount's lock there: %v", errno)
			}
			if errno := r.setlk(bg, ino, 2, posixW(20, 29), 0, false); (errno == syscall.EAGAIN) != strings.HasPrefix(x.name, "another range held") {
				t.Errorf("another mount's lock on the other range: %v", errno)
			}
			r.dropLocks(ino, 2, "p")
			want := map[bool]syscall.Errno{true: syscall.EIO}[x.lost]
			if errno := h.Setlk(bg, 1, posixW(0, 9), 0); errno != want {
				t.Errorf("the next lock: %v, want %v", errno, want)
			}
			closeH(h, 1)
			if errno := r.setlk(bg, ino, 2, posixW(0, 99), 0, false); errno != 0 {
				t.Errorf("another mount's lock on all when the file is closed: %v", errno)
			}
		})
	}
}
