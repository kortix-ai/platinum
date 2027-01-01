package vold

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

// fencingCP refuses every commit the way the control plane refuses a root
// disk's commits once the sandbox was started on another host.
type fencingCP struct {
	fastCP
	submits atomic.Int32
	gens    []int
}

func (c *fencingCP) SubmitCommit(_ context.Context, r CommitReq) (CommitResp, error) {
	c.submits.Add(1)
	c.mu.Lock()
	c.gens = append(c.gens, r.Generation)
	c.mu.Unlock()
	return CommitResp{}, errors.New(`vol POST commits: 409 {"error":"this root disk generation is no longer the writer","code":"mount_fenced"}`)
}

// Every commit and intent names the generation the host holds: the control
// plane fences a root disk on it.
func TestCommitCarriesTheGeneration(t *testing.T) {
	m, cp, _ := newFastMount(t, 4*BlockSize, false)
	m.st.Generation = 7
	if err := m.writeAt(context.Background(), []byte("root"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	if _, err := m.commitEpoch(context.Background(), takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	if len(cp.reqs) != 1 || cp.reqs[0].Generation != 7 {
		t.Fatalf("commit requests %+v: want one with generation 7", cp.reqs)
	}
}

// A fenced generation commits nothing more: no retry loop against the
// refusal, every waiter is answered, and once its device is closed the mount
// is retired (its overlays can never land anywhere).
func TestFencedMountStopsCommitting(t *testing.T) {
	m, _, _ := newFastMount(t, 4*BlockSize, false)
	cp := &fencingCP{fastCP: *newFastCP()}
	m.d.cfg.CP = cp
	m.d.cfg.Guest = &fakeGuest{caps: []string{GuestCap}}
	m.st.Generation = 3
	m.st.Policy.BackgroundMs = 20
	m.d.mounts[m.key()] = m
	if err := m.writeAt(context.Background(), []byte("written after the cut"), 5*UnitSize); err != nil {
		t.Fatal(err)
	}
	m.startLoop()
	deadline := time.Now().Add(5 * time.Second)
	for !m.Fenced() {
		if time.Now().After(deadline) {
			t.Fatalf("mount never fenced (%d submits)", cp.submits.Load())
		}
		time.Sleep(10 * time.Millisecond)
	}
	n := cp.submits.Load()
	// More guest writes and an explicit commit: nothing is sent.
	if err := m.writeAt(context.Background(), []byte("more"), 9*UnitSize); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	_, err := m.Commit(ctx, m.d.cfg.Guest, CommitOpts{Reason: "api"})
	cancel()
	if !errors.Is(err, ErrFenced) {
		t.Fatalf("explicit commit of a fenced mount: %v, want ErrFenced", err)
	}
	time.Sleep(300 * time.Millisecond)
	if got := cp.submits.Load(); got != n {
		t.Fatalf("a fenced mount kept submitting: %d -> %d", n, got)
	}
	for _, g := range cp.gens {
		if g != 3 {
			t.Fatalf("submitted generation %d, want 3", g)
		}
	}
	m.closed.Store(true)
	select {
	case <-m.loopDone:
	case <-time.After(3 * time.Second):
		t.Fatal("a closed fenced mount was not retired")
	}
}

// A root disk's cadence commit waits while the guest writes hard (its sync
// overruns the budget) instead of freezing it behind all that dirty data; an
// explicit commit never waits, and the wait is bounded.
func TestHardWriterCommitIsPutOff(t *testing.T) {
	m := newTestMount(t, 4*BlockSize)
	g := &syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
	m.d.cfg.Guest = g
	m.st.Policy.SyncBudgetMs = 1
	m.st.Policy.MaxDeferMs = 200
	g.onSync = func() {
		time.Sleep(5 * time.Millisecond)
		if err := m.writeAt(context.Background(), []byte("still writing"), 9*UnitSize); err != nil {
			t.Error(err)
		}
	}
	e, _, err := m.freezeSwitch(context.Background(), CommitOpts{Reason: "background"})
	if err != nil || e != nil || g.freezes != 0 {
		t.Fatalf("cadence under a hard writer: epoch=%v err=%v freezes=%d, want put off", e, err, g.freezes)
	}
	if m.activeClean(true) {
		t.Fatal("the put-off data left the active epoch")
	}
	e, _, err = m.freezeSwitch(context.Background(), CommitOpts{Reason: "api"})
	if err != nil || e == nil || g.freezes != 1 {
		t.Fatalf("explicit commit: epoch=%v err=%v freezes=%d, want frozen", e, err, g.freezes)
	}
	// Still writing hard: put off again, until MaxDeferMs has passed.
	if e, _, _ = m.freezeSwitch(context.Background(), CommitOpts{Reason: "background"}); e != nil || g.freezes != 1 {
		t.Fatalf("second cadence: epoch=%v freezes=%d, want put off", e, g.freezes)
	}
	m.deferSince = time.Now().Add(-time.Second)
	if e, _, _ = m.freezeSwitch(context.Background(), CommitOpts{Reason: "background"}); e == nil || g.freezes != 2 {
		t.Fatalf("cadence past MaxDeferMs: epoch=%v freezes=%d, want committed", e, g.freezes)
	}
	// Without the budget (a data volume's policy) nothing is put off.
	m2 := newTestMount(t, 4*BlockSize)
	g2 := &syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
	g2.onSync = func() {
		time.Sleep(5 * time.Millisecond)
		_ = m2.writeAt(context.Background(), []byte("x"), 9*UnitSize)
	}
	m2.d.cfg.Guest = g2
	if e, _, _ := m2.freezeSwitch(context.Background(), CommitOpts{Reason: "background"}); e == nil || g2.freezes != 1 {
		t.Fatalf("no budget: epoch=%v freezes=%d", e, g2.freezes)
	}
}
