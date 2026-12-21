//go:build linux

package vold

import (
	"context"
	"sync"
	"testing"
	"time"
)

// slowSubmitCP answers the head CAS after a fixed delay, recording when each
// commit reached it and when it was answered.
type slowSubmitCP struct {
	*fastCP
	delay      time.Duration
	tmu        sync.Mutex
	start, end []time.Time
}

func (c *slowSubmitCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	t0 := time.Now()
	time.Sleep(c.delay)
	resp, err := c.fastCP.SubmitCommit(ctx, r)
	c.tmu.Lock()
	c.start, c.end = append(c.start, t0), append(c.end, time.Now())
	c.tmu.Unlock()
	return resp, err
}

// freezeGuest is a guest whose freeze takes a fixed time and that records
// when each freeze began and when it was thawed.
type freezeGuest struct {
	syncGuest
	hold         time.Duration
	fmu          sync.Mutex
	froze, thawd []time.Time
}

func (g *freezeGuest) Freeze(context.Context, string, string, time.Duration) error {
	g.fmu.Lock()
	g.froze = append(g.froze, time.Now())
	g.fmu.Unlock()
	time.Sleep(g.hold)
	return nil
}

func (g *freezeGuest) Thaw(context.Context, string, string) error {
	g.fmu.Lock()
	g.thawd = append(g.thawd, time.Now())
	g.fmu.Unlock()
	return nil
}

// flushStorm writes and FLUSHes every 10 ms for d (a guest running bolt or
// docker load) with a freeze of hold and a head CAS of cas. It returns how
// many commits ran, the shortest time the guest ran thawed between a thaw
// and the next freeze, and the shortest time from a commit's head CAS
// answering to the next commit's freeze.
func flushStorm(t *testing.T, hold, cas, d time.Duration, driveLog bool) (int, time.Duration, time.Duration) {
	m, fcp, _ := newFastMount(t, 4*BlockSize, true)
	cp := &slowSubmitCP{fastCP: fcp, delay: cas}
	g := &freezeGuest{syncGuest: syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}, hold: hold}
	m.d.cfg.CP, m.d.cfg.Guest = cp, g
	m.st.Policy.DriveLog = driveLog
	m.st.Policy.MinIntervalMs = 100
	m.st.Policy.BackgroundMs = 5000
	m.startLoop()
	ctx := context.Background()
	for i, end := 0, time.Now().Add(d); time.Now().Before(end); i++ {
		if err := m.writeAt(ctx, []byte("bolt page"), int64(i%64)*UnitSize); err != nil {
			t.Fatal(err)
		}
		m.signalGuestFlush()
		time.Sleep(10 * time.Millisecond)
	}
	m.stopLoop()
	g.fmu.Lock()
	defer g.fmu.Unlock()
	run := time.Hour
	for i := 1; i < len(g.froze) && i <= len(g.thawd); i++ {
		run = min(run, g.froze[i].Sub(g.thawd[i-1]))
	}
	cp.tmu.Lock()
	defer cp.tmu.Unlock()
	gap := time.Hour
	for _, end := range cp.end {
		for _, f := range g.froze {
			if f.After(end) {
				gap = min(gap, f.Sub(end))
				break
			}
		}
	}
	return len(g.froze), run, gap
}

// A guest that FLUSHes all the time is frozen again right after a thaw unless
// the flush commit waits: it waits as long as the last freeze held the guest.
// A slow upload or head CAS (the guest is already thawed for it) adds no
// wait, so unsaved data does not age by it.
func TestFlushCommitsArePacedByFreezeTime(t *testing.T) {
	const window = 3 * time.Second
	n, run, _ := flushStorm(t, 300*time.Millisecond, 0, window, false)
	t.Logf("freeze 300ms: %d freezes, shortest unfrozen run %s", n, run)
	if n < 2 {
		t.Errorf("a guest writing all the time got %d freezes in %s", n, window)
	}
	if run < 300*time.Millisecond*8/10 {
		t.Errorf("the guest ran unfrozen %s between freezes; want >= ~300ms", run)
	}
	// A slow head CAS with a fast freeze: commits stay back to back. Paced
	// by the CAS, every next freeze would wait ~400ms after it; unpaced the
	// next one follows within the debounce. The shortest gap says which,
	// however slow the runner (a count of commits in the window does not).
	const cas = 400 * time.Millisecond
	n, _, gap := flushStorm(t, 0, cas, window, false)
	t.Logf("freeze 0, head CAS %s: %d commits, shortest CAS-to-freeze gap %s", cas, n, gap)
	if n < 2 {
		t.Errorf("a guest writing all the time got %d commits in %s", n, window)
	}
	if gap >= cas/2 {
		t.Errorf("a slow head CAS paced the flush commits: the next freeze came %s after the CAS (head CAS %s)", gap, cas)
	}
}

// A Drive log gap is measured from the start of a commit. A long
// freeze can consume most of that gap before a writer resumes.
func TestDriveFlushStormLeavesTimeForWriters(t *testing.T) {
	t.Setenv("PT_VOL_DRIVE_FLUSH_PACING", "1")
	const hold = 400 * time.Millisecond
	n, run, _ := flushStorm(t, hold, 0, 3*time.Second, true)
	t.Logf("Drive: %d freezes, shortest unfrozen run %s", n, run)
	if n < 2 || run < hold*8/10 {
		t.Fatalf("Drive froze %d times, shortest writer window %s after a %s freeze", n, run, hold)
	}
}

// A wake with no FLUSH flag of its own while a paced FLUSH commit is
// pending does not pull that commit in. signalGuestFlush sets the flag and
// then sends, so the loop taking the wake before it can take its flag too;
// that FLUSH's own wake then arrives flagless. Unpaced, it moved the commit
// to the debounce and froze the guest again right after a thaw.
func TestFlushPaceHoldsAgainstAFlaglessWake(t *testing.T) {
	const hold = 300 * time.Millisecond
	m, fcp, _ := newFastMount(t, 4*BlockSize, true)
	g := &freezeGuest{syncGuest: syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}, hold: hold}
	m.d.cfg.CP, m.d.cfg.Guest = fcp, g
	m.st.Policy.MinIntervalMs = 100
	m.st.Policy.BackgroundMs = 5000
	m.startLoop()
	defer m.stopLoop()
	ctx := context.Background()
	freezes := func() int {
		g.fmu.Lock()
		defer g.fmu.Unlock()
		return len(g.thawd)
	}
	waitFor := func(what string, ok func() bool) {
		t.Helper()
		for deadline := time.Now().Add(30 * time.Second); !ok(); time.Sleep(time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for %s", what)
			}
		}
	}
	if err := m.writeAt(ctx, []byte("first"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	m.signalGuestFlush()
	waitFor("the first freeze", func() bool { return freezes() >= 1 })
	m.commitMu.Lock()
	m.commitMu.Unlock() //nolint:staticcheck // waits out the commit in flight
	if err := m.writeAt(ctx, []byte("second"), 5*UnitSize); err != nil {
		t.Fatal(err)
	}
	// The FLUSH: the loop takes its flag and paces the commit to a hold
	// after the thaw...
	m.signalGuestFlush()
	waitFor("the loop to take the FLUSH", func() bool { return !m.guestFlush.Load() })
	// ...and then a wake arrives without one.
	m.flushCh <- struct{}{}
	waitFor("the second freeze", func() bool { return freezes() >= 2 })
	g.fmu.Lock()
	defer g.fmu.Unlock()
	if run := g.froze[1].Sub(g.thawd[0]); run < hold*8/10 {
		t.Errorf("a flagless wake froze the guest again %s after a %s freeze; want >= ~%s", run, hold, hold)
	}
}

// Under backpressure the flush path is not paced.
func TestFlushPaceSkippedUnderBackpressure(t *testing.T) {
	const window = 2 * time.Second
	m, fcp, _ := newFastMount(t, 4*BlockSize, true)
	g := &freezeGuest{syncGuest: syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}, hold: 300 * time.Millisecond}
	m.d.cfg.CP, m.d.cfg.Guest = fcp, g
	m.st.Policy.MinIntervalMs = 100
	m.st.Policy.BackgroundMs = 5000
	m.st.Policy.BackpressureBytes = 1 // any dirty byte is over the limit
	m.startLoop()
	ctx := context.Background()
	for i, end := 0, time.Now().Add(window); time.Now().Before(end); i++ {
		if err := m.writeAt(ctx, []byte("bolt page"), int64(i%64)*UnitSize); err != nil {
			t.Fatal(err)
		}
		m.signalGuestFlush()
		time.Sleep(10 * time.Millisecond)
	}
	m.stopLoop()
	g.fmu.Lock()
	defer g.fmu.Unlock()
	// Unpaced: a freeze every ~hold+100ms, so at least 5 in 2s; paced it would be ~3.
	if len(g.froze) < 5 {
		t.Errorf("flush commits were paced under backpressure: %d freezes in %s", len(g.froze), window)
	}
}

// The pacing is for FLUSHes only: an explicit commit (the end of a job, a
// stop) asked for right after a slow commit ends starts at once.
func TestExplicitCommitIsNotFlushPaced(t *testing.T) {
	const cas = 400 * time.Millisecond
	m, fcp, _ := newFastMount(t, 4*BlockSize, true)
	cp := &slowSubmitCP{fastCP: fcp, delay: cas}
	m.d.cfg.CP = cp
	m.d.cfg.Guest = &syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
	m.st.Policy.MinIntervalMs = 100
	m.st.Policy.BackgroundMs = 5000
	m.startLoop()
	defer m.stopLoop()
	ctx := context.Background()
	if err := m.writeAt(ctx, []byte("first"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	m.signalGuestFlush()
	ended := func() int {
		cp.tmu.Lock()
		defer cp.tmu.Unlock()
		return len(cp.end)
	}
	for deadline := time.Now().Add(5 * time.Second); ended() == 0; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the flush commit never ran")
		}
	}
	// The slow commit ends after its head CAS returns: what follows it (the
	// state fsync) holds commitMu, and on a slow disk that alone took 360ms.
	// The pacing is measured from the end of the commit, not of its CAS.
	m.commitMu.Lock()
	m.commitMu.Unlock() //nolint:staticcheck // waits out the commit in flight
	if err := m.writeAt(ctx, []byte("second"), 5*UnitSize); err != nil {
		t.Fatal(err)
	}
	// A guest FLUSH queued too: it must not hold the explicit commit back.
	m.signalGuestFlush()
	asked := time.Now()
	if _, err := m.Commit(ctx, nil, CommitOpts{Reason: "api"}); err != nil {
		t.Fatal(err)
	}
	cp.tmu.Lock()
	defer cp.tmu.Unlock()
	if len(cp.start) < 2 {
		t.Fatalf("the explicit commit reached the head CAS %d times", len(cp.start)-1)
	}
	if wait := cp.start[1].Sub(asked); wait > cas/2 {
		t.Errorf("the explicit commit waited %s for the flush pacing (head CAS %s)", wait, cas)
	}
}

// A guest FLUSH followed by an API checkpoint can leave nothing for the
// checkpoint to store. A subsequent checkpoint can look just as clean
// until the guest writes back a page during Sync.
func TestCleanAPICommitDuringMinimumInterval(t *testing.T) {
	m, cp, _ := newFastMount(t, 4*BlockSize, true)
	ctx := context.Background()
	g := &syncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
	m.d.cfg.Guest = g
	m.st.Policy.MinIntervalMs = 2000
	m.st.Policy.EarlyCleanCommit = true
	m.startLoop()
	if err := m.writeAt(ctx, []byte("first"), 3*UnitSize); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	first, err := m.Commit(ctx, nil, CommitOpts{Reason: "api"})
	if err != nil || first.Outcome != "fast" {
		t.Fatalf("first save: %+v %v", first, err)
	}
	t0 := time.Now()
	clean, err := m.Commit(ctx, nil, CommitOpts{Reason: "api"})
	t.Logf("clean API checkpoint: %s", time.Since(t0))
	if err != nil || clean.Outcome != "noop" || clean.CommitID != first.CommitID || g.syncs < 2 {
		t.Fatalf("clean checkpoint: %+v %v, syncs %d", clean, err, g.syncs)
	}
	if time.Since(t0) > time.Second {
		t.Error("clean checkpoint waited for the next save slot")
	}
	var once sync.Once
	g.onSync = func() {
		once.Do(func() {
			if err := m.writeAt(ctx, []byte("guest page cache"), 5*UnitSize); err != nil {
				t.Error(err)
			}
		})
	}
	dirty, err := m.Commit(ctx, nil, CommitOpts{Reason: "api"})
	if err != nil || dirty.Outcome != "fast" || dirty.CommitID == first.CommitID {
		t.Fatalf("lost write during sync: %+v %v", dirty, err)
	}
	if d := time.Since(start); d < 2*time.Second {
		t.Fatalf("next save bypassed the minimum interval: %s", d)
	}
	cp.mu.Lock()
	defer cp.mu.Unlock()
	if len(cp.reqs) != 2 {
		t.Fatalf("got %d saves, want 2", len(cp.reqs))
	}
}
