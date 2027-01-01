//go:build linux

package vold

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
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
	// The stall deadline is also watchTry's tick, which is when the alert is
	// checked: 300 ms ticks at 300 and 600 ms, inside the ~800 ms commit (16 puts)
	// and past the 150 ms threshold, while a 50 ms put has 6x headroom before it
	// counts as a stall. At 100 ms (2x) a put a loaded CI runner held over 100 ms
	// cancelled the commit as stalled (deploy-hosts 43985199330, 2026-11-17:
	// "commit stalled: no progress in upload for 100ms").
	m, _ := deadlineMount(t, 16, st, 300*time.Millisecond, 10*time.Second)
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

// localIndex builds an index for run, reporting progress every step while
// report is set, the way an index that reads only local state (a warm full
// rescan, a first full index) does; forever runs until the try ends.
type localIndex struct {
	fakeIndex
	run, step time.Duration
	report    bool
	forever   bool
}

func (x localIndex) Build(ctx context.Context, r IndexReq) (IndexResult, error) {
	t := time.NewTicker(x.step)
	defer t.Stop()
	end := time.After(x.run)
	if x.forever {
		end = nil
	}
	for {
		select {
		case <-ctx.Done():
			return IndexResult{}, ctx.Err()
		case <-end:
			return x.fakeIndex.Build(ctx, r)
		case <-t.C:
			if x.report {
				volimg.Progressed(ctx)
			}
		}
	}
}

func localIndexMount(t *testing.T, x localIndex, limit time.Duration) (*Mount, *fastCP) {
	t.Helper()
	m, cp := deadlineMount(t, 2, &slowStore{}, 200*time.Millisecond, limit)
	m.d.cfg.Progress = volimg.WithProgress
	x.fakeIndex = fakeIndex{pageBytes: 64}
	m.d.cfg.Index = x
	return m, cp
}

// A stage that asks the store nothing but reports the local work it does
// outlasts the stall window and lands; the same stage reporting nothing is
// cut at the window, and the error names the stage it stopped in.
func TestLocalWorkCountsAsCommitProgress(t *testing.T) {
	m, cp := localIndexMount(t, localIndex{run: time.Second, step: 50 * time.Millisecond, report: true}, 10*time.Second)
	took, err := commitOnce(t, m)
	if err != nil {
		t.Fatalf("an index reporting progress every 50 ms failed after %s: %v", took.Round(time.Millisecond), err)
	}
	if took < time.Second {
		t.Fatalf("the commit took %s, less than its index: the test proves nothing", took)
	}
	cp.mu.Lock()
	if len(cp.reqs) != 1 {
		t.Errorf("submits=%d, want 1", len(cp.reqs))
	}
	cp.mu.Unlock()

	m, _ = localIndexMount(t, localIndex{run: time.Second, step: 50 * time.Millisecond}, 10*time.Second)
	took, err = commitOnce(t, m)
	if !errors.Is(err, errCommitStalled) {
		t.Fatalf("err = %v after %s, want the stalled cause", err, took.Round(time.Millisecond))
	}
	if !strings.Contains(err.Error(), "no progress in index for ") {
		t.Fatalf("the stall does not name its stage: %v", err)
	}
	if took > 900*time.Millisecond {
		t.Fatalf("a silent index held the try for %s", took)
	}
}

// A stage that reports progress forever still ends at the cap, and frees
// commitMu with it.
func TestLocalWorkStillEndsAtTheCap(t *testing.T) {
	m, _ := localIndexMount(t, localIndex{step: 50 * time.Millisecond, report: true, forever: true}, 600*time.Millisecond)
	took, err := commitOnce(t, m)
	if !errors.Is(err, errCommitCap) {
		t.Fatalf("err = %v after %s, want the cap's cause", err, took.Round(time.Millisecond))
	}
	if took > 2*time.Second {
		t.Fatalf("the cap of %s held for %s", commitCap, took)
	}
	deadline := time.Now().Add(time.Second)
	for !m.commitMu.TryLock() {
		if time.Now().After(deadline) {
			t.Fatal("commitMu still held a second after the try ran out of time")
		}
		time.Sleep(10 * time.Millisecond)
	}
	m.commitMu.Unlock()
}

// A pack a try reuses is trusted for up to volimg.PackTrustedFor and the
// head CAS lands up to commitCap later: together they must stay inside the
// sweep's trash window, or a reused pack could be gone by the time the
// commit that names it lands.
func TestCommitCapKeepsTheGCMargin(t *testing.T) {
	if sum := volimg.PackTrustedFor + commitCap; sum >= gcTrashFloor {
		t.Fatalf("a pack trusted for %s plus a try of up to %s is %s, not inside the %s trash window",
			volimg.PackTrustedFor, commitCap, sum, gcTrashFloor)
	}
}
