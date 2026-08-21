package main

import "testing"

// A prune must never overlap a running build.
//
// A build's newest intermediate layer is untagged with no children yet —
// dangling by `podman image prune`'s definition — so a prune fired while a
// neighbour build is mid-step deletes the layer out from under it and the build
// dies with a bare `podman build: exit status 1`. Prod 2026-08-21: three kortix
// builds ran concurrently, the first to finish pruned 8 "unused" images at
// 11:42:01, and the slowest build failed at 11:42:03.
//
// The exclusion reuses buildGate: builds hold one slot each, a prune takes ALL
// slots or none. These tests pin that protocol.

func drainBuildGate(t *testing.T) {
	t.Helper()
	for {
		select {
		case <-buildGate:
		default:
			return
		}
	}
}

func TestTryAcquireAllBuildSlots_IdleHostTakesEverySlot(t *testing.T) {
	drainBuildGate(t)
	if !tryAcquireAllBuildSlots() {
		t.Fatal("idle host: tryAcquireAllBuildSlots must succeed")
	}
	// Every slot is held: a build arriving now must NOT get one.
	select {
	case buildGate <- struct{}{}:
		<-buildGate
		t.Fatal("a build acquired a slot while the prune held them all")
	default:
	}
	releaseAllBuildSlots()
	// And after release the gate is fully free again.
	if !tryAcquireAllBuildSlots() {
		t.Fatal("releaseAllBuildSlots did not return every slot")
	}
	releaseAllBuildSlots()
}

func TestTryAcquireAllBuildSlots_BuildInFlightRefusesAndLeaksNothing(t *testing.T) {
	drainBuildGate(t)
	buildGate <- struct{}{} // one build in flight
	defer drainBuildGate(t)
	if tryAcquireAllBuildSlots() {
		t.Fatal("a build holds a slot: the prune must be refused")
	}
	// The failed attempt must hand back everything it took: with one build
	// slot held, exactly cap-1 slots must still be free.
	for i := 0; i < cap(buildGate)-1; i++ {
		select {
		case buildGate <- struct{}{}:
		default:
			t.Fatalf("failed acquire leaked a slot: only %d of %d free slots remained", i, cap(buildGate)-1)
		}
	}
	// And none beyond that.
	select {
	case buildGate <- struct{}{}:
		t.Fatal("gate over-freed: more slots available than cap allows")
	default:
	}
}
