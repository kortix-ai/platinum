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

// A deferred run schedules its next one, backing off, at most
// volLogRetryTries in a row; a run that ends undeferred stops them.
func TestVolLogApplyDeferredRunFollowsUp(t *testing.T) {
	prevRun, prevMin, prevTries := volLogRetryRun, volLogRetryMin, volLogRetryTries
	ran := make(chan string, 16)
	volLogRetryMin, volLogRetryTries = 10*time.Millisecond, 2
	t.Cleanup(func() { volLogRetryRun, volLogRetryMin, volLogRetryTries = prevRun, prevMin, prevTries })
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
	for i := 0; i < 2; i++ {
		run()
		select {
		case p := <-ran:
			if p != string(payload) {
				t.Fatalf("follow-up payload %s, want %s", p, payload)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("no follow-up after deferral %d", i+1)
		}
	}
	run() // the third in a row: no more follow-ups
	select {
	case <-ran:
		t.Fatal("a follow-up past volLogRetryTries")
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
