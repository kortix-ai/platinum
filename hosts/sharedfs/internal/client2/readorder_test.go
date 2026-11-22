package client2

import (
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// metad no longer orders a client's reads after that client's in-flight
// lease batches (metad/conn.go mustWait). These tests enumerate the ways a
// read of state an acknowledged op changed can still reach metad while the
// batch carrying the op is in flight, and check that the read never shows
// the state from before the op.

// holdBatches parks every lease batch of dir inside metad's group
// transaction until the returned release func is called; entered is closed
// when the first one is parked.
func holdBatches(t *testing.T, dir uint64) (entered chan struct{}, release func()) {
	hold, entered := make(chan struct{}), make(chan struct{})
	var once sync.Once
	metad.SetTestGroupHold(func(d uint64) {
		if d != dir {
			return
		}
		once.Do(func() { close(entered) })
		<-hold
	})
	var ronce sync.Once
	release = func() { ronce.Do(func() { close(hold) }) }
	t.Cleanup(func() { release(); metad.SetTestGroupHold(nil) })
	return entered, release
}

func waitClosed(t *testing.T, ch chan struct{}, what string) {
	t.Helper()
	select {
	case <-ch:
	case <-time.After(5 * time.Second):
		t.Fatalf("%s: timed out", what)
	}
}

// The lease is being released (not readable) while the batch with this
// client's create is in flight: a lookup / getattr that goes to metad
// waits for that batch instead of answering "absent".
func TestServerReadDuringReleaseWaitsForOwnBatch(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	a := e.client("a", "", false, 2*time.Second)
	d := leasedDir(t, a, "rbar")
	l := a.leaseFor(d)
	entered, release := holdBatches(t, d)
	ino, errno := lcreate(t, a, d, "f", "x") // acknowledged under the lease
	if errno != 0 {
		t.Fatal(errno)
	}
	go a.release(l, "test", time.Now().Add(10*time.Second)) // not readable from here on; flush parks at metad
	waitClosed(t, entered, "batch parked")
	type res struct {
		in    *wire2.Inode
		errno syscall.Errno
	}
	look, attr := make(chan res, 1), make(chan res, 1)
	go func() { in, errno := a.lookupAt(d, "f", true); look <- res{in, errno} }() // through metad
	go func() { in, errno := a.getattr(ino, true); attr <- res{in, errno} }()
	select {
	case r := <-look:
		t.Fatalf("lookup answered (%v) while the batch with the create was uncommitted", r.errno)
	case r := <-attr:
		t.Fatalf("getattr answered (%v) while the batch with the create was uncommitted", r.errno)
	case <-time.After(300 * time.Millisecond):
	}
	release()
	if r := <-look; r.errno != 0 || r.in.Ino != ino {
		t.Fatalf("lookup after the commit: %v %+v", r.errno, r.in)
	}
	if r := <-attr; r.errno != 0 || r.in.Ino != ino {
		t.Fatalf("getattr after the commit: %v %+v", r.errno, r.in)
	}
	if a.stats.readBarriers.Load() == 0 {
		t.Fatal("no read waited at the barrier")
	}
}

// A readable lease answers its own subtree locally, even for a name that a
// pin would otherwise send to metad, while the batch is in flight.
func TestLeasedReadsAnsweredLocallyWhileBatchInFlight(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	a := e.client("a", "", false, 2*time.Second)
	d := leasedDir(t, a, "rloc")
	entered, release := holdBatches(t, d)
	defer release()
	ino, errno := lcreate(t, a, d, "f", "x")
	if errno != 0 {
		t.Fatal(errno)
	}
	waitClosed(t, entered, "batch parked")
	a.pinRead(d, "f", ino, "ffffffffffffffffffff") // a pin no stream position covers
	reqs := a.stats.reqs.Load()
	in, errno := a.Lookup(d, "f")
	if errno != 0 || in.Ino != ino {
		t.Fatalf("lookup under the lease while its batch is in flight: %v %+v", errno, in)
	}
	if in, errno := a.getattr(ino, false); errno != 0 || in.Ino != ino {
		t.Fatalf("getattr under the lease: %v", errno)
	}
	if n := a.stats.reqs.Load() - reqs; n != 0 {
		t.Fatalf("%d requests sent for reads of the leased subtree", n)
	}
}

// Ops that move state out of the leased subtree run in shared mode after the
// lease's queue committed (Client.shared), so a server read right after them
// (by this client or another) sees them: rename out of the leased dir into a
// shared one, and a hard link from a leased file into a shared dir.
func TestOpsLeavingTheLeaseVisibleToServerReads(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	a := e.client("a", "", false, 2*time.Second)
	b := e.client("b", "", false, 2*time.Second)
	d := leasedDir(t, a, "rout")
	s := sharedMkdir(t, b, 1, "shared") // b made it: no lease of a's covers it
	ino, errno := lcreate(t, a, d, "f", "x")
	if errno != 0 {
		t.Fatal(errno)
	}
	ino2, errno := lcreate(t, a, d, "g", "y")
	if errno != 0 {
		t.Fatal(errno)
	}
	if errno := a.Rename(d, "f", s, "f", 0); errno != 0 {
		t.Fatalf("rename out of the lease: %v", errno)
	}
	if _, errno := a.linkEntry(ino2, s, "g"); errno != 0 {
		t.Fatalf("link out of the lease: %v", errno)
	}
	for _, c := range []*Client{a, b} {
		if in, errno := c.lookupAt(s, "f", true); errno != 0 || in.Ino != ino {
			t.Fatalf("%s: server lookup of the renamed file: %v %+v", c.cfg.ID, errno, in)
		}
		if in, errno := c.lookupAt(s, "g", true); errno != 0 || in.Ino != ino2 {
			t.Fatalf("%s: server lookup of the link: %v %+v", c.cfg.ID, errno, in)
		}
		if _, errno := c.lookupAt(d, "f", true); errno != syscall.ENOENT {
			t.Fatalf("%s: the renamed name is still in the leased dir: %v", c.cfg.ID, errno)
		}
	}
}

// The applier does not wait for in-flight batch responses to classify an
// own event: with a batch of lease d2 parked at metad, the own events of
// lease d1's committed batch are applied (skipped as already applied) at
// once, and the stream stays fresh. Before, the applier waited for every
// batch in flight when it met an own event (up to 5 s).
func TestOwnEventsAppliedWhileBatchInFlight(t *testing.T) {
	e := newHenv(t, 3*time.Second)
	a := e.client("a", "", false, 2*time.Second)
	d1 := leasedDir(t, a, "rown1")
	d2 := leasedDir(t, a, "rown2")
	if !a.k.batchMark.Load() {
		t.Fatal("metad does not mark batch events")
	}
	entered, release := holdBatches(t, d2)
	defer release()
	if _, errno := lcreate(t, a, d2, "p", "x"); errno != 0 {
		t.Fatal(errno)
	}
	waitClosed(t, entered, "d2 batch parked")
	l1 := a.leaseFor(d1)
	for i := 0; i < 5; i++ {
		if _, errno := lcreate(t, a, d1, "f"+string(rune('0'+i)), "y"); errno != 0 {
			t.Fatal(errno)
		}
		if errno := a.flushFor(d1); errno != 0 {
			t.Fatal(errno)
		}
		l1.mu.Lock()
		st := l1.lastStamp
		l1.mu.Unlock()
		t0 := time.Now()
		for a.appliedStampNow() < st {
			if time.Since(t0) > 500*time.Millisecond {
				t.Fatalf("own batch event %s not applied after 500 ms with another lease's batch in flight", st)
			}
			time.Sleep(time.Millisecond)
		}
	}
	if !a.fresh() {
		t.Fatal("stream not fresh")
	}
	release()
	if errno := a.flushFor(d2); errno != 0 {
		t.Fatal(errno)
	}
	for _, x := range [][2]any{{d1, "f4"}, {d2, "p"}} {
		if _, errno := a.Lookup(x[0].(uint64), x[1].(string)); errno != 0 {
			t.Fatalf("own leased create after its events: %v", errno)
		}
	}
}
