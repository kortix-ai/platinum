package main

import (
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

func i64(v int64) *int64 { return &v }

func TestCmdExecDeadlineIsReceiptPlusVisibility(t *testing.T) {
	at := time.Now()
	d, ok := cmdExecDeadline(hostCommand{VisibilityTimeoutS: i64(180), receivedAt: at})
	if !ok || !d.Equal(at.Add(180*time.Second)) {
		t.Fatalf("want receipt + 180 s, got %v ok=%v", d, ok)
	}
	for name, c := range map[string]hostCommand{
		"older control plane (no visibility)": {receivedAt: at},
		"zero visibility":                     {VisibilityTimeoutS: i64(0), receivedAt: at},
		"not from the poll loop":              {VisibilityTimeoutS: i64(180)},
	} {
		if _, ok := cmdExecDeadline(c); ok {
			t.Fatalf("%s: must carry no deadline", name)
		}
	}
}

// The prod case (.125, 2026-10-15): a start queued behind another operation of
// the same box for far longer than its deadline, then resumed a VM the control
// plane had already failed. Now it is refused the moment it gets the fence,
// without ever calling resume.
func TestAStartThatWaitedPastItsDeadlineIsRefusedWithoutTouchingTheVM(t *testing.T) {
	id := "sbx-start-expired-behind-fence"
	jail := t.TempDir()
	// Another operation (a transfer, a stop) holds the fence.
	unlockOther := lockSnapLifecycle(id)

	var resumeCalls atomic.Int32
	resume := func() (string, error) { resumeCalls.Add(1); return "10.42.0.9", nil }

	deadline := time.Now().Add(50 * time.Millisecond)
	done := make(chan error, 1)
	go func() {
		_, err := runSnapshotStartLifecycleBy(deadline, id, jail, nil, nil, resume)
		done <- err
	}()
	time.Sleep(120 * time.Millisecond) // the deadline passes while the start waits
	unlockOther()

	select {
	case err := <-done:
		if !errors.Is(err, errStartDeadlineSpent) {
			t.Fatalf("want errStartDeadlineSpent, got %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the start never returned")
	}
	if n := resumeCalls.Load(); n != 0 {
		t.Fatalf("an expired start must not touch the VM; resume was called %d time(s)", n)
	}
	// The refusal released the fence: the next operation proceeds.
	got := make(chan struct{})
	go func() { lockSnapLifecycle(id)(); close(got) }()
	select {
	case <-got:
	case <-time.After(5 * time.Second):
		t.Fatal("an expired start kept the lifecycle fence")
	}
}

func TestAStartWithinItsDeadlineRunsAfterWaiting(t *testing.T) {
	id := "sbx-start-in-time"
	jail := t.TempDir()
	t.Cleanup(func() { vmsMu.Lock(); delete(vms, id); vmsMu.Unlock() })
	unlockOther := lockSnapLifecycle(id)
	var resumeCalls atomic.Int32
	resume := func() (string, error) {
		resumeCalls.Add(1)
		vmsMu.Lock()
		vms[id] = &vmEntry{ip: "10.42.0.10"}
		vmsMu.Unlock()
		return "10.42.0.10", nil
	}
	done := make(chan error, 1)
	go func() {
		res, err := runSnapshotStartLifecycleBy(time.Now().Add(time.Minute), id, jail, nil, nil, resume)
		res.releaseLifecycle()
		done <- err
	}()
	time.Sleep(50 * time.Millisecond)
	unlockOther()
	if err := <-done; err != nil {
		t.Fatalf("a start inside its deadline must run, got %v", err)
	}
	if resumeCalls.Load() != 1 {
		t.Fatalf("resume called %d times, want 1", resumeCalls.Load())
	}
}

// A zero deadline (older control plane; every existing caller of
// runSnapshotStartLifecycle) never expires, however long the wait.
func TestAZeroDeadlineNeverExpires(t *testing.T) {
	if err := startDeadlineSpent("sbx-x", time.Time{}, time.Now().Add(-time.Hour), time.Now()); err != nil {
		t.Fatalf("zero deadline expired: %v", err)
	}
	if err := startDeadlineSpent("sbx-x", time.Now().Add(-time.Second), time.Now().Add(-time.Hour), time.Now()); !errors.Is(err, errStartDeadlineSpent) {
		t.Fatalf("a passed deadline must expire, got %v", err)
	}
}
