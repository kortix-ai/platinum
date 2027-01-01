package main

import (
	"context"
	"testing"
	"time"
)

// A stop waits out a pull between its guest unmount and remount, and gives
// up (no memory image of that mount) when the pull outlasts the wait.
func TestVolPullGateWithin(t *testing.T) {
	const id = "vm_pullgate_test"
	pg := volPullGate(id)
	pg.Lock() // a pull under way
	go func() { time.Sleep(100 * time.Millisecond); pg.Unlock() }()
	release, ok := volPullGateWithin(id, time.Second)
	if !ok {
		t.Fatal("the stop did not get the gate once the pull ended")
	}
	start := time.Now()
	_, ok = volPullGateWithin(id, 150*time.Millisecond) // a second stop while the first holds it
	if ok || time.Since(start) < 150*time.Millisecond {
		t.Fatalf("got a held gate (ok=%v after %s)", ok, time.Since(start))
	}
	release()
	if r, ok := volPullGateWithin(id, 10*time.Millisecond); !ok {
		t.Fatal("the gate stayed held after release")
	} else {
		r()
	}
}

// A stop takes a drive mount's sync gate: a sync that yields at its next
// chunk lets it in at once, and one that does not is cancelled after the
// grace, so it never applies across the stop's freeze and commit.
func TestVolStopWaitsForARunningSync(t *testing.T) {
	const id = "vm_stopsync_test"
	// A sync that yields between chunks.
	syncDone := make(chan struct{})
	release := volMountOp(id)
	go func() {
		defer close(syncDone)
		for !volMountOpWanted(id) {
			time.Sleep(5 * time.Millisecond)
		}
		release()
	}()
	r, ok := volMountOpWithin(id, time.Second, time.Hour)
	if !ok {
		t.Fatal("the stop did not get the gate from a yielding sync")
	}
	<-syncDone
	r()

	// A sync stuck in one long step: cut after the grace.
	ctx, cancel := context.WithCancel(context.Background())
	volSyncMu.Lock()
	run := &volSyncRun{sandboxID: "sbx_t", cancel: cancel}
	volSyncRuns[id] = run
	volSyncMu.Unlock()
	t.Cleanup(func() { volSyncMu.Lock(); delete(volSyncRuns, id); volSyncMu.Unlock() })
	release = volMountOp(id)
	go func() { <-ctx.Done(); release() }()
	start := time.Now()
	r, ok = volMountOpWithin(id, 2*time.Second, 100*time.Millisecond)
	if !ok {
		t.Fatal("the stop did not get the gate once it cut the sync")
	}
	r()
	if el := time.Since(start); el < 100*time.Millisecond {
		t.Fatalf("cut before the grace (%s)", el)
	}
	volSyncMu.Lock()
	cut := run.cut
	volSyncMu.Unlock()
	if !cut {
		t.Fatal("the sync was not marked cut")
	}

	// A sync that will not let go: the stop gives up (no memory image).
	release = volMountOp(id)
	defer release()
	if _, ok := volMountOpWithin(id, 150*time.Millisecond, time.Hour); ok {
		t.Fatal("got a held gate")
	}
}
