package metad

import (
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Races between a holder renewing or flushing an expired-but-intact lease
// (sticky leases) and another client's mutation that breaks it, in both
// orders, with the competing transaction committed INSIDE the first one
// (test hooks in lease.go / group.go). The renew is the fast-lane one: an
// older cached read version, the row read with a conflict range, the expiry
// moved with an atomic max. The rule:
//   - break commits first: the renew / batch must see its row gone (Lost /
//     ESTALE); the foreign op succeeded; nothing of the late batch applies.
//   - renew / batch commits first: the break must abort and retry, see a live
//     lease, wait for it (recall, unanswered here) and only break it after it
//     expires again; the holder was never told it lost the lease.
//
// Needs FoundationDB (SFS_FDB=1, -tags fdb): memKV serializes every
// transaction behind one lock, so a transaction cannot be committed inside
// another one there.
func TestStickyLeaseRaces(t *testing.T) {
	if os.Getenv("SFS_FDB") == "" {
		t.Skip("needs FoundationDB: SFS_FDB=1 go test -tags fdb")
	}
	ttl := time.Second
	e := newEnv(t, func(c *Config) { c.LeaseTTL, c.Cool = ttl, 10*time.Millisecond })
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	inos := a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	acreate := func(d uint64, n string) wire2.Req {
		c := create(d, n)
		c.NewIno = inos
		inos++
		return c
	}
	// leased returns a dir under A's lease whose expiry has passed (no
	// renew sent): the row is intact (sticky)
	leased := func(n string) (uint64, uint64) {
		d := a.ok(mkdir(root, n)).Inode.Ino
		gen := a.mustLease(d)
		time.Sleep(ttl + 300*time.Millisecond)
		return d, gen
	}
	once := func(d uint64, f func()) func(uint64) {
		var fired atomic.Bool
		return func(dir uint64) {
			if dir == d && fired.CompareAndSwap(false, true) {
				f()
			}
		}
	}
	lookup := func(d uint64, n string) int {
		return a.do(wire2.Req{Op: wire2.OLookup, Parent: d, Name: n}).Errno
	}
	defer func() { testHookRenewRead, testHookBreak, testHookGroupRead = nil, nil, nil }()

	t.Run("break commits inside renew", func(t *testing.T) {
		d, gen := leased("r1")
		var berr = -1
		testHookRenewRead = once(d, func() { berr = b.do(create(d, "b")).Errno })
		r := a.renew()
		testHookRenewRead = nil
		if berr != 0 {
			t.Fatalf("foreign create on the expired lease: errno %d (hook fired: %v)", berr, berr != -1)
		}
		// renew answers every lease of (client, epoch); one that is absent
		// (the break also cleared the holder's index row) is lost too
		lost := true
		for _, li := range r.Leases {
			if li.Ino == d {
				lost = li.Lost
				if li.Reclaimed {
					t.Fatalf("renew reclaimed a lease another client broke: %+v", li)
				}
			}
		}
		if !lost {
			t.Fatalf("renew that raced a committed break was not told Lost: %+v", r.Leases)
		}
		if x := a.batch(d, gen, acreate(d, "late")); x.Errno != wire2.ESTALE {
			t.Fatalf("batch after the break: errno %d %s, want ESTALE", x.Errno, x.Detail)
		}
		if lookup(d, "late") != wire2.ENOENT || lookup(d, "b") != 0 {
			t.Fatalf("subtree state wrong after the break")
		}
	})

	t.Run("renew commits inside break", func(t *testing.T) {
		d, gen := leased("r2")
		var rr, rb *wire2.RespL
		var t1 time.Time
		testHookBreak = once(d, func() {
			rr = a.renew()
			rb = a.batch(d, gen, acreate(d, "kept"))
			t1 = time.Now()
		})
		br := b.do(create(d, "b"))
		testHookBreak = nil
		if rr == nil {
			t.Fatal("hook did not fire")
		}
		for _, li := range rr.Leases {
			if li.Ino == d && (li.Lost || !li.Reclaimed) {
				t.Fatalf("renew of an intact expired row: %+v, want reclaimed", li)
			}
		}
		if rb.Errno != 0 {
			t.Fatalf("batch right after the reclaiming renew: errno %d %s", rb.Errno, rb.Detail)
		}
		if br.Errno != 0 {
			t.Fatalf("foreign create: errno %d %s", br.Errno, br.Detail)
		}
		if w := time.Since(t1); w < ttl*8/10 {
			t.Fatalf("foreign create broke a lease renewed %v earlier (TTL %v)", w, ttl)
		}
		if lookup(d, "kept") != 0 {
			t.Fatalf("the holder's batch is gone")
		}
		if x := a.batch(d, gen, acreate(d, "late")); x.Errno != wire2.ESTALE {
			t.Fatalf("batch after the later break: errno %d %s, want ESTALE", x.Errno, x.Detail)
		}
	})

	t.Run("break commits inside batch", func(t *testing.T) {
		d, gen := leased("r3")
		var berr = -1
		testHookGroupRead = once(d, func() { berr = b.do(create(d, "b")).Errno })
		x := a.batch(d, gen, acreate(d, "late"))
		testHookGroupRead = nil
		if berr != 0 {
			t.Fatalf("foreign create: errno %d", berr)
		}
		if x.Errno != wire2.ESTALE {
			t.Fatalf("batch that raced a committed break: errno %d %s, want ESTALE", x.Errno, x.Detail)
		}
		if lookup(d, "late") != wire2.ENOENT {
			t.Fatalf("a fenced batch applied")
		}
	})

	t.Run("batch commits inside break", func(t *testing.T) {
		d, gen := leased("r4")
		var rb *wire2.RespL
		var t1 time.Time
		testHookBreak = once(d, func() {
			rb = a.batch(d, gen, acreate(d, "kept"))
			t1 = time.Now()
		})
		br := b.do(create(d, "b"))
		testHookBreak = nil
		if rb == nil || rb.Errno != 0 {
			t.Fatalf("batch on an intact expired row: %+v", rb)
		}
		if br.Errno != 0 {
			t.Fatalf("foreign create: errno %d %s", br.Errno, br.Detail)
		}
		if w := time.Since(t1); w < ttl*8/10 {
			t.Fatalf("foreign create broke a lease a batch renewed %v earlier (TTL %v)", w, ttl)
		}
		if lookup(d, "kept") != 0 {
			t.Fatalf("the holder's batch is gone")
		}
	})
}
