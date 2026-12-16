package main

// DEFERRED GUEST CHORES AFTER A RESTORE (restore_clone's deferChores; the
// control plane's flags.restore_defer_guest_chores, off by default).
//
// Once a restore is done, restoreCloneFrom starts four in-guest jobs in the
// background: the clock sync, the network keepalive, the /tmp migration
// (guest_tmp.go) and the guest baseline (guest_baseline.go). The last two are
// upkeep: each is a shell script of a dozen or more processes (grep, cat, sed,
// stat, the writeback and guard installs), and they run exactly when the
// sandbox's first command does. On Prod us-east (c100 create burst, bench-lab,
// 2026-12-16 14:23Z and 14:29Z, 100 restores per burst on two hosts) the
// client's first command started a p50 63-97 ms after the restore was done and
// answered at 355-358 ms; the baseline, started at the same moment, answered
// at p50 473-491 ms (p95 744-804 ms). The two share the VM's CPU quota (the
// scope is capped at its vCPU count once its prefault is done, and a burst
// sandbox's guest has more vCPUs than that, so the chores' processes run on
// the guest's other vCPUs and spend the quota the command needs). Execs whose
// baseline was done early took a p50 163-182 ms; the others 393-400 ms.
//
// With deferChores, the clock sync and the network keepalive still start at
// once (the first command must see the right time, and the keepalive guards
// the first download against the restored virtio-net RX stall), and the /tmp
// migration and the baseline start guestChoresDelay after the restore is done:
// past a create's first command. A sandbox torn down before then never runs
// them; it has no later command they could serve. Their effect is the same,
// a second later: the sysctl floors, the writeback limits sized to the
// sandbox's disk rate, the guard and the /tmp flush setting.

import (
	"log"
	"sync"
	"time"
)

// guestChoresDelay is how long after a restore is done its deferred chores
// start: past the create's first command (p95 answered ~0.75 s after the
// restore in the bursts above), well inside the 30 s keepalive sweep.
var guestChoresDelay = 1 * time.Second

type pendingGuestChores struct {
	timer *time.Timer
	since time.Time
}

var (
	guestChoresMu      sync.Mutex
	guestChoresPending = map[string]*pendingGuestChores{}
)

// guestChoresVMAt reports whether the sandbox's VM is still the boot that
// deferred its chores (vms[id].epoch, as releaseDeadVM and bootWatchdog check):
// a stop then a resume reuses the id for a new VM, which runs its own upkeep.
// A variable so a test can stand in for the vms map.
var guestChoresVMAt = func(sandboxID string, epoch uint64) bool {
	vmsMu.Lock()
	defer vmsMu.Unlock()
	v, ok := vms[sandboxID]
	return ok && v != nil && v.epoch == epoch
}

// deferGuestChores runs run once, delay from now, while the sandbox's VM is
// still the boot epoch names; not when it was torn down (dropGuestChores) or
// replaced first. A later call for the same sandbox replaces an earlier one
// that has not run. Each step logs a line ("[perf] <sbx> guest-chores ..."),
// which is what tells the setting on from off.
func deferGuestChores(sandboxID string, epoch uint64, delay time.Duration, run func()) {
	p := &pendingGuestChores{since: time.Now()}
	// Torn down (or replaced) during the clock sync that runs before this:
	// nothing to defer, and teardownVM's drop has already run.
	if !guestChoresVMAt(sandboxID, epoch) {
		log.Printf("[perf] %s guest-chores dropped after=0ms (vm gone)", sandboxID)
		return
	}
	guestChoresMu.Lock()
	defer guestChoresMu.Unlock()
	if old := guestChoresPending[sandboxID]; old != nil {
		old.timer.Stop()
	}
	p.timer = time.AfterFunc(delay, func() {
		guestChoresMu.Lock()
		mine := guestChoresPending[sandboxID] == p
		if mine {
			delete(guestChoresPending, sandboxID)
		}
		guestChoresMu.Unlock()
		if !mine {
			return
		}
		if !guestChoresVMAt(sandboxID, epoch) {
			log.Printf("[perf] %s guest-chores dropped after=%dms (vm gone)", sandboxID, time.Since(p.since).Milliseconds())
			return
		}
		log.Printf("[perf] %s guest-chores started after=%dms", sandboxID, time.Since(p.since).Milliseconds())
		run()
	})
	guestChoresPending[sandboxID] = p
	log.Printf("[perf] %s guest-chores deferred=%dms", sandboxID, delay.Milliseconds())
}

// dropGuestChores forgets the sandbox's deferred chores that have not started:
// the VM is going away (teardownVM).
func dropGuestChores(sandboxID string) {
	guestChoresMu.Lock()
	p := guestChoresPending[sandboxID]
	if p != nil {
		p.timer.Stop()
		delete(guestChoresPending, sandboxID)
	}
	guestChoresMu.Unlock()
	if p != nil {
		log.Printf("[perf] %s guest-chores dropped after=%dms (teardown)", sandboxID, time.Since(p.since).Milliseconds())
	}
}

// guestChoresPendingFor reports whether the sandbox has deferred chores waiting.
func guestChoresPendingFor(sandboxID string) bool {
	guestChoresMu.Lock()
	defer guestChoresMu.Unlock()
	return guestChoresPending[sandboxID] != nil
}

// The upkeep jobs, as variables so a test can stand in for the guest.
var (
	choreMigrateTmp    = migrateGuestTmp
	choreGuestBaseline = applyGuestBaseline
)

// startGuestChores starts a finished restore's upkeep in the guest: the /tmp
// migration and the baseline, at once, or guestChoresDelay later when
// deferChores (for the VM of boot epoch only). Never blocks.
func startGuestChores(sandboxID string, epoch uint64, deferChores bool) {
	chores := func() {
		go choreMigrateTmp(sandboxID)
		go choreGuestBaseline(sandboxID)
	}
	if deferChores {
		deferGuestChores(sandboxID, epoch, guestChoresDelay, chores)
		return
	}
	chores()
}
