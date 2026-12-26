package main

// Guest liveness, as the heartbeat's probe sees it, and the stop that does not
// wait on a guest that does not answer.
//
// Prod 2026-11-04 (main2) and the #2619 auto-heal: a restart of a box whose
// guest had stopped answering spent about a minute before CH was even killed:
// a 10 s guest `sync` exec, then a final commit that froze each volume through
// the guest agent and waited out every freeze deadline. On 51.158.248.126
// (2026-10-30) a memory-snapshot stop of a guest unreachable over vsock spent
// 30 s in quiesce and 60 s in volume_finish. None of that can succeed on a hung
// guest: the guest agent is what does the sync and the freeze.
//
// So the agent remembers what its own probe saw (guestProbe, every heartbeat),
// and a stop of a guest that is hung, by that record, by the control plane's
// word (sandbox.stop guestHung), or by a fresh 2 s ping that fails, takes the
// hung path: no guest call at all, CH killed first, then a crash-consistent
// commit of each volume (what reached the block device, the state a power cut
// leaves), then the devices close, all inside hungStopBudget. The stop's
// result says crash_consistent so the user is told what was kept.

import (
	"sync"
	"time"
)

// guestHungAfter is how long a guest must have gone unanswered (with at least
// guestHungMisses misses in a row) before a stop treats it as hung.
var guestHungAfter = 60 * time.Second

// guestHungNeverOK is how long a VM the probe has never heard from may run
// before it counts as hung (a box still booting is not hung).
var guestHungNeverOK = 2 * time.Minute

const guestHungMisses = 2

type guestLiveness struct {
	firstSeen time.Time
	lastOK    time.Time
	misses    int
}

var (
	guestLiveMu sync.Mutex
	guestLive   = map[string]*guestLiveness{}
)

// guestLiveNow is time.Now; a test moves it.
var guestLiveNow = time.Now

// noteGuestProbe records one probe answer (alive) or miss for sandboxID.
func noteGuestProbe(sandboxID string, alive bool) {
	if sandboxID == "" {
		return
	}
	now := guestLiveNow()
	guestLiveMu.Lock()
	defer guestLiveMu.Unlock()
	g, ok := guestLive[sandboxID]
	if !ok {
		g = &guestLiveness{firstSeen: now}
		guestLive[sandboxID] = g
	}
	if alive {
		g.lastOK = now
		g.misses = 0
		return
	}
	g.misses++
}

// forgetGuestLiveness drops the record when the VM goes (a new boot starts
// fresh: its first minutes are a boot, not a hang).
func forgetGuestLiveness(sandboxID string) {
	guestLiveMu.Lock()
	delete(guestLive, sandboxID)
	guestLiveMu.Unlock()
}

// guestHung reports whether the probe's record says the guest is hung:
// guestHungMisses misses in a row and no answer for guestHungAfter, or no
// answer ever in the guestHungNeverOK since the probe first saw the VM.
func guestHung(sandboxID string) bool {
	now := guestLiveNow()
	guestLiveMu.Lock()
	defer guestLiveMu.Unlock()
	g, ok := guestLive[sandboxID]
	if !ok || g.misses < guestHungMisses {
		return false
	}
	if g.lastOK.IsZero() {
		return now.Sub(g.firstSeen) > guestHungNeverOK
	}
	return now.Sub(g.lastOK) > guestHungAfter
}

// ── the stop's hung verdict ────────────────────────────────────────────────

// stopHungHints holds the control plane's word for the stop in flight
// (sandbox.stop guestHung); consumed by the stop that reads it.
var stopHungHints sync.Map // sandbox id -> true

func noteStopGuestHung(sandboxID string, hung bool) {
	if hung {
		stopHungHints.Store(sandboxID, true)
	} else {
		stopHungHints.Delete(sandboxID)
	}
}

// guestPingQuick is the fresh check a stop makes when nothing else says hung:
// one ping, bounded at 2 s (dial and read). A var so tests can stand in a guest.
var guestPingQuick = func(sandboxID string) bool {
	conn, err := dialGuestForSandbox(sandboxID, guestPort, 2*time.Second)
	if err != nil {
		return false
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
	if writeJSON(conn, guestReq{Op: "ping"}) != nil {
		return false
	}
	var pr guestResp
	return readJSONMax(conn, &pr, 2*time.Second, guestProbeReplyMax) == nil && pr.OK
}

// stopTakesHungPath decides, once per stop, whether the guest is hung, and
// says why. A VM that is not running here is never hung (nothing to kill).
func stopTakesHungPath(sandboxID string, running bool) (hung bool, why string) {
	_, hinted := stopHungHints.LoadAndDelete(sandboxID)
	if !running {
		return false, ""
	}
	switch {
	case hinted:
		return true, "the control plane reports the guest not answering"
	case guestHung(sandboxID):
		return true, "the guest has not answered the host's probe"
	// Two tries: one missed ping must not cost a healthy box its memory image.
	case !guestPingQuick(sandboxID) && !guestPingQuick(sandboxID):
		return true, "the guest did not answer two 2 s pings"
	}
	return false, ""
}

// ── what the stop kept, for its completion ─────────────────────────────────

// hungStopBudget bounds the hung path end to end: kill, commit, close.
// 10 s: the founder's bar after main2's ptxp restart took 58 s (2026-11-04
// 19:09, sync 13 s + freeze-commit 45 s in a write storm). A commit that has
// not landed by then keeps its overlay and goes on uploading from the closed
// mount; the next start waits for it (root_volume_flushing), so nothing that
// reached the disk is lost, only the stop stops waiting.
var hungStopBudget = 10 * time.Second

// stopOutcomes holds, per sandbox, how its last stop went, read once by the
// stop completion (stopCompletionResult).
var stopOutcomes sync.Map // sandbox id -> stopOutcome

type stopOutcome struct {
	path  string // stopPathHung | stopPathWedgedVMM | stopPathNormal
	saved string // savedCrashConsistent | savedClean
}

const (
	stopPathNormal       = "normal"
	stopPathHung         = "hung"
	stopPathWedgedVMM    = "vmm_wedged"
	savedClean           = "saved"
	savedCrashConsistent = "crash_consistent"
)

// noteStopOutcome records a stop that did not take the normal path: what it
// kept is what reached the block device when CH died (crash-consistent).
func noteStopOutcome(sandboxID, path string) {
	stopOutcomes.Store(sandboxID, stopOutcome{path: path, saved: savedCrashConsistent})
}

// takeStopOutcome is read once by the stop completion; a stop that recorded
// nothing took the normal path, which syncs and freezes the guest first.
func takeStopOutcome(sandboxID string) stopOutcome {
	if v, ok := stopOutcomes.LoadAndDelete(sandboxID); ok {
		return v.(stopOutcome)
	}
	return stopOutcome{path: stopPathNormal, saved: savedClean}
}

// remainingBudget is what is left of a deadline, never under floor.
func remainingBudget(deadline time.Time, floor time.Duration) time.Duration {
	if d := time.Until(deadline); d > floor {
		return d
	}
	return floor
}

// noteStopOutcomeIfUnset keeps an outcome a caller already recorded (the hung
// path enters stopKilledDiskOnly through stopHungDiskOnly, not as a wedge).
func noteStopOutcomeIfUnset(sandboxID, path string) {
	stopOutcomes.LoadOrStore(sandboxID, stopOutcome{path: path, saved: savedCrashConsistent})
}

// hungStopKillKeepDisk kills a VM for a disk-only stop; a test swaps it.
var hungStopKillKeepDisk = func(sandboxID string) { stopVMKeepDisk(sandboxID) }
