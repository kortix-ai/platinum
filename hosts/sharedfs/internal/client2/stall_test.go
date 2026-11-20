package client2

import (
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A slow store (renews answered late, metad itself answering) is not a lost
// lease (lease.go fenceAfter): ops keep applying locally past TTL/2, and a
// stall past the bound sends new ops to shared mode at once instead of
// making them wait for the lease.

// stallRenews makes every renew metad receives wait until the returned stop
// is called (or d passes).
func stallRenews(t *testing.T, d time.Duration) (stop func()) {
	var stalled atomic.Bool
	stalled.Store(true)
	until := time.Now().Add(d)
	metad.SetTestRenewHold(func() {
		for stalled.Load() && time.Now().Before(until) {
			time.Sleep(5 * time.Millisecond)
		}
	})
	stop = func() { stalled.Store(false) }
	t.Cleanup(func() { stop(); metad.SetTestRenewHold(nil) })
	return stop
}

func TestSlowRenewKeepsLeaseLocal(t *testing.T) {
	e := newHenv(t, 2*time.Second)
	a := e.client("a", "", false, 2*time.Second)
	d := leasedDir(t, a, "slow")
	if _, errno := lcreate(t, a, d, "f0", "v0"); errno != 0 {
		t.Fatal(errno)
	}
	stallRenews(t, 1500*time.Millisecond)
	t0 := time.Now()
	time.Sleep(1100 * time.Millisecond) // past TTL/2 since the last confirmed renew
	if a.renewOut.Load() == 0 {
		t.Fatal("no renew in flight during the stall")
	}
	t1 := time.Now()
	_, _, handled, errno := a.leasedNew(wire2.OCreate, d, "during", 0o644, 0, 0, true, "")
	if !handled || errno != 0 {
		t.Fatalf("create %v into the stall: handled=%v errno=%v, want local apply", time.Since(t0), handled, errno)
	}
	if w := time.Since(t1); w > 200*time.Millisecond {
		t.Fatalf("create during a slow renew took %v", w)
	}
	if n := a.stats.fenceShared.Load() + a.stats.leaseFences.Load(); n != 0 {
		t.Fatalf("fenced during a stall shorter than the bound: %d", n)
	}
	if errno := a.flushFor(d); errno != 0 {
		t.Fatalf("fsync after the stall: %v", errno)
	}
	if len(a.Losses()) != 0 {
		t.Fatalf("losses %v", a.Losses())
	}
}

func TestLongStallFallsBackToShared(t *testing.T) {
	e := newHenv(t, 2*time.Second)
	a := e.client("a", "", false, 3*time.Second)
	b := e.client("b", "", false, 3*time.Second)
	d := leasedDir(t, a, "long")
	for i := 0; i < 3; i++ {
		if _, errno := lcreate(t, a, d, fmt.Sprintf("f%d", i), "v"); errno != 0 {
			t.Fatal(errno)
		}
	}
	stop := stallRenews(t, 5*time.Second)
	time.Sleep(1900 * time.Millisecond) // past TTL - TTL/5 without a confirmed renew
	t1 := time.Now()
	_, _, handled, errno := a.leasedNew(wire2.OCreate, d, "fenced", 0o644, 0, 0, true, "")
	if handled || errno != 0 {
		t.Fatalf("op on a self-fenced lease: handled=%v errno=%v, want shared mode", handled, errno)
	}
	if w := time.Since(t1); w > 100*time.Millisecond {
		t.Fatalf("fenced op waited %v before going to shared mode", w)
	}
	// the shared-mode op itself (what create does next): after the lease's
	// queue, committed at metad, which fences only others by our lease
	done, errno := a.shared(d)
	if errno != 0 {
		t.Fatalf("shared prep: %v", errno)
	}
	ino, _ := a.allocIno()
	_, errno = a.call(wire2.Req{Op: wire2.OCreate, Parent: d, Name: "fenced", Mode: 0o644, NewIno: ino})
	done()
	if errno != 0 {
		t.Fatalf("shared create on our own fenced lease: %v", errno)
	}
	if a.stats.fenceShared.Load() == 0 || a.stats.leaseFences.Load() == 0 {
		t.Fatalf("counters: fence_shared_ops %d lease_fences %d", a.stats.fenceShared.Load(), a.stats.leaseFences.Load())
	}
	stop()
	deadline := time.Now().Add(3 * time.Second)
	for !a.leaseFor(d).usableNow() {
		if time.Now().After(deadline) {
			t.Fatal("lease not usable again after the stall")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if _, errno := lcreate(t, a, d, "after", "w"); errno != 0 {
		t.Fatalf("create under the lease after the stall: %v", errno)
	}
	if errno := a.flushFor(d); errno != 0 {
		t.Fatal(errno)
	}
	got := names(t, b, d)
	if fmt.Sprint(got) != "[after f0 f1 f2 fenced]" || len(a.Losses()) != 0 {
		t.Fatalf("B sees %v, losses %v", got, a.Losses())
	}
}
