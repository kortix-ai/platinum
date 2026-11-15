package vold

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
)

// A host's wall clock steps (an NTP correction, a resume) by hours. Every
// elapsed time the daemon acts on is kept on monoclock, so no step moves it.

const clockStep = 3 * time.Hour

// stepWall steps the wall clock by d for the rest of the test.
func stepWall(t *testing.T, d time.Duration) { t.Cleanup(monoclock.StepWall(d)) }

// loopNow is the time.Now() the commit loop hands rpoCheck and held.
func loopNow() time.Time { return monoclock.Time(monoclock.Now()) }

func alertCounts(m *Mount) func() map[string]int {
	var mu sync.Mutex
	alerts := map[string]int{}
	m.d.cfg.Alert = func(err error, tags map[string]string) {
		mu.Lock()
		alerts[tags["where"]]++
		mu.Unlock()
	}
	return func() map[string]int {
		mu.Lock()
		defer mu.Unlock()
		out := map[string]int{}
		for k, v := range alerts {
			out[k] = v
		}
		return out
	}
}

// A step back used to make the oldest unsaved write read as hours younger
// (negative): backpressure, the at-risk warning and the breach alert all
// went off while unsaved writes kept growing. A step forward made a second
// old write read as hours old: writes held at the floor and a false breach.
func TestRpoAgeIgnoresWallClockSteps(t *testing.T) {
	t.Run("back", func(t *testing.T) {
		m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
		alerts := alertCounts(m)
		rpoWrite(t, m, 2*unitsPerBlock, "x")
		age(m, 70*time.Second)
		stepWall(t, -clockStep)
		m.rpoCheck(loopNow())
		if m.bpRate.Load() == 0 || !m.bp.Load() {
			t.Fatalf("70 s unsaved after a step back: rate %d bp %v, want the brake", m.bpRate.Load(), m.bp.Load())
		}
		if a := alerts(); a["vold.rpo_breach"] != 1 {
			t.Fatalf("alerts %v, want the breach", a)
		}
	})
	t.Run("forward", func(t *testing.T) {
		m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
		alerts := alertCounts(m)
		rpoWrite(t, m, 2*unitsPerBlock, "x")
		stepWall(t, clockStep)
		m.rpoCheck(loopNow())
		if m.bpRate.Load() != 0 || m.bp.Load() {
			t.Fatalf("a fresh write after a step forward: rate %d bp %v, want none", m.bpRate.Load(), m.bp.Load())
		}
		if a := alerts(); len(a) != 0 {
			t.Fatalf("alerts %v, want none", a)
		}
	})
}

// A step back used to keep the backpressure flag (which unpaces guest
// FLUSH commits) up for the size of the step after the brake lifted.
func TestBackpressureFlagLiftsAcrossAStepBack(t *testing.T) {
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	m.setRate(4<<20, time.Minute)
	m.setRate(0, 0)
	m.bpZeroAt.Store(monoclock.Now() - int64(bpLiftAfter))
	stepWall(t, -clockStep)
	m.setRate(0, 0)
	if m.bp.Load() {
		t.Fatal("backpressure flag kept past bpLiftAfter after a step back")
	}
}

// A step back used to silence a mount's hourly alerts for the step on top
// of the hour.
func TestHourlyAlertAcrossAStepBack(t *testing.T) {
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	alerts := alertCounts(m)
	var last atomic.Int64
	last.Store(monoclock.Now() - int64(2*time.Hour))
	stepWall(t, -clockStep)
	m.alertOnce(&last, loopNow(), "vold.rpo_breach", errors.New("x"), time.Minute)
	if a := alerts(); a["vold.rpo_breach"] != 1 {
		t.Fatalf("alerts %v: the alert two hours after the last stayed silent", a)
	}
}

// A step back used to put the earliest a guest FLUSH may freeze again hours
// out: FLUSH commits waited for the cadence instead.
func TestFlushPaceAcrossAStepBack(t *testing.T) {
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	m.lastPause.Store(int64(time.Second))
	m.lastThaw.Store(monoclock.Now())
	stepWall(t, -clockStep)
	if wait := m.flushPaceUntil(time.Minute).Sub(loopNow()); wait > time.Second {
		t.Fatalf("a FLUSH waits %s after a 1 s freeze, want at most 1 s", wait.Round(time.Second))
	}
}

// A step back used to push the stall watchdog's first look out by the step:
// a commit making no progress ran to commitCap instead of commitStall.
func TestCommitStallAcrossAStepBack(t *testing.T) {
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	prevStall, prevCap := commitStall, commitCap
	commitStall, commitCap = 50*time.Millisecond, time.Minute
	t.Cleanup(func() { commitStall, commitCap = prevStall, prevCap })
	ctx, done := m.d.commitCtx(context.Background())
	defer done()
	stepWall(t, -clockStep)
	select {
	case <-ctx.Done():
		if !errors.Is(context.Cause(ctx), errCommitStalled) {
			t.Fatalf("ended with %v, want the stall", context.Cause(ctx))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a commit without progress was not cut as stalled after a step back")
	}
}

// A step back used to keep a lapsed hold (its holder gone) holding the
// cadence commits for the step; a step forward ended a live sync's hold.
func TestCommitHoldAcrossWallSteps(t *testing.T) {
	t.Run("back", func(t *testing.T) {
		m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
		m.HoldFor("sync", 10*time.Second)
		m.holdMu.Lock()
		m.holds["sync"] -= int64(11 * time.Second) // the holder went away 11 s ago
		m.holdUntil.Add(-int64(11 * time.Second))
		m.holdMu.Unlock()
		stepWall(t, -clockStep)
		if m.held(loopNow()) {
			t.Fatal("a lapsed hold still holds after a step back")
		}
	})
	t.Run("forward", func(t *testing.T) {
		m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
		m.HoldFor("sync", 10*time.Second)
		stepWall(t, clockStep)
		if !m.held(loopNow()) {
			t.Fatal("a live hold ended by a step forward")
		}
	})
}

// A step back used to keep the data disk's free space cached for the step:
// the bound on unsaved fast-ack bytes went on reading a disk that filled.
func TestDiskFreeAcrossAStepBack(t *testing.T) {
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	var stats atomic.Int64
	m.d.statDisk = func(string) (int64, int64, error) { stats.Add(1); return 100 << 30, 25 << 30, nil }
	m.d.diskAt.Store(0)
	m.d.diskFree()
	m.d.diskAt.Add(-int64(2 * time.Second))
	stepWall(t, -clockStep)
	m.d.diskFree()
	if n := stats.Load(); n != 2 {
		t.Fatalf("%d statfs calls, want 2: a 2 s old figure was reused after a step back", n)
	}
}
