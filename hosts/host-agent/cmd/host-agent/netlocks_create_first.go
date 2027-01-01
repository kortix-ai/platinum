package main

import (
	"log"
	"sync"
	"sync/atomic"
	"time"
)

// Creates first on the two host-wide network locks (flags.net_locks_create_first).
//
// Every VM that comes up takes the meter lock (meterBindTap) and l2Mu
// (stageTapBindings) once each, for about a millisecond: both are native netlink
// batches. Every TAP teardown (teardownTAP: a delete, a stop, a failed start)
// takes the same two locks for its nft PROCESSES: the meter's final read is an
// `nft -f` of the element deletes, an `nft -j list counter` and an
// `nft delete counter`, and the bindings' release is an `nft -j list table`
// and an `nft -f`. Each process re-reads the ruleset, 15-30 ms on a prod host,
// so a teardown holds the meter lock ~34 ms and l2Mu ~31 ms (prod us-node1's
// ruleset in a netns, 2026-12-14).
//
// So a burst whose early sandboxes are deleted while the later ones start puts
// every start behind the whole queue of teardowns. Prod us-east, c100 burst,
// 2026-12-14 06:33Z: a restore's attach= (meterBindTap, rcRelayEnsure,
// stageTapBindings and the bridge join) was 2-10 ms until the burst's first
// deletes reached the hosts, then 250-1235 ms for every restore that attached
// while 5-33 deletes were in flight on its host (p90 914 ms over the 100);
// restoreClone TOTAL p90 1519 ms against ~220 ms alone.
//
// With the flag on, a teardown's two steps (and only those) let any start that
// is queued on the same lock go first, so a start waits for at most the one
// teardown already inside, not for all of them. Nothing else changes: the
// critical sections are the same, every other holder (reconciles, reads) takes
// the plain lock in its usual turn, and a teardown stops yielding after
// netLockMaxYield so a stream of starts can never hold it off for long.

// netLocksCreateFirst is the CP's flags.net_locks_create_first, as the last
// heartbeat answer carried it. Off until a CP says otherwise, and off from a CP
// that predates the field.
var netLocksCreateFirst atomic.Bool

// netLockMaxYield bounds how long one teardown step lets starts go ahead of it.
var netLockMaxYield = 2 * time.Second

// noteNetLocksCreateFirst applies the heartbeat's field. nil: the CP did not
// send it, and the setting stays as it was.
func noteNetLocksCreateFirst(v *bool) {
	if v == nil {
		return
	}
	if old := netLocksCreateFirst.Swap(*v); old != *v {
		log.Printf("[host-agent] network locks: starts go ahead of queued TAP teardowns = %v (flags.net_locks_create_first)", *v)
	}
}

// netLocksLabel is the TOTAL line's netlocks= field: the order in effect.
func netLocksLabel() string {
	if netLocksCreateFirst.Load() {
		return "first"
	}
	return "fifo"
}

// createFirstMutex is a sync.Mutex (Lock and Unlock unchanged for every
// existing holder) that also knows how many VM starts are queued on it.
type createFirstMutex struct {
	sync.Mutex
	wmu    sync.Mutex    // guards starts and clear
	starts int           // starts waiting for the lock or just past it
	clear  chan struct{} // closed when starts returns to 0
}

// LockStart is Lock for a VM start's critical section (meterBindTap,
// stageTapBindings). With the flag on it is counted, so queued teardowns step
// aside for it.
func (m *createFirstMutex) LockStart() {
	if !netLocksCreateFirst.Load() {
		m.Lock()
		return
	}
	m.wmu.Lock()
	if m.starts == 0 {
		m.clear = make(chan struct{})
	}
	m.starts++
	m.wmu.Unlock()
	m.Lock()
	m.wmu.Lock()
	m.starts--
	if m.starts == 0 {
		close(m.clear)
	}
	m.wmu.Unlock()
}

// queueStart counts a start that will hold the lock later through someone
// else's critical section (a grouped round, l2_bind_group.go), so teardowns
// keep stepping aside for it while it waits. It reports whether it counted
// (the flag was on): only a counted start is taken back by unqueueStarts.
func (m *createFirstMutex) queueStart() bool {
	if !netLocksCreateFirst.Load() {
		return false
	}
	m.wmu.Lock()
	if m.starts == 0 {
		m.clear = make(chan struct{})
	}
	m.starts++
	m.wmu.Unlock()
	return true
}

// unqueueStarts stops counting n queued starts: their round holds the lock.
func (m *createFirstMutex) unqueueStarts(n int) {
	if n <= 0 {
		return
	}
	m.wmu.Lock()
	m.starts -= n
	if m.starts <= 0 {
		m.starts = 0
		close(m.clear)
	}
	m.wmu.Unlock()
}

// queuedStarts is the number of starts queued on m and the channel closed when
// there are none.
func (m *createFirstMutex) queuedStarts() (int, chan struct{}) {
	m.wmu.Lock()
	defer m.wmu.Unlock()
	return m.starts, m.clear
}

// LockBehindStarts is Lock for a TAP teardown's step. With the flag on it waits
// while starts are queued, and if one queued while it was waiting for the lock
// it hands the lock straight back; after netLockMaxYield it takes its turn.
func (m *createFirstMutex) LockBehindStarts() {
	if !netLocksCreateFirst.Load() {
		m.Lock()
		return
	}
	deadline := time.Now().Add(netLockMaxYield)
	for {
		if n, clear := m.queuedStarts(); n > 0 {
			left := time.Until(deadline)
			if left <= 0 {
				m.Lock()
				return
			}
			t := time.NewTimer(left)
			select {
			case <-clear:
			case <-t.C:
			}
			t.Stop()
		}
		m.Lock()
		if n, _ := m.queuedStarts(); n == 0 || !time.Now().Before(deadline) {
			return
		}
		m.Unlock()
	}
}
