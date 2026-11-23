package metad

import (
	"fmt"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A holder that keeps getting batches through keeps its lease without any
// renew (each committed batch extends it); once it goes silent for longer
// than the TTL (dead, partitioned, SIGSTOPped) the lease expires on time:
// another client's op inside the dir proceeds at once and breaks the row,
// after which the late batch is rejected; with no foreign change the late
// batch reclaims the lease (sticky leases).
func TestBatchesKeepLeaseAliveSilenceExpires(t *testing.T) {
	ttl := 600 * time.Millisecond
	e := newEnv(t, func(c *Config) { c.LeaseTTL, c.Cool = ttl, time.Second })
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	d := a.ok(mkdir(root, "work")).Inode.Ino
	gen := a.mustLease(d)
	ino := a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	t0 := time.Now()
	for i := 0; time.Since(t0) < 4*ttl; i++ {
		c := create(d, fmt.Sprintf("f%d", i))
		c.NewIno = ino
		ino++
		r := a.batch(d, gen, c)
		if r.Errno != 0 {
			t.Fatalf("batch %d at %v (no renews sent): %d %s", i, time.Since(t0), r.Errno, r.Detail)
		}
		if r.Expires <= time.Now().UnixNano() {
			t.Fatalf("batch result carries no extended expiry: %d", r.Expires)
		}
		time.Sleep(ttl / 4)
	}
	// silence longer than the TTL, nobody else touches the dir: the row
	// stays (sticky) and the late batch reclaims it
	time.Sleep(ttl + 300*time.Millisecond)
	c := create(d, "late")
	c.NewIno = ino
	ino++
	if r := a.batch(d, gen, c); r.Errno != 0 {
		t.Fatalf("late batch after silence > TTL with an intact row: errno %d %s, want reclaim", r.Errno, r.Detail)
	}
	// silence again; this time B's op inside the expired lease proceeds at
	// once and breaks the row, and A's late batch is fenced
	time.Sleep(ttl + 300*time.Millisecond)
	start := time.Now()
	if r := b.do(create(d, "from-b")); r.Errno != 0 {
		t.Fatalf("B inside the expired lease: %d %s", r.Errno, r.Detail)
	}
	if d := time.Since(start); d > ttl {
		t.Fatalf("B blocked %v on an already expired lease", d)
	}
	c = create(d, "late2")
	c.NewIno = ino
	if r := a.batch(d, gen, c); r.Errno != wire2.ESTALE {
		t.Fatalf("late batch after a foreign change: errno %d %s, want ESTALE", r.Errno, r.Detail)
	}
}

// Renew keeps a lease alive while a batch is in flight and extends with an
// atomic max: a renew never shortens an expiry a batch set.
func TestRenewIsMonotone(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.LeaseTTL = 2 * time.Second })
	a := e.dial("v", "A", false, "")
	d := a.ok(mkdir(root, "w")).Inode.Ino
	gen := a.mustLease(d)
	v := e.s.vols["v"]
	set := func(x int64) {
		e.kv.Update(func(tx Tx) (any, error) { tx.Set(v.k.lexp(d), leBytes(x)); return nil, nil })
	}
	far := time.Now().Add(time.Hour).UnixNano()
	set(far)
	r := a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}})
	if r.Errno != 0 || len(r.Leases) != 1 || r.Leases[0].Lost {
		t.Fatalf("renew: %+v", r)
	}
	got, _ := e.kv.Read(func(tx Tx) (any, error) { return leInt(must(tx.Get(v.k.lexp(d)))), nil })
	if got.(int64) != far {
		t.Fatalf("renew moved the expiry from %d to %d", far, got)
	}
	a.unlease(d, gen)
	r = a.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}})
	if len(r.Leases) != 0 {
		t.Fatalf("renew after release: %+v", r.Leases)
	}
}
