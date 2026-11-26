package hostd

import (
	"fmt"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Lease liveness through hostd (mux sessions). Guest X has hundreds of
// shared ops parked in metad (creates inside a dir leased by a silent
// holder H, each waiting for a recall H never answers). X's own renew must
// take the fast lane and come back at once, and guest Y on the same host
// connection must not be stalled by X. H's lease expires on time (it never
// renews) and its late batch is rejected; X's admitted ops then complete.
func TestRenewFastLaneAndSessionIsolationThroughHostd(t *testing.T) {
	r := newRig(t, 1, nil) // lease TTL 3 s
	h := r.guest("silent-holder", false, nil)
	x := r.guest("busy", false, nil)
	y := r.guest("other", false, nil)
	hd := mustOK(t, h, mkdir("held")).Inode.Ino
	xd := mustOK(t, x, mkdir("xdir")).Inode.Ino
	yd := mustOK(t, y, mkdir("ydir")).Inode.Ino
	hgen := mustOK(t, h, wire2.ReqL{Req: wire2.Req{Op: wire2.OLease, Ino: hd}}).Gen
	mustOK(t, x, wire2.ReqL{Req: wire2.Req{Op: wire2.OLease, Ino: xd}})
	mustOK(t, y, wire2.ReqL{Req: wire2.Req{Op: wire2.OLease, Ino: yd}})
	h.OnRecall = func(wire2.Recall) {} // silent: never flushes, never releases

	const n = 300 // > the per-session shared cap (64)
	for i := 0; i < n; i++ {
		x.Fire(create(fmt.Sprintf("parked%d", i), hd))
	}
	time.Sleep(200 * time.Millisecond) // let them park

	t0 := time.Now()
	rr := mustOK(t, x, wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}})
	if d := time.Since(t0); d > 500*time.Millisecond {
		t.Fatalf("busy guest's renew took %v behind its %d parked ops", d, n)
	}
	if len(rr.Leases) != 1 || rr.Leases[0].Ino != xd || rr.Leases[0].Lost {
		t.Fatalf("renew result %+v", rr.Leases)
	}
	t0 = time.Now()
	mustOK(t, y, wire2.ReqL{Req: wire2.Req{Op: wire2.ORenew}})
	mustOK(t, y, create("y-shared", 1))
	if d := time.Since(t0); d > 500*time.Millisecond {
		t.Fatalf("other guest stalled %v by the busy guest", d)
	}

	// fencing: H is silent for > TTL, so its lease is gone and its late
	// batch is rejected
	time.Sleep(3500 * time.Millisecond)
	late := do(t, h, wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch}, Lease: hd, Gen: hgen,
		Ops: []wire2.Req{{Op: wire2.OCreate, Parent: hd, Name: "late", Mode: 0o644, NewIno: 1<<41 + 7}}})
	if late.Errno != wire2.ESTALE {
		t.Fatalf("late batch of the silent holder: errno %d %s, want ESTALE", late.Errno, late.Detail)
	}
	// the first 64 parked ops ran once H's lease expired; the rest waited
	// past the 3 s admission bound on X's own quota and were shed (EBUSY,
	// nothing done): overload stays with the guest that caused it
	waitFor(t, "parked ops done", func() bool { return len(names(t, y, hd)) >= 64 })
}
