package main

// Never kill a cloud-hypervisor while its on-demand UFFD restore is still
// prefaulting.
//
// THE WEDGE (prod 2026-10-19, 51.158.248.121/.124/.125/.126; earlier
// 2026-09-24 on .122 and 2026-10-16 on four hosts). A VM restored with
// memory_restore_mode=ondemand has its guest RAM registered with userfaultfd,
// and CH's uffd-handler thread fills pages as they are touched while a
// background prefault drains the rest of the image. Killed inside that window,
// the process deadlocks in its own exit: every thread in exit_mm, uffd-handler
// in userfaultfd_release, KVM async-PF kernel workers parked in
// handle_userfault (async_pf_execute -> get_user_pages_remote) on pages
// nobody will serve again, and on one host vCPU threads in hva_to_pfn. SIGKILL
// is already delivered; only a reboot ends it. Every reader of its
// /proc/<pid>/cmdline then blocks with it (procread.go), and the host can no
// longer be rolled (infra/deploy-hosts.sh, exit 32).
//
// Two halves close it. New cold boots run with no-kvmapf (guestAsyncPFArg in
// main.go), so their faults stay on the killable vCPU thread. A VM restored
// from a snapshot taken before that keeps async PF on (the MSR comes back from
// the snapshot), and for those this file is the cover: before any kill of a
// session whose restore is ondemand and whose "UFFD handler: prefault done"
// line is not in ch.log yet, pause the vCPUs through the CH API (no NEW faults
// start), then wait, bounded, for the prefault to finish. Once it has, every
// page is resident and no worker can be left waiting on the handler.
//
// The wait is bounded and logged. It never makes a kill impossible: on
// timeout the kill goes ahead exactly as before, with a loud line saying it may
// wedge. Measured on dev (836 stops, 14 days): the prefault was already done at
// p50, 0.8 s from done at p90, 9 s at worst, so the default 30 s is rarely
// touched.

import (
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// uffdSessionMarkerPath marks a jail whose CURRENT CH session was restored
// with memory_restore_mode=ondemand. loadAndResume already leaves
// ondemandMarkerPath for that (and pauseAndSave reads it); restoreClone writes
// this one, which nothing but the kill path reads, so a warm-fork clone's stop
// behaviour is unchanged. Both are cleared when the session ends.
func uffdSessionMarkerPath(jailDir string) string {
	return filepath.Join(jailDir, "uffd-session")
}

func clearUFFDSessionMarker(jailDir string) {
	if jailDir != "" {
		_ = os.Remove(uffdSessionMarkerPath(jailDir))
	}
}

// hasUFFDRestoreMarker reports whether this jail's CH session is (or was) an
// ondemand UFFD restore.
func hasUFFDRestoreMarker(jailDir string) bool {
	if jailDir == "" {
		return false
	}
	for _, p := range []string{ondemandMarkerPath(jailDir), uffdSessionMarkerPath(jailDir)} {
		if _, err := os.Stat(p); err == nil {
			return true
		}
	}
	return false
}

// chLogHasPrefaultDone is waitForUFFDPrefault's test, once, with no wait.
// ch.log rotates per session, so a match is this session's.
func chLogHasPrefaultDone(jailDir string) bool {
	data, err := os.ReadFile(filepath.Join(jailDir, "ch.log"))
	return err == nil && strings.Contains(string(data), "UFFD handler: prefault done")
}

// uffdPrefaultPending: ondemand session, prefault not confirmed yet.
func uffdPrefaultPending(jailDir string) bool {
	return hasUFFDRestoreMarker(jailDir) && !chLogHasPrefaultDone(jailDir)
}

// chKillPrefaultWaitMax bounds the operator knob. sandbox.delete's visibility
// timeout is 120 s (apps/api/src/hostCommandPolicy.ts) and killCHAndWait can
// already spend 2 s TERM grace + 60 s reap + 10 s flock poll after this, plus
// the 5 s pause call: 45 + 5 + 72 = 122 s is the worst case at the cap and
// 107 s at the default.
const chKillPrefaultWaitMax = 45 * time.Second

// chKillPrefaultWait is how long a kill waits for the prefault.
// PT_CH_KILL_PREFAULT_WAIT_S overrides it (0 disables the wait; the vCPU pause
// still happens), clamped to chKillPrefaultWaitMax.
func chKillPrefaultWait() time.Duration {
	d := 30 * time.Second
	if v := strings.TrimSpace(os.Getenv("PT_CH_KILL_PREFAULT_WAIT_S")); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 {
			d = time.Duration(n) * time.Second
		}
	}
	if d > chKillPrefaultWaitMax {
		d = chKillPrefaultWaitMax
	}
	return d
}

// Seams, so tests run without a hypervisor.
var (
	chKillPrefaultPoll = 200 * time.Millisecond
	// chKillPauseVM stops the vCPUs so no new fault (and no new async-PF
	// worker) starts. Bounded: a wedged VMM answers nothing, and that must not
	// hold up its own kill.
	chKillPauseVM = func(apiSock string) error {
		_, err := chRemoteCtx(apiSock, 5*time.Second, "pause")
		return err
	}
	chKillPrefaultCapable = func() bool { return chHasPrefaultLog() }
)

// prefaultWaitSpent: jails whose prefault pauseAndSave's snapshot gate
// already waited out (up to 15 min) without a confirmation, right before the
// disk-only stop that kills them. Waiting another 30 s there buys nothing.
var prefaultWaitSpent sync.Map // jailDir -> struct{}

func notePrefaultWaitSpent(jailDir string) { prefaultWaitSpent.Store(jailDir, struct{}{}) }

type prefaultKillOutcome string

const (
	prefaultNotOndemand   prefaultKillOutcome = "not-ondemand"
	prefaultAlreadyDone   prefaultKillOutcome = "prefault-done"
	prefaultNotRunning    prefaultKillOutcome = "not-running"
	prefaultConfirmed     prefaultKillOutcome = "confirmed"
	prefaultTimedOut      prefaultKillOutcome = "timeout"
	prefaultUnconfirmable prefaultKillOutcome = "unconfirmable"
	prefaultBudgetSpent   prefaultKillOutcome = "budget-spent"
	prefaultWaitDisabled  prefaultKillOutcome = "disabled"
)

// awaitUFFDPrefaultBeforeKill is called right before a CH on jailDir is
// signalled. alive reports whether a hypervisor is still running there (nil =
// assume it is). Returns what it found; the caller kills either way.
func awaitUFFDPrefaultBeforeKill(jailDir string, alive func() bool) prefaultKillOutcome {
	// A template recording in this jail is settled before anything below can
	// pause its guest: taken if CH wrote it, else withdrawn (template_hot.go).
	templateHotBeforeKill(jailDir)
	if !hasUFFDRestoreMarker(jailDir) {
		return prefaultNotOndemand
	}
	if chLogHasPrefaultDone(jailDir) {
		prefaultWaitSpent.Delete(jailDir)
		return prefaultAlreadyDone
	}
	if alive != nil && !alive() {
		return prefaultNotRunning
	}
	t0 := time.Now()
	perr := chKillPauseVM(filepath.Join(jailDir, "api.sock"))
	pauseNote := "vCPUs paused"
	if perr != nil {
		pauseNote = "vCPU pause failed: " + perr.Error()
	}
	if _, spent := prefaultWaitSpent.LoadAndDelete(jailDir); spent {
		log.Printf("[host-agent] ch-kill %s: UFFD prefault still running, and the stop's snapshot gate already waited it out; %s, killing now (may wedge in exit_mm/userfaultfd_release)", jailDir, pauseNote)
		return prefaultBudgetSpent
	}
	if !chKillPrefaultCapable() {
		log.Printf("[host-agent] ch-kill %s: ondemand restore, but %s cannot log prefault completion; %s, killing without a confirmation (may wedge)", jailDir, chBinary, pauseNote)
		return prefaultUnconfirmable
	}
	budget := chKillPrefaultWait()
	if budget <= 0 {
		log.Printf("[host-agent] ch-kill %s: UFFD prefault still running; wait disabled (PT_CH_KILL_PREFAULT_WAIT_S=0); %s, killing now", jailDir, pauseNote)
		return prefaultWaitDisabled
	}
	log.Printf("[host-agent] ch-kill %s: UFFD prefault still running; %s, waiting up to %s for it before the kill", jailDir, pauseNote, budget)
	// A prefault at SCHED_IDLE (prefault_sched_idle.go) is not waited for at that priority.
	prefaultSchedNormalBeforeWait(jailDir, 0, "the kill gate")
	for {
		if chLogHasPrefaultDone(jailDir) {
			log.Printf("[host-agent] ch-kill %s: UFFD prefault finished after %dms; killing", jailDir, time.Since(t0).Milliseconds())
			return prefaultConfirmed
		}
		if alive != nil && !alive() {
			log.Printf("[host-agent] ch-kill %s: hypervisor exited during the %dms prefault wait", jailDir, time.Since(t0).Milliseconds())
			return prefaultNotRunning
		}
		if time.Since(t0) >= budget {
			log.Printf("[host-agent] ch-kill %s: UFFD prefault NOT finished after %s; killing anyway. If this process wedges (threads in exit_mm, uffd-handler in userfaultfd_release), killCHAndWait reports it as a survivor and only a reboot clears it", jailDir, budget)
			return prefaultTimedOut
		}
		time.Sleep(chKillPrefaultPoll)
	}
}

// chPidAlive: the process exists and is not exiting, from kill(0) and
// /proc/<pid>/stat only (procread.go). Never reads cmdline.
func chPidAlive(pid int) bool {
	if pid <= 0 || syscall.Kill(pid, 0) != nil {
		return false
	}
	return !procExiting(strconv.Itoa(pid))
}

// orphanPrefaultSeen: untracked hypervisors sweepOrphanCH held back because
// their prefault was still running, and when it first did. The sweep never
// blocks on one; it skips it until the budget has passed since the first
// sighting, which on the 60 s sweep tick is at most one extra round.
var orphanPrefaultSeen sync.Map // pid int -> time.Time

// deferOrphanKill reports whether sweepOrphanCH should skip killing pid this
// round. The first deferral also pauses the vCPUs.
func deferOrphanKill(pid int, jailDir string, now time.Time) bool {
	if !uffdPrefaultPending(jailDir) || !chKillPrefaultCapable() || chKillPrefaultWait() <= 0 {
		orphanPrefaultSeen.Delete(pid)
		return false
	}
	first, seen := orphanPrefaultSeen.LoadOrStore(pid, now)
	if !seen {
		perr := chKillPauseVM(filepath.Join(jailDir, "api.sock"))
		prefaultSchedNormalBeforeWait(jailDir, pid, "an orphan's deferred kill")
		log.Printf("[host-agent] sweepOrphanCH: pid=%d (%s) is mid UFFD prefault; deferring its kill up to %s (pause err=%v)", pid, jailDir, chKillPrefaultWait(), perr)
		return true
	}
	if now.Sub(first.(time.Time)) < chKillPrefaultWait() {
		return true
	}
	orphanPrefaultSeen.Delete(pid)
	log.Printf("[host-agent] sweepOrphanCH: pid=%d (%s) prefault still unfinished after %s; killing anyway (may wedge)", pid, jailDir, now.Sub(first.(time.Time)).Round(time.Second))
	return false
}
