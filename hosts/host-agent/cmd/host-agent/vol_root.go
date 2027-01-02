package main

import (
	"fmt"
	"log"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// Root volumes: a sandbox whose root disk is a volume. The CP sends the
// mount with root=true (mountPath "/"); startVM boots the guest from the
// volume device instead of a reflink copy of the template, the kernel mounts
// it as /, and the background commits freeze "/" through the guest agent like
// any other volume. A stop is a final commit and a teardown (no memory image,
// nothing left on the host); the next start boots the volume's head on any
// host.

// errRootVolumeFixed refuses a detach or a pull of a root disk: the guest
// cannot unmount /, and a stop/start is how a root volume moves to head.
var errRootVolumeFixed = &vold.CodedError{Code: "root_volume", Msg: "the sandbox's root disk cannot be detached or pulled; stop and start the sandbox instead"}

// volRootDisk is the root disk prepared for a boot of sandboxID, if any.
func volRootDisk(sandboxID string) (vold.Device, bool) {
	volBootMu.Lock()
	defer volBootMu.Unlock()
	for _, d := range volBootDisks[sandboxID] {
		if d.Mount.Root {
			return d.Device, true
		}
	}
	return vold.Device{}, false
}

// volIsRootMount tells a root mount from the daemon's view of it.
func volIsRootMount(m vold.MountInfo) bool { return m.MountPath == "/" }

// volHasRootMount reports whether a running sandbox boots from a volume.
func volHasRootMount(sandboxID string) bool {
	for _, m := range volSandboxMounts(sandboxID) {
		if volIsRootMount(m) {
			return true
		}
	}
	return false
}

// stopRootVolume stops a sandbox whose root disk is a volume: the guest's
// dirty pages are written back, a final commit freezes "/" and uploads the
// dirty blocks, the VM is torn down and the devices close (a mount whose
// commit failed keeps its overlay and keeps retrying, crash-consistently,
// with the VM gone). Nothing of the sandbox stays on this host.
func stopRootVolume(sandboxID string) error {
	// All of that goes by the sandbox alone. Should its VM end by itself meanwhile, the
	// next one waits here, and is not taken for it.
	defer lockSnapLifecycle(sandboxID)()
	running := vmMayRun(sandboxID)
	if hung, why := stopTakesHungPath(sandboxID, running); hung {
		return stopRootVolumeHung(sandboxID, why)
	}
	t0 := time.Now()
	n := currentNormalStop()
	if running {
		// A guest whose own sync does not finish in stopSyncBudget is writing
		// faster than its disk takes it, or is hung: freezing it would only
		// wait out the same backlog (main2 2026-11-04 19:09: sync 13 s, then
		// a freeze-commit 45 s). It takes the hung path: kill, then a
		// crash-consistent commit, inside hungStopBudget.
		if _, err := n.sync(sandboxID, n.syncBudget); err != nil {
			return stopRootVolumeHungBy(sandboxID, fmt.Sprintf("the guest's sync did not finish in %s (%v)", n.syncBudget, err), t0.Add(hungStopBudget))
		}
	}
	tSync := time.Since(t0)
	failed := n.commit(sandboxID, running, n.freezeBudget)
	tCommit := time.Since(t0)
	if running && len(failed) > 0 {
		// The freeze-commit missed its budget: the guest could not be frozen in
		// time. Killing CH ends the freeze in flight (its vsock goes), and what
		// is on the disk commits without one.
		log.Printf("[host-agent] %s: root-volume stop: the freeze-commit of %d volume(s) missed its %s budget; killing the VM, then a crash-consistent commit", sandboxID, len(failed), n.freezeBudget)
		return stopRootVolumeHungBy(sandboxID, fmt.Sprintf("the freeze-commit did not finish in %s", n.freezeBudget), t0.Add(hungStopBudget))
	}
	// The snap-ref clear is one control plane round trip that depends on
	// nothing below: it runs under the kill and the close.
	cleared := make(chan error, 1)
	go func() { cleared <- rootStopClearSnapRefs(sandboxID) }()
	if running {
		if err := stopVM(sandboxID); err != nil {
			return err // it may still write: not stopped, and its disk stays open
		}
	}
	tKill := time.Since(t0)
	volCloseAll(sandboxID, false)
	tClose := time.Since(t0)
	if err := removeSandboxLocalArtifacts(sandboxID); err != nil {
		log.Printf("[host-agent] %s: root-volume stop: local cleanup: %v", sandboxID, err)
	}
	if err := <-cleared; err != nil {
		log.Printf("[host-agent] %s: root-volume stop: snap-refs clear: %v", sandboxID, err)
	}
	log.Printf("[perf] %s rootVolumeStop sync=%dms commit=%dms kill=%dms close=%dms total=%dms failedCommits=%d",
		sandboxID, tSync.Milliseconds(), (tCommit - tSync).Milliseconds(), (tKill - tCommit).Milliseconds(),
		(tClose - tKill).Milliseconds(), time.Since(t0).Milliseconds(), len(failed))
	if !running {
		return fmt.Errorf("%w: %s", errAlreadyStopped, sandboxID)
	}
	return nil
}

// stopRootVolumeHung is stopRootVolume for a guest that does not answer
// (guest_liveness.go): no guest sync, no freeze. CH is killed first, so nothing
// reaches the disk after the commit's view of it, then every volume commits
// what is on its block device (crash-consistent) and the devices close, all
// within hungStopBudget. A start refuses (root_volume_flushing/busy) until the
// commit and close reach the control plane, so a close still finishing when the
// budget ends is safe to leave behind.
func stopRootVolumeHung(sandboxID, why string) error {
	return stopRootVolumeHungBy(sandboxID, why, time.Time{})
}

// stopRootVolumeHungBy is stopRootVolumeHung ending by `by` (zero: its own
// hungStopBudget from now). A normal stop that falls through to it passes
// what is left of its overall budget, never less than hungStopFloor.
func stopRootVolumeHungBy(sandboxID, why string, by time.Time) error {
	t0 := time.Now()
	h := currentHungStop()
	deadline := t0.Add(h.budget)
	if !by.IsZero() {
		deadline = by
		if time.Until(deadline) < hungStopFloor {
			deadline = t0.Add(hungStopFloor)
		}
	}
	log.Printf("[host-agent] %s: root-volume stop of a guest that does not answer (%s): killing the VM first, then a crash-consistent commit", sandboxID, why)
	noteStopOutcome(sandboxID, stopPathHung)
	if err := h.kill(sandboxID); err != nil {
		return err
	}
	tKill := time.Since(t0)
	failed, commitAt, closeDone := h.commitAndClose(sandboxID, deadline)
	tCommit, tClose := commitAt.Sub(t0), time.Since(t0)
	if closeDone {
		if err := removeSandboxLocalArtifacts(sandboxID); err != nil {
			log.Printf("[host-agent] %s: root-volume stop: local cleanup: %v", sandboxID, err)
		}
	}
	if err := postSnapRefsCleared(sandboxID); err != nil {
		log.Printf("[host-agent] %s: root-volume stop: snap-refs clear: %v", sandboxID, err)
	}
	log.Printf("[perf] %s rootVolumeStop path=hung kill=%dms commit=%dms close=%dms total=%dms failedCommits=%d closed=%v",
		sandboxID, tKill.Milliseconds(), (tCommit - tKill).Milliseconds(), (tClose - tCommit).Milliseconds(),
		time.Since(t0).Milliseconds(), len(failed), closeDone)
	return nil
}

// rootStopClearSnapRefs is postSnapRefsCleared for the root-volume stop (a
// test seam).
var rootStopClearSnapRefs = func(sandboxID string) error { return postSnapRefsCleared(sandboxID) }

// The normal path's bounds: the guest's own sync, then the freeze-commit.
// Past either the stop takes the hung path, so a root-volume stop is bounded
// by stopSyncBudget + stopFreezeBudget + hungStopBudget whatever the guest does.
var (
	stopSyncBudget   = 2 * time.Second
	stopFreezeBudget = 4 * time.Second
	normalStopSync   = func(sandboxID string, budget time.Duration) (any, error) {
		return guestExec(sandboxID, []string{"sh", "-c", "sync"}, budget)
	}
	normalStopCommit = func(sandboxID string, guestAlive bool, budget time.Duration) map[string]bool {
		return volFinalCommitWithin(sandboxID, guestAlive, budget, volWaitStop)
	}
)

// normalStop is read once per stop, like hungStop.
type normalStop struct {
	syncBudget, freezeBudget time.Duration
	sync                     func(sandboxID string, budget time.Duration) (any, error)
	commit                   func(sandboxID string, guestAlive bool, budget time.Duration) map[string]bool
}

func currentNormalStop() normalStop {
	return normalStop{syncBudget: stopSyncBudget, freezeBudget: stopFreezeBudget, sync: normalStopSync, commit: normalStopCommit}
}

// hungStopFloor is the least a fallthrough from the normal path gets for its
// kill, crash-consistent commit and close.
var hungStopFloor = 4 * time.Second

// hungStopCloseReserve is the part of hungStopBudget kept for the close.
var hungStopCloseReserve = 3 * time.Second

// hungStop is the hung path's budget and steps, read ONCE in the stop's own
// goroutine (currentHungStop). The close runs on a goroutine that may outlive
// the budget on purpose (a device that takes minutes to stop), and it carries
// its copy, never the package vars a later stop or a test may change. Same
// rule as ublk.DeleteWithin.
type hungStop struct {
	budget, closeReserve time.Duration
	kill                 func(sandboxID string) error
	killKeepDisk         func(sandboxID string)
	commit               func(sandboxID string, budget, daemonWait time.Duration) map[string]bool
	close                func(sandboxID string)
}

func currentHungStop() hungStop {
	return hungStop{budget: hungStopBudget, closeReserve: hungStopCloseReserve, kill: hungStopKill,
		killKeepDisk: hungStopKillKeepDisk, commit: hungStopCommit, close: hungStopClose}
}

// commitAndClose runs the crash-consistent commit (what is left of the budget
// after the close's reserve), then the close, returning at the deadline even
// when the close does not.
func (h hungStop) commitAndClose(sandboxID string, deadline time.Time) (failed map[string]bool, commitAt time.Time, closeDone bool) {
	commitBy := deadline.Add(-h.closeReserve)
	failed = h.commit(sandboxID, remainingBudget(commitBy, 2*time.Second), remainingBudget(commitBy, 2*time.Second))
	commitAt = time.Now()
	closeFn := h.close
	closed := make(chan struct{})
	go func() {
		defer close(closed)
		closeFn(sandboxID)
	}()
	select {
	case <-closed:
		return failed, commitAt, true
	case <-time.After(remainingBudget(deadline, time.Second)):
		log.Printf("[host-agent] %s: hung-guest stop: the devices are still closing at the %s budget; the close finishes on its own and reports itself", sandboxID, h.budget)
		return failed, commitAt, false
	}
}

// The hung path's steps, swappable so a test can follow their order and time.
var (
	hungStopKill   = func(sandboxID string) error { return stopVM(sandboxID) }
	hungStopCommit = func(sandboxID string, budget, daemonWait time.Duration) map[string]bool {
		return volFinalCommitWithin(sandboxID, false, budget, daemonWait)
	}
	hungStopClose = func(sandboxID string) { volCloseAll(sandboxID, false) }
)
