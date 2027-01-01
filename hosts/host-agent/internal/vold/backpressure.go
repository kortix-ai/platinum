package vold

// The work RPO (ptxp-v2 section 2, "RPO for work: <= 60 s, enforced";
// component D).
//
//   - Measure: every epoch remembers its first write (epoch.firstWrite), so
//     a mount knows the age of its oldest write not yet in a commit
//     (UnsavedSince), across a daemon restart too (epochRec.FirstWrite).
//     It goes to the control plane in the heartbeat (volSave, host-agent).
//   - Alert: past Policy.RpoAlertS, vold.rpo_breach with the mount, the
//     volume and the last commit error, at most once an hour per mount;
//     while the first commit try is still retrying, only rpoInFlightGrace
//     past it (breachDue).
//   - Bounded RPO (M0, Policy.RpoTargetS, docs/internal/vol-rpo.md): the
//     mount projects its unsaved age (the oldest unsaved write's age plus
//     its dirty bytes over how fast its commits drain them, noteDrain) and
//     slows writes in proportion once that passes half the target: a token
//     bucket whose rate falls geometrically from bpRateHi at half the
//     target to a quarter of the drain rate at the target and a sixteenth
//     of it at twice the target. A writer faster than the uploads settles
//     where the two meet, inside the target, instead of running into a
//     cliff. The cut deadline that keeps commits from waiting on the guest
//     is in commit.go (rpoCutDue).
//   - The invariant: backpressure never holds a guest's writes below its
//     usable floor (bpUsable: max(64 MiB/s, a quarter of the guest disk's
//     rate)). Under the floor a box stops being usable (prod, main2
//     2026-11-05 15:48: its /work saves were index-bound at ~35 s each, the
//     drain read as 14 MB/s, writes were held to 13 MB/s against a steady
//     dev load and the guest sat at io PSI full 64%). So backpressure alone
//     can never push the guest's io "full" pressure past what a disk of
//     that rate would; the guest's own ceiling is pt-guard's (host-agent
//     pt-guard.sh, PT_GUARD_PSI_CEIL). Where saves cannot keep up at the
//     floor (index-bound, or not landing), the RPO is let past its target
//     by at most (floor - drain) bytes a second and vold.rpo_breach says
//     so: a bounded, alerted breach, never a starved guest.
//   - The drain is the upload's rate: a chunked commit's index runs before
//     its upload and is a cost per commit, not per byte, so it is not in the
//     measure (noteDrain's caller). Slowing writers cannot shorten it.
//   - Older policies (no RpoTargetS): past Policy.BackpressureS unsaved, or
//     BackpressureBytes dirty, writes go at bpLegacyRate.
//   - Either way the guest sees a slow disk, never an error, and the
//     write-back of a commit's own freeze is never slowed (it is what ends
//     the breach).
//   - Never discard: unchanged (#2028): nothing here drops a write.

import (
	"context"
	"fmt"
	"log"
	"math"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/monoclock"
)

const (
	// bpLegacyRate is the older policy's backpressure (BackpressureS/Bytes):
	// about what one 512 KiB write every 25 ms allowed.
	bpLegacyRate = 20 << 20
	// The bounded RPO's rate at half the target (barely a brake: NVMe
	// territory). From there it falls to bpLoDiv below the drain rate at
	// the target, and to bpFloorDiv below it at twice the target: a writer
	// faster than the uploads settles where the rate meets the drain, inside
	// the target, never under the usable floor (bpUsable), so the box stays
	// usable while saves cannot keep up or the commit path is down (object
	// storage, the control plane): unsaved data then grows by at most the
	// floor less the drain a second, and vold.rpo_breach says so.
	bpRateHi   = 1 << 30
	bpHiMul    = 8
	bpLoDiv    = 4
	bpFloorDiv = 16
	// bpUsableMin is the least backpressure ever holds a guest to (see the
	// invariant above); a quarter of the guest disk's rate (Config
	// GuestDiskBps) when that is more.
	bpUsableMin = 64 << 20
	// rpoCheckEvery is how often the commit loop resets the rate: a writer
	// at device speed against a slow store adds tens of seconds of projected
	// age per second, so a second between checks overshot (simulated:
	// TestRpoClosedLoopKeepsTheBound).
	rpoCheckEvery = 100 * time.Millisecond
	// bpMaxWait is the most one request is held: a guest with a deep queue
	// sees a slow disk, never a hung one (its hung-task watchdog is 120 s).
	bpMaxWait = 2 * time.Second
	// bpBurst is the credit an idle bucket keeps: a short burst after a
	// quiet spell goes at device speed.
	bpBurst = 50 * time.Millisecond
	// drainDefault is the drain rate assumed before this mount's commits
	// measured one; drainMinSample the least a commit must drain to count
	// (a small one times its round trips, not the bandwidth), and
	// drainMinTime the least time it must take. A commit that drains its
	// cut in under a second was not held by the store's bandwidth: its
	// blocks deduped, or its wave was mostly the index (left out of the
	// measure), so the rate says how little there was to send. Such a
	// sample once read as ~47 GB/s, put the throttle limit at a quarter of
	// that, and the brake did nothing while the alert said writes were
	// slowed (prod 2026-11-25). A mount whose commits all land that fast
	// never nears its target, so leaving it on the host's or the default
	// drain costs nothing.
	drainDefault   = 128 << 20
	drainMinSample = 64 << 20
	drainMinTime   = time.Second
)

// rpoCutAfter is the bounded RPO's cut deadline: past it a cadence commit
// no longer asks the guest for anything (commit.go rpoCutDue). A quarter of
// the target leaves the cadence (10 s), one upload and the backpressure's
// headroom inside it.
func rpoCutAfter(targetS int64) time.Duration {
	return max(time.Duration(targetS)*time.Second/4, 5*time.Second)
}

// bpUsable is the usable floor for a guest disk of diskBps (0: unknown).
func bpUsable(diskBps int64) int64 { return max(bpUsableMin, diskBps/4) }

// rpoLo is the rate at the target for a mount that drains at drain
// bytes/s: a quarter of the drain, never under the usable floor.
func rpoLo(drain, usable int64) int64 {
	if drain <= 0 {
		drain = drainDefault
	}
	return max(drain/bpLoDiv, usable)
}

// rpoRate is the write rate (bytes/s; 0: not slowed) for a mount whose
// oldest unsaved write is age old, with dirty bytes not yet committed that
// its commits drain at drain bytes/s, under target; and the projected
// unsaved age it is judged by.
func rpoRate(age time.Duration, dirty, drain, usable int64, target time.Duration) (int64, time.Duration) {
	if drain <= 0 {
		drain = drainDefault
	}
	proj := age + time.Duration(float64(dirty)/float64(drain)*float64(time.Second))
	soft := target / 2
	if target <= 0 || proj <= soft {
		return 0, proj
	}
	lo := float64(rpoLo(drain, usable))
	floor := float64(max(drain/bpFloorDiv, usable))
	// At half the target: bpRateHi, or eight times the drain on a slower
	// store (at 1 GiB/s against 30 MB/s, one check period alone added 3 s).
	hi := max(min(float64(bpRateHi), float64(drain)*bpHiMul), lo)
	var a, b, f float64
	if proj <= target {
		a, b, f = hi, lo, float64(proj-soft)/float64(target-soft)
	} else {
		a, b, f = lo, min(floor, lo), min(1, float64(proj-target)/float64(target))
	}
	// max: the float curve can land a byte under the floor it ends at.
	return max(int64(a*math.Pow(b/a, f)), usable), proj
}

// hostDrainBps is the host's drain estimate: an EWMA over every mount's
// large commits. A mount that has not measured its own yet is judged by it,
// so a storm on a fresh mount is braked by what this host's store really
// takes, not by drainDefault (a store slower than that overshot the bound
// once, simulated: TestRpoClosedLoopKeepsTheBound). One daemon per process.
var hostDrainBps atomic.Int64

// uploadTime is the part of a commit's wave its drain is measured over: a
// chunked commit's index is built before its upload starts (a cost per
// commit, not per byte), so it is left out; a format 1 commit's index runs
// beside its upload, so the whole wave counts.
func uploadTime(chunked bool, wave, index time.Duration) time.Duration {
	if chunked && index < wave {
		return wave - index
	}
	return wave
}

// noteDrain records how fast a commit drained the mount's dirty bytes (n
// in d, from its cut to its blocks and metadata stored). A sample under
// drainMinSample or drainMinTime is not a bandwidth and is left out.
func (m *Mount) noteDrain(n int64, d time.Duration) {
	if n < drainMinSample || d < drainMinTime {
		return
	}
	r := int64(float64(n) / d.Seconds())
	ewma := func(a *atomic.Int64) {
		v := r
		if old := a.Load(); old > 0 {
			v = (3*old + r) / 4
		}
		a.Store(v)
	}
	ewma(&m.drainBps)
	ewma(&hostDrainBps)
}

// noteFixed records the part of a landed commit that does not scale with
// its bytes (its freeze, journal replay, compose, index and head CAS): an
// EWMA like noteDrain's.
//
// The projection was the oldest write's age plus the dirty bytes over the
// drain, as if a commit were all upload. A commit whose fixed part is tens
// of seconds (a crash cut replaying a full ext4 journal, a large index)
// then let the guest write until the projection said half the target, and
// the next commit carried both its fixed part and that upload: rig
// 2026-12-07, a 2M-file tree under churn, journal replays of 10-56 s and
// writes unsaved for up to 138 s with the brake mostly light.
func (m *Mount) noteFixed(d time.Duration) {
	if d < 0 {
		d = 0
	}
	v := int64(d)
	if old := m.fixedNs.Load(); old > 0 {
		v = (3*old + v) / 4
	}
	m.fixedNs.Store(v)
}

// fixedCost is the fixed part of this mount's commits the projection adds,
// at most half the target: on its own it brings the brake to its
// proportional range, never to its hard end, which only the bytes do.
func (m *Mount) fixedCost(target time.Duration) time.Duration {
	return min(time.Duration(m.fixedNs.Load()), target/2)
}

// SetRpoTarget replaces the mount's bounded RPO target live, without a
// reopen: targetS seconds, -1 off (no target, no throttle; the breach alert
// stays at RpoAlertS when the policy set one), 0 the host's default. It is
// persisted in state.json, so a daemon restart keeps it; the next open of
// the mount (a start) takes the control plane's policy, which carries the
// same override (volume_mounts.rpo_target_override_s). The next rpoCheck
// (within rpoCheckEvery) applies it: a lifted target lifts the throttle.
// prod 2026-11-05: deciding to relax main2's /work needed its box restarted.
func (m *Mount) SetRpoTarget(targetS int64) error {
	if targetS < -1 {
		return fmt.Errorf("vold: rpo target %d: want seconds, -1 (off) or 0 (the host default)", targetS)
	}
	m.stMu.Lock()
	defer m.stMu.Unlock()
	was := m.st.Policy.RpoTargetS
	m.st.Policy.RpoTargetS = targetS
	if err := m.saveStateLocked(); err != nil {
		m.st.Policy.RpoTargetS = was
		return err
	}
	log.Printf("[vold] %s RPO target %d s -> %d s (live)", m.key(), was, targetS)
	return nil
}

// RpoTarget is the mount's effective bounded RPO (seconds; 0: none).
func (m *Mount) RpoTarget() int64 {
	m.stMu.Lock()
	defer m.stMu.Unlock()
	return m.st.Policy.rpoTarget()
}

// drain is the drain rate the mount is judged by: its own, else the host's
// (0: neither measured yet; rpoRate assumes drainDefault).
func (m *Mount) drain() int64 {
	if r := m.drainBps.Load(); r > 0 {
		return r
	}
	return hostDrainBps.Load()
}

// noteWrite records the epoch's first write (unix nanos), once. It is in
// state.json right after (off the write path), so a daemon restart does not
// read an idle box's last write as hours unsaved. A write after the look
// took thaw noise off the record (firstWriteNoise) is the first that counts.
func (m *Mount) noteWrite(e *epoch) {
	if e.firstWrite.Load() != 0 {
		if e.firstWriteNoise.Load() && e.firstWriteNoise.CompareAndSwap(true, false) && m.rpoOn.Load() {
			m.goPersistFirstWrite(e)
		}
		return
	}
	if e.firstWrite.CompareAndSwap(0, monoclock.Now()) && m.rpoOn.Load() {
		m.goPersistFirstWrite(e)
	}
}

// goPersistFirstWrite runs persistFirstWrite off the write path, counted in
// m.persists.
func (m *Mount) goPersistFirstWrite(e *epoch) {
	m.persists.Add(1)
	go func() {
		defer m.persists.Done()
		m.persistFirstWrite(e)
	}()
}

// persistFirstWrite brings the active epoch's record up to date: its first
// write, none while only thaw noise is in it. It reads the epoch rather than
// taking a value, so goroutines that run out of order still leave the latest.
func (m *Mount) persistFirstWrite(e *epoch) { m.persistFirstWriteWithin(e, time.Millisecond) }

// persistFirstWriteWithin is persistFirstWrite, leaving a record that is
// within tol of the first write's wall time as it is: the wall time of a
// stamp moves by the clock's jitter between two reads, and by a whole step
// after one (rpoCheck re-records it then, so a restart reads it right).
func (m *Mount) persistFirstWriteWithin(e *epoch, tol time.Duration) {
	m.stMu.Lock()
	defer m.stMu.Unlock()
	want := wallStamp(e.firstWrite.Load())
	if e.firstWriteNoise.Load() {
		want = 0
	}
	for i := range m.st.Epochs {
		// A frozen epoch's record is switchEpoch's, and final.
		if m.st.Epochs[i].E == e.id && m.st.Epochs[i].State == epActive && !sameRecord(m.st.Epochs[i].FirstWrite, want, tol) {
			m.st.Epochs[i].FirstWrite = want
			_ = m.saveStateLocked()
			return
		}
	}
}

// UnsavedSince is when the oldest write not yet in a commit happened, to
// compare with time.Now() (monoclock.Time); zero when every write is
// committed. What is reported is its monoclock.WallOf.
func (m *Mount) UnsavedSince() time.Time { return stampTime(m.unsavedAt(nil, nil)) }

// unsavedSince is UnsavedSince; given a state view, a write of unknown age
// counts from the view's last commit instead, and stMu is never taken. skip,
// when set, is an epoch left out as if it had landed (saveAfter).
func (m *Mount) unsavedSince(v *stView, skip *epoch) time.Time {
	return stampTime(m.unsavedAt(v, skip))
}

// stampTime is monoclock.Time, with 0 (none) the zero time.
func stampTime(ns int64) time.Time {
	if ns == 0 {
		return time.Time{}
	}
	return monoclock.Time(ns)
}

// wallStamp is the epoch record's firstWrite (unix ns) for the stamp ns: a
// stamp is no wall-clock time once the clock has stepped (monoclock).
func wallStamp(ns int64) int64 {
	if ns == 0 {
		return 0
	}
	return monoclock.Wall(ns).UnixNano()
}

// sameRecord reports whether two record times are the same within tol (0:
// none, never the same as a time).
func sameRecord(a, b int64, tol time.Duration) bool {
	if a == 0 || b == 0 {
		return a == b
	}
	return time.Duration(a-b).Abs() < tol
}

// recordStamp is wallStamp's inverse, for a record read back. A record in
// the future (the clock stepped back after it was written) counts from now:
// an age is never negative, or the brake, the cut and the alerts would stay
// off for that epoch. future says it was.
func recordStamp(wall int64) (s int64, future bool) {
	if wall == 0 {
		return 0, false
	}
	now := monoclock.Now()
	if s = monoclock.FromTime(time.Unix(0, wall)); s > now {
		return now, true
	}
	if s == 0 {
		s = 1
	}
	return s, false
}

// unsavedAt is the stamp of the oldest unsaved write (0: none).
func (m *Mount) unsavedAt(v *stView, skip *epoch) int64 {
	ls := m.acquire()
	defer m.release(ls)
	var oldest int64
	consider := func(e *epoch) {
		if e == nil || e == skip || e.bm.empty() || m.onlyShield(e) {
			return
		}
		fw := e.firstWrite.Load()
		if fw == 0 && v != nil {
			if fw = monoclock.FromTime(v.LastCommitAt); v.LastCommitAt.IsZero() || fw <= 0 {
				fw = monoclock.Now()
			}
		} else if fw == 0 {
			// Written before this process knew (an epoch recovered without
			// a record): as old as the last commit, which is the most it
			// could be.
			m.stMu.Lock()
			last := m.st.LastCommitAt
			m.stMu.Unlock()
			if fw = monoclock.FromTime(last); last.IsZero() || fw <= 0 {
				fw = monoclock.Now()
			}
			e.firstWrite.CompareAndSwap(0, fw)
		}
		if oldest == 0 || fw < oldest {
			oldest = fw
		}
	}
	// The active epoch's thaw noise (the superblock unit every commit's thaw
	// rewrites) is not a write anybody would miss: an idle box keeps it for
	// good, and counting it read as hours unsaved (Development, 2026-10-28).
	// Nor is its age the age of the first real write that joins it: that
	// write is younger than the last look that found only noise, so the
	// look moves the epoch's first write up to it. Without that, the first
	// write after a long idle (prod 2026-11-04: an hourly fstrim of /tmp on
	// a box idle since its last commit) read as unsaved since that commit's
	// thaw, 25 minutes before, and went straight to backpressure.
	if a := ls.active; a != nil {
		// Read before the look: a write that lands while it reads the
		// units is not moved past.
		looked := monoclock.Now()
		if !m.thawNoiseIn(ls) {
			// A write that landed during the look that took noise off the
			// record, and found the flag still clear.
			if a.firstWriteNoise.Load() && a.firstWriteNoise.CompareAndSwap(true, false) && m.rpoOn.Load() {
				m.goPersistFirstWrite(a)
			}
			consider(a)
		} else if fw := a.firstWrite.Load(); fw != 0 {
			a.firstWrite.CompareAndSwap(fw, max(fw, looked))
			// The move is memory only: on the record the noise would still
			// date the epoch, and the next daemon would read the first real
			// write as old as the last thaw (prod 2026-11-08: every host
			// roll, vold.rpo_at_risk and a commit cut without a freeze on
			// mounts idle since their last commit). Once per noise spell.
			if m.rpoOn.Load() && a.firstWriteNoise.CompareAndSwap(false, true) {
				m.goPersistFirstWrite(a)
			}
		}
	}
	for _, e := range ls.frozen {
		consider(e)
	}
	return oldest
}

// dirtyBytes is the bytes written and not yet committed (Stats' figure,
// without the rest of Stats).
func (m *Mount) dirtyBytes() int64 {
	ls := m.acquire()
	defer m.release(ls)
	var n int64
	if ls.active != nil {
		n += ls.active.bm.setUnits.Load() * UnitSize
	}
	for _, e := range ls.frozen {
		n += e.bm.setUnits.Load() * UnitSize
	}
	return n
}

// rpoCheck runs from the commit loop every rpoCheckEvery: it sets the
// backpressure rate and raises the at-risk and breach alerts.
func (m *Mount) rpoCheck(now time.Time) {
	m.stMu.Lock()
	p := m.st.Policy
	m.stMu.Unlock()
	// Only a mount with an RPO persists its epochs' first writes as they
	// happen (no extra state write with the flag off).
	m.rpoOn.Store(p.recordsFirstWrite())
	if a := m.ls.Load().active; a != nil && m.rpoOn.Load() && a.firstWrite.Load() != 0 {
		// A clock step moves the first write's wall time: the record
		// follows, so a restart reads its age right.
		m.persistFirstWriteWithin(a, time.Second)
	}
	if (p.rpoTarget() <= 0 && p.RpoAlertS <= 0 && p.BackpressureS <= 0 && p.BackpressureBytes <= 0) || m.volGone.Load() {
		// A mount whose volume was deleted never commits again: no commit
		// would ever lift its backpressure.
		m.setRate(0, 0)
		return
	}
	at := m.unsavedAt(nil, nil)
	if at == 0 {
		m.setRate(0, 0)
		return
	}
	since := monoclock.Time(at)
	age := m.judgedAge(now, since, at)
	dirty := m.dirtyBytes()
	usable := bpUsable(m.d.cfg.guestDiskBps(m.SandboxID()))
	// Why the writes are unsaved, read once for every alert of this check
	// (and only when one is raised), so they all tell the same story.
	var whyText string
	why := func() string {
		if whyText == "" {
			whyText = m.unsavedWhy(at)
		}
		return whyText
	}
	var rate int64
	alertS := p.RpoAlertS
	if p.rpoTarget() > 0 {
		target := time.Duration(p.rpoTarget()) * time.Second
		// The brake goes by the age less the journal replay the oldest
		// unsaved write has waited through: slowing writes cannot shorten
		// a replay (fixedcost.go). The warning adds the replay its own save
		// is expected to cost.
		waited := min(m.fixed.within(at, monoclock.Now()), age)
		var proj time.Duration
		// The oldest unsaved write lands once a commit has run its fixed
		// part and uploaded the bytes before it: both are in the projection.
		// The journal replay it has already waited through is not (waited):
		// slowing writes cannot shorten it.
		rate, proj = rpoRate(age-waited+m.fixedCost(target), dirty, m.drain(), usable, target)
		if lo := rpoLo(m.drain(), usable); p.BackpressureBytes > 0 && dirty > p.BackpressureBytes && (rate == 0 || rate > lo) {
			rate = lo // more dirty than the host should hold, whatever the age
		}
		if alertS <= 0 {
			alertS = p.rpoTarget()
		}
		// The replay its own save is expected to cost, beyond the fixed
		// part the projection already holds.
		pending := max(m.pendingReplay()-m.fixedCost(target), 0)
		if risk := proj + waited + pending; risk > target*3/4 && age <= target {
			replay := ""
			if waited+pending > 0 {
				replay = fmt.Sprintf(", %s of it journal replay of crash-consistent saves, which no brake shortens", (waited + pending).Round(time.Second))
			}
			m.warnOnce(&m.rpoRiskAlert, &m.riskWarned, now, "vold.rpo_at_risk", fmt.Errorf("a volume mount's unsaved writes are close to its RPO (target %s, projected %s%s, %d dirty bytes, drain estimate %d B/s, %s): %s",
				target, risk.Round(time.Second), replay, dirty, m.drain(), throttleText(rate), why()), age)
		}
	} else {
		over := (p.BackpressureS > 0 && age > time.Duration(p.BackpressureS)*time.Second) ||
			(p.BackpressureBytes > 0 && dirty > p.BackpressureBytes)
		if over {
			rate = max(bpLegacyRate, usable)
		}
	}
	if m.closed.Load() {
		rate = 0 // nothing writes a closed device
	}
	m.setRate(rate, age)
	if rate > 0 {
		m.bpPeakAge.Store(max(m.bpPeakAge.Load(), int64(age)))
		m.bpPeakDirty.Store(max(m.bpPeakDirty.Load(), dirty))
	}
	// Said when writes are really held (the target's brake or harder, or
	// the old cliff's rate), not for the light touch at half the target.
	if rate > 0 && rate <= max(bpLegacyRate, rpoLo(m.drain(), usable)) {
		m.warnOnce(&m.bpAlert, &m.bpWarned, now, "vold.rpo_backpressure", fmt.Errorf("a volume mount's unsaved writes passed the RPO limit; its writes are slowed until a commit lands (unsaved %s, %d dirty bytes, %s): %s",
			age.Round(time.Second), dirty, throttleText(rate), why()), age)
	}
	// The breach is judged by the worst the age could be, and pages only
	// once the commit path has had its say (breachDue).
	if worst := now.Sub(since); alertS > 0 && m.breachDue(worst, time.Duration(alertS)*time.Second, at) {
		// One message that does not change with the duration, so the
		// alerts group instead of paging per mount per minute.
		m.alertOnce(&m.rpoAlert, now, "vold.rpo_breach", fmt.Errorf("a volume mount has writes older than its RPO that are not saved: %s", why()), worst)
	}
}

// rpoCheckDuring runs rpoCheck every rpoCheckEvery until the returned func
// is called. The commit loop calls rpoCheck itself between commits; while it
// waits on one (a large save takes tens of seconds) nothing else did, so the
// throttle kept the rate it had when the commit began: usually none, and a
// guest writing at device speed filled the next epoch unbraked for the whole
// upload (rig 2026-12-07: the brake engaged only once the commit landed, at
// 22 s unsaved and 4.3 GB dirty). The loop does not run rpoCheck while this
// one does, so the two never overlap.
func (m *Mount) rpoCheckDuring() func() {
	done := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		t := time.NewTicker(rpoCheckEvery)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case now := <-t.C:
				m.rpoCheck(now)
			}
		}
	}()
	return func() {
		close(done)
		wg.Wait()
	}
}

// rpoInFlightGrace is how far past the RPO a commit try still in flight,
// with no try failed since the oldest unsaved write, may run before the
// breach alerts. It covers the store's retries of one stalled object (three
// short rounds and three cut at the per-request deadline, about 50 s for a
// small one: volimg putDeadline). On 2026-12-03 one map segment PUT hung
// ~70 s before a 500, the next round landed a second later and nothing was
// lost, yet the breach paged. The breach is still counted at once by the
// control plane (aec_vol_rpo_mounts_breached); only the page waits.
const rpoInFlightGrace = time.Minute

// breachDue reports whether unsaved writes worst old, past the alert
// threshold limit, are a breach to alert: no commit try in flight (nothing
// is saving them), a try failed since the oldest unsaved write at (its
// retries were spent), or the try in flight has run rpoInFlightGrace past
// the limit.
func (m *Mount) breachDue(worst, limit time.Duration, at int64) bool {
	if worst <= limit {
		return false
	}
	if m.commitSince.Load() == 0 || worst > limit+rpoInFlightGrace {
		return true
	}
	f := m.failedAt.Load()
	return f != 0 && f >= at
}

// judgedAge is the unsaved age the throttle and the at-risk warning go by.
// When the oldest unsaved write is an active epoch recovered with no record
// of its first write, its age is only an upper bound (the last commit) and
// this daemon has had no chance to commit it, so it counts from the recovery.
// Every epoch whose first write is on record counts in full, and the breach
// alert goes by the upper bound (rpoCheck).
func (m *Mount) judgedAge(now, since time.Time, at int64) time.Duration {
	age := now.Sub(since)
	a := m.ls.Load().active
	if a == nil || !a.ageUnknown.Load() || at != a.firstWrite.Load() {
		return age
	}
	if at := m.loadedAt.Load(); at > 0 {
		return min(age, now.Sub(monoclock.Time(at)))
	}
	return age
}

// setRate sets the backpressure rate (0 lifts it).
//
// The throttle stops at once; the backpressure flag (which also lets the
// commit loop skip a guest FLUSH's pacing) is kept bpLiftAfter longer. A
// commit landing clears the unsaved age for a moment while the guest keeps
// writing: checked every rpoCheckEvery, the flag dropped in that gap and the
// next FLUSH was paced as if nothing pressed (go-volfs-trixie flake,
// TestFlushPaceSkippedUnderBackpressure, 2026-11-04).
func (m *Mount) setRate(rate int64, age time.Duration) {
	m.bpRate.Store(rate)
	now := monoclock.Now()
	if rate > 0 {
		m.bpZeroAt.Store(0)
		if !m.bp.Swap(true) {
			m.bpSince.Store(now)
		}
		return
	}
	if !m.bp.Load() {
		return
	}
	z := m.bpZeroAt.Load()
	if z == 0 {
		m.bpZeroAt.Store(now)
		return
	}
	if now-z >= int64(bpLiftAfter) && m.bp.CompareAndSwap(true, false) {
		m.bpZeroAt.Store(0)
		var lasted time.Duration
		if s := m.bpSince.Swap(0); s > 0 {
			lasted = time.Duration(now - s)
		}
		log.Printf("[vold] %s RPO backpressure lifted (unsaved %s; held %s, at most %s unsaved and %d dirty bytes)", m.key(),
			age.Round(time.Second), lasted.Round(time.Second), time.Duration(m.bpPeakAge.Swap(0)).Round(time.Second), m.bpPeakDirty.Swap(0))
		// The next episode is a new one: its warnings are raised again
		// (still at most once an hour, warnOnce).
		m.riskWarned.Store(false)
		m.bpWarned.Store(false)
	}
}

// bpLiftAfter is how long the backpressure flag outlives the last check that
// asked for it (the old once-a-second check's granularity).
const bpLiftAfter = time.Second

// alertOnce raises where at most once an hour per mount (last).
func (m *Mount) alertOnce(last *atomic.Int64, now time.Time, where string, err error, age time.Duration) {
	n := monoclock.FromTime(now)
	if l := last.Load(); n-l > int64(time.Hour) && last.CompareAndSwap(l, n) {
		m.d.alert(where, err, m.rpoTags(age))
	}
}

// warnOnce raises a warning (Daemon.warn) once per backpressure episode
// (warned, cleared when the throttle lifts) and at most once an hour per
// mount (last). The at-risk and backpressure states are the brake doing its
// job on a guest that writes faster than its saves drain (prod EU
// 2026-11-26..28: ~180 such events from ~120 volumes, CI caches and
// workspaces filling GBs at once, nearly all saved inside the target): the
// metrics (aec_vol_rpo_mounts_at_risk, _backpressure) count them, and only
// the breach (rpoCheck) is an alert.
func (m *Mount) warnOnce(last *atomic.Int64, warned *atomic.Bool, now time.Time, where string, err error, age time.Duration) {
	if warned.Load() {
		return
	}
	n := monoclock.FromTime(now)
	if l := last.Load(); n-l > int64(time.Hour) && last.CompareAndSwap(l, n) {
		warned.Store(true)
		m.d.warn(where, err, m.rpoTags(age))
	}
}

// throttleText names the rate the throttle holds writes to (0: none). It
// is a ceiling, not a measure of how fast the guest writes.
func throttleText(rate int64) string {
	if rate <= 0 {
		return "no throttle"
	}
	return fmt.Sprintf("throttle limit %d B/s", rate)
}

// lastErrText says why the unsaved writes are not saved yet, without the
// oldest unsaved write's stamp (unsavedWhy).
func (m *Mount) lastErrText() string { return m.unsavedWhy(0) }

// unsavedWhy says why the unsaved writes are not saved yet: the last
// commit error, else what keeps the commits from running. at is the
// oldest unsaved write's stamp (monoclock; 0: not known).
//
// Every fact comes from one read (the in-flight commit first, then the
// rest under stMu): read one at a time, a commit could land between two
// of them and the text said "no commit tried" beside "last commit 0s ago"
// (prod 2026-11-25). The in-flight commit is read first because a commit
// ends it only after its landing is in the state: no commit seen in flight
// means the state already holds the last one that landed.
func (m *Mount) unsavedWhy(at int64) string {
	nowStamp := monoclock.Now()
	flight := m.commitSince.Load()
	cut, frozen := m.inFlightSince()
	m.stMu.Lock()
	errp, offp := m.lastErr.Load(), m.putOff.Load()
	holdUntil := m.holdUntil.Load()
	behind, jobs := m.mergeBehindLocked(), len(m.st.PendingJobs)
	last := m.st.LastCommitAt
	m.stMu.Unlock()

	inFlight := ""
	switch {
	case flight > 0:
		inFlight = "commit in flight for " + time.Duration(nowStamp-flight).Round(time.Second).String()
	case frozen && !cut.IsZero():
		inFlight = "commit in flight for " + time.Since(cut).Round(time.Second).String()
	case frozen:
		inFlight = "commit in flight for ?"
	}
	if errp != nil && *errp != "" {
		if inFlight != "" {
			return "last commit error: " + *errp + " (retry: " + inFlight + ")"
		}
		return "last commit error: " + *errp
	}
	switch {
	case offp != nil:
		return "no commit error; commits put off: " + *offp
	case !m.closed.Load() && nowStamp < holdUntil:
		return fmt.Sprintf("no commit error; commits held by a sync for another %s", time.Duration(holdUntil-nowStamp).Round(time.Second))
	case behind:
		return fmt.Sprintf("no commit error; commits wait for %d earlier side commit(s) to merge", jobs)
	case inFlight != "":
		return "no commit error; " + inFlight
	}
	if last.IsZero() {
		return "no commit error; no commit tried since the oldest unsaved write (last commit never)"
	}
	lastStamp := monoclock.FromTime(last)
	ago := time.Duration(nowStamp-lastStamp).Round(time.Second).String() + " ago"
	if at > 0 && lastStamp >= at {
		// A commit landed after the oldest unsaved write: it was cut before
		// that write (the write came in while it uploaded), so the write
		// waits for the next one.
		return "no commit error; the last commit (" + ago + ") was cut before the oldest unsaved write, which waits for the next one"
	}
	return "no commit error; no commit tried since the oldest unsaved write (last commit " + ago + ")"
}

// inFlightSince reports whether an epoch taken for a commit has not landed
// yet, and when the oldest such was cut (zero: not known).
func (m *Mount) inFlightSince() (time.Time, bool) {
	ls := m.acquire()
	defer m.release(ls)
	var oldest int64
	for _, e := range ls.frozen {
		if e.cut > 0 && (oldest == 0 || e.cut < oldest) {
			oldest = e.cut
		}
	}
	if oldest == 0 {
		return time.Time{}, len(ls.frozen) > 0
	}
	return time.Unix(0, oldest), true
}

func (m *Mount) rpoTags(age time.Duration) map[string]string {
	st := m.snapshotState()
	return map[string]string{"mountId": st.MountID, "volumeId": st.VolumeID, "sandboxId": st.SandboxID,
		"generation": fmt.Sprint(st.Generation), "lastCommitId": st.LastCommitID, "unsavedFor": age.Round(time.Second).String(),
		"rpoTargetS": fmt.Sprint(st.Policy.rpoTarget())}
}

// throttle holds a write of n bytes while the mount is under backpressure:
// a token bucket at bpRate, each request held at most bpMaxWait. It never
// fails the write: a cancelled request goes on at once.
func (m *Mount) throttle(ctx context.Context, n int64) {
	rate := m.bpRate.Load()
	if rate <= 0 || m.freezing.Load() {
		return
	}
	now := monoclock.Now()
	m.bpMu.Lock()
	if floor := now - int64(bpBurst); m.bpNext < floor {
		m.bpNext = floor
	}
	wait := time.Duration(m.bpNext - now)
	m.bpNext += int64(float64(n) / float64(rate) * float64(time.Second))
	if over := m.bpNext - now - int64(bpMaxWait); over > 0 {
		// The bucket never runs further ahead than one request may wait:
		// past it, a deep queue goes at bpMaxWait a request.
		m.bpNext -= over
	}
	m.bpMu.Unlock()
	if wait <= 0 {
		return
	}
	wait = min(wait, bpMaxWait)
	t := time.NewTimer(wait)
	defer t.Stop()
	select {
	case <-t.C:
	case <-ctx.Done():
	}
}

// SaveFigure is what a mount holds unsaved once a commit lands, as the
// heartbeat's volSave would report it then. It goes with the commit
// (CommitReq.SaveAfter), so the control plane's mount row shows it from the
// head CAS on: a save of GBs otherwise read as that many unsaved bytes until
// the next beat.
type SaveFigure struct {
	DirtyBytes int64 `json:"dirtyBytes"`
	// UnsavedSince (RFC 3339): only for the mounts whose volSave carries it.
	UnsavedSince string `json:"unsavedSince,omitempty"`
	// Seq is the MountStats.SaveSeq the mount has once the commit lands. A
	// beat sampled before that (one still counting the epoch) has a lower
	// one, and the control plane keeps the figure over it.
	Seq int64 `json:"seq"`
}

// saveAfter is the stats' dirty bytes, unsaved age and save sequence of the
// mount as it will stand once e lands: every live epoch but e, with the
// stats' rule for a clean mount (only the active epoch's thaw noise left).
func (m *Mount) saveAfter(e *epoch) *SaveFigure {
	ls := m.acquire()
	var dirty, seq int64
	others := 0
	for _, f := range ls.frozen {
		if f == e {
			continue
		}
		others++
		dirty += f.bm.setUnits.Load() * UnitSize
		seq = minSeq(seq, f.id)
	}
	a := ls.active
	if a != nil {
		dirty += a.bm.setUnits.Load() * UnitSize
		seq = minSeq(seq, a.id)
	}
	clean := !m.faulted.Load() && others == 0 && (a == nil || a.bm.empty() || m.thawNoiseIn(ls))
	m.release(ls)
	if seq == 0 {
		return nil // no live epoch to date the figure by
	}
	out := &SaveFigure{DirtyBytes: dirty, Seq: seq}
	if clean {
		out.DirtyBytes = 0
		return out
	}
	v, _ := m.viewNow()
	if v.Policy.ReportSave || v.Policy.rpoTarget() > 0 {
		if t := m.unsavedAt(v, e); t != 0 {
			out.UnsavedSince = monoclock.Wall(t).UTC().Format(time.RFC3339Nano)
		}
	}
	return out
}

// minSeq folds an epoch id into the lowest seen so far (0: none yet). Only
// real epochs count: a carrier (id -1) holds nothing.
func minSeq(seq int64, id int) int64 {
	if id <= 0 {
		return seq
	}
	if seq == 0 || int64(id) < seq {
		return int64(id)
	}
	return seq
}

// guestDiskBps is the rate of sandboxID's guest disk: its own when the
// daemon knows one (GuestDiskBpsFor), else the host's GuestDiskBps.
func (c Config) guestDiskBps(sandboxID string) int64 {
	if c.GuestDiskBpsFor != nil && sandboxID != "" {
		if v := c.GuestDiskBpsFor(sandboxID); v > 0 {
			return v
		}
	}
	return c.GuestDiskBps
}
