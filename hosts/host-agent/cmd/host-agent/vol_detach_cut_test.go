package main

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

// holdDeviceLock takes sandboxID's device lock the way a view catch-up does
// (volSyncView) and keeps it until ctx ends. It returns once the lock is held.
func holdDeviceLock(t *testing.T, ctx context.Context, sandboxID string) <-chan struct{} {
	t.Helper()
	v, _ := volPullLocks.LoadOrStore(sandboxID, &sync.Mutex{})
	mu := v.(*sync.Mutex)
	held, released := make(chan struct{}), make(chan struct{})
	go func() {
		mu.Lock()
		close(held)
		<-ctx.Done()
		mu.Unlock()
		close(released)
	}()
	<-held
	return released
}

// A detach behind a view catch-up of its own mount cuts it after the grace
// instead of waiting out the whole apply (2026-11-17: 56 s, a 202 and then a
// 409 on the remount).
func TestDetachCutsTheSyncHoldingTheDeviceLock(t *testing.T) {
	const sbx, mount = "sbx_detachcut1", "vm_detachcut1"
	t.Cleanup(func() { volPullLocks.Delete(sbx) })

	syncCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	run := &volSyncRun{sandboxID: sbx, cancel: cancel}
	volSyncMu.Lock()
	volSyncRuns[mount] = run
	volSyncMu.Unlock()
	t.Cleanup(func() { volSyncMu.Lock(); delete(volSyncRuns, mount); volSyncMu.Unlock() })
	released := holdDeviceLock(t, syncCtx, sbx)

	ctx, done := context.WithTimeout(context.Background(), 5*time.Second)
	defer done()
	start := time.Now()
	unlock, err := volLockForDetach(ctx, sbx, mount, 50*time.Millisecond)
	if err != nil {
		t.Fatalf("detach did not get the device lock: %v", err)
	}
	defer unlock()
	if el := time.Since(start); el < 50*time.Millisecond || el > 2*time.Second {
		t.Fatalf("detach got the lock after %s; want just past the 50ms grace", el)
	}
	<-released
	volSyncMu.Lock()
	detached, cut := run.detached, run.cut
	volSyncMu.Unlock()
	if !detached || cut {
		t.Fatalf("run.detached=%v run.cut=%v; want the detach to mark the run detached, not stopping", detached, cut)
	}
}

// A pull holding the lock (no sync of this mount running) is waited for as
// before: the detach cuts nothing and gives up only with its context.
func TestDetachWaitsForAPullAndCutsNothing(t *testing.T) {
	const sbx, mount = "sbx_detachcut2", "vm_detachcut2"
	t.Cleanup(func() { volPullLocks.Delete(sbx) })

	otherCtx, cancelOther := context.WithCancel(context.Background())
	defer cancelOther()
	other := &volSyncRun{sandboxID: sbx, cancel: cancelOther}
	volSyncMu.Lock()
	volSyncRuns["vm_detachcut2_other"] = other // another mount's sync: never this detach's to cut
	volSyncMu.Unlock()
	t.Cleanup(func() { volSyncMu.Lock(); delete(volSyncRuns, "vm_detachcut2_other"); volSyncMu.Unlock() })

	pullCtx, endPull := context.WithCancel(context.Background())
	released := holdDeviceLock(t, pullCtx, sbx)

	ctx, done := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer done()
	if _, err := volLockForDetach(ctx, sbx, mount, 20*time.Millisecond); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v; want the detach to wait on the pull until its context ends", err)
	}
	if otherCtx.Err() != nil || other.detached {
		t.Fatal("the detach cancelled another mount's sync")
	}
	endPull()
	<-released

	ctx2, done2 := context.WithTimeout(context.Background(), 2*time.Second)
	defer done2()
	unlock, err := volLockForDetach(ctx2, sbx, mount, time.Second)
	if err != nil {
		t.Fatalf("detach did not get the lock once the pull ended: %v", err)
	}
	unlock()
}

func TestCutSyncForDetachReportsWhetherOneRan(t *testing.T) {
	if volCutSyncForDetach("vm_detachcut_none") {
		t.Fatal("reported a cut with no sync running")
	}
}
