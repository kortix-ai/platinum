package main

// The build width follows the host (buildio.go, buildSlotsFor).
//
// giga L10 on the load lane, 2026-10-18: 8 concurrent builds on one host ran 2
// at a time — slot waits 0.9 / 8.5 / 16.4 / 24.3 s on ~10 s of work each, 3x a
// solo build, host at ~30% CPU. The width was a flat 2 on every host from an
// 8-CPU lane box to a 48-CPU / 377 GiB prod host.

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestBuildSlotsForEveryHostShapeWeRun(t *testing.T) {
	for _, c := range []struct {
		name   string
		cpus   int
		ramMiB int
		want   int
	}{
		// Online CPUs, not cpu_total: the CP's cpu_total is these x5 overcommit.
		{"prod general (48 CPU, 377 GiB)", 48, 377 * 1024, 8},
		{"prod fast pool (16 CPU, 186 GiB)", 16, 186 * 1024, 4},
		{"dev big (16 CPU, 257 GiB)", 16, 257 * 1024, 4},
		{"dev small (8 CPU, 32 GiB)", 8, 32 * 1024, 2},
		{"load lane / twin (8 CPU, 62 GiB)", 8, 62 * 1024, 2},
		{"RAM-bound (48 CPU, 16 GiB)", 48, 16 * 1024, 2},
		{"a host bigger than any we run", 256, 2048 * 1024, buildSlotCeiling},
		{"unreadable /proc/meminfo", 48, 0, buildSlotFloor},
		{"nothing readable", 0, 0, buildSlotFloor},
	} {
		if got := buildSlotsFor(c.cpus, c.ramMiB); got != c.want {
			t.Errorf("%s: buildSlotsFor(%d, %d) = %d, want %d", c.name, c.cpus, c.ramMiB, got, c.want)
		}
	}
}

func TestBuildGateIsThisHostsDerivedWidth(t *testing.T) {
	want := buildSlotsFor(hostOnlineCPUs(), hostRAMMiB())
	if cap(buildGate) != want {
		t.Fatalf("buildGate is %d wide, this host derives %d", cap(buildGate), want)
	}
	if cap(buildTightGate) != buildSlotFloor {
		t.Fatalf("the disk-pressure gate is %d wide, want the floor %d", cap(buildTightGate), buildSlotFloor)
	}
}

// withBuildGates runs f against a fresh gate of the given width and a forced
// disk answer, restoring the real ones after.
func withBuildGates(t *testing.T, width int, tight *atomic.Bool, f func()) {
	t.Helper()
	oldGate, oldTight, oldDisk := buildGate, buildTightGate, buildDiskTight
	buildGate = make(chan struct{}, width)
	buildTightGate = make(chan struct{}, buildSlotFloor)
	buildDiskTight = tight.Load
	defer func() { buildGate, buildTightGate, buildDiskTight = oldGate, oldTight, oldDisk }()
	if guestBooting() {
		t.Fatal("a guest is marked booting; acquireBuildSlot would hold every build 20 s")
	}
	f()
}

// burst runs n builds through acquireBuildSlot at once, each holding its slot
// for hold, and returns the most that ever held one together.
func burst(t *testing.T, n int, hold time.Duration) int {
	t.Helper()
	var running, peak atomic.Int64
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			id := fmt.Sprintf("tpl_burst_%d_%d", time.Now().UnixNano(), i)
			release := acquireBuildSlot(id)
			now := running.Add(1)
			for {
				p := peak.Load()
				if now <= p || peak.CompareAndSwap(p, now) {
					break
				}
			}
			time.Sleep(hold)
			running.Add(-1)
			release()
			buildSlotAt.Delete(id)
		}(i)
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the burst never drained — a slot leaked or a waiter was never handed one")
	}
	return int(peak.Load())
}

func TestTheL10BurstRunsAtTheHostWidthNotAtTwo(t *testing.T) {
	var tight atomic.Bool
	withBuildGates(t, 4, &tight, func() {
		if peak := burst(t, 8, 40*time.Millisecond); peak != 4 {
			t.Fatalf("8 builds on a 4-wide host peaked at %d concurrent, want 4", peak)
		}
		if len(buildGate) != 0 || len(buildTightGate) != 0 {
			t.Fatalf("slots leaked: buildGate %d, tight %d", len(buildGate), len(buildTightGate))
		}
	})
}

func TestDiskPressureDropsEveryHostToTheFloor(t *testing.T) {
	var tight atomic.Bool
	tight.Store(true)
	withBuildGates(t, buildSlotCeiling, &tight, func() {
		if peak := burst(t, 6, 40*time.Millisecond); peak != buildSlotFloor {
			t.Fatalf("under disk pressure 6 builds on an %d-wide host peaked at %d, want the floor %d",
				buildSlotCeiling, peak, buildSlotFloor)
		}
		if len(buildGate) != 0 || len(buildTightGate) != 0 {
			t.Fatalf("slots leaked: buildGate %d, tight %d", len(buildGate), len(buildTightGate))
		}
	})
}

// A build waiting for the floor gate must not sit on a buildGate slot: the
// image prune needs every buildGate slot (tryAcquireAllBuildSlots), and disk
// pressure is exactly when it has to run.
func TestABuildWaitingOutDiskPressureHoldsNoBuildGateSlot(t *testing.T) {
	var tight atomic.Bool
	tight.Store(true)
	withBuildGates(t, buildSlotCeiling, &tight, func() {
		var releases []func()
		for i := 0; i < buildSlotFloor; i++ {
			releases = append(releases, acquireBuildSlot(fmt.Sprintf("tpl_hold_%d", i)))
		}
		third := make(chan func())
		go func() { third <- acquireBuildSlot("tpl_hold_third") }()
		time.Sleep(50 * time.Millisecond)
		if got := len(buildGate); got != buildSlotFloor {
			t.Fatalf("buildGate holds %d slots while one build waits out disk pressure, want %d", got, buildSlotFloor)
		}
		releases[0]()
		select {
		case r := <-third:
			releases = append(releases[1:], r)
		case <-time.After(2 * time.Second):
			t.Fatal("the waiting build never got the freed floor slot")
		}
		for _, r := range releases {
			r()
		}
		for _, id := range []string{"tpl_hold_0", "tpl_hold_1", "tpl_hold_third"} {
			buildSlotAt.Delete(id)
		}
		if len(buildGate) != 0 || len(buildTightGate) != 0 {
			t.Fatalf("slots leaked: buildGate %d, tight %d", len(buildGate), len(buildTightGate))
		}
	})
}

// The release gives back what the acquire took, even when the disk recovers
// (or fills) while the build runs.
func TestReleaseReturnsExactlyTheSlotsTaken(t *testing.T) {
	var tight atomic.Bool
	withBuildGates(t, 4, &tight, func() {
		tight.Store(true)
		r1 := acquireBuildSlot("tpl_rel_1") // took both
		tight.Store(false)
		r2 := acquireBuildSlot("tpl_rel_2") // took buildGate only
		tight.Store(true)
		if len(buildGate) != 2 || len(buildTightGate) != 1 {
			t.Fatalf("after two acquires: buildGate %d (want 2), tight %d (want 1)", len(buildGate), len(buildTightGate))
		}
		r2()
		r1()
		if len(buildGate) != 0 || len(buildTightGate) != 0 {
			t.Fatalf("after both releases: buildGate %d, tight %d", len(buildGate), len(buildTightGate))
		}
		buildSlotAt.Delete("tpl_rel_1")
		buildSlotAt.Delete("tpl_rel_2")
	})
}

// The prune's all-or-nothing exclusion covers the whole derived width.
func TestThePruneStillExcludesEveryBuildAtTheWiderWidth(t *testing.T) {
	var tight atomic.Bool
	withBuildGates(t, buildSlotCeiling, &tight, func() {
		release := acquireBuildSlot("tpl_prune_1")
		if tryAcquireAllBuildSlots() {
			releaseAllBuildSlots()
			t.Fatal("the prune took the gate while a build held a slot")
		}
		release()
		buildSlotAt.Delete("tpl_prune_1")
		if !tryAcquireAllBuildSlots() {
			t.Fatal("the prune could not take an idle gate")
		}
		blocked, finished := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(finished)
			r := acquireBuildSlot("tpl_prune_2")
			close(blocked)
			r()
			buildSlotAt.Delete("tpl_prune_2")
		}()
		select {
		case <-blocked:
			t.Fatal("a build started while the prune held every slot")
		case <-time.After(50 * time.Millisecond):
		}
		releaseAllBuildSlots()
		select {
		case <-blocked:
		case <-time.After(2 * time.Second):
			t.Fatal("the build never started after the prune let go")
		}
		<-finished // before withBuildGates puts the real gates back
	})
}
