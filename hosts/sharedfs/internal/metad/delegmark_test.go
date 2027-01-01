package metad

import (
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A lease holder serving a file's locks (LockDeleg) marks that file only:
// another client's lock on another file under the lease takes no recall;
// one on the marked file recalls the lease (here its holder never answers,
// so it is broken once it expires) and drops the mark. A mark whose lease
// was released is stale, and TrimLocks drops it.
func TestDelegMarkFencesOnlyItsFile(t *testing.T) {
	const ttl = 500 * time.Millisecond
	e := newEnv(t, func(c *Config) { c.LeaseTTL = ttl })
	a := e.dial("lv", "A", false, "")
	b := e.dial("lv", "B", false, "")
	d := a.ok(mkdir(root, "d")).Inode.Ino
	served := a.ok(create(d, "served")).Inode.Ino
	other := a.ok(create(d, "other")).Inode.Ino
	d2 := a.ok(mkdir(root, "d2")).Inode.Ino
	third := a.ok(create(d2, "third")).Inode.Ino
	lr := a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLease, Ino: d}})
	if lr.Errno != 0 {
		t.Fatal(lr.Detail)
	}
	deleg := func(ino, dir, gen uint64) *wire2.RespL {
		return a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLock, Ino: ino}, LockKind: wire2.LockPosix, LockType: wire2.LockWrite,
			LockTest: true, LockDeleg: true, Lease: dir, Gen: gen})
	}
	if r := deleg(served, d, lr.Gen); r.Errno != 0 {
		t.Fatalf("LockDeleg: %d %s", r.Errno, r.Detail)
	}
	v, _, _ := e.s.volume("lv", false)
	if got := lockKeys(t, e, v)["lkd"]; got != 1 {
		t.Fatalf("%d marks, want 1", got)
	}
	// another file under the lease: no recall
	t0 := time.Now()
	if r := b.doL(lockReq(other, wire2.LockPosix, "w", 0, 1, 1, false)); r.Errno != 0 {
		t.Fatalf("b's lock on an unserved file: %d %s", r.Errno, r.Detail)
	}
	if n := e.s.stats.lockRecalls.Load(); n != 0 || time.Since(t0) > ttl/2 {
		t.Fatalf("b's lock on an unserved file recalled %d leases (%v)", n, time.Since(t0))
	}
	// the served file: a recall, then (unanswered) the expired lease is broken
	if r := b.doL(lockReq(served, wire2.LockPosix, "w", 0, 1, 1, false)); r.Errno != 0 {
		t.Fatalf("b's lock on the served file: %d %s", r.Errno, r.Detail)
	}
	if n := e.s.stats.lockRecalls.Load(); n == 0 {
		t.Fatal("b's lock on the served file recalled nothing")
	}
	if got := lockKeys(t, e, v)["lkd"]; got != 0 {
		t.Fatalf("%d marks after the lease was broken, want 0", got)
	}
	// a stale mark (its lease released) is dropped by TrimLocks
	lr = a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OLease, Ino: d2}})
	if lr.Errno != 0 {
		t.Fatal(lr.Detail)
	}
	if r := deleg(third, d2, lr.Gen); r.Errno != 0 {
		t.Fatalf("LockDeleg: %d %s", r.Errno, r.Detail)
	}
	if r := a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlease, Ino: d2}, Gen: lr.Gen}); r.Errno != 0 {
		t.Fatal(r.Detail)
	}
	if got := lockKeys(t, e, v)["lkd"]; got != 1 {
		t.Fatalf("%d marks, want the stale one", got)
	}
	if _, err := TrimLocks(e.kv, e.prefix, "lv", time.Now().UnixNano()); err != nil {
		t.Fatal(err)
	}
	if got := lockKeys(t, e, v)["lkd"]; got != 0 {
		t.Fatalf("%d marks after TrimLocks, want 0", got)
	}
}
