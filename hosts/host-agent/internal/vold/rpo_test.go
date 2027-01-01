//go:build linux

package vold

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
)

// The tests that predate M0 assert the older behaviour (the five-minute
// crash fallback, the binary backpressure) on policies without a target.
// The host default would give those policies a 60 s bound; it is set here
// to off, and every M0 test below names its target itself.
//
// The unsaved bounds are capped by the data disk's free space: every test
// daemon sees a disk with plenty left, whatever the machine running it has,
// and TestBehindBoundsFollowTheDisk gives one a small disk.
func TestMain(m *testing.M) {
	SetDefaultRpoTargetS(0)
	statDataDisk = func(string) (int64, int64, error) { return 1 << 50, 1 << 50, nil }
	os.Exit(m.Run())
}

// The bounded RPO's rate: nothing below half the target, a light brake just
// past it, falling smoothly (never a cliff) to a quarter of the drain at the target and
// a sixteenth of it at twice it, never under the usable floor; the dirty
// bytes count as the time they take to drain. The curve's shape is checked
// with a small floor (smallFloor); TestRpoRateNeverUnderTheUsableFloor
// checks the real one.
func TestRpoRateIsProportional(t *testing.T) {
	T := 60 * time.Second
	const smallFloor = 4 << 20
	rpoRate := func(age time.Duration, dirty, drain int64, target time.Duration) (int64, time.Duration) {
		return rpoRate(age, dirty, drain, smallFloor, target)
	}
	if r, _ := rpoRate(29*time.Second, 0, 100<<20, T); r != 0 {
		t.Fatalf("below half the target: rate %d, want none", r)
	}
	r1, _ := rpoRate(31*time.Second, 0, 100<<20, T)
	if r1 < 512<<20 {
		t.Fatalf("just past half the target: %d B/s, want a light brake (>= 512 MiB/s)", r1)
	}
	prev := int64(bpRateHi) + 1
	for s := 31; s <= 120; s++ {
		r, _ := rpoRate(time.Duration(s)*time.Second, 0, 100<<20, T)
		if r <= 0 || r > prev {
			t.Fatalf("at %d s: rate %d after %d: must fall monotonically and never reach 0", s, r, prev)
		}
		// Never a cliff: one second more never cuts the rate by more than a
		// fifth.
		if prev <= bpRateHi && float64(r) < 0.8*float64(prev) {
			t.Fatalf("at %d s: rate fell from %d to %d in one second", s, prev, r)
		}
		prev = r
	}
	if r, _ := rpoRate(T, 0, 100<<20, T); r != 25<<20 {
		t.Fatalf("at the target: %d, want a quarter of the drain (%d)", r, 25<<20)
	}
	if r, _ := rpoRate(5*T, 0, 100<<20, T); r != (100<<20)/bpFloorDiv {
		t.Fatalf("far past the target: %d, want a sixteenth of the drain %d", r, (100<<20)/bpFloorDiv)
	}
	if r, _ := rpoRate(5*T, 0, 20<<20, T); r != smallFloor {
		t.Fatalf("far past the target on a slow store: %d, want the floor %d", r, smallFloor)
	}
	// A fast store: a sixteenth of 1 GiB/s past twice the target.
	if r, _ := rpoRate(5*T, 0, 1<<30, T); r != (1<<30)/bpFloorDiv {
		t.Fatalf("far past the target at 1 GiB/s drain: %d, want %d", r, (1<<30)/bpFloorDiv)
	}
	// 10 s old with 3 GiB dirty that drains at 100 MiB/s: projected 40 s.
	r, proj := rpoRate(10*time.Second, 3<<30, 100<<20, T)
	if proj < 39*time.Second || proj > 41*time.Second || r == 0 {
		t.Fatalf("10 s + 3 GiB at 100 MiB/s: projected %s rate %d, want ~40 s and slowed", proj, r)
	}
	// Before any commit measured the drain, drainDefault is assumed.
	if _, p := rpoRate(0, drainDefault, 0, T); p != time.Second {
		t.Fatalf("default drain: projected %s, want 1 s", p)
	}
}

// The invariant (backpressure.go): whatever the age, the dirty bytes and the
// drain, a throttled guest still writes at least the usable floor: 64 MiB/s,
// or a quarter of its disk's rate when that is more. main2 2026-11-05: an
// index-bound /work read as a 14 MB/s drain and was held to 13 MB/s.
func TestRpoRateNeverUnderTheUsableFloor(t *testing.T) {
	T := 60 * time.Second
	for _, disk := range []int64{0, 200e6, 1e9} {
		usable := bpUsable(disk)
		if want := max(int64(64<<20), disk/4); usable != want {
			t.Fatalf("disk %d: usable %d, want %d", disk, usable, want)
		}
		for _, drain := range []int64{1 << 20, 14e6, 100 << 20, 1 << 30} {
			for _, age := range []time.Duration{31 * time.Second, T, 2 * T, 10 * T, time.Hour} {
				for _, dirty := range []int64{0, 1 << 30, 64 << 30} {
					if r, _ := rpoRate(age, dirty, drain, usable, T); r != 0 && r < usable {
						t.Fatalf("disk %d drain %d age %s dirty %d: rate %d under the usable %d", disk, drain, age, dirty, r, usable)
					}
				}
			}
		}
	}
}

// The drain is the upload's: main2's chunked /work spent ~35 s of every
// commit in its index and 1-9 s uploading; the drain must read the upload.
func TestDrainLeavesAChunkedIndexOut(t *testing.T) {
	if d := uploadTime(true, 40*time.Second, 35*time.Second); d != 5*time.Second {
		t.Fatalf("chunked: %s, want the 5 s after the index", d)
	}
	if d := uploadTime(false, 40*time.Second, 35*time.Second); d != 40*time.Second {
		t.Fatalf("format 1 (index beside the upload): %s, want the whole wave", d)
	}
	if d := uploadTime(true, 2*time.Second, 3*time.Second); d != 2*time.Second {
		t.Fatalf("an index timed past the wave: %s, want the wave", d)
	}
}

// The policy's target: its own, the host default for a policy from before
// M0, and off when the control plane says off.
func TestRpoTargetDefaultAndOptOut(t *testing.T) {
	// rpoTargetWith, not the host default: other tests' background reports
	// read that while this runs.
	if got := (Policy{}).rpoTargetWith(60); got != 60 {
		t.Fatalf("a policy without a target on a host with the default: %d, want 60", got)
	}
	if got := (Policy{RpoTargetS: 30}).rpoTargetWith(60); got != 30 {
		t.Fatalf("its own target: %d, want 30", got)
	}
	if got := (Policy{RpoTargetS: -1}).rpoTargetWith(60); got != 0 {
		t.Fatalf("the org's off switch: %d, want 0", got)
	}
	if got := (Policy{}).rpoTargetWith(0); got != 0 {
		t.Fatalf("PT_VOL_RPO_TARGET_S=0: %d, want 0", got)
	}
	if got := rpoCutAfter(60); got != 15*time.Second {
		t.Fatalf("cut deadline of 60 s: %s, want 15 s", got)
	}
	if got := rpoCutAfter(8); got != 5*time.Second {
		t.Fatalf("cut deadline floor: %s, want 5 s", got)
	}
}

// rpoMount is a mount with a journal replayer, a 60 s target and guest g.
func rpoMount(t *testing.T, g Guest, caps ...string) (*Mount, *fastCP) {
	t.Helper()
	m, cp, _ := newFastMount(t, 8*BlockSize, true)
	m.d.cfg.Journal = &replayStub{}
	hostDrainBps.Store(0) // another test's large commit set the host's estimate
	m.d.setGuest(g)
	m.caps.Store(&caps)
	m.st.Policy.RpoTargetS = 60
	m.st.Policy.SyncBudgetMs = 2000
	m.st.Policy.MaxDeferMs = 30000
	return m, cp
}

func rpoWrite(t *testing.T, m *Mount, u int64, s string) {
	t.Helper()
	if err := m.writeAt(context.Background(), unitOf(s), u*UnitSize); err != nil {
		t.Fatal(err)
	}
}

// age makes the active epoch's oldest unsaved write d old.
func age(m *Mount, d time.Duration) {
	m.ls.Load().active.firstWrite.Store(monoclock.Now() - int64(d))
}

// Past the cut deadline a cadence commit asks the guest for nothing: no
// sync, no freeze. It is taken crash-consistently from the host side, so a
// guest that writes hard, or does not answer, never holds off its save
// (prod 2026-11-02 fd wedge; 2026-11-04 freeze storm).
func TestRpoCutDeadlineSavesWithoutTheGuest(t *testing.T) {
	ctx := context.Background()
	g := &timeoutSyncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
	m, cp := rpoMount(t, g, GuestCap, GuestSyncCap)
	rpoWrite(t, m, uSuper, "sb: needs recovery")
	rpoWrite(t, m, 2*unitsPerBlock, "pnpm install")
	age(m, 16*time.Second)
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil {
		t.Fatalf("cadence commit past the cut deadline: %v", err)
	}
	if g.syncs != 0 || g.freezes != 0 {
		t.Fatalf("asked the guest past the deadline: %d syncs, %d freezes", g.syncs, g.freezes)
	}
	if len(cp.reqs) != 1 || !cp.reqs[0].Stats.CrashConsistent {
		t.Fatalf("want one crash-consistent commit, got %d", len(cp.reqs))
	}
	if m.rpoCuts.Load() != 1 {
		t.Fatalf("rpoCuts = %d, want 1", m.rpoCuts.Load())
	}
	// An explicit commit still asks for the consistent freeze it needs.
	rpoWrite(t, m, 3*unitsPerBlock, "more")
	age(m, 40*time.Second)
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "api"}); err != nil {
		t.Fatalf("explicit commit: %v", err)
	}
	if g.freezes != 1 {
		t.Fatalf("explicit commit: %d freezes, want 1", g.freezes)
	}
}

// A guest whose sync times out is saved at once, not after five minutes and
// three failed tries: it is writing hard, and each retry costs the bound.
func TestRpoSyncTimeoutCutsAtOnce(t *testing.T) {
	ctx := context.Background()
	g := &timeoutSyncGuest{fakeGuest: fakeGuest{caps: []string{GuestCap, GuestSyncCap}}}
	m, cp := rpoMount(t, g, GuestCap, GuestSyncCap)
	rpoWrite(t, m, uSuper, "sb: needs recovery")
	rpoWrite(t, m, 2*unitsPerBlock, "cargo build")
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil {
		t.Fatalf("cadence commit of a hard writer: %v", err)
	}
	if g.syncs != 1 || g.freezes != 0 {
		t.Fatalf("%d syncs, %d freezes; want the one sync and no freeze", g.syncs, g.freezes)
	}
	if len(cp.reqs) != 1 || !cp.reqs[0].Stats.CrashConsistent {
		t.Fatalf("want one crash-consistent commit at once, got %d", len(cp.reqs))
	}
}

// A guest that cannot be frozen (unreachable: the fd wedge) is saved
// crash-consistently once its oldest write passes the deadline, not after
// CrashFallbackAfter; before that its commit fails and retries.
func TestRpoWedgedGuestCutAtTheDeadline(t *testing.T) {
	ctx := context.Background()
	g := &wedgedGuest{}
	m, cp := rpoMount(t, g, GuestCap)
	rpoWrite(t, m, uSuper, "sb: needs recovery")
	rpoWrite(t, m, 2*unitsPerBlock, "agent session")
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err == nil {
		t.Fatal("a fresh write of a wedged guest: want the freeze failure (it retries)")
	}
	if len(cp.reqs) != 0 {
		t.Fatalf("%d commits inside the deadline", len(cp.reqs))
	}
	age(m, 20*time.Second)
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "retry"}); err != nil {
		t.Fatalf("past the deadline: %v", err)
	}
	if len(cp.reqs) != 1 || !cp.reqs[0].Stats.CrashConsistent {
		t.Fatalf("want one crash-consistent commit past the deadline, got %d", len(cp.reqs))
	}
}

// A drive sync's commit must hold what the guest wrote up to now, page
// cache included, so it is never cut crash-consistently, however old its
// writes: its failed freeze fails it (the sync is put off and runs again),
// and an explicit commit of a wedged guest keeps the older run of failures.
func TestRpoNeverCutsASyncOrExplicitCommit(t *testing.T) {
	ctx := context.Background()
	g := &wedgedGuest{}
	m, cp := rpoMount(t, g, GuestCap)
	rpoWrite(t, m, uSuper, "sb: needs recovery")
	rpoWrite(t, m, 2*unitsPerBlock, "a login")
	age(m, 50*time.Second)
	for _, reason := range []string{"sync", "api", "final"} {
		if _, err := m.runCommit(ctx, CommitOpts{Reason: reason}); err == nil {
			t.Fatalf("%s commit of a wedged guest past the deadline: saved, want the freeze failure", reason)
		}
	}
	if len(cp.reqs) != 0 {
		t.Fatalf("%d commits: a sync or explicit commit was cut crash-consistently", len(cp.reqs))
	}
	// The next cadence commit is cut.
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil {
		t.Fatalf("cadence past the deadline: %v", err)
	}
	if len(cp.reqs) != 1 || !cp.reqs[0].Stats.CrashConsistent {
		t.Fatalf("want the cadence commit cut, got %d", len(cp.reqs))
	}
}

// Without a journal replayer a crash-consistent epoch is no filesystem: the
// deadline does not apply and the older path runs.
func TestRpoNoJournalNoCut(t *testing.T) {
	ctx := context.Background()
	g := &fakeGuest{caps: []string{GuestCap}}
	m, cp := rpoMount(t, g, GuestCap)
	m.d.cfg.Journal = nil
	rpoWrite(t, m, 2*unitsPerBlock, "x")
	age(m, 30*time.Second)
	if _, err := m.runCommit(ctx, CommitOpts{Reason: "background"}); err != nil {
		t.Fatal(err)
	}
	if g.freezes != 1 || len(cp.reqs) != 1 || cp.reqs[0].Stats.CrashConsistent {
		t.Fatalf("want the frozen commit: %d freezes, %d commits", g.freezes, len(cp.reqs))
	}
}

// rpoCheck under a target: no brake inside half of it, a proportional one
// past it, the at-risk alert once, the breach alert past the target, and
// everything lifted once the writes are saved.
func TestRpoCheckProportionalAndAlerts(t *testing.T) {
	g := &fakeGuest{caps: []string{GuestCap}}
	m, _ := rpoMount(t, g, GuestCap)
	var mu sync.Mutex
	alerts := map[string]int{}
	m.d.cfg.Alert = func(err error, tags map[string]string) {
		mu.Lock()
		alerts[tags["where"]]++
		mu.Unlock()
	}
	rpoWrite(t, m, 2*unitsPerBlock, "x")
	now := time.Now()
	age(m, 10*time.Second)
	m.rpoCheck(now)
	if m.bpRate.Load() != 0 || m.bp.Load() {
		t.Fatalf("10 s unsaved: rate %d, want none", m.bpRate.Load())
	}
	age(m, 35*time.Second)
	m.rpoCheck(now)
	r35 := m.bpRate.Load()
	if lo := rpoLo(0, bpUsable(0)); r35 <= lo || r35 >= bpRateHi || !m.bp.Load() {
		t.Fatalf("35 s unsaved: rate %d, want between %d and %d", r35, lo, bpRateHi)
	}
	age(m, 50*time.Second)
	m.rpoCheck(now)
	m.rpoCheck(now.Add(time.Second))
	r50 := m.bpRate.Load()
	if r50 >= r35 {
		t.Fatalf("50 s: rate %d, want below the 35 s rate %d", r50, r35)
	}
	mu.Lock()
	if alerts["vold.rpo_at_risk"] != 1 || alerts["vold.rpo_breach"] != 0 {
		t.Fatalf("alerts at 50 s %v, want one at-risk and no breach", alerts)
	}
	mu.Unlock()
	age(m, 70*time.Second)
	m.rpoCheck(now.Add(2 * time.Second))
	mu.Lock()
	if alerts["vold.rpo_breach"] != 1 || alerts["vold.rpo_backpressure"] != 1 {
		t.Fatalf("alerts at 70 s %v, want one breach and one backpressure", alerts)
	}
	mu.Unlock()
	// Past the target on the default drain (128 MiB/s: a quarter is under
	// the usable floor): held at the floor, never under it.
	if r := m.bpRate.Load(); r != bpUsable(0) {
		t.Fatalf("70 s: rate %d, want the usable floor %d", r, bpUsable(0))
	}
	if _, err := m.commitEpoch(context.Background(), takeEpoch(t, m)); err != nil {
		t.Fatal(err)
	}
	m.rpoCheck(time.Now())
	// The throttle stops at once; the flag (flush pacing) a second later.
	if m.bpRate.Load() != 0 || !m.bp.Load() {
		t.Fatalf("after the commit: rate %d bp %v, want no throttle and the flag kept", m.bpRate.Load(), m.bp.Load())
	}
	m.bpZeroAt.Store(monoclock.Now() - int64(bpLiftAfter))
	m.rpoCheck(time.Now())
	if m.bp.Load() {
		t.Fatal("backpressure flag kept past bpLiftAfter")
	}
}

// Between a commit landing and the next write's check, the flag stays up:
// a FLUSH in that gap is not paced (TestFlushPaceSkippedUnderBackpressure
// flaked once the check ran every 100 ms).
func TestRpoBackpressureFlagOutlivesAGap(t *testing.T) {
	g := &fakeGuest{caps: []string{GuestCap}}
	m, _ := rpoMount(t, g, GuestCap)
	m.setRate(4<<20, time.Minute)
	for range 5 {
		m.setRate(0, 0)
		if !m.bp.Load() || m.bpRate.Load() != 0 {
			t.Fatalf("within the grace: bp %v rate %d", m.bp.Load(), m.bpRate.Load())
		}
	}
	m.setRate(4<<20, time.Minute) // pressing again: the grace resets
	m.setRate(0, 0)
	m.bpZeroAt.Store(monoclock.Now() - int64(bpLiftAfter))
	m.setRate(0, 0)
	if m.bp.Load() {
		t.Fatal("not lifted after the grace")
	}
}

// The token bucket holds one request at most bpMaxWait (a slow disk, never a
// hung one) and keeps the rate; the freeze's own write-back is never held.
func TestRpoThrottleBucket(t *testing.T) {
	g := &fakeGuest{caps: []string{GuestCap}}
	m, _ := rpoMount(t, g, GuestCap)
	ctx := context.Background()
	m.bpRate.Store(8 << 20)
	t0 := time.Now()
	for range 4 {
		m.throttle(ctx, 1<<20) // 4 MiB at 8 MiB/s: about 0.5 s less the burst credit
	}
	if d := time.Since(t0); d < 300*time.Millisecond || d > 900*time.Millisecond {
		t.Fatalf("4 MiB at 8 MiB/s took %s", d)
	}
	m.bpRate.Store(1 << 20)
	t0 = time.Now()
	m.throttle(ctx, 64<<20) // reserves far ahead
	m.throttle(ctx, 1<<20)
	if d := time.Since(t0); d > bpMaxWait+500*time.Millisecond {
		t.Fatalf("a request was held %s, past bpMaxWait", d)
	}
	m.freezing.Store(true)
	t0 = time.Now()
	m.throttle(ctx, 64<<20)
	if d := time.Since(t0); d > 20*time.Millisecond {
		t.Fatalf("the freeze's write-back was held %s", d)
	}
}

// The closed loop, simulated: a guest that wants to write at 2 GB/s against
// a host that drains 30 MB/s to 1 GB/s, with a commit every 10 s (one in
// flight at a time, as the commit loop runs them) and the rate reset every
// rpoCheckEvery. Without backpressure the unsaved age grows without bound.
// With it, and a drain rate the host has measured (warm: any earlier
// commit of any mount on it, Daemon.drainBps), the age stays inside the
// 60 s target and the writer still gets most of the drain rate (it is
// slowed, never stopped). Cold (nothing measured yet, drainDefault assumed)
// the bound holds for any store at least as fast as drainDefault; a slower
// one overshoots once, until its first large commit lands (documented in
// docs/internal/vol-rpo.md). A store slower than the usable floor (64 MiB/s)
// cannot hold the bound without starving the guest: the guest keeps the
// floor, the age passes the target (alerted), and the writer is never held
// under the floor (breach).
func TestRpoClosedLoopKeepsTheBound(t *testing.T) {
	for _, tc := range []struct {
		name         string
		want, drain  float64 // bytes/s
		warm         bool
		bpOn         bool
		maxAge       float64 // 0: must exceed the target (unbounded)
		minWriteFrac float64 // of the drain
		breach       bool    // a store under the floor: the writer keeps the floor
	}{
		{"storm, no backpressure", 2e9, 100e6, true, false, 0, 0, false},
		// The floor (64 MiB/s) is two thirds of this drain: a burst's backlog
		// is paid down at a third of it, so the age overshoots the target
		// once, bounded (81 s simulated), and the writer keeps the floor.
		{"storm, 100 MB/s store, warm", 2e9, 100e6, true, true, 90, 0.6, false},
		{"storm, 1 GB/s store, warm", 2e9, 1e9, true, true, 60, 0.7, false},
		{"storm, 30 MB/s store, warm: a bounded breach, never under the floor", 2e9, 30e6, true, true, 0, 0, true},
		{"storm, 14 MB/s (index-bound) store: a bounded breach", 2e9, 14e6, true, true, 0, 0, true},
		{"storm, 1 GB/s store, cold", 2e9, 1e9, false, true, 60, 0.7, false},
		{"storm, 200 MB/s store, cold", 2e9, 200e6, false, true, 60, 0.7, false},
		{"writer slower than the store", 50e6, 100e6, false, true, 60, 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			est := 0.0
			if tc.warm {
				est = tc.drain
			}
			maxAge, written := simulateRpo(tc.want, tc.drain, est, tc.bpOn, 600)
			if tc.maxAge > 0 && maxAge > tc.maxAge {
				t.Fatalf("max unsaved age %.1f s, past %.0f s", maxAge, tc.maxAge)
			}
			if tc.maxAge == 0 && maxAge <= 60 {
				t.Fatalf("max unsaved age %.1f s: the model no longer shows the unbounded case", maxAge)
			}
			if rate := written / 600; tc.breach && rate < 0.95*float64(bpUsable(0)) {
				t.Fatalf("the writer got %.0f B/s, under the usable floor %d: the guest was starved", rate, bpUsable(0))
			}
			if rate := written / 600; tc.minWriteFrac > 0 && rate < tc.minWriteFrac*tc.drain {
				t.Fatalf("the writer got %.0f B/s, under %.0f%% of the %.0f B/s drain: the brake is too hard", rate, tc.minWriteFrac*100, tc.drain)
			}
			t.Logf("max unsaved age %.1f s, writer %.0f MB/s", maxAge, written/600/1e6)
		})
	}
}

// simulateRpo runs the commit loop's model for secs seconds and returns the
// largest unsaved age seen and the bytes written.
func simulateRpo(want, drain, estimate float64, bpOn bool, secs float64) (maxAge, written float64) {
	const dt = 0.05
	const cadence = 10.0
	target := 60 * time.Second
	type ep struct{ first, bytes float64 }
	var active *ep
	var flight *ep
	var flightLeft float64
	measured := int64(estimate) // 0: drainDefault until a big commit lands
	nextCheck, allowed := 0.0, 0.0
	for now := 0.0; now < secs; now += dt {
		// The oldest unsaved write and the dirty bytes, as rpoCheck sees them.
		oldest := -1.0
		dirty := 0.0
		if flight != nil {
			oldest, dirty = flight.first, flightLeft
		}
		if active != nil {
			if oldest < 0 {
				oldest = active.first
			}
			dirty += active.bytes
		}
		ageS := 0.0
		if oldest >= 0 {
			ageS = now - oldest
		}
		maxAge = max(maxAge, ageS)
		// rpoCheck every rpoCheckEvery; the throttle holds its rate between.
		if now >= nextCheck {
			nextCheck = now + rpoCheckEvery.Seconds()
			allowed = 0
			if bpOn && oldest >= 0 {
				r, _ := rpoRate(time.Duration(ageS*float64(time.Second)), int64(dirty), measured, bpUsable(0), target)
				allowed = float64(r)
			}
		}
		rate := want
		if allowed > 0 {
			rate = min(rate, allowed)
		}
		if active == nil {
			active = &ep{first: now}
		}
		active.bytes += rate * dt
		written += rate * dt
		// The upload in flight drains; it lands when done.
		if flight != nil {
			flightLeft -= drain * dt
			if flightLeft <= 0 {
				if flight.bytes >= drainMinSample {
					measured = int64(drain)
				}
				flight = nil
			}
		}
		// A cut once the active epoch is cadence old and nothing is in flight.
		if flight == nil && active != nil && now-active.first >= cadence {
			flight, flightLeft, active = active, active.bytes, nil
		}
	}
	return maxAge, written
}

// A live override (volume.rpo): the throttle follows the new target at the
// next check, no reopen; it is in state.json, so a daemon restart keeps it;
// a value under -1 is refused. prod 2026-11-05: relaxing main2's /work RPO
// needed its box restarted.
func TestRpoTargetChangesLive(t *testing.T) {
	g := &fakeGuest{caps: []string{GuestCap}}
	m, _ := rpoMount(t, g, GuestCap)
	rpoWrite(t, m, 2*unitsPerBlock, "x")
	now := time.Now()
	age(m, 70*time.Second)
	m.rpoCheck(now)
	if m.bpRate.Load() == 0 {
		t.Fatal("70 s unsaved against 60 s: not throttled")
	}
	if err := m.SetRpoTarget(-1); err != nil {
		t.Fatal(err)
	}
	m.rpoCheck(now.Add(time.Second))
	if r := m.bpRate.Load(); r != 0 {
		t.Fatalf("target off: rate %d, want no throttle", r)
	}
	if got := m.RpoTarget(); got != 0 {
		t.Fatalf("effective target %d, want none", got)
	}
	b, err := os.ReadFile(filepath.Join(m.dir, "state.json"))
	if err != nil || !strings.Contains(string(b), `"rpoTargetS": -1`) {
		t.Fatalf("state.json does not keep the override: %v\n%s", err, b)
	}
	if err := m.SetRpoTarget(600); err != nil {
		t.Fatal(err)
	}
	m.rpoCheck(now.Add(2 * time.Second))
	if r := m.bpRate.Load(); r != 0 {
		t.Fatalf("70 s unsaved against 600 s: rate %d, want none (under half the target)", r)
	}
	if err := m.SetRpoTarget(-2); err == nil {
		t.Fatal("a target of -2 was accepted")
	}
}

// heldCP holds each head CAS until release closes: a commit whose upload
// runs long.
type heldCP struct {
	*fastCP
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (c *heldCP) SubmitCommit(ctx context.Context, r CommitReq) (CommitResp, error) {
	c.once.Do(func() { close(c.entered) })
	select {
	case <-c.release:
	case <-ctx.Done():
		return CommitResp{}, ctx.Err()
	}
	return c.fastCP.SubmitCommit(ctx, r)
}

// The brake keeps working while a commit is in flight. The loop checks the
// RPO between commits; while it waited on one nothing else did, and a guest
// wrote unbraked for the whole of a long upload (rig 2026-12-07: 4.3 GB
// written in a 22 s commit before the brake first engaged).
func TestRpoBrakeEngagesDuringALongCommit(t *testing.T) {
	g := &fakeGuest{caps: []string{GuestCap}}
	m, cp := rpoMount(t, g, GuestCap)
	held := &heldCP{fastCP: cp, entered: make(chan struct{}), release: make(chan struct{})}
	m.d.cfg.CP = held
	rpoWrite(t, m, 2*unitsPerBlock, "first")
	m.startLoop()
	done := make(chan error, 1)
	go func() {
		_, err := m.Commit(context.Background(), g, CommitOpts{Reason: "api"})
		done <- err
	}()
	select {
	case <-held.entered:
	case <-time.After(10 * time.Second):
		t.Fatal("the commit never reached its head CAS")
	}
	if r := m.bpRate.Load(); r != 0 {
		t.Fatalf("rate %d before the guest wrote again, want none", r)
	}
	// The guest writes during the upload, and that write is 50 s old.
	rpoWrite(t, m, 3*unitsPerBlock, "during the upload")
	age(m, 50*time.Second)
	deadline := time.Now().Add(2 * time.Second)
	for m.bpRate.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	r := m.bpRate.Load()
	close(held.release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if r == 0 {
		t.Fatal("no throttle while the commit was in flight with writes 50 s unsaved")
	}
}

// A mount whose commits carry a fixed cost (a journal replay, an index) is
// braked by it: the oldest write lands only after the next commit's fixed
// part, whatever its bytes. Capped at half the target, the fixed part alone
// never brings the brake to its hard end.
func TestRpoProjectionCountsTheFixedCost(t *testing.T) {
	g := &fakeGuest{caps: []string{GuestCap}}
	m, _ := rpoMount(t, g, GuestCap)
	rpoWrite(t, m, 2*unitsPerBlock, "x")
	age(m, 20*time.Second)
	m.rpoCheck(time.Now())
	if r := m.bpRate.Load(); r != 0 {
		t.Fatalf("20 s unsaved, no fixed cost: rate %d, want none", r)
	}
	m.noteFixed(25 * time.Second)
	m.rpoCheck(time.Now())
	r := m.bpRate.Load()
	if r == 0 || r >= bpRateHi {
		t.Fatalf("20 s unsaved behind a 25 s fixed cost: rate %d, want a brake", r)
	}
	m.noteFixed(10 * time.Minute)
	m.noteFixed(10 * time.Minute)
	if c := m.fixedCost(time.Minute); c != 30*time.Second {
		t.Fatalf("fixed cost %s, want it capped at half the target", c)
	}
	age(m, time.Second)
	m.rpoCheck(time.Now())
	if r := m.bpRate.Load(); r <= rpoLo(0, bpUsable(0)) {
		t.Fatalf("1 s unsaved, fixed cost at its cap: rate %d, want lighter than the target's %d", r, rpoLo(0, bpUsable(0)))
	}
}
