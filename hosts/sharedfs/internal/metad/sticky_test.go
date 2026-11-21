package metad

import (
	"bufio"
	"encoding/json"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Sticky leases (lease.go): an expired lease survives until another client
// changes its subtree; the holder may then still commit (and re-extends it).

func (c *tc) renew() *wire2.RespL { return c.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}}) }

func TestStickyLeaseReclaimedWhenUntouched(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.LeaseTTL, c.Cool = 400*time.Millisecond, time.Second })
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	d := a.ok(mkdir(root, "w")).Inode.Ino
	gen := a.mustLease(d)
	first := a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	time.Sleep(700 * time.Millisecond) // expired: A was partitioned
	// reads by others proceed (no recall wait) and do not break the lease
	t0 := time.Now()
	b.errno(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "x"}, wire2.ENOENT)
	b.ok(wire2.Req{Op: wire2.OReaddir, Ino: d})
	if time.Since(t0) > 300*time.Millisecond {
		t.Fatalf("reads of an expired lease waited %v", time.Since(t0))
	}
	cr := create(d, "late")
	cr.NewIno = first
	br := a.batch(d, gen, cr)
	if br.Errno != 0 || br.Expires == 0 {
		t.Fatalf("batch on an expired but untouched lease: %+v", br)
	}
	if rn := a.renew(); len(rn.Leases) != 1 || rn.Leases[0].Lost {
		t.Fatalf("renew after reclaim %+v", rn.Leases)
	}
	b.ok(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "late"})
	// renew also reclaims
	time.Sleep(700 * time.Millisecond)
	rn := a.renew()
	if len(rn.Leases) != 1 || rn.Leases[0].Lost || !rn.Leases[0].Reclaimed {
		t.Fatalf("renew of an expired untouched lease %+v", rn.Leases)
	}
	// and the lease is live again: B's mutation recalls A
	done := make(chan *wire2.Resp, 1)
	go func() { done <- b.do(create(d, "fromB")) }()
	select {
	case rc := <-a.rcall:
		if rc.Ino != d {
			t.Fatalf("recall %+v", rc)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no recall: the reclaimed lease is not live")
	}
	a.unlease(d, gen)
	if r := <-done; r.Errno != 0 {
		t.Fatalf("B create: %+v", r)
	}
}

func TestStickyLeaseBrokenByForeignChange(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.LeaseTTL, c.Cool = 400*time.Millisecond, 0 })
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	d := a.ok(mkdir(root, "w")).Inode.Ino
	sub := a.ok(mkdir(d, "sub")).Inode.Ino
	gen := a.mustLease(d)
	first := a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	time.Sleep(700 * time.Millisecond)
	// B changes something deep inside A's (expired) subtree
	b.ok(create(sub, "b1"))
	cr := create(d, "late")
	cr.NewIno = first
	if br := a.batch(d, gen, cr); br.Errno != wire2.ESTALE {
		t.Fatalf("stale batch after a foreign change: %+v", br)
	}
	b.errno(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "late"}, wire2.ENOENT)
	// the broken lease is gone from A's renew (the holder treats a lease
	// missing from the answer as lost)
	if rn := a.renew(); len(rn.Leases) != 0 && !rn.Leases[0].Lost {
		t.Fatalf("renew after break %+v", rn.Leases)
	}
}

func TestStickyLeaseBrokenByGrant(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.LeaseTTL, c.Cool = 400*time.Millisecond, 0 })
	a := e.dial("v", "A", false, "")
	b := e.dial("v", "B", false, "")
	top := a.ok(mkdir(root, "top")).Inode.Ino
	d := a.ok(mkdir(top, "w")).Inode.Ino
	sub := a.ok(mkdir(d, "sub")).Inode.Ino
	first := a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	for i, other := range []uint64{sub, top} { // descendant grant, then ancestor grant
		gen := a.mustLease(d)
		time.Sleep(700 * time.Millisecond)
		bg := b.mustLease(other)
		cr := create(d, "late")
		cr.NewIno = first + uint64(i)
		if br := a.batch(d, gen, cr); br.Errno != wire2.ESTALE {
			t.Fatalf("case %d: batch after another client's grant: %+v", i, br)
		}
		b.unlease(other, bg)
	}
}

// A restarted client (new epoch) replays its previous process's journal.
func TestReclaimEpochReplay(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.LeaseTTL, c.Cool = 400*time.Millisecond, 0 })
	a := e.dial("v", "A", false, "")
	d := a.ok(mkdir(root, "w")).Inode.Ino
	gen := a.mustLease(d)
	first := a.ok(wire2.Req{Op: wire2.OAllocInos}).First
	a.nc.Close() // the process dies
	time.Sleep(700 * time.Millisecond)
	a2 := dialEp(t, e.ops, "v", "A", "e2")
	cr := create(d, "replayed")
	cr.NewIno = first
	q := wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch, ID: 777}, Lease: d, Gen: gen, Ops: []wire2.Req{cr}, ReclaimEp: "e1"}
	if br := a2.doLID(q); br.Errno != 0 {
		t.Fatalf("replay with the old epoch: %+v", br)
	}
	// the same request id again (the old process may have sent it): replayed
	if br := a2.doLID(q); br.Errno != 0 || br.Detail != "replayed" {
		t.Fatalf("resend: %+v", br)
	}
	// without ReclaimEp the new epoch does not own the lease
	if br := a2.batch(d, gen, create(d, "x")); br.Errno != wire2.ESTALE {
		t.Fatalf("batch as the new epoch: %+v", br)
	}
	a2.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlease, Ino: d}, Gen: gen, ReclaimEp: "e1"})
	a2.ok(wire2.Req{Op: wire2.OLookup, Parent: d, Name: "replayed"})
	if g := a2.lease(d); g.Errno != 0 || g.Gen != gen+1 {
		t.Fatalf("lease after the replayed release: %+v", g)
	}
	if r := a2.doL(wire2.ReqL{Req: wire2.Req{Op: wire2.OPing}}); r.Errno != 0 {
		t.Fatalf("ping %+v", r)
	}
}

func dialEp(t *testing.T, addr, vol, cid, ep string) *tc {
	nc := mustDial(t, addr)
	wire.WriteFrame(nc, wire2.FHello, wire2.Hello{Volume: vol, ClientID: cid, Epoch: ep, Create: true})
	br := bufio.NewReader(nc)
	// reuse dialNC's reader by handing it a connection whose hello is done:
	// simplest is a fresh tc built the same way
	typ, js, _, err := wire.ReadFrame(br)
	if err != nil || typ != wire2.FHelloOK {
		t.Fatalf("hello: %v %d", err, typ)
	}
	c := &tc{t: t, nc: nc, resps: map[uint64]chan *wire2.RespL{}, evs: make(chan wire2.Event, 1<<10),
		rcall: make(chan wire2.Recall, 64), rsync: make(chan wire2.Resync, 16), cid: cid}
	json.Unmarshal(js, &c.hok)
	c.id.Store(1000)
	go func() {
		for {
			typ, js, pl, err := wire.ReadFrame(br)
			if err != nil {
				return
			}
			if typ == wire2.FResp {
				var r wire2.RespL
				json.Unmarshal(js, &r)
				if r.DataLen > 0 {
					r.Data = pl[:r.DataLen]
				}
				c.mu.Lock()
				ch := c.resps[r.ID]
				c.mu.Unlock()
				if ch != nil {
					ch <- &r
				}
			}
		}
	}()
	return c
}

// doLID sends with the request's own ID (idempotency tests).
func (c *tc) doLID(r wire2.ReqL) *wire2.RespL {
	ch := make(chan *wire2.RespL, 1)
	c.mu.Lock()
	c.resps[r.ID] = ch
	c.mu.Unlock()
	pl := wire2.EncodeBatch(&r)
	c.wmu.Lock()
	err := wire.WriteFrame(c.nc, wire2.FReq, r, pl)
	c.wmu.Unlock()
	if err != nil {
		c.t.Fatal(err)
	}
	select {
	case resp := <-ch:
		return resp
	case <-time.After(30 * time.Second):
		c.t.Fatal("timeout")
		return nil
	}
}

// A holder that keeps renewing but never releases after a recall (its
// release wedged) holds a writer at most about two TTLs: renewals stop
// extending the lease one TTL after the first recall, the lease expires, and
// the writer's retry breaks it. Before, the writer waited out its request
// deadline (the crossed-recall hang).
func TestRecallDeadlineBoundsWedgedHolder(t *testing.T) {
	ttl := 400 * time.Millisecond
	e := newEnv(t, func(c *Config) { c.LeaseTTL, c.Cool = ttl, 0 })
	a := e.dial("rd", "A", false, "")
	d := a.ok(mkdir(root, "w")).Inode.Ino
	a.mustLease(d)
	stop := make(chan struct{})
	defer close(stop)
	go func() { // renews forever, ignores every recall
		for {
			select {
			case <-stop:
				return
			case <-time.After(ttl / 5):
			}
			a.renew()
		}
	}()
	b := e.dial("rd", "B", false, "")
	t0 := time.Now()
	b.ok(create(d, "x"))
	if w := time.Since(t0); w > 4*ttl {
		t.Fatalf("writer waited %v for a wedged holder (bound ~2 TTL = %v)", w, 2*ttl)
	}
	// the holder's lease is gone: its next batch is refused
	if r := a.batch(d, 1, create(d, "late")); r.Errno != wire2.ESTALE {
		t.Fatalf("wedged holder's batch after the break: %+v", r)
	}
}
