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
// the root disk. A file-API request for a path under it waits for the volume
// to come back (volAwaitPath, bounded by volAwaitBound) and is then served as
// if it had arrived after the pull; only past the bound does it answer
// volume_busy.
// vol_mount mounts the volume on top of the hold, which stays underneath: the
// next pull's unmount uncovers it without a moment of bare directory. A
// vol_unmount without hold (a detach) removes it.
//
// Like the rest of vol.go this keeps no registry: a hold is a tmpfs whose
// source is volHoldSource, read from mountinfo. Memory holds two things:
// volHoldPending, which covers the file API between the start of the unmount
// and the hold's mount, and volAway, which wakes the requests waiting at a
// mount path the moment vol_mount (or a detach) settles it.

import (
	"fmt"
	"log"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/sys/unix"
)

// volHoldSource is the mount source that names a hold in mountinfo.
const volHoldSource = "pt-vol-hold"

// volErrVolumeBusy prefixes the file API's refusal of a path under a hold;
// the control plane matches it.
const volErrVolumeBusy = "volume_busy"

var (
	volHoldMu      sync.Mutex
	volHoldPending = map[string]bool{}         // mount paths whose unmount is under way with a hold
	volAway        = map[string]*volAwayWait{} // mount paths file-API requests wait on
	volUsed        = map[*volUse]struct{}{}    // file-API requests under way (volEnter)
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
// refuses paths under it until volEndHold. It returns once no request that came
// before (volEnter) uses one, or false if one still does after volUseBound.
func volBeginHold(mountPath string) bool {
	volHoldMu.Lock()
	volHoldPending[mountPath] = true
	volHoldMaybe.Store(true)
	var before []*volUse
	for u := range volUsed {
		if pathWithin(u.path, mountPath) {
			before = append(before, u)
		}
	}
	volHoldMu.Unlock()
	bound := time.After(volUseBound)
	for _, u := range before {
		select {
		case <-u.done:
		case <-bound:
			return false
		}
	}
	return true
}

// volUseBound is how long a pull waits for the requests under way. They only
// have to open their file: an open file makes the unmount fail as busy.
var volUseBound = time.Second

// volUse is a file-API request using path; done is closed when it no longer is.
type volUse struct {
	path string
	done chan struct{}
}

// volEnter is the file API's gate for path (volAwaitPath). A request it lets
// through is known to a pull until it calls leave, so the volume is not
// unmounted between this check and the request's use of the path.
func volEnter(path string) (leave func(), refused string) {
	for {
		if refused := volAwaitPath(path); refused != "" {
			return nil, refused
		}
		u := &volUse{filepath.Clean(path), make(chan struct{})}
		volHoldMu.Lock()
		volUsed[u] = struct{}{}
		volHoldMu.Unlock()
		leave := sync.OnceFunc(func() {
			volHoldMu.Lock()
			delete(volUsed, u)
			volHoldMu.Unlock()
			close(u.done)
		})
		// Looked at again now that a pull would wait: one may have begun since.
		if _, busy := volBusyMount(path); !busy {
			return leave, ""
		}
		leave()
	}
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
	if mp, busy := volBusyMount(path); busy {
		return volBusyErr(mp)
	}
	return ""
}

// volBusyMount returns the mount path of the pulled volume path is under.
func volBusyMount(path string) (string, bool) {
	if path == "" || !volHoldMaybe.Load() {
		return "", false
	}
	p := filepath.Clean(path)
	volHoldMu.Lock()
	for mp := range volHoldPending {
		if pathWithin(p, mp) {
			volHoldMu.Unlock()
			return mp, true
		}
	}
	volHoldMu.Unlock()
	mounts, err := volHoldMountinfo()
	if err != nil {
		return "", false
	}
	// The mount that path resolves through: the deepest mount point above
	// it, and of those mounted there, the last.
	best := ""
	for _, m := range mounts {
		if pathWithin(p, m.mountPoint) && len(m.mountPoint) >= len(best) {
			best = m.mountPoint
		}
	}
	if !slices.ContainsFunc(mounts, isHold) {
		volHoldNone()
	}
	if best != "" && volHeldAt(mounts, best) {
		return best, true
	}
	return "", false
}

// volHoldNone ends the mountinfo reads if there is no hold. It looks for
// itself, under the lock: a pull may have begun, mounted its hold and ended its
// mark since the caller read the table.
func volHoldNone() {
	volHoldMu.Lock()
	defer volHoldMu.Unlock()
	mounts, err := volHoldMountinfo()
	if err == nil && len(volHoldPending) == 0 && !slices.ContainsFunc(mounts, isHold) {
		volHoldMaybe.Store(false)
	}
}

func volBusyErr(mountPath string) string {
	return fmt.Sprintf("%s: the volume at %s is being pulled and was not mounted again within %s; retry shortly", volErrVolumeBusy, mountPath, volAwaitBound)
}

// volAwaitBound is how long a file-API request under a pulled volume waits
// for it. Past it the request answers volume_busy (retryable). A pull that
// commits little remounts well inside it; the control plane's deadlines for
// the file verbs leave room for it.
var volAwaitBound = 10 * time.Second

// volAwaitRecheck re-reads the mount table while waiting: a mount made by
// another process (a --vol-exec, a re-exec'd agent) wakes nothing here.
var volAwaitRecheck = 250 * time.Millisecond

// volAwayWait is closed when its mount path is settled: the volume is back
// (err ""), or the wait ends with err as the answer.
type volAwayWait struct {
	done chan struct{}
	err  string
}

// volAwayAt returns the wait at mountPath, made if none. Under volHoldMu.
func volAwayAt(mountPath string) *volAwayWait {
	w := volAway[mountPath]
	if w == nil {
		w = &volAwayWait{done: make(chan struct{})}
		volAway[mountPath] = w
	}
	return w
}

// volAwayEnd wakes the requests waiting at mountPath with err.
func volAwayEnd(mountPath, err string) {
	volHoldMu.Lock()
	defer volHoldMu.Unlock()
	if w := volAway[mountPath]; w != nil {
		w.err = err
		close(w.done)
		delete(volAway, mountPath)
	}
}

// volMountDone settles mountPath after a vol_mount (or an unmount that left
// the volume mounted). On success the volume is back: waiters are served.
// On failure the pull's fallback may still remount, so waiters answer
// volume_busy at once (retryable) rather than sit out the bound.
func volMountDone(mountPath string, ok bool) {
	if mountPath == "" {
		return
	}
	if ok {
		volEndHold(mountPath)
		volAwayEnd(mountPath, "")
		return
	}
	volAwayEnd(mountPath, fmt.Sprintf("%s: the volume at %s could not be mounted again after a pull; retry shortly", volErrVolumeBusy, mountPath))
}

// volDetached settles mountPath after a detach: the volume is not coming
// back, so a request that waited for it fails instead of landing on the
// directory left behind.
func volDetached(mountPath string) {
	volEndHold(mountPath)
	volAwayEnd(mountPath, fmt.Sprintf("%s: the volume at %s was detached", volErrVolumeDetached, mountPath))
}

// volErrVolumeDetached prefixes the answer to a request that waited for a
// volume which was detached instead of mounted again.
const volErrVolumeDetached = "volume_detached"

// volAwaitPath is the file API's gate for path. Under a volume a pull has
// unmounted, it waits until the volume is back and returns "", so the
// request is served; it returns an error instead when the bound passes
// (volume_busy), the volume is detached, or the remount fails. Anywhere else
// it returns "" at once. It takes no lock while waiting, and no vol_* verb
// passes through it, so a waiting request never holds up the pull itself.
func volAwaitPath(path string) string {
	mp, busy := volBusyMount(path)
	if !busy {
		return ""
	}
	bound := time.NewTimer(volAwaitBound)
	defer bound.Stop()
	tick := time.NewTicker(volAwaitRecheck)
	defer tick.Stop()
	for {
		volHoldMu.Lock()
		w := volAwayAt(mp)
		volHoldMu.Unlock()
		select {
		case <-w.done:
			if w.err != "" {
				return w.err
			}
		case <-tick.C:
		case <-bound.C:
			if mp, busy = volBusyMount(path); busy {
				return volBusyErr(mp)
			}
			return ""
		}
		if mp, busy = volBusyMount(path); !busy {
			return ""
		}
	}
}
