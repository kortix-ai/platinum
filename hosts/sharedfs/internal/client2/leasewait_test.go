package client2

import (
	"fmt"
	"syscall"
	"testing"
	"time"
)

// A slow store that keeps committing is not a stalled one. With metad far
// away, a lease's backlog takes longer than the request deadline to drain,
// one batch after another. An fsync (or a lock file's create, which waits
// for the same backlog) must wait for that progress instead of failing with
// ETIMEDOUT while every batch is still being committed.
func TestSyncLeaseWaitsForASlowBacklogThatProgresses(t *testing.T) {
	e := newHenv(t, 10*time.Second)
	e.pops.SetDelay(150 * time.Millisecond) // a's connection: ~300 ms per round trip
	a := e.client("a", "", true, time.Second)
	b := e.client("b", "", false, 2*time.Second)
	d := leasedDir(t, a, "slow")
	const n = 5000
	for i := 0; i < n; i++ {
		if _, errno := lcreate(t, a, d, fmt.Sprintf("f%d", i), "x"); errno != 0 {
			t.Fatalf("create f%d: %v", i, errno)
		}
	}
	t0 := time.Now()
	if errno := a.flushFor(d); errno != 0 {
		t.Fatalf("fsync of a backlog that keeps committing: %v after %v", errno, time.Since(t0).Round(time.Millisecond))
	}
	if took := time.Since(t0); took < time.Second {
		t.Logf("backlog drained in %v (inside one request deadline: the case is not exercised)", took)
	}
	if got := len(names(t, b, d)); got != n {
		t.Fatalf("B sees %d names, want %d", got, n)
	}
}

// A store that commits nothing still fails the wait after the deadline.
func TestSyncLeaseStillTimesOutWithoutProgress(t *testing.T) {
	e := newHenv(t, 10*time.Second)
	a := e.client("a", "", true, time.Second)
	d := leasedDir(t, a, "stalled")
	e.cut()
	if _, errno := lcreate(t, a, d, "f", "x"); errno != 0 {
		t.Fatalf("create under the lease: %v", errno)
	}
	t0 := time.Now()
	if errno := a.flushFor(d); errno != syscall.ETIMEDOUT {
		t.Fatalf("fsync while metad is cut off: %v, want ETIMEDOUT", errno)
	}
	if took := time.Since(t0); took > 3*time.Second {
		t.Fatalf("fsync without progress waited %v (deadline 1 s)", took)
	}
	e.heal()
}
