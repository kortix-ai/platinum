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
