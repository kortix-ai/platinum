package vold

// The work RPO (ptxp-v2 section 2, "RPO for work: <= 60 s, enforced";
// component D).
//
//   - Measure: every epoch remembers its first write (epoch.firstWrite), so
//     a mount knows the age of its oldest write not yet in a commit
//     (UnsavedSince), across a daemon restart too (epochRec.FirstWrite).
//     It goes to the control plane in the heartbeat (volSave, host-agent).
//   - Alert: past Policy.RpoAlertS, vold.rpo_breach with the mount, the
//     volume and the last commit error, at most once an hour per mount.
//   - Backpressure: past Policy.BackpressureS unsaved, or BackpressureBytes
//     dirty, writes and discards are slowed: one at a time, each held
//     bpDelay before it runs. The guest sees a slow disk, never an error, so
//     unsaved data cannot grow without bound while the cause is fixed. The
//     write-back of a commit's own freeze is never slowed (it is what ends
//     the breach).
//   - Never discard: unchanged (#2028): nothing here drops a write.

import (
	"context"
	"fmt"
	"log"
	"time"
)

// bpDelay is what each write waits under backpressure. With one write at a
// time and the device's 512 KiB largest request, the guest can still write
// about 20 MB/s: slow enough to bound the overlay, fast enough that the
// box stays usable while the commit path recovers.
const bpDelay = 25 * time.Millisecond

// noteWrite records the epoch's first write (unix nanos), once. It is in
// state.json right after (off the write path), so a daemon restart does not
// read an idle box's last write as hours unsaved.
func (m *Mount) noteWrite(e *epoch) {
	if e.firstWrite.Load() != 0 {
		return
	}
	now := time.Now().UnixNano()
	if e.firstWrite.CompareAndSwap(0, now) && m.rpoOn.Load() {
		go m.persistFirstWrite(e.id, now)
	}
}

func (m *Mount) persistFirstWrite(id int, at int64) {
	m.stMu.Lock()
	defer m.stMu.Unlock()
	for i := range m.st.Epochs {
		if m.st.Epochs[i].E == id && m.st.Epochs[i].FirstWrite == 0 {
			m.st.Epochs[i].FirstWrite = at
			_ = m.saveStateLocked()
			return
		}
	}
}

// UnsavedSince is when the oldest write not yet in a commit happened; zero
// when every write is committed.
func (m *Mount) UnsavedSince() time.Time { return m.unsavedSince(nil) }

// unsavedSince is UnsavedSince; given a state view, a write of unknown age
// counts from the view's last commit instead, and stMu is never taken.
func (m *Mount) unsavedSince(v *stView) time.Time {
	ls := m.acquire()
	defer m.release(ls)
	var oldest int64
	consider := func(e *epoch) {
		if e == nil || e.bm.empty() || m.onlyShield(e) {
			return
		}
		fw := e.firstWrite.Load()
		if fw == 0 && v != nil {
			if fw = v.LastCommitAt.UnixNano(); v.LastCommitAt.IsZero() || fw <= 0 {
				fw = time.Now().UnixNano()
			}
		} else if fw == 0 {
			// Written before this process knew (an epoch recovered without
			// a record): as old as the last commit, which is the most it
			// could be.
			m.stMu.Lock()
			fw = m.st.LastCommitAt.UnixNano()
			m.stMu.Unlock()
			if fw <= 0 {
				fw = time.Now().UnixNano()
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
		looked := time.Now().UnixNano()
		if !m.thawNoiseIn(ls) {
			consider(a)
		} else if fw := a.firstWrite.Load(); fw != 0 {
			a.firstWrite.CompareAndSwap(fw, max(fw, looked))
		}
	}
	for _, e := range ls.frozen {
		consider(e)
	}
	if oldest == 0 {
		return time.Time{}
	}
	return time.Unix(0, oldest)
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

// rpoCheck runs from the commit loop about once a second: it sets or clears
// backpressure and raises the breach alert.
func (m *Mount) rpoCheck(now time.Time) {
	m.stMu.Lock()
	p := m.st.Policy
	m.stMu.Unlock()
	// Only a mount with an RPO persists its epochs' first writes as they
	// happen (no extra state write with the flag off).
	m.rpoOn.Store(p.RpoAlertS > 0 || p.BackpressureS > 0 || p.BackpressureBytes > 0 || p.ReportSave)
	if (p.RpoAlertS <= 0 && p.BackpressureS <= 0 && p.BackpressureBytes <= 0) || m.volGone.Load() {
		// A mount whose volume was deleted never commits again: no commit
		// would ever lift its backpressure.
		m.bp.Store(false)
		return
	}
	since := m.UnsavedSince()
	if since.IsZero() {
		m.bp.Store(false)
		return
	}
	age := now.Sub(since)
	var dirty int64
	if p.BackpressureBytes > 0 {
		dirty = m.dirtyBytes()
	}
	over := (p.BackpressureS > 0 && age > time.Duration(p.BackpressureS)*time.Second) ||
		(p.BackpressureBytes > 0 && dirty > p.BackpressureBytes)
	if over && !m.closed.Load() {
		if m.bp.CompareAndSwap(false, true) {
			m.d.alert("vold.rpo_backpressure", fmt.Errorf("a volume mount's unsaved writes passed the RPO limit; its writes are slowed until a commit lands (unsaved %s, %d dirty bytes): %s",
				age.Round(time.Second), dirty, m.lastErrText()), m.rpoTags(age))
		}
	} else if m.bp.CompareAndSwap(true, false) {
		log.Printf("[vold] %s RPO backpressure lifted (unsaved %s)", m.key(), age.Round(time.Second))
	}
	if p.RpoAlertS > 0 && age > time.Duration(p.RpoAlertS)*time.Second {
		n := now.UnixNano()
		if last := m.rpoAlert.Load(); n-last > int64(time.Hour) && m.rpoAlert.CompareAndSwap(last, n) {
			// One message that does not change with the duration, so the
			// alerts group instead of paging per mount per minute.
			m.d.alert("vold.rpo_breach", fmt.Errorf("a single-writer volume mount has writes older than its RPO that are not saved: %s", m.lastErrText()), m.rpoTags(age))
		}
	}
}

// lastErrText says why the unsaved writes are not saved yet: the last
// commit error, else what keeps the commits from running.
func (m *Mount) lastErrText() string {
	if p := m.lastErr.Load(); p != nil && *p != "" {
		return "last commit error: " + *p
	}
	now := time.Now()
	switch p := m.putOff.Load(); {
	case p != nil:
		return "no commit error; commits put off: " + *p
	case m.held(now):
		return fmt.Sprintf("no commit error; commits held by a sync for another %s", time.Duration(m.holdUntil.Load()-now.UnixNano()).Round(time.Second))
	case m.mergeBehind():
		return fmt.Sprintf("no commit error; commits wait for %d earlier side commit(s) to merge", len(m.pendingJobs()))
	}
	if since, ok := m.inFlightSince(); ok {
		up := "?"
		if !since.IsZero() {
			up = now.Sub(since).Round(time.Second).String()
		}
		return "no commit error; a commit is in flight (uploading for " + up + ")"
	}
	m.stMu.Lock()
	last := m.st.LastCommitAt
	m.stMu.Unlock()
	ago := "never"
	if !last.IsZero() {
		ago = now.Sub(last).Round(time.Second).String() + " ago"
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
		"generation": fmt.Sprint(st.Generation), "lastCommitId": st.LastCommitID, "unsavedFor": age.Round(time.Second).String()}
}

// throttle holds a write while the mount is under backpressure. It never
// fails the write: a cancelled request goes on at once.
func (m *Mount) throttle(ctx context.Context) {
	if !m.bp.Load() || m.freezing.Load() {
		return
	}
	m.bpMu.Lock()
	defer m.bpMu.Unlock()
	if !m.bp.Load() || m.freezing.Load() {
		return // a commit's freeze (or the save that ended it) began meanwhile
	}
	t := time.NewTimer(bpDelay)
	defer t.Stop()
	select {
	case <-t.C:
	case <-ctx.Done():
	}
}
