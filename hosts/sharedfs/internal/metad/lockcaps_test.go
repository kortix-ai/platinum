package metad

import (
	"fmt"
	"os"
	"sort"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// One host runs one client per volume for all its sandboxes, so the lock
// bounds of a client (id, epoch) are bounds of the whole host. 100
// sandboxes on one host, each a distinct lock owner holding flocks on 20
// files of its own: every sandbox holds few, the host holds 2,000.
func TestLockCapsHostClient(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("lv", "A", false, "")
	const sandboxes, perBox = 100, 20
	var ws []func() *wire2.Resp
	for s := 0; s < sandboxes; s++ {
		for f := 0; f < perBox; f++ {
			ws = append(ws, a.send(create(root, fmt.Sprintf("s%d-f%d", s, f))))
		}
	}
	inos := make([]uint64, len(ws))
	for i, w := range ws {
		r := w()
		if r.Errno != 0 {
			t.Fatalf("create %d: errno %d", i, r.Errno)
		}
		inos[i] = r.Inode.Ino
	}
	failed := 0
	firstFail := ""
	for s := 0; s < sandboxes; s++ {
		var ls []func() *wire2.RespL
		for f := 0; f < perBox; f++ {
			ls = append(ls, a.sendL(lockReq(inos[s*perBox+f], wire2.LockFlock, "w", 0, 0, uint64(1000+s), false)))
		}
		for f, w := range ls {
			if r := w(); r.Errno != 0 {
				if r.Errno != wire2.ENOLCK {
					t.Fatalf("sandbox %d file %d: errno %d %s", s, f, r.Errno, r.Detail)
				}
				if failed == 0 {
					firstFail = fmt.Sprintf("sandbox %d (holding %d) lock %d of the host: %s", s, f, s*perBox+f+1, r.Detail)
				}
				failed++
			}
		}
	}
	t.Logf("%d sandboxes x %d flocks on one host client: %d granted, %d ENOLCK; first: %s",
		sandboxes, perBox, sandboxes*perBox-failed, failed, firstFail)
	if failed != 0 {
		t.Fatalf("a host whose every sandbox holds %d locks got %d ENOLCK", perBox, failed)
	}
}

// TestLockRenewCost (SFS_LOCK_BENCH=1, best with SFS_PG): the time of one
// client's lock renew as the files it holds locks on grow, and the commit
// latency of another client's creates on the same volume while that renew
// runs back to back.
func TestLockRenewCost(t *testing.T) {
	if os.Getenv("SFS_LOCK_BENCH") == "" {
		t.Skip("needs SFS_LOCK_BENCH=1")
	}
	for _, n := range []int{0, 100, 500, 1024, 2000, 5000, 10000} {
		t.Run(fmt.Sprint(n), func(t *testing.T) { renewCost(t, n) })
	}
}

func renewCost(t *testing.T, n int) {
	e := newEnv(t, nil)
	a := e.dial("lv", "A", false, "")
	b := e.dial("lv", "B", false, "")
	v, _, err := e.s.volume("lv", false)
	if err != nil {
		t.Fatal(err)
	}
	// n files with one flock of A each, written straight to the store (past
	// the bounds a lock request keeps)
	for i := 0; i < n; i += 500 {
		if _, _, _, err := e.kv.Update(func(tx Tx) (any, error) {
			now := time.Now().UnixNano()
			for j := i; j < min(n, i+500); j++ {
				me := &lockEnt{Kind: wire2.LockFlock, Type: wire2.LockWrite, End: 1<<63 - 1, Cid: "A", Ep: "e1", Owner: uint64(j%100 + 1), Exp: now + int64(time.Minute)}
				v.writeLocks(tx, uint64(1<<40+j), []lockEnt{*me}, me, 0)
			}
			return nil, nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	renew := func() time.Duration {
		t0 := time.Now()
		if r := a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}}); r.Errno != 0 {
			t.Fatalf("renew: errno %d %s", r.Errno, r.Detail)
		}
		return time.Since(t0)
	}
	renew()
	var rl []time.Duration
	for i := 0; i < 20; i++ {
		rl = append(rl, renew())
	}
	// B's creates, alone and then with A renewing back to back
	creates := func(tag string, d time.Duration) []time.Duration {
		var lat []time.Duration
		end := time.Now().Add(d)
		for i := 0; time.Now().Before(end); i++ {
			t0 := time.Now()
			b.ok(create(root, fmt.Sprintf("%s-%d", tag, i)))
			lat = append(lat, time.Since(t0))
		}
		return lat
	}
	alone := creates("alone", time.Second)
	var stop atomic.Bool
	var wg sync.WaitGroup
	var during []time.Duration
	wg.Add(1)
	go func() {
		defer wg.Done()
		for !stop.Load() {
			during = append(during, renew())
		}
	}()
	with := creates("with", 2*time.Second)
	stop.Store(true)
	wg.Wait()
	// A's lock and unlock of a file more, one at a time
	var lk []time.Duration
	f := b.ok(create(root, "lockme")).Inode.Ino
	for i := 0; i < 50; i++ {
		t0 := time.Now()
		if r := a.doL(lockReq(f, wire2.LockFlock, "w", 0, 0, 7, false)); r.Errno != 0 {
			break // past the bounds of the code before lock leases
		}
		a.doL(unlockReq(f, wire2.LockFlock, 0, 0, 7))
		lk = append(lk, time.Since(t0))
	}
	t.Logf("locked files %5d: ORenew p50 %v p99 %v | B create alone p50 %v p99 %v max %v | during renews p50 %v p99 %v max %v (%d renews) | A lock+unlock p50 %v",
		n, pct(rl, 50), pct(rl, 99), pct(alone, 50), pct(alone, 99), pct(alone, 100),
		pct(with, 50), pct(with, 99), pct(with, 100), len(during), pct(lk, 50))
}

func pct(d []time.Duration, p int) time.Duration {
	if len(d) == 0 {
		return 0
	}
	s := append([]time.Duration(nil), d...)
	sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
	i := (len(s) - 1) * p / 100
	return s[i].Round(10 * time.Microsecond)
}

// wcountTx counts a transaction's writes.
type wcountTx struct {
	Tx
	writes int
}

func (t *wcountTx) Set(k, v []byte)        { t.writes++; t.Tx.Set(k, v) }
func (t *wcountTx) Clear(k []byte)         { t.writes++; t.Tx.Clear(k) }
func (t *wcountTx) ClearRange(b, e []byte) { t.writes++; t.Tx.ClearRange(b, e) }

// A renew moves the client's lock lease: one key written and one read
// round trip, for 10 locked files as for 2,000.
func TestRenewLocksFlat(t *testing.T) {
	e := newEnv(t, nil)
	a := e.dial("lv", "A", false, "")
	v, _, err := e.s.volume("lv", false)
	if err != nil {
		t.Fatal(err)
	}
	locked := 0
	for _, n := range []int{10, 2000} {
		var ws []func() *wire2.Resp
		for i := locked; i < n; i++ {
			ws = append(ws, a.send(create(root, fmt.Sprintf("f%d", i))))
		}
		var ls []func() *wire2.RespL
		for i, w := range ws {
			r := w()
			if r.Errno != 0 {
				t.Fatalf("create: errno %d", r.Errno)
			}
			ls = append(ls, a.sendL(lockReq(r.Inode.Ino, wire2.LockFlock, "w", 0, 0, uint64(i%100+1), false)))
		}
		for _, w := range ls {
			if r := w(); r.Errno != 0 {
				t.Fatalf("lock: errno %d %s", r.Errno, r.Detail)
			}
		}
		locked = n
		var trips, writes, files int
		_, _, _, err = e.kv.UpdateHi(func(tx Tx) (any, error) {
			wt := &wcountTx{Tx: tx}
			lt := &lazyTx{Tx: wt}
			now := time.Now().UnixNano()
			files = v.renewLocks(lt, "A", "e1", now, now+int64(time.Minute)).files
			trips, writes = lt.trips, wt.writes
			return nil, nil
		})
		if err != nil || files != n {
			t.Fatalf("renew: %d files (%v), want %d", files, err, n)
		}
		if trips > 1 || writes > 1 {
			t.Fatalf("renew of %d locked files: %d read round trips, %d writes; want 1 and 1", n, trips, writes)
		}
	}
}

// A lock held past its own expiry stays held while its client renews, and
// is gone for good once the client stops: a renew after the lease ran out
// does not bring it back, and the client's next lock starts afresh.
func TestLockLeaseExpiry(t *testing.T) {
	const ttl = 800 * time.Millisecond
	e := newEnv(t, func(c *Config) { c.LeaseTTL = ttl })
	a := e.dial("lv", "A", false, "")
	b := e.dial("lv", "B", false, "")
	f := a.ok(create(root, "f")).Inode.Ino
	g := a.ok(create(root, "g")).Inode.Ino
	renew := func(c *tc) {
		if r := c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}}); r.Errno != 0 {
			t.Fatalf("renew: errno %d %s", r.Errno, r.Detail)
		}
	}
	if r := a.doL(lockReq(f, wire2.LockPosix, "w", 0, 0, 1, false)); r.Errno != 0 {
		t.Fatalf("lock: errno %d", r.Errno)
	}
	for i := 0; i < 8; i++ { // 2 TTLs, renewing
		time.Sleep(ttl / 4)
		renew(a)
	}
	if r := b.doL(lockReq(f, wire2.LockPosix, "w", 0, 0, 1, false)); r.Errno != wire2.EAGAIN {
		t.Fatalf("lock held 2 TTLs by a renewing client: B got errno %d, want EAGAIN", r.Errno)
	}
	if r := b.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: f}, LockKind: wire2.LockPosix, LockType: "w", LockOwner: 1, LockTest: true}); r.Lock == nil || time.Until(time.Unix(0, r.Lock.Exp)) <= 0 {
		t.Fatalf("lock test: %+v, want the holder with its lease's expiry", r.Lock)
	}
	time.Sleep(ttl + 200*time.Millisecond) // A stops renewing
	renew(a)                               // too late: not extended
	if r := b.doL(lockReq(f, wire2.LockPosix, "w", 0, 0, 1, false)); r.Errno != 0 {
		t.Fatalf("lock of a lapsed holder's file: errno %d", r.Errno)
	}
	if r := a.doL(lockReq(g, wire2.LockPosix, "w", 0, 0, 1, false)); r.Errno != 0 {
		t.Fatalf("A's next lock: errno %d", r.Errno)
	}
	v, _, _ := e.s.volume("lv", false)
	r, _, _, _ := e.kv.Update(func(tx Tx) (any, error) {
		now := time.Now().UnixNano()
		return v.renewLocks(tx, "A", "e1", now, now+int64(ttl)).files, nil
	})
	if r.(int) != 1 {
		t.Fatalf("A holds locks on %d files after its lease lapsed and it locked one, want 1", r)
	}
	b.doL(unlockReq(f, wire2.LockPosix, 0, 0, 1))
	if r := b.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: f}, LockKind: wire2.LockPosix, LockType: "w", LockOwner: 9, LockTest: true}); r.Lock != nil {
		t.Fatalf("A's lapsed lock came back: %+v", r.Lock)
	}
}

// Entries written before lock leases (own expiry, no lease) are moved onto
// a lease by their client's next renew and stay held while it renews.
func TestLockLeaseAdoptsOldEntries(t *testing.T) {
	const ttl = 800 * time.Millisecond
	e := newEnv(t, func(c *Config) { c.LeaseTTL = ttl })
	a := e.dial("lv", "A", false, "")
	b := e.dial("lv", "B", false, "")
	var inos []uint64
	for i := 0; i < 3; i++ {
		inos = append(inos, a.ok(create(root, fmt.Sprintf("f%d", i))).Inode.Ino)
	}
	v, _, _ := e.s.volume("lv", false)
	if _, _, _, err := e.kv.Update(func(tx Tx) (any, error) {
		exp := time.Now().UnixNano() + int64(ttl)
		for i, ino := range inos { // the old layout: no Gen, no lease, no sums
			me := &lockEnt{Kind: wire2.LockPosix, Type: wire2.LockWrite, End: 1<<63 - 1, Cid: "A", Ep: "e1", Owner: uint64(i + 1), Exp: exp}
			v.writeLocks(tx, ino, []lockEnt{*me}, me, 0)
		}
		return nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 8; i++ {
		time.Sleep(ttl / 4)
		if r := a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}}); r.Errno != 0 {
			t.Fatalf("renew: errno %d", r.Errno)
		}
	}
	for i, ino := range inos {
		if r := b.doL(lockReq(ino, wire2.LockPosix, "w", 0, 0, 1, false)); r.Errno != wire2.EAGAIN {
			t.Fatalf("old entry %d after 2 TTLs of renews: B got errno %d, want EAGAIN", i, r.Errno)
		}
	}
	r, _, _, _ := e.kv.Update(func(tx Tx) (any, error) {
		now := time.Now().UnixNano()
		return v.renewLocks(tx, "A", "e1", now, now+int64(ttl)).files, nil
	})
	if r.(int) != len(inos) {
		t.Fatalf("A holds locks on %d files, want %d", r, len(inos))
	}
}
