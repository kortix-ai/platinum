package main

// Clone concurrency must be bounded.
//
// MEASURED on prod 2026-08-10 — six sandboxes created at once, four of which
// landed on one host. Per-op split from the clone timer:
//
//   cp=1612ms → 2971ms → 4253ms → 5218ms      3.2x by the fourth
//
// while hosts taking a single clone each came in at ~1650ms. Cost is driven by
// CONCURRENT I/O — not by the host, and not by template fragmentation (an
// extent-count model was proposed and falsified by its own data).
//
// Unbounded, that is what produced cp=22499ms alongside a running
// sandbox.backup, and the 782804ms clone that cordoned two hosts for slow_boot
// and pushed them past the heartbeat deadline into host_lost.

import (
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestCloneGateBoundsConcurrency(t *testing.T) {
	// The property that matters: no more than cap clones in flight at once,
	// however many spawns arrive together.
	cap := cap(cloneGate)
	if cap <= 0 {
		t.Fatal("cloneGate has no capacity — clones are unbounded")
	}
	var inFlight, peak int64
	var wg sync.WaitGroup
	for i := 0; i < cap*5; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			cloneGate <- struct{}{}
			n := atomic.AddInt64(&inFlight, 1)
			for {
				p := atomic.LoadInt64(&peak)
				if n <= p || atomic.CompareAndSwapInt64(&peak, p, n) {
					break
				}
			}
			time.Sleep(2 * time.Millisecond)
			atomic.AddInt64(&inFlight, -1)
			<-cloneGate
		}()
	}
	wg.Wait()
	if peak > int64(cap) {
		t.Fatalf("peak concurrent clones %d exceeded the cap %d", peak, cap)
	}
	if len(cloneGate) != 0 {
		t.Fatalf("gate leaked %d slot(s) — a leak throttles every later spawn to zero", len(cloneGate))
	}
}

func TestCloneGateIsSizedForSpawnsNotBuilds(t *testing.T) {
	// A clone is ~1.6s where a build is minutes, so copying buildGate's 2 would
	// serialise ordinary spawn bursts for no reason. And a cap this side of the
	// measured degradation keeps the worst in-flight clone (~5s at 4) far inside
	// the 90s slow-boot cordon.
	if cap(cloneGate) < cap(buildGate) {
		t.Fatalf("clone cap %d is tighter than the build cap %d — clones are far shorter and should not be throttled harder",
			cap(cloneGate), cap(buildGate))
	}
	if cap(cloneGate) > 8 {
		t.Fatalf("clone cap %d is high enough to re-admit the degradation this bounds (3.2x was already reached at 4)", cap(cloneGate))
	}
}

func TestSourceGuardCloneSlotIsReleasedByDefer(t *testing.T) {
	// A slot held after a FAILED clone is worse than no gate: the cap ratchets
	// down until every spawn on the host blocks for ever.
	//
	// This is a SOURCE guard on purpose. The first version of this change
	// released the slot after the timing line — but the reflink fallback can
	// `return` on a failed copy and skip it entirely, leaking a slot on exactly
	// the path that matters. A behavioural test with its own defer would have
	// passed against that bug, because it exercises the test's structure rather
	// than production's.
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(raw)
	i := strings.Index(src, "cloneGate <- struct{}{}")
	if i < 0 {
		t.Fatal("clone gate acquire not found")
	}
	after := src[i : i+400]
	if !strings.Contains(after, "defer func() { <-cloneGate }()") {
		t.Fatal("the clone slot is not released by defer — a failed copy leaks it and throttles the host to zero")
	}
}
