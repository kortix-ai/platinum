package main

// The settle sync: a mount the drive change log changed is synced again once
// its log goes quiet, whatever the control plane's record says it shows.
//
// A sync reports the mount at head, and the control plane sends the next one
// only when head moves past that (vol/driveSync.ts: a mount at head is never
// synced). The log keeps changing the guest after the report, though:
//
//   - A run whose cursor is behind what the mount's sync moved past (a run
//     that was deferred or failed and runs again later, one after a host
//     agent restart, or the control plane's catch-up of a stalled cursor)
//     applies entries head has since superseded. A file the writer created
//     and then moved or removed is absent here, so its create applies and
//     the file comes back.
//   - The entry that would undo such a copy may never reach this mount: it
//     is contested (served to nobody), compacted, left to the merge, or held
//     in memory by a run that ended.
//   - A batch that lands while a sync runs, after its commit froze the
//     guest, is in neither side of the sync's diff.
//
// Once the writers stop, head stops moving, so nothing synced such a mount
// again: it stayed at head by every record while holding files head moved or
// removed, until someone pulled it.
//
// So every run that changed the guest, or left entries to the merge, owes the
// mount a sync. It runs once the mount's log has been quiet for
// volLogSettleAfter, unless a sync that started after that run ended brought
// the mount to head (the usual case: the writer's merge moves head and the
// control plane syncs every mount). The sync commits first, so its diff
// against head holds every copy the log placed, and it removes or replaces
// each one as it would any other mount's change. A settle whose sync does not
// get there (it failed, came back behind, or coalesced into one that started
// earlier) is tried again, backing off, until one does or the mount ends.
//
// A host agent that restarts forgets what it owed: every mount the log
// applied to lately (its cursor file is recent) gets one settle at startup.

import (
	"log"
	"math/rand/v2"
	"os"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// volLogSettleAfter is how long a mount's log stays quiet before its settle
// sync runs; volLogSettleMax bounds the backoff between tries, and
// volLogSettleTries their number. (Variables for tests.)
var (
	volLogSettleAfter = 10 * time.Second
	volLogSettleMax   = 2 * time.Minute
	volLogSettleTries = 30
)

type volLogSettleState struct {
	sandboxID string
	since     time.Time // when the last run that owes a sync ended
	timer     *time.Timer
	wait      uint64 // which wait the timer is (a newer one replaces it)
	delay     time.Duration
	tries     int
}

var (
	volLogSettleMu sync.Mutex
	volLogSettles  = map[string]*volLogSettleState{}
	// volLogSettleWaits numbers every wait, so a timer that fires after a
	// newer one replaced it finds it is not the mount's any more.
	volLogSettleWaits uint64
	// volSyncHeadAt is, per mount, when the newest sync that left the mount
	// at head started: everything the log did before then is in its commit.
	volSyncHeadAt = map[string]time.Time{}
	// volSyncAppliedHeads is, per mount, the head its newest sync applied.
	volSyncAppliedHeads = map[string]string{}
	// volLogSettleSlots bounds the settle syncs running at once: a restart
	// owes one to every mount the log applied to lately.
	volLogSettleSlots = make(chan struct{}, 4)
)

// volLogRunOwesSettle: a run with these counts changed the guest (applied)
// or left entries to the merge (kept, skipped other than for a mount the log
// does not apply to, dropped).
func volLogRunOwesSettle(total map[string]int) bool {
	return total["applied"]+total["kept"]+total["skipped"]-total["notLive"] > 0 || total["dropped"] > 0
}

// volLogSettle owes the mount a settle sync after a run that just ended (on),
// starting its quiet wait again, or forgets the mount (!on: it ended).
func volLogSettle(sandboxID, mountID string, on bool) {
	if !on {
		volLogSettleMu.Lock()
		if s := volLogSettles[mountID]; s != nil {
			s.timer.Stop()
			delete(volLogSettles, mountID)
		}
		delete(volSyncHeadAt, mountID)
		delete(volSyncAppliedHeads, mountID)
		volLogSettleMu.Unlock()
		return
	}
	volLogSettleIn(sandboxID, mountID, time.Now(), volLogSettleAfter)
}

func volLogSettleIn(sandboxID, mountID string, since time.Time, after time.Duration) {
	volLogSettleMu.Lock()
	defer volLogSettleMu.Unlock()
	s := volLogSettles[mountID]
	if s == nil {
		s = &volLogSettleState{}
		volLogSettles[mountID] = s
	} else {
		s.timer.Stop()
	}
	s.sandboxID, s.since, s.delay, s.tries = sandboxID, since, after, 0
	s.arm(mountID, after)
}

// arm starts the next wait. Under volLogSettleMu.
func (s *volLogSettleState) arm(mountID string, d time.Duration) {
	volLogSettleWaits++
	w := volLogSettleWaits
	s.wait = w
	s.timer = time.AfterFunc(d, func() { volLogSettleFire(mountID, w) })
}

// volSyncAtHead records a sync that started at start and left the mount at
// head.
func volSyncAtHead(mountID string, start time.Time) {
	volLogSettleMu.Lock()
	defer volLogSettleMu.Unlock()
	if start.After(volSyncHeadAt[mountID]) {
		volSyncHeadAt[mountID] = start
	}
}

// volLogReadMark is how far the mount's runs have read the log (its cursor):
// every entry they put off has a seq at or below it.
func volLogReadMark(mountID string) int64 {
	volLogMu.Lock()
	defer volLogMu.Unlock()
	return volLogCursors[mountID]
}

// volLogDropSuperseded forgets the change-log entries a mount's runs put off
// (volLogPending) that they had read by mark (volLogReadMark when a sync
// started), once that sync applied its head: at head, or behind only on paths
// the log or the guest holds newer. Each is in that head, or on its way there
// through a merge whose head move syncs the mount again; applied later, by a
// run that caught up minutes after, it only put back what the writer had
// since changed (a file it moved or removed). Seqs, not clocks: the log's
// append times are the control plane's. It returns how many it dropped.
func volLogDropSuperseded(mountID string, mark int64) int {
	if mark <= 0 {
		return 0
	}
	volLogMu.Lock()
	defer volLogMu.Unlock()
	pend := volLogPending[mountID]
	if len(pend) == 0 {
		return 0
	}
	kept := pend[:0]
	for _, e := range pend {
		if e.last > 0 && e.last <= mark {
			continue
		}
		kept = append(kept, e)
	}
	n := len(pend) - len(kept)
	clear(pend[len(kept):])
	if len(kept) == 0 {
		delete(volLogPending, mountID)
	} else {
		volLogPending[mountID] = kept
	}
	return n
}

// volSyncApplied names, in a sync's result, the head it applied (all of it
// but the paths the log or the guest holds newer). An earlier head's image
// served while a sub_path head derives is not named.
func volSyncApplied(out map[string]any, headCommitID string, earlierImage bool) {
	if !earlierImage && headCommitID != "" {
		out["appliedCommitId"] = headCommitID
	}
}

// volSyncNoteApplied records the head a sync of the mount applied; the
// mount's log reads name it (volLogAppliedHead), and the control plane serves
// no row whose commit that head holds.
func volSyncNoteApplied(mountID, commitID string) {
	volLogSettleMu.Lock()
	defer volLogSettleMu.Unlock()
	volSyncAppliedHeads[mountID] = commitID
}

// volLogAppliedHead is the head the mount's newest sync applied ("" none in
// this process).
func volLogAppliedHead(mountID string) string {
	volLogSettleMu.Lock()
	defer volLogSettleMu.Unlock()
	return volSyncAppliedHeads[mountID]
}

// volLogSettleForget drops what this file keeps for a mount that closed.
func volLogSettleForget(mountID string) { volLogSettle("", mountID, false) }

// volLogSettled: a sync that started after since left the mount at head.
// Under volLogSettleMu.
func volLogSettled(mountID string, since time.Time) bool {
	return volSyncHeadAt[mountID].After(since)
}

func volLogSettleFire(mountID string, w uint64) {
	volLogSettleMu.Lock()
	s := volLogSettles[mountID]
	if s == nil || s.wait != w {
		volLogSettleMu.Unlock()
		return
	}
	if volLogSettled(mountID, s.since) {
		delete(volLogSettles, mountID)
		volLogSettleMu.Unlock()
		return
	}
	sandboxID, since := s.sandboxID, s.since
	run := volSyncRetryRun
	volLogSettleMu.Unlock()

	volLogSettleSlots <- struct{}{}
	run(sandboxID, mountID)
	<-volLogSettleSlots
	ended := false
	volLogSettleMu.Lock()
	settled := volLogSettled(mountID, since)
	volLogSettleMu.Unlock()
	if !settled {
		ended = volMountEnded(sandboxID, mountID, 0)
	}

	volLogSettleMu.Lock()
	defer volLogSettleMu.Unlock()
	if s = volLogSettles[mountID]; s == nil || s.wait != w {
		return // a newer run's wait took over, or the mount ended meanwhile
	}
	if settled || ended {
		delete(volLogSettles, mountID)
		return
	}
	if s.tries++; s.tries >= volLogSettleTries {
		log.Printf("[host-agent] %s: volume %s: %d settle syncs in a row left it short of head; giving up until the log or head moves again",
			sandboxID, mountID, s.tries)
		delete(volLogSettles, mountID)
		return
	}
	if s.delay *= 2; s.delay > volLogSettleMax {
		s.delay = volLogSettleMax
	}
	s.arm(mountID, s.delay)
}

// volLogSettleRecent: a mount whose log cursor file changed within this long
// before a host agent restart is settled after it, at a random point of the
// volLogSettleSpread after the usual quiet wait (a variable for tests).
const volLogSettleRecent = time.Hour

var volLogSettleSpread = time.Minute

// volLogSettleStartup owes a settle sync to each live mount of a VM that
// survived a host agent restart and whose log cursor moved lately: what the
// previous process owed (and any run it had part way) died with it. Spread,
// so a host with many mounts does not sync them all at once.
func volLogSettleStartup(mounts []vold.MountInfo) {
	now := time.Now()
	for _, m := range mounts {
		if m.Closed || m.SubPath != "" || vold.IsReplicaOwner(m.SandboxID) {
			continue
		}
		st, err := os.Stat(volLogCursorPath(m.MountID))
		if err != nil || now.Sub(st.ModTime()) > volLogSettleRecent {
			continue
		}
		volLogSettleIn(m.SandboxID, m.MountID, now, volLogSettleAfter+rand.N(volLogSettleSpread))
	}
}
