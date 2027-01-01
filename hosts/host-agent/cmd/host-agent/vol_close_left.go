package main

import (
	"context"
	"errors"
	"log"
	"slices"
	"sort"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// Volumes that outlive the command that should have closed them.
//
// A command that ends a VM closes its volumes itself. Where the VM may still run after
// that they stay open, and the control plane is told that they are held (volKeepWithVM).
// volCloseLeft closes them once no VM has them any more: after a kill that worked late,
// and just as well those of a VM that ended while it was held or while no agent ran, or of
// a close that met no daemon.
// Nothing has to remember them: the daemon lists every mount it has open.

// volCloseLeftAgain spaces the tries at one sandbox.
const volCloseLeftAgain = time.Minute

var (
	volCloseLeftMu    sync.Mutex
	volCloseLeftNext  = map[string]time.Time{}
	volCloseLeftSlots = make(chan struct{}, 16)
)

// volCloseLeft goes through a list of the daemon's mounts for those of a sandbox that has
// no VM here. The closes run beside it.
func volCloseLeft(ms []vold.MountInfo) {
	left := map[string][]vold.MountInfo{}
	for _, m := range ms {
		if m.SandboxID != "" && !m.Closed {
			left[m.SandboxID] = append(left[m.SandboxID], m)
		}
	}
	vmsMu.Lock()
	for id := range left {
		if e := endingVMs[id]; reportedVMLocked(id) != (reportedVM{}) || e != nil && !e.over {
			delete(left, id)
		}
	}
	vmsMu.Unlock()
	now := time.Now()
	volCloseLeftMu.Lock()
	for id, next := range volCloseLeftNext {
		if now.Before(next) {
			delete(left, id)
		} else {
			delete(volCloseLeftNext, id)
		}
	}
	volCloseLeftMu.Unlock()
	for id, ms := range left {
		if sandboxBusy(id) {
			continue
		}
		select {
		case volCloseLeftSlots <- struct{}{}:
		default:
			return // the next list names the rest again
		}
		go func() {
			defer guard("volCloseLeft")
			defer func() { <-volCloseLeftSlots }()
			volCloseLeftOf(id, ms)
		}()
	}
}

// volCloseLeftOf closes the listed mounts of a sandbox, and no others: what a command
// opens from now on is that command's.
func volCloseLeftOf(sandboxID string, ms []vold.MountInfo) {
	fence := getSnapStagingLock(sandboxID)
	if !fence.TryLock() {
		return
	}
	defer fence.Unlock()
	// A command is on record before it opens a device, and a boot waits for this fence
	// before it does.
	if sandboxBusy(sandboxID) || vmMayRun(sandboxID) {
		return
	}
	c := volClient()
	if c == nil {
		return
	}
	log.Printf("[host-agent] %s: no VM has its %d open volume mount(s) any more; closing them", sandboxID, len(ms))
	volCommitMounts(c, sandboxID, ms, false, volTeardownBudget)
	volCloseMounts(c, sandboxID, ms, !volShareLivesHere(sandboxID))
	volCloseLeftMu.Lock()
	volCloseLeftNext[sandboxID] = time.Now().Add(volCloseLeftAgain)
	volCloseLeftMu.Unlock()
}

// volKeepWithVM is for a VM whose end is not known: its volumes stay open, those of a
// boot that has not handed them to its guest yet among them, and nobody else gets them.
func volKeepWithVM(sandboxID string) {
	volAwaitBootReports(sandboxID) // the "mounted" of its root disk lands before this
	volBootMu.Lock()
	delete(volBootDisks, sandboxID)
	volBootMu.Unlock()
	_, ms := volTeardownMounts(sandboxID, volWaitStop)
	volTellHeld(sandboxID, ms, volHeldByVM)
}

const volHeldByVM = "the sandbox's VM has not ended yet; its volumes close once it has"

// volTellHeld is for open mounts that a command cannot close: each is reported unflushed,
// which keeps the volume from any other sandbox and from a fresh opening by the next start.
// Whoever closes them reports their end. It returns what volCloseMounts would.
func volTellHeld(sandboxID string, ms []vold.MountInfo, why string) []volUnflushedMount {
	ms = slices.DeleteFunc(slices.Clone(ms), func(m vold.MountInfo) bool { return m.ReadOnly })
	sort.Slice(ms, func(i, j int) bool { return ms[i].MountID < ms[j].MountID })
	unflushed := make([]volUnflushedMount, len(ms))
	volEachMount(ms, func(i int, m vold.MountInfo) {
		unflushed[i] = volUnflushedMount{MountID: m.MountID, Generation: m.Generation, SandboxID: sandboxID, DirtyBytes: m.DirtyBytes, Error: why}
		held := func() bool { return volDaemonHas(m.MountID, m.Generation) }
		volReportWhile(sandboxID, m.MountID, vold.MountReport{State: "unflushed", Generation: m.Generation, DirtyBytes: m.DirtyBytes, Error: why}, held)
		if !held() {
			// Closed while this went out: its end was reported before this, and is the last word.
			volReport(sandboxID, m.MountID, vold.MountReport{State: "unmounted", Generation: m.Generation})
		}
	})
	return unflushed
}

// volDaemonHas: the daemon has this generation of the mount, open or with writes to save,
// or cannot be asked.
func volDaemonHas(mountID string, gen int) bool {
	c := volClient()
	if c == nil {
		return true
	}
	ctx, cancel := context.WithTimeout(context.Background(), volListTimeout())
	defer cancel()
	_, err := c.Mount(ctx, mountID, gen)
	return !errors.Is(err, vold.ErrNotFound)
}
