package main

import (
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

// main2 2026-11-04 19:09: a `ptxp restart` of a guest in a write storm took
// 58 s (sync 13 s, then a freeze-commit 45 s). A guest that still answers
// pings no longer gets that long: past its sync or freeze budget the stop
// kills the VM and commits crash-consistently, all inside ~10 s.

func stubNormalStop(t *testing.T, syncErr error, syncTook time.Duration, freezeFails bool, freezeTook time.Duration, h *hungSteps) {
	t.Helper()
	ps, pc, psb, pfb := normalStopSync, normalStopCommit, stopSyncBudget, stopFreezeBudget
	stopSyncBudget, stopFreezeBudget = 200*time.Millisecond, 300*time.Millisecond
	normalStopSync = func(string, time.Duration) (any, error) {
		time.Sleep(syncTook)
		h.note("sync")
		return nil, syncErr
	}
	normalStopCommit = func(_ string, alive bool, _ time.Duration) map[string]bool {
		time.Sleep(freezeTook)
		if alive {
			h.note("freeze-commit")
		}
		if freezeFails {
			return map[string]bool{"vm_root": true}
		}
		return map[string]bool{}
	}
	t.Cleanup(func() { normalStopSync, normalStopCommit, stopSyncBudget, stopFreezeBudget = ps, pc, psb, pfb })
}

func runningVM(t *testing.T, id string) {
	t.Helper()
	vmsMu.Lock()
	vms[id] = &vmEntry{}
	vmsMu.Unlock()
	t.Cleanup(func() {
		vmsMu.Lock()
		delete(vms, id)
		vmsMu.Unlock()
		stopOutcomes.Delete(id)
	})
}

func TestAStopWhoseGuestSyncTimesOutKillsFirstAndCommitsCrashConsistently(t *testing.T) {
	const id = "sbx_storm_sync"
	runningVM(t, id)
	stubPing(t, true) // the guest answers pings: a write storm, not a hang
	h := stubHungSteps(t, 0, 0, 0)
	stubNormalStop(t, errors.New("exec timed out"), 0, false, 0, h)
	if err := stopRootVolume(id); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(h.order, ","); got != "sync,kill,commit,close" {
		t.Fatalf("order = %s, want sync,kill,commit,close (no freeze of a guest whose sync timed out)", got)
	}
	if o := takeStopOutcome(id); o.saved != savedCrashConsistent {
		t.Fatalf("outcome = %+v, want crash_consistent", o)
	}
}

func TestAStopWhoseFreezeCommitMissesItsBudgetKillsThenCommitsCrashConsistently(t *testing.T) {
	const id = "sbx_storm_freeze"
	runningVM(t, id)
	stubPing(t, true)
	h := stubHungSteps(t, 0, 0, 0)
	stubNormalStop(t, nil, 0, true, 0, h)
	if err := stopRootVolume(id); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(h.order, ","); got != "sync,freeze-commit,kill,commit,close" {
		t.Fatalf("order = %s, want sync,freeze-commit,kill,commit,close", got)
	}
	if o := takeStopOutcome(id); o.saved != savedCrashConsistent {
		t.Fatalf("outcome = %+v, want crash_consistent", o)
	}
}

func TestAStopOfAGuestInAWriteStormIsBounded(t *testing.T) {
	const id = "sbx_storm_bound"
	runningVM(t, id)
	stubPing(t, true)
	shrinkHungBudget(t, 1500*time.Millisecond, 200*time.Millisecond)
	pf := hungStopFloor
	hungStopFloor = 400 * time.Millisecond
	t.Cleanup(func() { hungStopFloor = pf })
	// Everything slow: the sync uses its whole budget, the freeze-commit
	// fails late, the crash commit and the close take longer than any budget.
	h := stubHungSteps(t, 0, 5*time.Second, 5*time.Second)
	stubNormalStop(t, nil, 200*time.Millisecond, true, 300*time.Millisecond, h)
	t0 := time.Now()
	var wg sync.WaitGroup
	wg.Add(1)
	go func() { defer wg.Done(); _ = stopRootVolume(id) }()
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(15 * time.Second):
		t.Fatal("the stop did not return")
	}
	// The stubbed commit sleeps 5 s whatever its budget (a commit that does
	// not honour its context), so the bound under test is the close: the stop
	// returns at its deadline even when the close has not finished.
	if took := time.Since(t0); took > 7*time.Second {
		t.Fatalf("stop took %s", took)
	}
}
