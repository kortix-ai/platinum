package vold

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
)

// A host's wall clock steps (an NTP correction, a resume) by hours. Every
// elapsed time the daemon acts on is kept on monoclock, so no step moves
// it, and what leaves the process is converted to wall clock.
//
// Each test first puts stamps hours away from time.Now() (clockApart), so a
// site that mixes a time.Now() reading with a stamp reads hours wrong, and
// makes time pass with pass, which a site reading only time.Now() never
// sees: to it, the wall clock has stepped back by that much.

const clockStep = 3 * time.Hour

func clockApart(t *testing.T) { t.Cleanup(monoclock.Advance(5 * time.Hour)) }

func pass(t *testing.T, d time.Duration) { t.Cleanup(monoclock.Advance(d)) }

func stepWall(t *testing.T, d time.Duration) { t.Cleanup(monoclock.StepWall(d)) }

func near(d, want time.Duration) bool { return d >= want-2*time.Second && d <= want+2*time.Second }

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
// went off while unsaved writes kept growing. A step forward made a fresh
// write read as hours old: writes held at the floor and a false breach.
func TestRpoAgeAcrossWallSteps(t *testing.T) {
	t.Run("back", func(t *testing.T) {
		clockApart(t)
		m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
		alerts := alertCounts(m)
		rpoWrite(t, m, 2*unitsPerBlock, "x")
		pass(t, 70*time.Second)
		stepWall(t, -clockStep)
		m.rpoCheck(time.Now())
		if m.bpRate.Load() == 0 || !m.bp.Load() {
			t.Fatalf("70 s unsaved after a step back: rate %d bp %v, want the brake", m.bpRate.Load(), m.bp.Load())
		}
		if a := alerts(); a["vold.rpo_breach"] != 1 {
			t.Fatalf("alerts %v, want the breach", a)
		}
	})
	t.Run("forward", func(t *testing.T) {
		clockApart(t)
		m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
		alerts := alertCounts(m)
		rpoWrite(t, m, 2*unitsPerBlock, "x")
		stepWall(t, clockStep)
		m.rpoCheck(time.Now())
		if m.bpRate.Load() != 0 || m.bp.Load() {
			t.Fatalf("a fresh write after a step forward: rate %d bp %v, want none", m.bpRate.Load(), m.bp.Load())
		}
		if a := alerts(); len(a) != 0 {
			t.Fatalf("alerts %v, want none", a)
		}
	})
}

// An epoch recovered with no record of its first write counts from the
// recovery: a step back used to make that negative too.
func TestRecoveredAgeAcrossAStepBack(t *testing.T) {
	clockApart(t)
	m, _ := newRpoRestartMount(t)
	m.rpoOn.Store(false) // no record of the first write
	writeUnits(t, m, map[int64][]byte{1000: unitOf("a file")})
	pass(t, 10*time.Minute) // the last commit, its upper bound, is old
	got := reloadMount(t, m)
	at := got.unsavedAt(nil, nil)
	if !got.ls.Load().active.ageUnknown.Load() || at == 0 {
		t.Fatal("the fixture's epoch is not one of unknown age")
	}
	pass(t, 20*time.Second)
	stepWall(t, -clockStep)
	if age := got.judgedAge(time.Now(), monoclock.Time(at), at); !near(age, 20*time.Second) {
		t.Fatalf("judged %s unsaved 20 s after the recovery", age)
	}
}

// A first write's record is wall clock: one written after a step and read
// back, by the next daemon or by this one, keeps its age. A raw stamp in
// the record read off by the step after any step in the old daemon's life.
func TestFirstWriteRecordAcrossARestart(t *testing.T) {
	for _, step := range []time.Duration{-clockStep, clockStep} {
		for _, frozen := range []bool{false, true} {
			for _, restart := range []bool{true, false} {
				t.Run(fmt.Sprintf("step %s frozen %v restart %v", step, frozen, restart), func(t *testing.T) {
					clockApart(t)
					m, _ := newRpoRestartMount(t)
					stepWall(t, step) // during the old daemon's life
					if frozen {
						m.rpoOn.Store(false)
					}
					writeUnits(t, m, map[int64][]byte{1000: unitOf("a file")})
					e := m.ls.Load().active
					if frozen {
						takeEpoch(t, m) // its record is switchEpoch's
					}
					deadline := time.Now().Add(5 * time.Second)
					for firstWriteRecord(m, e.id) == 0 {
						if time.Now().After(deadline) {
							t.Fatal("no first write on record")
						}
						time.Sleep(5 * time.Millisecond)
					}
					pass(t, 30*time.Second)
					if restart {
						t.Cleanup(monoclock.Restart())
					}
					got := reloadMount(t, m)
					if age := monoclock.Since(got.unsavedAt(nil, nil)); !near(age, 30*time.Second) {
						t.Fatalf("read back, the write reads as unsaved for %s, want 30 s", age.Round(time.Second))
					}
				})
			}
		}
	}
}

// A step after the record was written moves the first write's wall time:
// the next RPO check records it again, so a restart reads the age right.
// Restarted before any check, a record left in the future by a step back
// counts from the restart: never a negative age, which kept the brake, the
// cut and the alerts off.
func TestFirstWriteRecordStepThenRestart(t *testing.T) {
	for _, step := range []time.Duration{-clockStep, clockStep} {
		for _, checked := range []bool{true, false} {
			if !checked && step > 0 {
				continue // read as older by the step until it commits: no wall time says otherwise
			}
			t.Run(fmt.Sprintf("step %s checked %v", step, checked), func(t *testing.T) {
				clockApart(t)
				m, _ := newRpoRestartMount(t)
				writeUnits(t, m, map[int64][]byte{1000: unitOf("a file")})
				e := m.ls.Load().active
				deadline := time.Now().Add(5 * time.Second)
				for firstWriteRecord(m, e.id) == 0 {
					if time.Now().After(deadline) {
						t.Fatal("no first write on record")
					}
					time.Sleep(5 * time.Millisecond)
				}
				stepWall(t, step) // after the record
				pass(t, 30*time.Second)
				if checked {
					m.rpoCheck(time.Now())
				}
				t.Cleanup(monoclock.Restart())
				got := reloadMount(t, m)
				age := monoclock.Since(got.unsavedAt(nil, nil))
				if checked && !near(age, 30*time.Second) {
					t.Fatalf("the next daemon reads the write as unsaved for %s, want 30 s", age.Round(time.Second))
				}
				if !checked && (age < 0 || age > 2*time.Second) {
					t.Fatalf("a record left in the future reads as unsaved for %s, want from the restart", age.Round(time.Second))
				}
			})
		}
	}
}

// The first-write record is not rewritten for the clock's jitter: a second
// call with nothing changed saves no state.
func TestFirstWriteRecordNotRewrittenForJitter(t *testing.T) {
	m, _ := newRpoRestartMount(t)
	writeUnits(t, m, map[int64][]byte{1000: unitOf("a file")})
	e := m.ls.Load().active
	m.persistFirstWrite(e)
	rec := firstWriteRecord(m, e.id)
	m.stMu.Lock()
	for i := range m.st.Epochs {
		if m.st.Epochs[i].E == e.id {
			m.st.Epochs[i].FirstWrite = rec + 1000 // a microsecond off
		}
	}
	m.stMu.Unlock()
	m.persistFirstWrite(e)
	if got := firstWriteRecord(m, e.id); got != rec+1000 {
		t.Fatalf("record rewritten for a microsecond: %d, was %d", got, rec+1000)
	}
}

// A stats poll that finds adoptMu held dates it by when it was last seen
// free: a step forward used to read that as the step, and the host's
// liveness check fenced a healthy mount.
func TestLogStaleAcrossAStepForward(t *testing.T) {
	clockApart(t)
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	m.logAppliedNow() // seen free now
	m.adoptMu.Lock()
	defer m.adoptMu.Unlock()
	stepWall(t, clockStep)
	if mi := m.InfoNow(); mi.StaleMs > 1000 {
		t.Fatalf("held just now, stale %d ms after a step forward", mi.StaleMs)
	}
	pass(t, 6*time.Minute)
	if mi := m.InfoNow(); !near(time.Duration(mi.StaleMs)*time.Millisecond, 6*time.Minute) {
		t.Fatalf("held for 6 minutes, stale %d ms", mi.StaleMs)
	}
}

// renew is what keeps a live hold's holder from waiting out the commit in
// flight (stopCut, then commitMu) each time it renews; a lapsed hold is a
// new one and waits.
func TestHoldRenewAcrossAStepBack(t *testing.T) {
	clockApart(t)
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	m.HoldFor("sync", 10*time.Second)
	m.commitMu.Lock() // a commit in flight
	locked := true
	defer func() {
		if locked {
			m.commitMu.Unlock()
		}
	}()
	hold := func() chan struct{} {
		done := make(chan struct{})
		go func() { m.HoldFor("sync", 10*time.Second); close(done) }()
		return done
	}
	select {
	case <-hold():
	case <-time.After(2 * time.Second):
		t.Fatal("renewing a live hold waited for the commit in flight")
	}
	pass(t, 11*time.Second)
	stepWall(t, -clockStep)
	done := hold()
	select {
	case <-done:
		t.Fatal("a hold lapsed 1 s ago renewed without waiting for the commit in flight")
	case <-time.After(200 * time.Millisecond):
	}
	m.commitMu.Unlock()
	locked = false
	<-done
}

// What the heartbeat and a commit's SaveAfter carry is wall clock: a stamp
// formatted as one was off by every step since the daemon started.
func TestUnsavedSinceReportedAsWallClock(t *testing.T) {
	clockApart(t)
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	m.st.Policy.ReportSave = true
	stepWall(t, -clockStep)
	rpoWrite(t, m, 2*unitsPerBlock, "x")
	pass(t, 30*time.Second)
	wall := monoclock.Wall(monoclock.Now())
	st, _, _ := m.stats(true)
	if d := wall.Sub(st.UnsavedSince); !near(d, 30*time.Second) {
		t.Fatalf("stats: unsaved since %s before the wall clock, want 30 s", d.Round(time.Second))
	}
	f := m.saveAfter(nil)
	if f == nil || f.UnsavedSince == "" {
		t.Fatalf("save figure %+v carries no unsaved-since", f)
	}
	at, err := time.Parse(time.RFC3339Nano, f.UnsavedSince)
	if err != nil {
		t.Fatal(err)
	}
	if d := wall.Sub(at); !near(d, 30*time.Second) {
		t.Fatalf("save figure: unsaved since %s before the wall clock, want 30 s", d.Round(time.Second))
	}
}

// A step back used to keep the backpressure flag (which unpaces guest
// FLUSH commits) up for the size of the step after the brake lifted.
func TestBackpressureFlagLiftsAcrossAStepBack(t *testing.T) {
	clockApart(t)
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	m.setRate(4<<20, time.Minute)
	m.setRate(0, 0)
	m.setRate(0, 0)
	if !m.bp.Load() {
		t.Fatal("backpressure flag lifted inside bpLiftAfter")
	}
	pass(t, bpLiftAfter)
	stepWall(t, -clockStep)
	m.setRate(0, 0)
	if m.bp.Load() {
		t.Fatal("backpressure flag kept past bpLiftAfter after a step back")
	}
}

// A step back used to silence a mount's hourly alerts for the step on top
// of the hour.
func TestHourlyAlertsAcrossAStepBack(t *testing.T) {
	clockApart(t)
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	alerts := alertCounts(m)
	var last atomic.Int64
	m.alertOnce(&last, time.Now(), "vold.rpo_breach", errors.New("x"), time.Minute)
	m.alertOnce(&last, time.Now(), "vold.rpo_breach", errors.New("x"), time.Minute)
	m.noteUnflushed(time.Hour, errors.New("x"), false, false)
	m.noteUnflushed(time.Hour, errors.New("x"), false, false)
	if a := alerts(); a["vold.rpo_breach"] != 1 || a["vold.mount_unflushed"] != 1 {
		t.Fatalf("alerts %v, want one of each inside the hour", a)
	}
	pass(t, time.Hour+time.Minute)
	stepWall(t, -clockStep)
	m.alertOnce(&last, time.Now(), "vold.rpo_breach", errors.New("x"), time.Minute)
	m.noteUnflushed(time.Hour, errors.New("x"), false, false)
	if a := alerts(); a["vold.rpo_breach"] != 2 || a["vold.mount_unflushed"] != 2 {
		t.Fatalf("alerts %v: the alerts an hour later stayed silent after a step back", a)
	}
}

// A step back used to put the earliest a guest FLUSH may freeze again hours
// out: FLUSH commits waited for the cadence instead.
func TestFlushPaceAcrossAStepBack(t *testing.T) {
	clockApart(t)
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	rpoWrite(t, m, 2*unitsPerBlock, "x")
	if _, err := m.runCommit(context.Background(), CommitOpts{Reason: "api"}); err != nil {
		t.Fatal(err)
	}
	m.lastPause.Store(int64(10 * time.Second)) // the freeze held the guest 10 s
	if wait := time.Until(m.flushPaceUntil(time.Minute)); wait < 9*time.Second || wait > 10*time.Second {
		t.Fatalf("a FLUSH right after a 10 s freeze waits %s, want 10 s", wait.Round(time.Second))
	}
	pass(t, 11*time.Second)
	stepWall(t, -clockStep)
	if wait := time.Until(m.flushPaceUntil(time.Minute)); wait > 0 {
		t.Fatalf("a FLUSH 11 s after a 10 s freeze waits %s after a step back", wait.Round(time.Second))
	}
}

// A step back used to keep the stall watchdog from cutting a commit that
// made no progress until commitCap; a step forward cut one that did.
func TestCommitStallAcrossWallSteps(t *testing.T) {
	clockApart(t)
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	prevStall, prevCap := commitStall, commitCap
	commitStall, commitCap = 100*time.Millisecond, time.Minute
	t.Cleanup(func() { commitStall, commitCap = prevStall, prevCap })

	ctx, done := m.d.commitCtx(context.Background())
	note := ctx.Value(progressKey{}).(func())
	for range 6 { // progress every 50 ms for 300 ms
		note()
		select {
		case <-ctx.Done():
			t.Fatalf("a commit making progress was cut: %v", context.Cause(ctx))
		case <-time.After(50 * time.Millisecond):
		}
	}
	done()

	ctx, done = m.d.commitCtx(context.Background())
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
	clockApart(t)
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	m.HoldFor("sync", 10*time.Second)
	stepWall(t, clockStep)
	if !m.held(time.Now()) {
		t.Fatal("a live hold ended by a step forward")
	}
	pass(t, 11*time.Second)
	stepWall(t, -2*clockStep)
	if m.held(time.Now()) {
		t.Fatal("a hold 11 s past its 10 s still holds after a step back")
	}
	m.holdMu.Lock()
	m.storeHoldUntilLocked()
	_, kept := m.holds["sync"]
	m.holdMu.Unlock()
	if kept {
		t.Fatal("a lapsed hold kept on record after a step back")
	}
}

// A step back used to keep the data disk's free space cached for the step:
// the bound on unsaved fast-ack bytes went on reading a disk that filled.
func TestDiskFreeAcrossAStepBack(t *testing.T) {
	clockApart(t)
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	var stats atomic.Int64
	m.d.statDisk = func(string) (int64, int64, error) { stats.Add(1); return 100 << 30, 25 << 30, nil }
	m.d.diskAt.Store(0)
	m.d.diskFree()
	m.d.diskFree()
	if n := stats.Load(); n != 1 {
		t.Fatalf("%d statfs calls inside a second, want 1", n)
	}
	pass(t, 2*time.Second)
	stepWall(t, -clockStep)
	m.d.diskFree()
	if n := stats.Load(); n != 2 {
		t.Fatalf("%d statfs calls, want 2: a 2 s old figure was reused after a step back", n)
	}
}

// A step back used to stop the directory scan's once-a-second check for the
// step.
func TestDirScanCheckAcrossAStepBack(t *testing.T) {
	clockApart(t)
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	m.meta.loading.Store(true) // check only; no scan starts
	base, mm := &ImageMap{}, &mountMeta{}
	m.scanDirs(base, mm)
	first := m.meta.dirCheck.Load()
	m.scanDirs(base, mm)
	if m.meta.dirCheck.Load() != first {
		t.Fatal("checked twice inside a second")
	}
	pass(t, 2*time.Second)
	stepWall(t, -clockStep)
	m.scanDirs(base, mm)
	if m.meta.dirCheck.Load() == first {
		t.Fatal("no check 2 s later after a step back")
	}
}

// The write throttle's token bucket runs on the stamps: at most bpMaxWait
// ahead, whatever the wall clock did.
func TestThrottleBucketOnTheStampClock(t *testing.T) {
	clockApart(t)
	m, _ := rpoMount(t, &fakeGuest{caps: []string{GuestCap}}, GuestCap)
	m.bpRate.Store(1 << 20)
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // a held request goes on at once
	for range 3 {
		m.throttle(ctx, 1<<20)
	}
	m.bpMu.Lock()
	ahead := time.Duration(m.bpNext - monoclock.Now())
	m.bpMu.Unlock()
	if ahead <= 0 || ahead > bpMaxWait {
		t.Fatalf("the bucket is %s ahead, want within (0, %s]", ahead, bpMaxWait)
	}
}
