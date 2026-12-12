//go:build linux

package vold

import (
	"errors"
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

// The at-risk and backpressure states are the brake working on a guest that
// writes faster than its saves drain (prod EU 2026-11-26..28: ~180 error
// reports from ~120 CI-cache and workspace volumes filling GBs at once,
// nearly all saved inside the target). They are warnings, raised once per
// backpressure episode however long it lasts; only the breach is an alert.
func TestRpoBrakeWarnsOncePerEpisodeAndOnlyTheBreachAlerts(t *testing.T) {
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	var mu sync.Mutex
	alerts, warns := map[string]int{}, map[string]int{}
	m.d.cfg.Alert = func(err error, tags map[string]string) { mu.Lock(); alerts[tags["where"]]++; mu.Unlock() }
	m.d.cfg.Warn = func(err error, tags map[string]string) { mu.Lock(); warns[tags["where"]]++; mu.Unlock() }
	counts := func() (a, w map[string]int) {
		mu.Lock()
		defer mu.Unlock()
		a, w = map[string]int{}, map[string]int{}
		for k, v := range alerts {
			a[k] = v
		}
		for k, v := range warns {
			w[k] = v
		}
		return a, w
	}
	// An hour since the last warning of each kind.
	anHourOn := func() {
		past := monoclock.Now() - int64(2*time.Hour)
		m.rpoRiskAlert.Store(past)
		m.bpAlert.Store(past)
	}
	rpoWrite(t, m, 2*unitsPerBlock, "x")
	// A store that drains slower than the guest writes: the projection is
	// past the target while the oldest write is still inside it.
	m.drainBps.Store(100)
	// One episode, looked at again and again, hours apart: braking hard,
	// the writes unsaved the whole time but inside the target.
	for i := 0; i < 4; i++ {
		age(m, 50*time.Second)
		m.rpoCheck(time.Now())
		anHourOn()
	}
	if !m.bp.Load() {
		t.Fatal("no backpressure past three quarters of the target")
	}
	a, w := counts()
	if len(a) != 0 {
		t.Fatalf("alerts %v inside the target, want none", a)
	}
	if w["vold.rpo_at_risk"] != 1 || w["vold.rpo_backpressure"] != 1 {
		t.Fatalf("warnings %v over one long episode, want one at-risk and one backpressure", w)
	}
	// The breach is still an alert.
	age(m, 70*time.Second)
	m.rpoCheck(time.Now())
	if a, _ := counts(); a["vold.rpo_breach"] != 1 || len(a) != 1 {
		t.Fatalf("alerts %v past the target, want the breach alone", a)
	}
	// The episode ends (everything saved) and a new one starts an hour
	// after the last warning: it warns again.
	m.setRate(0, 0)
	m.bpZeroAt.Store(monoclock.Now() - int64(2*bpLiftAfter))
	m.setRate(0, 0)
	if m.bp.Load() || m.riskWarned.Load() || m.bpWarned.Load() {
		t.Fatalf("lifted: backpressure %v, warned %v/%v", m.bp.Load(), m.riskWarned.Load(), m.bpWarned.Load())
	}
	anHourOn()
	age(m, 50*time.Second)
	m.rpoCheck(time.Now())
	if _, w := counts(); w["vold.rpo_at_risk"] != 2 {
		t.Fatalf("warnings %v in the next episode, want a second at-risk", w)
	}
}

// With no Warn hook the warnings still reach Alert: a caller that does not
// tell them apart loses nothing.
func TestRpoWarningsFallBackToAlert(t *testing.T) {
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	var mu sync.Mutex
	var got []string
	m.d.cfg.Alert = func(err error, tags map[string]string) { mu.Lock(); got = append(got, tags["where"]); mu.Unlock() }
	m.d.cfg.Warn = nil
	rpoWrite(t, m, 2*unitsPerBlock, "x")
	age(m, 50*time.Second)
	m.rpoCheck(time.Now())
	mu.Lock()
	defer mu.Unlock()
	if len(got) != 1 || got[0] != "vold.rpo_at_risk" {
		t.Fatalf("alerts %q, want the at-risk warning", got)
	}
}

// A breach while the first commit try is still retrying (2026-12-03: one
// map segment PUT hung ~70 s, the next round landed and nothing was lost)
// does not alert; once a try has failed, or the try runs rpoInFlightGrace
// past the RPO, it does.
func TestRpoBreachWaitsForTheRetries(t *testing.T) {
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	var mu sync.Mutex
	alerts := map[string]int{}
	m.d.cfg.Alert = func(err error, tags map[string]string) { mu.Lock(); alerts[tags["where"]]++; mu.Unlock() }
	m.d.cfg.Warn = func(error, map[string]string) {}
	breaches := func() int { mu.Lock(); defer mu.Unlock(); return alerts["vold.rpo_breach"] }
	rearm := func() { m.rpoAlert.Store(monoclock.Now() - int64(2*time.Hour)) }
	rpoWrite(t, m, 2*unitsPerBlock, "x")

	// Past the 60 s target, a commit try in flight for 65 s, nothing failed.
	m.commitSince.Store(monoclock.Now() - int64(65*time.Second))
	t.Cleanup(func() { m.commitSince.Store(0) })
	age(m, 70*time.Second)
	m.rpoCheck(time.Now())
	if n := breaches(); n != 0 {
		t.Fatalf("%d breach alerts while the first try still retries, want none", n)
	}

	// The try fails (its retries spent): the breach alerts.
	m.noteFailure(errors.New("put maps 1234: InternalError"))
	m.rpoCheck(time.Now())
	if n := breaches(); n != 1 {
		t.Fatalf("%d breach alerts after a failed try, want 1", n)
	}

	// A failure from before the oldest unsaved write does not count; a try
	// in flight that long past the RPO does.
	rearm()
	m.failedAt.Store(monoclock.Now() - int64(10*time.Minute))
	m.rpoCheck(time.Now())
	if n := breaches(); n != 1 {
		t.Fatalf("an old failure raised the breach: %d alerts", n)
	}
	age(m, 60*time.Second+rpoInFlightGrace+5*time.Second)
	m.rpoCheck(time.Now())
	if n := breaches(); n != 2 {
		t.Fatalf("%d breach alerts with a try in flight %s past the RPO, want 2", n, rpoInFlightGrace)
	}

	// No try in flight: past the target is a breach at once, as before.
	rearm()
	m.commitSince.Store(0)
	m.failedAt.Store(0)
	age(m, 70*time.Second)
	m.rpoCheck(time.Now())
	if n := breaches(); n != 3 {
		t.Fatalf("%d breach alerts with no try in flight, want 3", n)
	}
}
