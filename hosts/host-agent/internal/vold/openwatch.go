//go:build linux

package vold

import (
	"context"
	"log"
	"sync"
	"time"
)

// The data phase of an open prefetch (boottrace.go prefetchOpen) is paid for
// by what the guest does. A mount that only lists its files costs the
// metadata and the directories. The file data starts when the guest shows a
// walk: openDataTrigger distinct cold data blocks within openDataWindow, none
// of them metadata, a directory or a block already prefetched. It starts
// with openDataBase blocks and doubles each time the guest has consumed at
// least half of what was fetched, and stops growing after openDataIdle with
// no new data miss. These are the module's own bounds, sized from the
// fleet's first opens: none is configurable.

var (
	openDataTrigger = 32
	openDataWindow  = 10 * time.Second
	// openDataBase blocks are the phase's first fetch: all a false trigger
	// can waste.
	openDataBase = 64
	openDataIdle = 30 * time.Second
	// openDataArm is how long after the open a guest can still start it.
	openDataArm = 10 * time.Minute
)

// Per-block state of an openWatch.
const (
	openTouched uint8 = 1 << iota
	openIssued
)

// openWatch follows a guest's reads of an image's data blocks.
type openWatch struct {
	mu       sync.Mutex
	blocks   map[int64]uint8 // the data blocks (at most openWholeBlocks of them)
	misses   []time.Time     // the last openDataTrigger counted misses
	counted  int             // cold data misses counted toward the trigger
	touched  int             // distinct data blocks the guest has read
	issued   int             // blocks the prefetch has asked for
	consumed int             // issued blocks the guest has read
	fired    bool
	gate     chan struct{} // closed when the guest's walk starts the phase
	wake     chan struct{} // closed and replaced on every first touch
	lastMiss time.Time
}

func newOpenWatch(data []int64) *openWatch {
	w := &openWatch{blocks: make(map[int64]uint8, len(data)), gate: make(chan struct{}), wake: make(chan struct{})}
	for _, b := range data {
		w.blocks[b] = 0
	}
	return w
}

// note records a guest read of image block blk. It is in the guest's read
// path, and does real work only on a data block's first read.
func (w *openWatch) note(blk int64, cold bool) {
	w.mu.Lock()
	f, ok := w.blocks[blk]
	if !ok || f&openTouched != 0 {
		w.mu.Unlock()
		return
	}
	w.blocks[blk] = f | openTouched
	w.touched++
	if f&openIssued != 0 {
		w.consumed++
	} else if cold {
		now := time.Now()
		w.lastMiss = now
		w.counted++
		w.misses = append(w.misses, now)
		if len(w.misses) > openDataTrigger {
			w.misses = w.misses[1:]
		}
		if !w.fired && len(w.misses) == openDataTrigger && now.Sub(w.misses[0]) <= openDataWindow {
			w.fired = true
			close(w.gate)
		}
	}
	wake := w.wake
	w.wake = make(chan struct{})
	w.mu.Unlock()
	close(wake)
}

// issue records blks as asked for by the prefetch.
func (w *openWatch) issue(blks []int64) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, b := range blks {
		f := w.blocks[b]
		if f&openIssued != 0 {
			continue
		}
		w.blocks[b] = f | openIssued
		w.issued++
		if f&openTouched != 0 {
			w.consumed++
		}
	}
}

// waitConsumed waits until the guest has read as many distinct data blocks
// as half of what was issued. Those blocks are what it consumes: its walk's
// order is the directories', the prefetch's the disk's, so on an aged image
// few of its next reads are the blocks just fetched, and counting only those
// held a tar at 170 cold misses (4.9 s against 2.9 s). A guest that reads
// little still stops the growth. false: no new data miss for openDataIdle,
// or ctx ended.
func (w *openWatch) waitConsumed(ctx context.Context) bool {
	for {
		w.mu.Lock()
		if w.touched*2 >= w.issued {
			w.mu.Unlock()
			return true
		}
		wake, idle := w.wake, openDataIdle-time.Since(w.lastMiss)
		w.mu.Unlock()
		if idle <= 0 {
			return false
		}
		t := time.NewTimer(idle)
		select {
		case <-wake:
		case <-t.C:
		case <-ctx.Done():
			t.Stop()
			return false
		}
		t.Stop()
	}
}

// byteRate paces the open prefetches of a host, in blocks per second.
type byteRate struct {
	mu   sync.Mutex
	next time.Time
}

// openRateBlocks is the host's open prefetch rate: 400 MiB/s of blocks.
const openRateBlocks = 400

var openRate byteRate

// wait returns when n more blocks may be fetched.
func (r *byteRate) wait(ctx context.Context, n int) {
	now := time.Now()
	r.mu.Lock()
	if r.next.Before(now) {
		r.next = now
	}
	at := r.next
	r.next = at.Add(time.Duration(n) * time.Second / openRateBlocks)
	r.mu.Unlock()
	if d := at.Sub(now); d > 0 {
		t := time.NewTimer(d)
		defer t.Stop()
		select {
		case <-t.C:
		case <-ctx.Done():
		}
	}
}

// watchOpenData waits for the guest to start a walk and then runs the data
// phase of an open prefetch, a step at a time, each step on a host data
// slot of its own, so a guest that stops consuming holds no slot. It ends
// with the mount, and logs one line either way, for the fleet to validate
// the trigger by.
func (m *Mount) watchOpenData(st mountState, data []int64) {
	w := newOpenWatch(data)
	m.openW.Store(w)
	defer m.openW.Store(nil)
	var fetched, fromL2, steps int
	start := time.Now()
	defer func() {
		w.mu.Lock()
		defer w.mu.Unlock()
		log.Printf("[vold] %s open walk: fired=%v misses=%d touched=%d of %d data blocks, fetched=%d MiB (%d from the L2, %d steps), consumed=%d MiB, after %d ms",
			m.key(), w.fired, w.counted, w.touched, len(data), fetched, fromL2, steps, w.consumed, time.Since(start).Milliseconds())
	}()
	arm := time.NewTimer(openDataArm)
	defer arm.Stop()
	select {
	case <-w.gate:
	case <-arm.C:
		return
	case <-m.stopCh:
		return
	case <-m.d.ctx.Done():
		return
	}
	ctx, cancel := context.WithTimeout(m.d.ctx, prewarmTimeout)
	defer cancel()
	go func() {
		select {
		case <-m.stopCh:
			cancel()
		case <-ctx.Done():
		}
	}()
	for at, step := 0, openDataBase; at < len(data) && ctx.Err() == nil; step *= 2 {
		part := data[at:min(at+step, len(data))]
		w.issue(part)
		res, err := m.d.Prewarm(ctx, PrewarmReq{OrgID: st.OrgID, VolumeID: st.VolumeID, Commit: st.MountedCommit, L2: st.Policy.L2,
			Format: st.Policy.Format, MaxBytes: traceBudget, Blocks: part, BootBlocks: len(part), OpenData: true})
		fetched += res.Fetched
		fromL2 += res.FromL2
		steps++
		if err != nil {
			return
		}
		at += len(part)
		if at < len(data) && !w.waitConsumed(ctx) {
			return
		}
	}
}
