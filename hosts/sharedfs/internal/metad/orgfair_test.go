package metad

import (
	"fmt"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// One org's bulk writes must not slow another org's volume. Org A floods
// eight volumes with creates while the commit path is slow and narrow
// (4 shared slots, 20 ms a transaction: the floor the slots shrink to when
// commits are slow); org B creates files one at a time on its own volume.
// Before per-org fairness, B's group waited for a slot behind every group A
// had queued (~250 of them: over a second each) and, past
// SFS_SHARED_WAIT_MS, was shed; now a free slot goes to the org holding the
// fewest, so B waits about one of A's transactions.
func TestOrgFloodDoesNotSlowAnotherOrg(t *testing.T) {
	e := newEnv(t, nil)
	e.s.live.shared.lim.init(4, 4, 4)
	hold := func(string) { time.Sleep(20 * time.Millisecond) }
	testSharedHold.Store(&hold)
	t.Cleanup(func() { testSharedHold.Store(nil) })

	const aVols = 8
	for i := 0; i < aVols; i++ {
		if err := e.s.SetVolOrg(fmt.Sprintf("a%d", i), "orgA"); err != nil {
			t.Fatal(err)
		}
	}
	if err := e.s.SetVolOrg("vb", "orgB"); err != nil {
		t.Fatal(err)
	}
	b := e.dial("vb", "hb", false, "")

	stop := make(chan struct{})
	var aDone atomic.Int64
	var wg sync.WaitGroup
	for i := 0; i < aVols; i++ {
		c := e.dial(fmt.Sprintf("a%d", i), fmt.Sprintf("ha%d", i), false, "")
		for w := 0; w < 48; w++ { // 48 creates in flight per volume
			wg.Add(1)
			go func(i, w int) {
				defer wg.Done()
				for n := 0; ; n++ {
					select {
					case <-stop:
						return
					default:
					}
					if r := c.sendL(wire2.ReqL{Req: create(root, fmt.Sprintf("f-%d-%d", w, n))})(); r.Errno == 0 {
						aDone.Add(1)
					}
				}
			}(i, w)
		}
	}
	time.Sleep(500 * time.Millisecond) // A's backlog builds

	var lat []time.Duration
	shed := 0
	for n := 0; n < 20; n++ {
		t0 := time.Now()
		r := b.sendL(wire2.ReqL{Req: create(root, fmt.Sprintf("b-%d", n))})()
		lat = append(lat, time.Since(t0))
		if r.Errno != 0 {
			shed++
		}
	}
	close(stop)
	wg.Wait()
	slices.Sort(lat)
	p50, p90, worst := lat[len(lat)/2], lat[len(lat)*9/10], lat[len(lat)-1]
	t.Logf("org B under org A's flood: p50 %v p90 %v max %v, %d of %d failed; org A created %d", p50, p90, worst, shed, len(lat), aDone.Load())
	if shed > 0 || p90 > 200*time.Millisecond {
		t.Fatalf("org B slowed by org A's flood: p90 %v (bound 200ms), %d failed", p90, shed)
	}
	if aDone.Load() == 0 {
		t.Fatal("org A made no progress")
	}
}

// An org over its write budget waits (and past SFS_SHARED_WAIT_MS is shed
// with a retry hint); another org's budget is untouched.
func TestOrgWriteBudget(t *testing.T) {
	e := newEnv(t, nil)
	for _, v := range [][2]string{{"va", "orgA"}, {"vb", "orgB"}} {
		if err := e.s.SetVolOrg(v[0], v[1]); err != nil {
			t.Fatal(err)
		}
	}
	if err := e.s.SetOrgWriteOps("orgA", 50, 10); err != nil {
		t.Fatal(err)
	}
	a, b := e.dial("va", "ha", false, ""), e.dial("vb", "hb", false, "")

	// 60 creates of A at once: 10 at once (the burst), then 50/s
	t0 := time.Now()
	var waits []func() *wire2.RespL
	for n := 0; n < 60; n++ {
		waits = append(waits, a.sendL(wire2.ReqL{Req: create(root, fmt.Sprintf("a-%d", n))}))
	}
	okA, shedA := 0, 0
	for _, w := range waits {
		switch r := w(); {
		case r.Errno == 0:
			okA++
		case r.Errno == wire2.EBUSY && r.RetryMs > 0:
			shedA++
		default:
			t.Fatalf("org A: errno %d %s", r.Errno, r.Detail)
		}
	}
	tookA := time.Since(t0)
	t1 := time.Now()
	for n := 0; n < 200; n++ {
		b.ok(create(root, fmt.Sprintf("b-%d", n)))
	}
	tookB := time.Since(t1)
	t.Logf("org A (50 ops/s, burst 10): %d created, %d shed in %v; org B: 200 creates in %v", okA, shedA, tookA, tookB)
	if okA+shedA != 60 || tookA < 800*time.Millisecond {
		t.Fatalf("org A not held to its budget: %d created in %v", okA, tookA)
	}
	if tookB > 2*time.Second {
		t.Fatalf("org B held by org A's budget: %v", tookB)
	}
	var st map[string]any
	for _, o := range e.s.orgw.out() {
		if o["org"] == "orgA" {
			st = o
		}
	}
	if st == nil || st["throttled"].(int64) == 0 || st["override"] != true {
		t.Fatalf("org A's counters: %+v", st)
	}
	// cleared: back to the default
	if err := e.s.SetOrgWriteOps("orgA", 0, 0); err != nil {
		t.Fatal(err)
	}
	for n := 0; n < 100; n++ {
		a.ok(create(root, fmt.Sprintf("c-%d", n)))
	}
}
