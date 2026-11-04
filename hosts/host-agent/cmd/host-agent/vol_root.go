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
	vmsMu.Lock()
	_, running := vms[sandboxID]
	vmsMu.Unlock()
	if hung, why := stopTakesHungPath(sandboxID, running); hung {
		return stopRootVolumeHung(sandboxID, why)
	}
	t0 := time.Now()
	if running {
		_, _ = guestExec(sandboxID, []string{"sh", "-c", "sync"}, 10*time.Second)
	}
	tSync := time.Since(t0)
	failed := volFinalCommit(sandboxID, running)
	tCommit := time.Since(t0)
	if running {
		stopVM(sandboxID)
	}
	tKill := time.Since(t0)
	volCloseAll(sandboxID, false)
	tClose := time.Since(t0)
	if err := removeSandboxLocalArtifacts(sandboxID); err != nil {
		log.Printf("[host-agent] %s: root-volume stop: local cleanup: %v", sandboxID, err)
	}
	if err := postSnapRefsCleared(sandboxID); err != nil {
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
	t0 := time.Now()
	deadline := t0.Add(hungStopBudget)
	log.Printf("[host-agent] %s: root-volume stop of a guest that does not answer (%s): killing the VM first, then a crash-consistent commit", sandboxID, why)
	noteStopOutcome(sandboxID, stopPathHung)
	hungStopKill(sandboxID)
	tKill := time.Since(t0)
	// The commit gets what is left after a reserve for the close.
	commitBy := deadline.Add(-hungStopCloseReserve)
	failed := hungStopCommit(sandboxID, remainingBudget(commitBy, 10*time.Second), remainingBudget(commitBy, 5*time.Second))
	tCommit := time.Since(t0)
	closed := make(chan struct{})
	go func() {
		defer close(closed)
		hungStopClose(sandboxID)
	}()
	closeDone := true
	select {
	case <-closed:
	case <-time.After(remainingBudget(deadline, 5*time.Second)):
		closeDone = false
		log.Printf("[host-agent] %s: hung-guest stop: the devices are still closing at the %s budget; the close finishes on its own and reports itself", sandboxID, hungStopBudget)
	}
	tClose := time.Since(t0)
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

// hungStopCloseReserve is the part of hungStopBudget kept for the close.
var hungStopCloseReserve = 15 * time.Second

// The hung path's steps, swappable so a test can follow their order and time.
var (
	hungStopKill   = func(sandboxID string) { stopVM(sandboxID) }
	hungStopCommit = func(sandboxID string, budget, daemonWait time.Duration) map[string]bool {
		return volFinalCommitWithin(sandboxID, false, budget, daemonWait)
	}
	hungStopClose = func(sandboxID string) { volCloseAll(sandboxID, false) }
)
