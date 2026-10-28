//go:build linux

package vold

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"testing"
	"time"
)

// slowStore stores each block after delay, the way a busy bucket does; hang
// stores nothing until the caller gives up.
type slowStore struct {
	*memStore
	delay time.Duration
	hang  bool
	puts  atomic.Int64
}

func (s *slowStore) Put(ctx context.Context, org string, raw []byte) (string, bool, error) {
	wait := time.After(s.delay)
	if s.hang {
		wait = nil
	}
	select {
	case <-ctx.Done():
		return "", false, ctx.Err()
	case <-wait:
	}
	s.puts.Add(1)
	return s.memStore.Put(ctx, org, raw)
}

// deadlineMount is a mount with n distinct dirty blocks behind st, and the
// commit deadline shortened to stall and limit.
func deadlineMount(t *testing.T, n int, st *slowStore, stall, limit time.Duration) (*Mount, *fastCP) {
	t.Helper()
	prevStall, prevCap := commitStall, commitCap
	commitStall, commitCap = stall, limit
	t.Cleanup(func() { commitStall, commitCap = prevStall, prevCap })
	m, cp, _ := newFastMount(t, int64(n)*BlockSize, true)
	st.memStore = m.d.cfg.Store.(*memStore)
	m.d.cfg.Store = st
	m.d.cfg.Parallelism = 1
	for i := 0; i < n; i++ {
		if err := m.writeAt(context.Background(), []byte(fmt.Sprintf("block %d", i)), int64(i)*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	return m, cp
}

func commitOnce(t *testing.T, m *Mount) (time.Duration, error) {
	t.Helper()
	m.startLoop()
	t.Cleanup(m.stopLoop)
	t0 := time.Now()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	_, err := m.Commit(ctx, nil, CommitOpts{Reason: "api", NoFreeze: true})
	return time.Since(t0), err
}

// A commit that keeps storing blocks runs past the stall window and lands:
// it used to be cut at a flat deadline however far along it was, and every
// retry started over and was cut at the same point.
func TestCommitThatProgressesOutlastsTheStallWindow(t *testing.T) {
	const n = 12
	st := &slowStore{delay: 50 * time.Millisecond}
	m, cp := deadlineMount(t, n, st, 200*time.Millisecond, 10*time.Second)
	took, err := commitOnce(t, m)
	if err != nil {
		t.Fatalf("a commit storing a block every 50 ms failed after %s: %v", took.Round(time.Millisecond), err)
	}
	if took < commitStall {
		t.Fatalf("the commit took %s, inside the stall window of %s: the test proves nothing", took, commitStall)
	}
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if len(cp.reqs) != 1 || st.puts.Load() != n {
		t.Fatalf("submits=%d puts=%d, want 1 and %d", len(cp.reqs), st.puts.Load(), n)
	}
}

// A commit that stores nothing is cut at the stall window, and says so.
func TestCommitWithoutProgressIsCutAtTheStallWindow(t *testing.T) {
	st := &slowStore{hang: true}
	m, cp := deadlineMount(t, 4, st, 200*time.Millisecond, 10*time.Second)
	took, err := commitOnce(t, m)
	if !errors.Is(err, errCommitStalled) {
		t.Fatalf("err = %v, want the stalled cause", err)
	}
	if took > 2*time.Second {
		t.Fatalf("a stuck commit held on for %s", took)
	}
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if len(cp.reqs) != 0 {
		t.Fatalf("a stalled commit was submitted")
	}
}

// A commit that keeps progressing still ends at the cap.
func TestCommitThatNeverEndsIsCutAtTheCap(t *testing.T) {
	st := &slowStore{delay: 50 * time.Millisecond}
	m, _ := deadlineMount(t, 40, st, 200*time.Millisecond, 600*time.Millisecond)
	took, err := commitOnce(t, m)
	if !errors.Is(err, errCommitCap) {
		t.Fatalf("err = %v after %s, want the cap's cause", err, took.Round(time.Millisecond))
	}
	if took > 2*time.Second {
		t.Fatalf("the cap of %s held for %s", commitCap, took)
	}
}

// leaseCP grants short intent leases and counts the renewals.
type leaseCP struct {
	*fastCP
	lease  time.Duration
	begins atomic.Int64
}

func (c *leaseCP) BeginIntent(ctx context.Context, r IntentReq) (Intent, error) {
	c.begins.Add(1)
	in, err := c.fastCP.BeginIntent(ctx, r)
	in.LeaseExpiresAt = time.Now().Add(c.lease).UTC().Format(time.RFC3339Nano)
	return in, err
}

// A try that outlasts its intent's lease renews it while it runs.
func TestLongCommitRenewsItsIntent(t *testing.T) {
	prev := intentRenewFloor
	intentRenewFloor = 10 * time.Millisecond
	t.Cleanup(func() { intentRenewFloor = prev })
	st := &slowStore{delay: 50 * time.Millisecond}
	m, cp := deadlineMount(t, 12, st, time.Second, 10*time.Second)
	lcp := &leaseCP{fastCP: cp, lease: 200 * time.Millisecond}
	m.d.cfg.CP = lcp
	m.st.Policy.InlineMeta = false // the intent opens at once
	if _, err := commitOnce(t, m); err != nil {
		t.Fatal(err)
	}
	if n := lcp.begins.Load(); n < 3 {
		t.Fatalf("a 600 ms commit under a 200 ms lease opened its intent %d time(s) and never renewed it", n)
	}
}

// A try that runs long without landing reports the mount unflushed and
// alerts on the schedule a failed try would: those used to wait for the try
// to fail, up to commitCap later.
func TestLongCommitAlertsWhileItRuns(t *testing.T) {
	prevReport, prevAlert := unflushedReportAfter, unflushedAlertAfter
	unflushedReportAfter, unflushedAlertAfter = 0, 150*time.Millisecond
	t.Cleanup(func() { unflushedReportAfter, unflushedAlertAfter = prevReport, prevAlert })
	st := &slowStore{delay: 50 * time.Millisecond}
	m, _ := deadlineMount(t, 16, st, 100*time.Millisecond, 10*time.Second)
	var alerts atomic.Int64
	m.d.cfg.Alert = func(err error, tags map[string]string) {
		if tags["where"] == "vold.mount_unflushed" && st.puts.Load() < 16 {
			alerts.Add(1)
		}
	}
	if _, err := commitOnce(t, m); err != nil {
		t.Fatal(err)
	}
	if alerts.Load() == 0 {
		t.Fatalf("an 800 ms try past a 150 ms alert threshold never alerted while it ran")
	}
	if m.Stats().Unflushed {
		t.Fatalf("the mount stayed unflushed after the commit landed")
	}
}
