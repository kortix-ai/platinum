package client2

import (
	"fmt"
	"math"
	"math/rand"
	"net"
	"os"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Locks across a metad failover, on a real Postgres store (SFS_PG_LOCKFO =
// DSN of a scratch database; the schema is created). Two metads serve one
// volume, each with its own store connections (a lock row's change made
// through one reaches a waiter on the other through the store's watch). A
// metad is killed by closing its listeners and connections and then its
// store connections, as a dead process leaves them. The lock lease is short
// (lockFoTTL) so a lock whose renewals stopped would expire inside the test.

const lockFoTTL = 3 * time.Second

var lockFoEnvOnce sync.Once

type lockFoEnv struct {
	t        *testing.T
	kv       []metad.KV
	srv      []*metad.Server
	ops, htp []string
	vol      string
}

func newLockFoEnv(t *testing.T) *lockFoEnv {
	dsn := os.Getenv("SFS_PG_LOCKFO")
	if dsn == "" {
		t.Skip("needs SFS_PG_LOCKFO (DSN of a scratch Postgres database with an empty schema sharedfs)")
	}
	// set once, never restored: goroutines of an earlier env's store
	// (stats logger, watcher) may still read the environment
	lockFoEnvOnce.Do(func() {
		os.Setenv("SFS_PG_CREATE", "1")
		for k, v := range map[string]string{"SFS_PG_CONNS": "6", "SFS_PG_HICONNS": "2"} { // a shared test server
			if os.Getenv(k) == "" {
				os.Setenv(k, v)
			}
		}
	})
	e := &lockFoEnv{t: t, vol: "fo"}
	prefix := fmt.Sprintf("sfslk%d", time.Now().UnixNano())
	for i := 0; i < 2; i++ {
		kv, err := metad.OpenKV("pg", dsn)
		if err != nil {
			t.Fatal(err)
		}
		cfg := metad.DefaultConfig()
		cfg.Prefix, cfg.Chunks, cfg.Fsync = prefix, t.TempDir(), false
		cfg.LeaseTTL = lockFoTTL
		s, err := metad.New(cfg, kv)
		if err != nil {
			t.Fatal(err)
		}
		ol, _ := net.Listen("tcp", "127.0.0.1:0")
		hl, _ := net.Listen("tcp", "127.0.0.1:0")
		s.Serve(ol, hl)
		e.kv, e.srv = append(e.kv, kv), append(e.srv, s)
		e.ops, e.htp = append(e.ops, ol.Addr().String()), append(e.htp, hl.Addr().String())
	}
	t.Cleanup(func() {
		for i := range e.srv {
			e.kill(i)
		}
	})
	return e
}

// kill: metad i dies (idempotent).
func (e *lockFoEnv) kill(i int) {
	if e.srv[i] == nil {
		return
	}
	e.srv[i].Close()
	e.srv[i] = nil
	kv := e.kv[i]
	done := make(chan struct{})
	go func() { kv.Close(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		e.t.Logf("metad %d: store connections still closing after 5s", i)
	}
}

// client: a mount whose first metad is metad `first` (its id is chosen so
// the failover list starts there).
func (e *lockFoEnv) client(name string, first int) *Client {
	id := name
	for n := 0; wire.StartIndex(id, 2) != first; n++ {
		id = fmt.Sprintf("%s%d", name, n)
	}
	c, err := New(Config{Metad: e.ops[0] + "," + e.ops[1], HTTP: e.htp[0] + "," + e.htp[1], Vol: e.vol,
		Cache: e.t.TempDir(), ID: id, Mountpoint: "/x", ReqTimeout: 2 * time.Second})
	if err != nil {
		e.t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		e.t.Fatal(err)
	}
	e.t.Cleanup(c.Close)
	return c
}

var (
	flockAll = func(typ uint32) *fuse.FileLock { return &fuse.FileLock{Start: 0, End: math.MaxUint64, Typ: typ} }
	rng      = func(s, e uint64, typ uint32) *fuse.FileLock { return &fuse.FileLock{Start: s, End: e, Typ: typ} }
)

// holder: who metad says holds a conflicting lock (as seen by probe).
func holder(t *testing.T, probe *Client, ino, owner uint64, lk *fuse.FileLock, flags uint32) *wire2.LockInfo {
	t.Helper()
	kind, _ := lockKind(flags)
	start, ln := lockRange(lk)
	r, errno := probe.callL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: ino}, LockKind: kind, LockType: wire2.LockWrite,
		LockStart: start, LockLen: ln, LockOwner: owner, LockTest: true})
	if errno != 0 && errno != syscall.EAGAIN {
		t.Fatalf("lock test: %v", errno)
	}
	if r == nil {
		return nil
	}
	return r.Lock
}

type grant struct {
	at    time.Time
	errno syscall.Errno
}

func blockingLock(c *Client, ino, owner uint64, lk *fuse.FileLock, flags uint32) <-chan grant {
	ch := make(chan grant, 1)
	go func() {
		errno := c.setlk(bg, ino, owner, lk, flags, true)
		ch <- grant{time.Now(), errno}
	}()
	return ch
}

// stall: how long until c is answered again after its metad died.
func stall(t *testing.T, c *Client, ino uint64, from time.Time) time.Duration {
	t.Helper()
	waitUntil(t, 3*lockFoTTL, func() bool {
		_, errno := c.call(wire2.Req{Op: wire2.OGetattr, Ino: ino})
		return errno == 0
	})
	return time.Since(from)
}

// lockKeepsOwner: A (on metad 0) holds lk, B (on metad 1) waits for a
// conflicting lock; metad 0 dies. A stays the owner past several lease
// TTLs (its renewals go through metad 1), B is granted only after A's
// unlock, and promptly.
func lockKeepsOwner(t *testing.T, flags uint32, aLk, bLk, bOther *fuse.FileLock) {
	e := newLockFoEnv(t)
	a, b := e.client("A", 0), e.client("B", 1)
	probe := e.client("P", 1)
	ino, errno := a.LibCreateFile(1, "lockfile", []byte("x"))
	if errno != 0 {
		t.Fatal(errno)
	}
	if errno := a.setlk(bg, ino, 1, aLk, flags, false); errno != 0 {
		t.Fatalf("A lock: %v", errno)
	}
	bGot := blockingLock(b, ino, 2, bLk, flags)
	time.Sleep(300 * time.Millisecond)
	select {
	case g := <-bGot:
		t.Fatalf("B granted while A holds the lock: %v", g.errno)
	default:
	}
	before := holder(t, probe, ino, 9, aLk, flags)
	if before == nil || before.Cid != a.cfg.ID {
		t.Fatalf("holder before the kill: %+v, want %s", before, a.cfg.ID)
	}

	kill := time.Now()
	e.kill(0)
	st := stall(t, a, ino, kill)
	t.Logf("A answered again %v after its metad died", st.Round(time.Millisecond))

	if bOther != nil { // a range not overlapping A's: granted at once
		t0 := time.Now()
		if errno := b.setlk(bg, ino, 2, bOther, flags, false); errno != 0 {
			t.Fatalf("B's non-overlapping range: %v", errno)
		}
		t.Logf("B's non-overlapping range granted in %v", time.Since(t0).Round(time.Millisecond))
	}

	// hold through 2.5 lease TTLs after the kill: without renewals through
	// metad 1, A's lock would have expired and B been granted
	var lastExp int64
	for end := kill.Add(lockFoTTL * 5 / 2); time.Now().Before(end); time.Sleep(250 * time.Millisecond) {
		select {
		case g := <-bGot:
			t.Fatalf("B granted (%v) %v after A's metad died, while A still holds the lock", g.errno, g.at.Sub(kill))
		default:
		}
		h := holder(t, probe, ino, 9, aLk, flags)
		if h == nil || h.Cid != a.cfg.ID {
			t.Fatalf("%v after the kill metad says the holder is %+v, want A (%s)", time.Since(kill), h, a.cfg.ID)
		}
		lastExp = h.Exp
	}
	if exp := time.Unix(0, lastExp); exp.Before(kill.Add(lockFoTTL * 3 / 2)) {
		t.Fatalf("A's lock expiry %v after the kill: renewals did not continue through metad 1", exp.Sub(kill))
	} else {
		t.Logf("A's lock renewed through metad 1: expiry now kill+%v", exp.Sub(kill).Round(time.Millisecond))
	}

	un := *aLk
	un.Typ = fUnlck
	if errno := a.setlk(bg, ino, 1, &un, flags, false); errno != 0 {
		t.Fatalf("A unlock: %v", errno)
	}
	unlocked := time.Now()
	select {
	case g := <-bGot:
		if g.errno != 0 {
			t.Fatalf("B's lock: %v", g.errno)
		}
		t.Logf("B granted %v after A's unlock returned", g.at.Sub(unlocked).Round(time.Millisecond))
		if g.at.Sub(unlocked) > time.Second {
			t.Fatalf("B granted %v after A's unlock: not prompt", g.at.Sub(unlocked))
		}
	case <-time.After(lockFoTTL * 2):
		t.Fatalf("B not granted %v after A's unlock", lockFoTTL*2)
	}
	if h := holder(t, probe, ino, 9, bLk, flags); h == nil || h.Cid != b.cfg.ID {
		t.Fatalf("holder after the hand-over: %+v, want B (%s)", h, b.cfg.ID)
	}
}

func TestLockFailoverFlockKeepsOwner(t *testing.T) {
	lockKeepsOwner(t, fuse.FUSE_LK_FLOCK, flockAll(fWrlck), flockAll(fWrlck), nil)
}

func TestLockFailoverPosixKeepsOwner(t *testing.T) {
	lockKeepsOwner(t, 0, rng(0, 99, fWrlck), rng(50, 59, fWrlck), rng(200, 299, fWrlck))
}

// A waiter whose own metad dies mid-wait keeps waiting (its request is
// resent to the other metad) and is granted when the holder releases.
func TestLockFailoverWaiterOwnMetadDies(t *testing.T) {
	for _, tc := range []struct {
		name  string
		flags uint32
		lk    *fuse.FileLock
	}{{"flock", fuse.FUSE_LK_FLOCK, flockAll(fWrlck)}, {"posix", 0, rng(0, 0, fWrlck)}} {
		t.Run(tc.name, func(t *testing.T) {
			e := newLockFoEnv(t)
			a, b := e.client("A", 1), e.client("B", 0) // holder on metad 1, waiter on metad 0
			ino, errno := a.LibCreateFile(1, "lockfile", []byte("x"))
			if errno != 0 {
				t.Fatal(errno)
			}
			if errno := a.setlk(bg, ino, 1, tc.lk, tc.flags, false); errno != 0 {
				t.Fatal(errno)
			}
			bGot := blockingLock(b, ino, 2, tc.lk, tc.flags)
			time.Sleep(500 * time.Millisecond) // B's request is held at metad 0
			kill := time.Now()
			e.kill(0)
			t.Logf("B answered again %v after its metad died", stall(t, b, ino, kill).Round(time.Millisecond))
			select {
			case g := <-bGot:
				t.Fatalf("B's wait ended (%v) when its metad died, A still holding", g.errno)
			case <-time.After(lockFoTTL * 3 / 2):
			}
			un := *tc.lk
			un.Typ = fUnlck
			if errno := a.setlk(bg, ino, 1, &un, tc.flags, false); errno != 0 {
				t.Fatalf("A unlock: %v", errno)
			}
			unlocked := time.Now()
			select {
			case g := <-bGot:
				if g.errno != 0 {
					t.Fatalf("B's lock: %v", g.errno)
				}
				t.Logf("B granted %v after A's unlock", g.at.Sub(unlocked).Round(time.Millisecond))
				if g.at.Sub(unlocked) > time.Second {
					t.Fatalf("B granted %v after A's unlock: a lost wakeup", g.at.Sub(unlocked))
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("B not granted 5s after A's unlock: lost wakeup")
			}
		})
	}
}

// A metad killed while lock and unlock requests are in flight: two mounts
// (one on each metad) take and drop one flock in a loop, a third mount
// checks at every grant that it is the only holder; metad 0 dies at a
// random moment. Never two holders, both mounts keep going on metad 1, and
// after both stop the lock is free (nothing orphaned in the store).
func TestLockFailoverKillMidRequest(t *testing.T) {
	trials := 4
	for trial := 0; trial < trials; trial++ {
		t.Run(fmt.Sprint(trial), func(t *testing.T) {
			e := newLockFoEnv(t)
			cs := []*Client{e.client("A", 0), e.client("B", 1)}
			probe := e.client("P", 1)
			ino, errno := cs[0].LibCreateFile(1, "lockfile", []byte("x"))
			if errno != 0 {
				t.Fatal(errno)
			}
			lk := flockAll(fWrlck)
			un := flockAll(fUnlck)
			var inside atomic.Int32
			var grants [2]atomic.Int64
			var bad atomic.Value
			stop := make(chan struct{})
			var wg sync.WaitGroup
			for i, c := range cs {
				wg.Add(1)
				go func(i int, c *Client) {
					defer wg.Done()
					for {
						select {
						case <-stop:
							return
						default:
						}
						if errno := c.setlk(bg, ino, uint64(i+1), lk, fuse.FUSE_LK_FLOCK, true); errno != 0 {
							bad.CompareAndSwap(nil, fmt.Sprintf("client %d lock: %v", i, errno))
							return
						}
						if n := inside.Add(1); n != 1 {
							bad.CompareAndSwap(nil, fmt.Sprintf("two holders at once (client %d granted while %d inside)", i, n-1))
						}
						grants[i].Add(1)
						time.Sleep(time.Duration(rand.Intn(3)) * time.Millisecond)
						inside.Add(-1)
						if errno := c.setlk(bg, ino, uint64(i+1), un, fuse.FUSE_LK_FLOCK, false); errno != 0 {
							bad.CompareAndSwap(nil, fmt.Sprintf("client %d unlock: %v", i, errno))
							return
						}
					}
				}(i, c)
			}
			time.Sleep(time.Duration(300+rand.Intn(700)) * time.Millisecond)
			g0 := [2]int64{grants[0].Load(), grants[1].Load()}
			e.kill(0)
			killAt := time.Now()
			time.Sleep(lockFoTTL * 2)
			close(stop)
			wg.Wait()
			if v := bad.Load(); v != nil {
				t.Fatal(v)
			}
			after := [2]int64{grants[0].Load() - g0[0], grants[1].Load() - g0[1]}
			t.Logf("grants before the kill %v, in the %v after it %v", g0, time.Since(killAt).Round(time.Millisecond), after)
			if after[0] == 0 || after[1] == 0 {
				t.Fatalf("a mount took no lock after the kill: %v", after)
			}
			if h := holder(t, probe, ino, 9, lk, fuse.FUSE_LK_FLOCK); h != nil {
				t.Fatalf("lock still held after both mounts unlocked: %+v", h)
			}
			if errno := probe.setlk(bg, ino, 9, lk, fuse.FUSE_LK_FLOCK, false); errno != 0 {
				t.Fatalf("free lock not grantable: %v", errno)
			}
		})
	}
}
