package vold

import (
	"container/list"
	"context"
	"errors"
	"fmt"
	"log"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"
)

// A mount's base map is loaded segment by segment. A cold open used to fetch
// image.json and then every map segment before the first block could be read:
// 6,326 segments (810 MB) for a 40 TiB image whose writes were spread over it.
// Now the open reads image.json only; a segment is fetched the first time a
// block in it is asked for, and the rest are filled in the background
// (Mount.fillBase). The object format is unchanged. An image of at most
// eagerSegments (128 GiB) is still loaded whole at open: one wave of GETs,
// the round trip a lazy first read would pay anyway.
//
// What a map does with a segment it has not loaded yet:
//   - the guest's paths ask with an error (AtErr, Ready): a segment that
//     cannot be fetched fails that request with EIO, it never reads as a hole;
//   - the opportunistic paths (prefetch, read-ahead, hints) Peek and skip
//     what is not loaded;
//   - a commit loads the segments of its dirty blocks first (ReadyBlocks) and
//     carries the others' shas into its image.json as they were (Describe), so
//     it costs what it changed;
//   - Clone copies which segments are still to load; a segment pending in two
//     maps of the same sha is the same in both (EachChanged skips it);
//   - base.bin is written only for a whole map (writeBase): a partial one
//     leaves a tag naming no image, so a restart reopens it from image.json;
//   - the whole-map walks (Each, and At/Range/Set reached without the above)
//     load what they need on the spot and, if that fails, panic: every caller
//     is under a recover that turns it into an error (a bug guard, not a path).

// lazySegs is what a map still has to load: per segment, the sha of the
// segment not yet in its leaves (nil: loaded, or a hole).
type lazySegs struct {
	org   string
	fetch func(ctx context.Context, sha string) ([]byte, error)
	cache *segCache
	pend  []atomic.Pointer[string]
	left  atomic.Int64
}

// errMapSegment wraps a segment the map could not load.
type errMapSegment struct {
	seg int
	err error
}

func (e *errMapSegment) Error() string {
	return fmt.Sprintf("map segment %d of the image: %v", e.seg, e.err)
}
func (e *errMapSegment) Unwrap() error { return e.err }

// segLoadTimeout bounds one segment fetch (it retries inside the store).
const segLoadTimeout = 2 * time.Minute

// newLazyMap is the map of desc with no segment loaded yet.
func newLazyMap(desc *ImageDesc, org string, cache *segCache, fetch func(ctx context.Context, sha string) ([]byte, error)) *ImageMap {
	m := newImageMap(desc.SizeBytes, desc.FS)
	m.adoptSegments(desc)
	m.nonZero = desc.NonZeroBlocks
	lz := &lazySegs{org: org, fetch: fetch, cache: cache, pend: make([]atomic.Pointer[string], len(m.segShas))}
	for i, s := range desc.Segments {
		if s != nil && i < len(lz.pend) {
			lz.pend[i].Store(s)
			lz.left.Add(1)
		}
	}
	if lz.left.Load() > 0 {
		m.lz = lz
	}
	return m
}

// Complete reports whether every segment is loaded.
func (m *ImageMap) Complete() bool { return m.lz == nil || m.lz.left.Load() == 0 }

// Pending is the number of segments still to load.
func (m *ImageMap) Pending() int64 {
	if m.lz == nil {
		return 0
	}
	return m.lz.left.Load()
}

// samePending reports whether segments [s0, s1) are pending in m and o alike:
// in neither, or in both under the same sha.
func (m *ImageMap) samePending(o *ImageMap, s0, s1 int) bool {
	if m.Complete() && o.Complete() {
		return true
	}
	for s := s0; s < s1; s++ {
		p, q := m.pendingSeg(s), o.pendingSeg(s)
		if (p == nil) != (q == nil) || (p != nil && *p != *q) {
			return false
		}
	}
	return true
}

func (m *ImageMap) pendingSeg(s int) *string {
	if m.lz == nil || m.lz.left.Load() == 0 || s < 0 || s >= len(m.lz.pend) {
		return nil
	}
	return m.lz.pend[s].Load()
}

// loaded reports whether block i's segment is in the leaves.
func (m *ImageMap) loaded(i int64) bool { return m.pendingSeg(int(i/SegmentBlocks)) == nil }

// loadedRange reports whether the segments of blocks [lo, hi) are loaded.
func (m *ImageMap) loadedRange(lo, hi int64) bool {
	if m.Complete() {
		return true
	}
	lo, hi = max(lo, 0), min(hi, m.nb)
	for s := int(lo / SegmentBlocks); int64(s)*SegmentBlocks < hi; s++ {
		if m.pendingSeg(s) != nil {
			return false
		}
	}
	return true
}

// Peek is At for a block whose segment is loaded; ok is false otherwise.
func (m *ImageMap) Peek(i int64) (Sha, bool) {
	if !m.loaded(i) {
		return Sha{}, false
	}
	return m.At(i), true
}

// AtErr is At, loading the block's segment first.
func (m *ImageMap) AtErr(ctx context.Context, i int64) (Sha, error) {
	if !m.loaded(i) {
		if err := m.loadSeg(ctx, int(i/SegmentBlocks)); err != nil {
			return Sha{}, err
		}
	}
	return m.At(i), nil
}

// Ready loads the segments of blocks [lo, hi).
func (m *ImageMap) Ready(ctx context.Context, lo, hi int64) error {
	if m.Complete() {
		return nil
	}
	lo, hi = max(lo, 0), min(hi, m.nb)
	for s := int(lo / SegmentBlocks); int64(s)*SegmentBlocks < hi; s++ {
		if err := m.loadSeg(ctx, s); err != nil {
			return err
		}
	}
	return nil
}

// ReadyBlocks loads the segments of the given blocks, several at a time.
func (m *ImageMap) ReadyBlocks(ctx context.Context, blks []int64) error {
	if m.Complete() {
		return nil
	}
	var segs []int
	seen := map[int]bool{}
	for _, b := range blks {
		s := int(b / SegmentBlocks)
		if b >= 0 && b < m.nb && !seen[s] && m.pendingSeg(s) != nil {
			seen[s] = true
			segs = append(segs, s)
		}
	}
	return m.loadSegs(ctx, segs, 32)
}

// LoadAll loads every segment still pending, lanes at a time.
func (m *ImageMap) LoadAll(ctx context.Context, lanes int) error {
	if m.Complete() {
		return nil
	}
	var segs []int
	for s := range m.lz.pend {
		if m.pendingSeg(s) != nil {
			segs = append(segs, s)
		}
	}
	return m.loadSegs(ctx, segs, lanes)
}

func (m *ImageMap) loadSegs(ctx context.Context, segs []int, lanes int) error {
	if len(segs) == 0 {
		return nil
	}
	if len(segs) == 1 {
		return m.loadSeg(ctx, segs[0])
	}
	var wg sync.WaitGroup
	var first atomic.Pointer[error]
	sem := make(chan struct{}, max(1, lanes))
	for _, s := range segs {
		if first.Load() != nil || ctx.Err() != nil {
			break
		}
		sem <- struct{}{}
		wg.Add(1)
		go func(s int) {
			defer wg.Done()
			defer func() { <-sem }()
			if err := m.loadSeg(ctx, s); err != nil {
				first.CompareAndSwap(nil, &err)
			}
		}(s)
	}
	wg.Wait()
	if p := first.Load(); p != nil {
		return *p
	}
	return ctx.Err()
}

// loadSeg fetches segment s (through the host's segment cache) and puts it
// in the leaves. A segment that cannot be fetched stays pending.
func (m *ImageMap) loadSeg(ctx context.Context, s int) error {
	sha := m.pendingSeg(s)
	if sha == nil {
		return nil
	}
	n := int(min(int64(SegmentBlocks), m.nb-int64(s)*SegmentBlocks))
	lz := m.lz
	leaves, err := lz.cache.get(ctx, lz.org+"/"+*sha, n, func(c context.Context) ([]byte, error) { return lz.fetch(c, *sha) })
	if err != nil {
		return &errMapSegment{seg: s, err: err}
	}
	m.install(s, sha, leaves)
	return nil
}

// install puts a fetched segment's leaves in place. They are shared (owner
// 0, which no map is): the first Set into one copies it.
func (m *ImageMap) install(s int, sha *string, leaves []*mapLeaf) {
	m.setMu.Lock()
	defer m.setMu.Unlock()
	if m.lz.pend[s].Load() != sha {
		return
	}
	base := int64(s) * (SegmentBlocks / mapLeafBlocks)
	id := m.id.Load()
	for k, l := range leaves {
		if base+int64(k) < m.leaves.len() {
			m.leaves.put(base+int64(k), l, id)
		}
	}
	m.lz.pend[s].Store(nil)
	m.lz.left.Add(-1)
}

// mustLoad loads segment s for a caller that cannot return an error. See the
// comment at the top of this file: the caller is under a recover.
func (m *ImageMap) mustLoad(s int) {
	if m.pendingSeg(s) == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), segLoadTimeout)
	defer cancel()
	if err := m.loadSeg(ctx, s); err != nil {
		panic(err)
	}
}

// mustLoadAll is mustLoad for every segment.
func (m *ImageMap) mustLoadAll() {
	if m.Complete() {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), segLoadTimeout)
	defer cancel()
	if err := m.LoadAll(ctx, 32); err != nil {
		panic(err)
	}
}

// cloneLazy copies which segments are still to load (the caller holds
// m.setMu, so no install runs between the leaves and this).
func (m *ImageMap) cloneLazy() *lazySegs {
	if m.Complete() {
		return nil
	}
	o := m.lz
	c := &lazySegs{org: o.org, fetch: o.fetch, cache: o.cache, pend: make([]atomic.Pointer[string], len(o.pend))}
	for i := range o.pend {
		if p := o.pend[i].Load(); p != nil {
			c.pend[i].Store(p)
			c.left.Add(1)
		}
	}
	return c
}

// growLazy extends the pending table to nseg segments (all loaded: new space
// is holes). Only before the map is shared (growTo's callers).
func (m *ImageMap) growLazy(nseg int) {
	if m.lz == nil || len(m.lz.pend) >= nseg {
		return
	}
	p := make([]atomic.Pointer[string], nseg)
	for i := range m.lz.pend {
		p[i].Store(m.lz.pend[i].Load())
	}
	m.lz.pend = p
}

// ---- the host's segment cache ----

// segCache holds decoded segments by org and sha, bounded by the bytes of
// their leaves, and fetches each at most once at a time. Segments are
// immutable, so a leaf here may be shared by every map that loaded it; what
// the cache adds to them is only what no map holds any more.
type segCache struct {
	mu      sync.Mutex
	max     int64
	bytes   int64
	lru     *list.List
	items   map[string]*list.Element
	flights map[string]*segFlight
	fetches atomic.Int64 // segments fetched (not served from the cache)
}

type segEntry struct {
	key    string
	leaves []*mapLeaf
	weight int64
}

type segFlight struct {
	done   chan struct{}
	leaves []*mapLeaf
	err    error
}

// segCacheBytes bounds the decoded segments kept beside the maps.
const segCacheBytes = 256 << 20

func (c *segCache) init() {
	if c.items == nil {
		c.lru, c.items, c.flights = list.New(), map[string]*list.Element{}, map[string]*segFlight{}
		if c.max == 0 {
			c.max = segCacheBytes
		}
	}
}

// get returns segment key's leaves (n blocks), fetching it with load when it
// is not cached. A failed fetch is not cached: the next get tries again. The
// fetch outlives a waiter that gives up (ctx), so the waiters after it share
// it.
func (c *segCache) get(ctx context.Context, key string, n int, load func(context.Context) ([]byte, error)) ([]*mapLeaf, error) {
	c.mu.Lock()
	c.init()
	if e, ok := c.items[key]; ok {
		c.lru.MoveToFront(e)
		l := e.Value.(*segEntry).leaves
		c.mu.Unlock()
		return l, nil
	}
	f, ok := c.flights[key]
	if !ok {
		f = &segFlight{done: make(chan struct{})}
		c.flights[key] = f
		go c.run(ctx, key, n, f, load)
	}
	c.mu.Unlock()
	select {
	case <-f.done:
		return f.leaves, f.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (c *segCache) run(ctx context.Context, key string, n int, f *segFlight, load func(context.Context) ([]byte, error)) {
	fctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), segLoadTimeout)
	defer cancel()
	c.fetches.Add(1)
	// Outside any caller's recover: a segment that trips a decoder bug fails
	// its readers, never the daemon.
	f.err = safely(func() error {
		body, err := load(fctx)
		if err != nil {
			return err
		}
		shas, err := DecodeSegment(body)
		if err != nil {
			return err
		}
		if len(shas) != n {
			return fmt.Errorf("segment of %d blocks where the image has %d", len(shas), n)
		}
		f.leaves = leavesOf(shas)
		return nil
	})
	if f.err == nil && f.leaves == nil {
		f.err = errors.New("segment decoded to nothing")
	}
	c.mu.Lock()
	delete(c.flights, key)
	if f.err == nil {
		w := int64(len(f.leaves)) * 8
		for _, l := range f.leaves {
			if l != nil {
				w += int64(unsafe.Sizeof(*l))
			}
		}
		if w <= c.max {
			c.items[key] = c.lru.PushFront(&segEntry{key: key, leaves: f.leaves, weight: w})
			c.bytes += w
			for c.bytes > c.max {
				back := c.lru.Back()
				e := back.Value.(*segEntry)
				c.lru.Remove(back)
				delete(c.items, e.key)
				c.bytes -= e.weight
			}
		}
	}
	c.mu.Unlock()
	close(f.done)
}

// leavesOf cuts one segment's shas into leaves; an all-hole leaf is nil. The
// slice is never nil (a segment of holes only is a slice of nils).
func leavesOf(shas []Sha) []*mapLeaf {
	out := make([]*mapLeaf, (len(shas)+mapLeafBlocks-1)/mapLeafBlocks)
	for k := range out {
		var l *mapLeaf
		for j := 0; j < mapLeafBlocks && k*mapLeafBlocks+j < len(shas); j++ {
			if s := shas[k*mapLeafBlocks+j]; !s.IsZero() {
				if l == nil {
					l = &mapLeaf{}
				}
				l.s[j] = s
				l.nz++
			}
		}
		out[k] = l
	}
	return out
}

// persistFilled writes base.bin for a base the fill just made whole, when it
// is still the mount's base and is the image the state names (a root disk
// grown past its image is not: it is rebuilt from the image on a restart,
// as before). Under baseMu and without a new generation, so a commit's
// persistBase queued behind it still runs, from this.
func (m *Mount) persistFilled(base *ImageMap) {
	m.baseMu.Lock()
	defer m.baseMu.Unlock()
	if m.superseded.Load() || m.ls.Load().base != base || !base.Complete() {
		return
	}
	sha := m.BaseRef().ImageSha
	d, _ := base.Describe(nil)
	if sha == "" || sum(d.Canonical()).String() != sha {
		return
	}
	if err := writeBase(m.dir, base, sha, false); err != nil {
		m.baseOnDisk = nil
		log.Printf("[vold] %s persist the filled base: %v", m.key(), err)
		return
	}
	m.baseOnDisk = base
}

// fillLanes is how many segments the background fill fetches at a time: it
// leaves room in the store's slots for the reads the guest is waiting on.
const fillLanes = 16

// fillBase loads, in the background, the base map segments no read asked for
// yet. A commit replaces the base with a clone that carries what is still
// pending, so each pass takes the mount's current base. It ends once the
// base is whole or the mount closes; a failed fetch is tried again later.
func (m *Mount) fillBase() {
	if m.ls.Load().base.Complete() {
		return
	}
	go func() {
		wait := time.Second
		for !m.closed.Load() && m.d.ctx.Err() == nil {
			base := m.ls.Load().base
			if base.Complete() {
				return
			}
			ctx, cancel := context.WithTimeout(m.d.lane(m.d.ctx, "fill/"+m.key()), segLoadTimeout)
			err := base.LoadAll(ctx, fillLanes)
			cancel()
			if err == nil {
				m.persistFilled(base)
				wait = time.Second
				continue
			}
			select {
			case <-m.d.ctx.Done():
				return
			case <-time.After(wait):
			}
			wait = min(2*wait, time.Minute)
		}
	}()
}
