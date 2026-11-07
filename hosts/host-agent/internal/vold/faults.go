//go:build linux

package vold

import (
	"errors"
	"fmt"
	"log"
	"runtime"
	"runtime/debug"
	"time"
)

// faultsAsPanics makes a memory fault in the calling goroutine (a read of a
// mapping already unmapped, SIGBUS past the end of a truncated file) a panic
// its recover catches. Without it the runtime ends the process on the fault,
// and one mount's bug stalls every mount on the host until the next daemon
// recovers them. It returns the restore, for a defer.
func faultsAsPanics() func() {
	old := debug.SetPanicOnFault(true)
	return func() { debug.SetPanicOnFault(old) }
}

// errMountFaulted is what a faulted mount answers every commit with.
var errMountFaulted = errors.New("vold: a memory fault hit this mount's live overlay files; it serves nothing until the daemon is replaced and reopens it")

// memFault is the faulting address when p is a memory fault turned panic.
func memFault(p any) (uintptr, bool) {
	re, ok := p.(runtime.Error)
	if !ok {
		return 0, false
	}
	a, ok := re.(interface{ Addr() uintptr })
	if !ok {
		return 0, false
	}
	return a.Addr(), true
}

// liveEpochAt reports whether addr lies where one of the mount's live epochs
// (active or frozen) had its file mapped.
func (m *Mount) liveEpochAt(addr uintptr) bool {
	ls := m.ls.Load()
	if ls == nil {
		return false
	}
	in := func(e *epoch) bool {
		return e != nil && e.bm != nil && e.bm.size > 0 && addr >= e.bm.addr && addr < e.bm.addr+e.bm.size
	}
	if in(ls.active) {
		return true
	}
	for _, e := range ls.frozen {
		if in(e) {
			return true
		}
	}
	return false
}

// notePanic is told of every panic the mount's request, commit and
// background paths recover. A memory fault inside a live epoch's mapping
// means a file the mount still serves from was unmapped under it: the next
// mapping there (another epoch's, typically) would answer later reads with
// its own bytes and no fault at all. So the mount is fenced: every request
// fails with EIO and nothing commits (a commit would publish those bytes),
// until the host agent replaces the daemon (MountStats.Faulted) and the next
// one reopens the mount from its files. A fault anywhere else (a stale
// reader of a retired epoch) fails only its own work.
func (m *Mount) notePanic(where string, p any) {
	addr, ok := memFault(p)
	if !ok || !m.liveEpochAt(addr) {
		return
	}
	if !m.faulted.CompareAndSwap(false, true) {
		return
	}
	err := fmt.Errorf("%s: %s faulted at %#x in a live epoch's mapping: %v", m.key(), where, addr, p)
	s := errMountFaulted.Error()
	m.lastErr.Store(&s)
	log.Printf("[vold] %v; the mount is fenced until the daemon reopens it", err)
	if m.d != nil {
		m.d.alert("vold.mount_faulted", err, map[string]string{"mountId": m.st.MountID, "volumeId": m.st.VolumeID})
	}
}

// Wedge fences a mount whose state lock has stayed held far past any state
// write: every request from here on fails with EIO, so its guest sees a
// failed disk instead of one that hangs, while the daemon and every other
// mount of the host serve on. Replacing the daemon instead stalled every
// volume on the host for a recovery, and failed the VMs of root disks that
// did not come back.
//
// Requests already in the handler are left to answer on their own: failing
// them early would hand their buffers to the next requests while a late
// handler still writes into one (a read) or reads its data out of one (a
// write), and a late write could then land over a newer, acknowledged one.
// Commits go on: what the guest was acknowledged still lands.
//
// The fence lifts by itself once the locks that held the mount are seen free
// (a slow state write that finished after all): its I/O is served again.
// One that stays stuck is the host agent's to replace the daemon for,
// throttled. It reports true when this call set the fence.
//
// A root disk is never fenced: an EIO on it can abort the guest's ext4
// journal or SIGBUS its init, and nothing repairs that when the fence lifts.
// Its requests wait instead, and the host agent hands the daemon off for it
// (the requests are reissued to the next daemon).
func (m *Mount) Wedge(why string) bool {
	if m.isRoot() {
		log.Printf("[vold] %s: a root disk is not fenced (%s); its I/O waits for a handoff", m.key(), why)
		return false
	}
	if !m.wedged.CompareAndSwap(false, true) {
		return false
	}
	err := fmt.Errorf("%s: fenced, its I/O now fails: %s", m.key(), why)
	s := err.Error()
	m.wedgeMsg.Store(&s)
	m.lastErr.Store(&s)
	log.Printf("[vold] %v", err)
	if m.d != nil {
		tags := map[string]string{"mountKey": m.key()}
		if v := m.view.Load(); v != nil {
			tags["mountId"], tags["volumeId"] = v.MountID, v.VolumeID
		}
		m.d.alert("vold.mount_wedged", err, tags)
	}
	go m.liftWedgeWhenFree(&s, wedgePoll)
	return true
}

// wedgePoll is how often a fenced mount checks whether its locks are free.
var wedgePoll = time.Second

// liftWedgeWhenFree lifts the fence once the state lock and the drive log's
// lock are both free (never waiting on either: a waiter queued on a lock
// held for good would only add to it), or ends with the mount.
func (m *Mount) liftWedgeWhenFree(msg *string, every time.Duration) {
	t := time.NewTicker(every)
	defer t.Stop()
	var stop <-chan struct{}
	if m.d != nil && m.d.ctx != nil {
		stop = m.d.ctx.Done()
	}
	for {
		select {
		case <-stop:
			return
		case <-t.C:
		}
		// A closed mount is still watched: its device is gone, but a fence
		// left on it lists it as fenced in every heartbeat (a kept view).
		// A retired one is listed nowhere.
		if !m.wedged.Load() || m.superseded.Load() || m.gone.Load() {
			return
		}
		if !m.stMu.TryLock() {
			continue
		}
		m.stMu.Unlock()
		if !m.adoptMu.TryLock() {
			continue
		}
		m.adoptMu.Unlock()
		if m.wedged.CompareAndSwap(true, false) {
			m.lastErr.CompareAndSwap(msg, nil)
			log.Printf("[vold] %s: its state lock is free again; the fence is lifted and its I/O is served", m.key())
		}
		return
	}
}

// unwedgeClosed lifts the fence of a mount that has just closed with its
// state lock taken: its device is stopped, so there is no I/O left to fail,
// and the lock that fenced it was free. Left on, a closed generation (a view
// kept for a resume) is listed as fenced for as long as it is held.
func (m *Mount) unwedgeClosed() {
	if m.wedged.CompareAndSwap(true, false) {
		if p := m.wedgeMsg.Load(); p != nil {
			m.lastErr.CompareAndSwap(p, nil)
		}
		log.Printf("[vold] %s: closed with its state lock free; the fence is lifted", m.key())
	}
}

// notePanicErr is notePanic for a panic another package's recover already
// turned into an error carrying it (volimg.PanicError, from the chunk
// planner's goroutines): a fault there is as much this mount's as one in
// its own goroutines.
func (m *Mount) notePanicErr(where string, err error) {
	var pe interface {
		error
		PanicValue() any
	}
	if err != nil && errors.As(err, &pe) {
		m.notePanic(where, pe.PanicValue())
	}
}

// recoverFault is deferred, after faultsAsPanics, by a background goroutine
// that reads the mount's epoch files: a panic there is logged (and fences
// the mount when it hit a live epoch) instead of ending the daemon.
func (m *Mount) recoverFault(where string) {
	if p := recover(); p != nil {
		log.Printf("[vold] %s %s: panic: %v", m.key(), where, p)
		m.notePanic(where, p)
	}
}
