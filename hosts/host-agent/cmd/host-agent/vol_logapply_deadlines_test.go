package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A batch's commit hold waits out the commit in flight, which a stalled
// control plane keeps in flight (prod: "logapply: hold commits: Post
// http://vold/v1/mounts/<id>/hold: context deadline exceeded"). Past the
// batch's wait that is errVolLogHoldBusy, which ends the run deferred; the
// run's own end stays what it was.
func TestVolLogApplyHoldBehindAStalledCommitDefers(t *testing.T) {
	prev := volLogHoldWait
	volLogHoldWait = 100 * time.Millisecond
	t.Cleanup(func() { volLogHoldWait = prev })
	a := &volLogApplier{c: vold.NewClient(volHoldStallVold(t)), mountID: "vm_holdstall", gen: 1}
	if _, err := a.hold(context.Background()); !errors.Is(err, errVolLogHoldBusy) {
		t.Fatalf("err = %v, want errVolLogHoldBusy", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := a.hold(ctx); errors.Is(err, errVolLogHoldBusy) || err == nil {
		t.Fatalf("err = %v under an ended run, want a plain failure", err)
	}
}

// A deferred run schedules its next one, backing off; past
// volLogRetryTries in a row it goes on at volLogRetrySlow, and past twice
// that at volLogRetryRare, instead of giving up (the entries it kept would
// wait for an append that may never come). A run that ends undeferred stops
// them.
func TestVolLogApplyDeferredRunFollowsUp(t *testing.T) {
	prevRun, prevMin, prevTries, prevSlow, prevRare := volLogRetryRun, volLogRetryMin, volLogRetryTries, volLogRetrySlow, volLogRetryRare
	ran := make(chan string, 16)
	volLogRetryMin, volLogRetryTries, volLogRetrySlow, volLogRetryRare = 10*time.Millisecond, 2, 50*time.Millisecond, 150*time.Millisecond
	t.Cleanup(func() {
		volLogRetryRun, volLogRetryMin, volLogRetryTries, volLogRetrySlow, volLogRetryRare = prevRun, prevMin, prevTries, prevSlow, prevRare
	})
	volLogStallCP(t, 0, "")
	volLogRetryRun = func(p json.RawMessage) { ran <- string(p) }
	const mount = "vm_logfollow"
	payload, _ := json.Marshal(map[string]string{"sandboxId": "sbx_logfollow", "mountId": mount})
	run := func() {
		ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer cancel()
		if res, err := volCmdLogApply(ctx, payload); err != nil || res.(map[string]any)["deferred"] != "cp_busy" {
			t.Fatalf("run = %v, %v; want deferred=cp_busy", res, err)
		}
	}
	follows := func(i int) {
		select {
		case p := <-ran:
			if q, err := volParseApplyTarget("volume.logapply", json.RawMessage(p)); err != nil || q.SandboxID != "sbx_logfollow" || q.MountID != mount {
				t.Fatalf("follow-up payload %s", p)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("no follow-up after deferral %d", i)
		}
	}
	for i := 1; i <= 6; i++ { // two within the tries, two past them, two past twice them
		// The follow-up's timer is armed inside run(): a lower bound is
		// measured from before run() (the timer cannot be armed earlier), an
		// upper bound from after it (it cannot be armed later), so both hold
		// whatever run() costs. Measured from run()'s return alone, its tail
		// came off the interval and a 50 ms retry read 38.8 ms (Dev deploy
		// 41859448694, 2026-11-04).
		start := time.Now()
		run()
		end := time.Now()
		follows(i)
		since, after := time.Since(start), time.Since(end)
		switch {
		case i > 4 && since < 150*time.Millisecond:
			t.Fatalf("follow-up %d past twice volLogRetryTries %s after the run began, want volLogRetryRare", i, since)
		case i > 2 && i <= 4 && (since < 50*time.Millisecond || after >= 145*time.Millisecond):
			t.Fatalf("follow-up %d past volLogRetryTries %s after the run began (%s after it ended), want volLogRetrySlow", i, since, after)
		}
	}
	volLogFollowUp(mount, nil, nil) // a run that ended undeferred
	select {
	case <-ran:
		t.Fatal("a follow-up after the mount's run went through")
	case <-time.After(200 * time.Millisecond):
	}
	volLogRetryMu.Lock()
	_, left := volLogRetries[mount]
	volLogRetryMu.Unlock()
	if left {
		t.Fatal("the follow-ups were not ended")
	}
}

// The sync's own budgets end a stalled commit merge or hold inside the
// command's deadline, and release the hold the daemon would grant late.
func TestVolSyncBudgetsEndStalledWaits(t *testing.T) {
	prevRun, prevC, prevR := volSyncRetryRun, volSyncCommitBudget, volSyncApplyReserve
	volSyncRetryRun = func(string, string) {}
	volSyncCommitBudget, volSyncApplyReserve = 200*time.Millisecond, time.Second
	t.Cleanup(func() { volSyncRetryRun, volSyncCommitBudget, volSyncApplyReserve = prevRun, prevC, prevR })
	stall := func(w http.ResponseWriter, r *http.Request) { <-r.Context().Done() }

	rig := newSettleRig(t, "sbx_budget", "vm_budget_commit", false)
	rig.commit = stall
	if r, msg := rig.run(); msg != "" || r["deferred"] != "stalled" {
		t.Fatalf("stalled commit: result = %v (failure %q), want deferred=stalled", r, msg)
	}

	rig = newSettleRig(t, "sbx_budget", "vm_budget_hold", false)
	var released atomic.Bool
	rig.hold = func(w http.ResponseWriter, r *http.Request, ms int64) bool {
		if ms > 0 {
			stall(w, r)
			return true
		}
		released.Store(true)
		return false
	}
	start := time.Now()
	if r, msg := rig.runWithin(6 * time.Second); msg != "" || r["deferred"] != "stalled" {
		t.Fatalf("stalled hold: result = %v (failure %q), want deferred=stalled", r, msg)
	}
	if !released.Load() {
		t.Fatal("the hold that timed out was not released")
	}
	if d := time.Since(start); d > 30*time.Second {
		t.Fatalf("the stalled hold took %s", d)
	}
}
