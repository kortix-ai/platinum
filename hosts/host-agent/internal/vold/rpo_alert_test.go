//go:build linux

package vold

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
)

// A commit too small, or drained too fast, to have been held by the store's
// bandwidth is not a drain sample: one such (prod 2026-11-25) read as
// ~47 GB/s and lifted the throttle limit out of reach.
func TestRpoDrainIgnoresSamplesUnderTheFloor(t *testing.T) {
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	t.Cleanup(func() { hostDrainBps.Store(0) })
	m.noteDrain(drainMinSample-1, 10*time.Second)
	m.noteDrain(1<<30, drainMinTime-time.Millisecond)
	m.noteDrain(64<<30, time.Millisecond) // the deduped commit: 64 GiB "in" 1 ms
	if r, h := m.drainBps.Load(), hostDrainBps.Load(); r != 0 || h != 0 {
		t.Fatalf("samples under the floor counted: mount %d B/s, host %d B/s", r, h)
	}
	m.noteDrain(256<<20, 2*time.Second)
	if r := m.drainBps.Load(); r != 128<<20 {
		t.Fatalf("a sample over the floor: %d B/s, want %d", r, 128<<20)
	}
}

// The figure in the backpressure alerts is the throttle's ceiling, and they
// say so.
func TestRpoAlertsLabelTheThrottleLimit(t *testing.T) {
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	var mu sync.Mutex
	alerts := map[string]string{}
	m.d.cfg.Alert = func(err error, tags map[string]string) {
		mu.Lock()
		alerts[tags["where"]] = err.Error()
		mu.Unlock()
	}
	rpoWrite(t, m, 2*unitsPerBlock, "x")
	now := time.Now()
	age(m, 50*time.Second)
	m.rpoCheck(now)
	mu.Lock()
	risk := alerts["vold.rpo_at_risk"]
	mu.Unlock()
	if want := fmt.Sprintf("throttle limit %d B/s", m.bpRate.Load()); !strings.Contains(risk, want) || !strings.Contains(risk, "drain estimate ") {
		t.Fatalf("at-risk alert %q, want %q and the drain estimate", risk, want)
	}
	age(m, 70*time.Second)
	m.rpoCheck(now.Add(time.Second))
	mu.Lock()
	bp := alerts["vold.rpo_backpressure"]
	mu.Unlock()
	if want := fmt.Sprintf("throttle limit %d B/s", m.bpRate.Load()); !strings.Contains(bp, want) {
		t.Fatalf("backpressure alert %q, want %q", bp, want)
	}
}

// The text is read from one snapshot: a commit that landed after the oldest
// unsaved write is never "no commit tried" (prod 2026-11-25: "no commit
// tried since the oldest unsaved write (last commit 0s ago)").
func TestRpoWhyIsSelfConsistent(t *testing.T) {
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	at := monoclock.Now() - int64(43*time.Second)
	m.stMu.Lock()
	m.st.LastCommitAt = time.Now().UTC()
	m.stMu.Unlock()
	s := m.unsavedWhy(at)
	if strings.Contains(s, "no commit tried") || !strings.Contains(s, "was cut before the oldest unsaved write") {
		t.Fatalf("a commit landed 0 s ago, the oldest write 43 s ago: %q", s)
	}
	m.stMu.Lock()
	m.st.LastCommitAt = time.Now().Add(-10 * time.Minute).UTC()
	m.stMu.Unlock()
	if s := m.unsavedWhy(at); !strings.Contains(s, "no commit tried since the oldest unsaved write (last commit 10m0s ago)") {
		t.Fatalf("last commit 10 min ago, the oldest write 43 s ago: %q", s)
	}
}

// A commit try in flight is named with its age, with or without an earlier
// error.
func TestRpoWhyNamesTheCommitInFlight(t *testing.T) {
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	m.commitSince.Store(monoclock.Now() - int64(3*time.Second))
	t.Cleanup(func() { m.commitSince.Store(0) })
	if s := m.unsavedWhy(monoclock.Now()); s != "no commit error; commit in flight for 3s" {
		t.Fatalf("in flight: %q", s)
	}
	e := "upload: 503"
	m.lastErr.Store(&e)
	if s := m.unsavedWhy(monoclock.Now()); s != "last commit error: upload: 503 (retry: commit in flight for 3s)" {
		t.Fatalf("in flight after an error: %q", s)
	}
}
