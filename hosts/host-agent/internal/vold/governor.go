package vold

// The metadata prefetch governor. The metadata prefetch (metaprefetch.go)
// fetches in the background what a fresh fork's walk is about to miss; the
// governor decides how many of those fetches the host runs at once.
//
//   - The ceiling is metaSlots (VOLD_META_PREFETCH_PARALLEL), the floor 1.
//   - It backs off on latency, the way io.latency does: every govTick while
//     there is prefetch work it compares the guest's own store reads (the
//     demand lane) and the block cache's file writes with their floor over
//     the last govFloorWindow. Either one over twice its floor (and over a
//     small absolute slack) takes a quarter of the allowance away; govGrowAfter
//     ticks in a row under target give a sixteenth back. The cache's write
//     time is there for a host whose cache disk saturates (a commit composing
//     into it) while the store is fine.
//   - While a commit puts to the store (Daemon.commitPuts) at most a quarter
//     of the ceiling runs, a sixteenth of the store's slots. The rest of a
//     commit (its replay, compose and index walk) puts nothing and leaves the
//     prefetch alone.
//
// A window the governor refuses is not lost: its mount keeps the latest one
// and issues it as slots free (release, or the next tick). It is dropped
// when the mount closes, when its base changes, and when the cache stops
// admitting blocks.
//
// Everything here is in memory: a restarted daemon starts at the ceiling with
// nothing pending.

import (
	"context"
	"sync"
	"sync/atomic"
	"time"
)

const (
	govTick        = 250 * time.Millisecond
	govFloorWindow = 5 * time.Minute
	govGrowAfter   = 4
	// The absolute slack over a latency's floor below which it is never
	// over target: the floor of a cache write on an idle disk is well under
	// a millisecond, and twice that is noise.
	govFetchSlack = 5 * time.Millisecond
	govWriteSlack = 2 * time.Millisecond
)

// latEWMA is a latency's moving average and its floor over the last
// govFloorWindow (the lower of two half-window minimums).
type latEWMA struct {
	mu        sync.Mutex
	ewma      float64 // ns; 0 until the first sample
	fresh     bool    // a sample came in since the last check
	cur, prev float64
	rotated   time.Time
}

func (l *latEWMA) observe(d time.Duration, now time.Time) {
	v := float64(max(d, time.Microsecond))
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.ewma == 0 {
		l.ewma = v
	} else {
		l.ewma += (v - l.ewma) / 8
	}
	l.fresh = true
	if l.rotated.IsZero() {
		l.rotated = now
	}
	if now.Sub(l.rotated) >= govFloorWindow/2 {
		l.prev, l.cur, l.rotated = l.cur, 0, now
	}
	if l.cur == 0 || l.ewma < l.cur {
		l.cur = l.ewma
	}
}

// over reports whether the average is over its target, and whether a sample
// came in since the last call (a latency nothing measured says nothing).
func (l *latEWMA) over(slack time.Duration) (over, fresh bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if !l.fresh {
		return false, false
	}
	l.fresh = false
	base := l.cur
	if l.prev > 0 && l.prev < base {
		base = l.prev
	}
	return l.ewma > max(2*base, base+float64(slack)), true
}

// prefetchGov bounds the host's metadata prefetches in flight.
type prefetchGov struct {
	ctx     context.Context
	ceiling int
	every   time.Duration
	// puts reports a commit putting to the store (nil: never).
	puts func() bool

	mu        sync.Mutex
	allowance int
	inflight  int
	under     int // ticks in a row under target
	ticking   bool
	waiting   []*Mount      // mounts with a pending window, each once
	wake      chan struct{} // closed when a slot may have freed
	tickHook  func()        // tests: after each tick
	fetchLat  latEWMA       // demand-lane store reads
	writeLat  latEWMA       // block cache file writes
	refused   atomic.Int64  // acquires refused
	drained   atomic.Int64  // blocks issued from a pending window
	ticks     atomic.Int64  // ticks run
}

func newPrefetchGov(ctx context.Context, ceiling int, puts func() bool) *prefetchGov {
	ceiling = max(1, ceiling)
	return &prefetchGov{ctx: ctx, ceiling: ceiling, allowance: ceiling, every: govTick, puts: puts, wake: make(chan struct{})}
}

// limitLocked is how many prefetches may run now.
func (g *prefetchGov) limitLocked() int {
	n := g.allowance
	if g.puts != nil && g.puts() {
		n = min(n, max(1, g.ceiling/4))
	}
	return max(1, n)
}

// tryAcquire takes a slot if one is free.
func (g *prefetchGov) tryAcquire() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.inflight >= g.limitLocked() {
		g.refused.Add(1)
		return false
	}
	g.inflight++
	g.startTickLocked()
	return true
}

// acquire waits for a slot.
func (g *prefetchGov) acquire(ctx context.Context) error {
	for {
		g.mu.Lock()
		if g.inflight < g.limitLocked() {
			g.inflight++
			g.startTickLocked()
			g.mu.Unlock()
			return nil
		}
		wake := g.wake
		g.mu.Unlock()
		select {
		case <-wake:
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(g.every):
		}
	}
}

// release gives a slot back, and hands it to a mount's pending window.
func (g *prefetchGov) release() {
	g.mu.Lock()
	g.inflight--
	var next *Mount
	if len(g.waiting) > 0 && g.inflight < g.limitLocked() {
		next = g.waiting[0]
		g.waiting = g.waiting[1:]
		next.meta.queued = false
	}
	g.wakeLocked()
	g.mu.Unlock()
	if next != nil {
		next.drainMeta()
	}
}

// deferMount queues m's pending window for the next free slot.
func (g *prefetchGov) deferMount(m *Mount) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.ctx == nil || g.ctx.Err() != nil {
		return // nothing would drain it
	}
	if !m.meta.queued {
		m.meta.queued = true
		g.waiting = append(g.waiting, m)
	}
	g.startTickLocked()
}

func (g *prefetchGov) wakeLocked() {
	close(g.wake)
	g.wake = make(chan struct{})
}

func (g *prefetchGov) startTickLocked() {
	if g.ticking || g.ctx == nil || g.ctx.Err() != nil {
		return
	}
	g.ticking = true
	go g.run()
}

func (g *prefetchGov) run() {
	t := time.NewTicker(g.every)
	defer t.Stop()
	for {
		select {
		case <-g.ctx.Done():
			g.mu.Lock()
			g.ticking = false
			for _, m := range g.waiting {
				m.meta.queued = false
			}
			g.waiting = nil
			g.mu.Unlock()
			return
		case <-t.C:
		}
		if !g.tick() {
			return
		}
	}
}

// tick adjusts the allowance and drains the pending windows. It reports
// false once there is no work left (the ticker stops).
func (g *prefetchGov) tick() bool {
	g.ticks.Add(1)
	fo, _ := g.fetchLat.over(govFetchSlack)
	wo, _ := g.writeLat.over(govWriteSlack)
	g.mu.Lock()
	g.adjustLocked(fo || wo)
	ms := g.waiting
	g.waiting = nil
	for _, m := range ms {
		m.meta.queued = false
	}
	idle := g.inflight == 0 && len(ms) == 0
	if idle {
		g.ticking = false
	}
	g.wakeLocked()
	hook := g.tickHook
	g.mu.Unlock()
	for _, m := range ms {
		m.drainMeta()
	}
	if hook != nil {
		hook()
	}
	return !idle
}

// adjustLocked is one AIMD step.
func (g *prefetchGov) adjustLocked(over bool) {
	a := g.allowance
	if over {
		g.under = 0
		g.allowance = max(1, a-max(1, a>>2))
		return
	}
	g.under++
	if g.under >= govGrowAfter {
		g.under = 0
		g.allowance = min(g.ceiling, a+max(1, a>>4))
	}
}

// observeFetch records a demand-lane store read.
func (g *prefetchGov) observeFetch(d time.Duration) {
	if g != nil {
		g.fetchLat.observe(d, time.Now())
	}
}

// observeWrite records a block cache file write.
func (g *prefetchGov) observeWrite(d time.Duration) {
	if g != nil {
		g.writeLat.observe(d, time.Now())
	}
}

// state is the allowance and the prefetches in flight.
func (g *prefetchGov) state() (allowance, inflight int) {
	if g == nil {
		return 0, 0
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.allowance, g.inflight
}

// idle reports no prefetch in flight and none pending.
func (g *prefetchGov) idle() bool {
	if g == nil {
		return true
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.inflight == 0 && len(g.waiting) == 0
}

// demandKey marks a mount's own reads (readBase), whose store time the
// governor watches.
type demandKey struct{}

// prefetchKey marks a background fill of the block cache (the readahead,
// the prewarm, the metadata prefetch): a block it stores is flagged until a
// read uses it (L1.FirstHits, L1.EvictedUnhit), and a read under it does not
// count as that use.
type prefetchKey struct{}

func withPrefetch(ctx context.Context) context.Context {
	return context.WithValue(ctx, prefetchKey{}, true)
}

func isPrefetch(ctx context.Context) bool {
	v, _ := ctx.Value(prefetchKey{}).(bool)
	return v
}

// PrefetchStats is the prefetch part of the daemon's stats.
type PrefetchStats struct {
	// Metadata prefetch: blocks it started fetching, and fetched.
	MetaIssued  int64 `json:"metaIssued"`
	MetaFetched int64 `json:"metaFetched"`
	// Blocks a background fill stored that a read then used, and that were
	// evicted before any read did.
	FirstHit     int64 `json:"firstHit"`
	EvictedUnhit int64 `json:"evictedUnhit"`
	// Governor: slots refused, blocks issued from deferred windows, the
	// allowance and the prefetches in flight.
	Refused         int64 `json:"refused"`
	DeferredDrained int64 `json:"deferredDrained"`
	Allowance       int   `json:"allowance"`
	Inflight        int   `json:"inflight"`
	// Guest cold reads (and their time) while a commit was putting to the
	// store, and while a commit was in its upload wave at all.
	ColdReadsDuringPuts     int64 `json:"coldReadsDuringPuts"`
	ColdReadMsDuringPuts    int64 `json:"coldReadMsDuringPuts"`
	ColdReadsDuringUploads  int64 `json:"coldReadsDuringUploads"`
	ColdReadMsDuringUploads int64 `json:"coldReadMsDuringUploads"`
}

// PrefetchStats reports the prefetch counters.
func (d *Daemon) PrefetchStats() PrefetchStats {
	a, in := d.gov.state()
	s := PrefetchStats{MetaIssued: d.metaIssued.Load(), MetaFetched: d.metaPrefetched.Load(),
		FirstHit: d.l1.FirstHits.Load(), EvictedUnhit: d.l1.EvictedUnhit.Load(), Allowance: a, Inflight: in,
		ColdReadsDuringPuts: d.coldPuts.Load(), ColdReadMsDuringPuts: d.coldPutsMs.Load(),
		ColdReadsDuringUploads: d.coldUploads.Load(), ColdReadMsDuringUploads: d.coldUploadsMs.Load()}
	if d.gov != nil {
		s.Refused, s.DeferredDrained = d.gov.refused.Load(), d.gov.drained.Load()
	}
	return s
}

// putting marks a commit putting to the store until the returned func runs.
func (d *Daemon) putting() func() {
	d.commitPuts.Add(1)
	return func() { d.commitPuts.Add(-1) }
}
