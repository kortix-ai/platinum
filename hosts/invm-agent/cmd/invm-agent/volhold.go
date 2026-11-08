package main

// Pull holds: a volume's mount point is never bare while a pull has the
// volume unmounted.
//
// A pull unmounts the volume in the guest, commits the image and mounts the
// next generation (host-agent volPullOpts). While it is unmounted, the mount
// point is a plain directory on the root disk: a file written there (by the
// file API or by a guest process) answered success, and was hidden when the
// pull mounted the volume again. It reached no commit: an acknowledged write,
// lost.
//
// vol_unmount with hold set therefore leaves an empty read-only tmpfs, the
// hold, on the mount point. A write there fails (EROFS) instead of landing on
// the root disk, and the file API answers volume_busy for any path under it.
// vol_mount mounts the volume on top of the hold, which stays underneath: the
// next pull's unmount uncovers it without a moment of bare directory. A
// vol_unmount without hold (a detach) removes it.
//
// Like the rest of vol.go this keeps no registry: a hold is a tmpfs whose
// source is volHoldSource, read from mountinfo. The one piece of memory is
// volHoldPending, which covers the file API between the start of the unmount
// and the hold's mount.

import (
	"fmt"
	"log"
	"path/filepath"
	"sync"
	"sync/atomic"

	"golang.org/x/sys/unix"
)

// volHoldSource is the mount source that names a hold in mountinfo.
const volHoldSource = "pt-vol-hold"

// volErrVolumeBusy prefixes the file API's refusal of a path under a hold;
// the control plane matches it.
const volErrVolumeBusy = "volume_busy"

var (
	volHoldMu      sync.Mutex
	volHoldPending = map[string]bool{} // mount paths whose unmount is under way with a hold
	// volHoldMaybe is false only once mountinfo showed no hold and none was
	// made since: the file API then skips the mountinfo read. It starts true,
	// since an agent_upgrade re-exec inherits the mount table.
	volHoldMaybe atomic.Bool
)

func init() { volHoldMaybe.Store(true) }

// Seams for tests: a real mount needs root and touches the test host.
var (
	volHoldMountinfo = func() ([]mountEntry, error) { return readMountinfo("/proc/self/mountinfo") }
	volHoldMountFn   = func(path string) error {
		return unix.Mount(volHoldSource, path, "tmpfs", unix.MS_RDONLY|unix.MS_NODEV|unix.MS_NOSUID|unix.MS_NOEXEC, "size=4k,mode=0755")
	}
	volHoldUnmountFn = func(path string) error {
		if err := unix.Unmount(path, 0); err != nil {
			// An empty read-only tmpfs holds nothing worth waiting for: a
			// shell whose cwd is in it must not keep the path held.
			return unix.Unmount(path, unix.MNT_DETACH)
		}
		return nil
	}
)

func isHold(m mountEntry) bool { return m.fsType == "tmpfs" && m.source == volHoldSource }

// topMountAt returns the mount that shows at mountPoint: the last one
// mounted there.
func topMountAt(mounts []mountEntry, mountPoint string) (mountEntry, bool) {
	var top mountEntry
	found := false
	for _, m := range mounts {
		if m.mountPoint == mountPoint {
			top, found = m, true
		}
	}
	return top, found
}

// volHeldAt reports whether a hold is what shows at mountPoint.
func volHeldAt(mounts []mountEntry, mountPoint string) bool {
	top, ok := topMountAt(mounts, mountPoint)
	return ok && isHold(top)
}

// volMountPathTaken returns a filesystem other than a hold mounted at
// mountPoint. A pull's hold is no obstacle: the volume goes on top of it, and
// it stays underneath for the next pull.
func volMountPathTaken(mounts []mountEntry, mountPoint string) (mountEntry, bool) {
	for _, m := range mounts {
		if m.mountPoint == mountPoint && !isHold(m) {
			return m, true
		}
	}
	return mountEntry{}, false
}

// volBeginHold marks mountPath as being unmounted for a pull: the file API
// refuses paths under it until volEndHold.
func volBeginHold(mountPath string) {
	volHoldMu.Lock()
	volHoldPending[mountPath] = true
	volHoldMaybe.Store(true)
	volHoldMu.Unlock()
}

// volEndHold ends volBeginHold's mark: the volume is back, or a hold
// mounted there answers for it.
func volEndHold(mountPath string) {
	volHoldMu.Lock()
	delete(volHoldPending, mountPath)
	volHoldMu.Unlock()
}

// volPlaceHold mounts a hold at mountPath unless one shows there already.
func volPlaceHold(mountPath string) error {
	if mounts, err := volHoldMountinfo(); err == nil && volHeldAt(mounts, mountPath) {
		return nil
	}
	volHoldMaybe.Store(true)
	if err := volHoldMountFn(mountPath); err != nil {
		return fmt.Errorf("hold %s: %w", mountPath, err)
	}
	return nil
}

// volDropHolds unmounts every hold at mountPath (a detach: the volume is not
// coming back there).
func volDropHolds(mountPath string) {
	if mountPath == "" {
		return
	}
	for i := 0; i < 4; i++ {
		mounts, err := volHoldMountinfo()
		if err != nil || !volHeldAt(mounts, mountPath) {
			return
		}
		if err := volHoldUnmountFn(mountPath); err != nil {
			log.Printf("[invm-agent] vol_unmount: drop the hold at %s: %v", mountPath, err)
			return
		}
	}
}

// volBusyPath returns the error the file API answers for path while a pull
// has the volume under it unmounted, or "" when path is not under one.
func volBusyPath(path string) string {
	if path == "" || !volHoldMaybe.Load() {
		return ""
	}
	p := filepath.Clean(path)
	volHoldMu.Lock()
	for mp := range volHoldPending {
		if pathWithin(p, mp) {
			volHoldMu.Unlock()
			return volBusyErr(mp)
		}
	}
	volHoldMu.Unlock()
	mounts, err := volHoldMountinfo()
	if err != nil {
		return ""
	}
	// The mount that path resolves through: the deepest mount point above
	// it, and of those mounted there, the last.
	best := ""
	anyHold := false
	for _, m := range mounts {
		anyHold = anyHold || isHold(m)
		if pathWithin(p, m.mountPoint) && len(m.mountPoint) >= len(best) {
			best = m.mountPoint
		}
	}
	if !anyHold {
		// Under the lock, so a hold begun meanwhile keeps the flag set.
		volHoldMu.Lock()
		if len(volHoldPending) == 0 {
			volHoldMaybe.Store(false)
		}
		volHoldMu.Unlock()
	}
	if best != "" && volHeldAt(mounts, best) {
		return volBusyErr(best)
	}
	return ""
}

func volBusyErr(mountPath string) string {
	return fmt.Sprintf("%s: the volume at %s is being pulled and is not mounted; retry shortly", volErrVolumeBusy, mountPath)
}
