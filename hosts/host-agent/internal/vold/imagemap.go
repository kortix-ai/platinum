package vold

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"
)

// ImageMap is a loaded image: one sha per 1 MiB block (zero = hole) plus the
// descriptor fields that carry forward into the next commit.
//
// The blocks are not held in the map. Each 4 GiB range (a map segment) is
// named by its segment's sha, and its entries are read through the host's
// segment cache (segCache) on first use: a mount of a 100 TiB image holds
// 25,600 names, not 3.4 GB of shas, and every mount and fork of the host that
// names a segment shares one decoded copy of it. A segment a commit changes
// is copied into the map (owned) before its first Set and is encoded again by
// Describe; every other segment keeps its sha.
//
// A map is published (a layer set's base) only once no Set will touch it
// again: Get and Peek on a published map take no lock. Sets on one map may
// run in parallel on distinct blocks of segments owned beforehand (Own).
type ImageMap struct {
	SizeBytes int64
	FS        ImageFS
	src       *segSource
	segs      []mapSeg
	mu        sync.Mutex // owning a segment
	// nonZero counts the blocks with data of the segments as named (the
	// descriptor's nonZeroBlocks), -1 when that count is not trusted:
	// Describe then counts every segment.
	nonZero int64
}

// mapSeg is one segment of a map: the stored segment it reads through, or
// its own entries once owned.
type mapSeg struct {
	sha   string // "" = every block a hole
	n     int    // entries the stored segment holds; the rest are holes
	srcNZ int    // non-zero entries of the stored segment, counted when owned
	own   atomic.Pointer[[]Sha]
	// held is the stored entries kept with the map (Hold): read without the
	// cache, whatever it evicts.
	held atomic.Pointer[[]Sha]
	// sealed is the sha Describe encoded own as ("" = all holes): own is
	// immutable from then on, and a Clone reads through the sha again.
	sealed atomic.Pointer[string]
	// hint is the recipe bundle hint generation (+1) this segment's blocks
	// were last named to the store under (Daemon.hintBase); 0 is never.
	hint atomic.Uint64
}

// segSource reads stored segments through the host's cache.
type segSource struct {
	cache *segCache
	org   string
	fetch func(ctx context.Context, sha string) ([]byte, error)
}

func nSegs(nb int64) int { return int((nb + SegmentBlocks - 1) / SegmentBlocks) }

func segLenOf(nb int64, i int) int {
	return int(min(int64(SegmentBlocks), nb-int64(i)*SegmentBlocks))
}

// NBlocks is the number of 1 MiB blocks.
func (m *ImageMap) NBlocks() int64 { return m.SizeBytes / BlockSize }

// newImageMap is the map desc describes, reading through src.
func newImageMap(desc *ImageDesc, src *segSource) *ImageMap {
	nb := desc.SizeBytes / BlockSize
	m := &ImageMap{SizeBytes: desc.SizeBytes, FS: desc.FS, src: src, segs: make([]mapSeg, len(desc.Segments)), nonZero: desc.NonZeroBlocks}
	named := int64(0)
	for i, s := range desc.Segments {
		if s != nil {
			m.segs[i].sha, m.segs[i].n = *s, segLenOf(nb, i)
			named++
		}
	}
	// Each named segment holds a block with data (an all-hole segment is
	// named null), so a count under the named segments is wrong: written as
	// 0 by a writer that did not count, or not at all.
	if m.nonZero < named || m.nonZero > nb {
		m.nonZero = -1
	}
	return m
}

// imageOf is a map holding blocks as its own entries.
func imageOf(blocks []Sha) *ImageMap {
	nb := int64(len(blocks))
	m := &ImageMap{SizeBytes: nb * BlockSize, FS: ImageFS{Type: "ext4", BlockSize: 4096}, segs: make([]mapSeg, nSegs(nb)), nonZero: -1}
	for i := range m.segs {
		lo := int64(i) * SegmentBlocks
		own := append([]Sha(nil), blocks[lo:lo+int64(segLenOf(nb, i))]...)
		m.segs[i].own.Store(&own)
	}
	return m
}

// EmptyImage is an all-hole image of size bytes.
func EmptyImage(size int64) *ImageMap {
	nb := (size + BlockSize - 1) / BlockSize
	return &ImageMap{SizeBytes: nb * BlockSize, FS: ImageFS{Type: "ext4", BlockSize: 4096}, segs: make([]mapSeg, nSegs(nb))}
}

// stored answers segment i's stored entries from the cache, loading them
// when load is set.
func (m *ImageMap) stored(ctx context.Context, i int, load bool) ([]Sha, bool, error) {
	s := &m.segs[i]
	if m.src == nil {
		return nil, false, fmt.Errorf("vold: map segment %.12s has no source", s.sha)
	}
	if !load {
		shas, ok := m.src.cache.peek(m.src.org, s.sha)
		return shas, ok, nil
	}
	shas, _, err := m.src.cache.load(ctx, m.src.org, s.sha, s.n, m.src.fetch, false)
	return shas, err == nil, err
}

// entryOf is entry j of a stored segment: a segment shorter than the image
// names it for reads its tail as holes.
func entryOf(shas []Sha, j int) Sha {
	if j < len(shas) {
		return shas[j]
	}
	return Sha{}
}

// Get returns block blk's sha, loading its segment if no mount of the host
// has it. It holds no lock while it loads.
func (m *ImageMap) Get(ctx context.Context, blk int64) (Sha, error) {
	if blk < 0 || blk >= m.NBlocks() {
		return Sha{}, nil
	}
	i, j := int(blk/SegmentBlocks), int(blk%SegmentBlocks)
	s := &m.segs[i]
	if p := s.own.Load(); p != nil {
		return (*p)[j], nil
	}
	if s.sha == "" || j >= s.n {
		return Sha{}, nil
	}
	if h := s.held.Load(); h != nil {
		return entryOf(*h, j), nil
	}
	shas, _, err := m.stored(ctx, i, true)
	if err != nil {
		return Sha{}, err
	}
	return entryOf(shas, j), nil
}

// Peek returns block blk's sha when it is known without a load: ok is false
// when its segment is not in memory.
func (m *ImageMap) Peek(blk int64) (Sha, bool) {
	if blk < 0 || blk >= m.NBlocks() {
		return Sha{}, true
	}
	i, j := int(blk/SegmentBlocks), int(blk%SegmentBlocks)
	s := &m.segs[i]
	if p := s.own.Load(); p != nil {
		return (*p)[j], true
	}
	if s.sha == "" || j >= s.n {
		return Sha{}, true
	}
	if h := s.held.Load(); h != nil {
		return entryOf(*h, j), true
	}
	shas, ok, _ := m.stored(nil, i, false)
	if !ok {
		return Sha{}, false
	}
	return entryOf(shas, j), true
}

// at is Peek for a block whose segment the caller holds (Pin, Own): a
// segment not in memory is a bug, and panics.
func (m *ImageMap) at(blk int64) Sha {
	s, ok := m.Peek(blk)
	if !ok {
		panic(fmt.Sprintf("vold: map block %d read before its segment was loaded", blk))
	}
	return s
}

// segsOf lists the distinct segments of blks.
func segsOf(blks []int64, nb int64) []int {
	seen := map[int]bool{}
	var out []int
	for _, b := range blks {
		if b < 0 || b >= nb {
			continue
		}
		if i := int(b / SegmentBlocks); !seen[i] {
			seen[i] = true
			out = append(out, i)
		}
	}
	return out
}

// mapPins holds the entries of some segments of a map in memory: reading
// them through it never loads, whatever the cache evicts meanwhile.
type mapPins struct {
	m    *ImageMap
	segs map[int][]Sha
	held []*segEntry // cache entries kept from eviction until release
}

// release lets the cache evict the pinned segments again.
func (p *mapPins) release() {
	for _, e := range p.held {
		e.pins.Add(-1)
	}
	p.held = nil
}

// Pin loads the segments of blks (in parallel, without a lock) and holds
// them: a caller about to take a lock reads them through the pins.
func (m *ImageMap) Pin(ctx context.Context, blks []int64) (*mapPins, error) {
	return m.pinSegs(ctx, segsOf(blks, m.NBlocks()))
}

// PinRange pins the segments of blocks [b0, b1].
func (m *ImageMap) PinRange(ctx context.Context, b0, b1 int64) (*mapPins, error) {
	b0, b1 = max(b0, 0), min(b1, m.NBlocks()-1)
	var segs []int
	for i := b0 / SegmentBlocks; b0 <= b1 && i <= b1/SegmentBlocks; i++ {
		segs = append(segs, int(i))
	}
	return m.pinSegs(ctx, segs)
}

func (m *ImageMap) pinSegs(ctx context.Context, segs []int) (*mapPins, error) {
	p := &mapPins{m: m, segs: make(map[int][]Sha, len(segs))}
	var mu sync.Mutex
	err := forEachSeg(ctx, segs, func(i int) error {
		s := &m.segs[i]
		var shas []Sha
		if o := s.own.Load(); o != nil {
			shas = *o
		} else if h := s.held.Load(); h != nil {
			shas = *h
		} else if s.sha != "" {
			if m.src == nil {
				return fmt.Errorf("vold: map segment %.12s has no source", s.sha)
			}
			// Pinned as the load starts: the cache cannot evict it between
			// the load and the pin.
			got, e, err := m.src.cache.load(ctx, m.src.org, s.sha, s.n, m.src.fetch, true)
			if err != nil {
				return err
			}
			shas = got
			mu.Lock()
			p.held = append(p.held, e)
			mu.Unlock()
		}
		mu.Lock()
		p.segs[i] = shas
		mu.Unlock()
		return nil
	})
	if err != nil {
		p.release()
		return nil, err
	}
	return p, nil
}

// at is block blk's sha. A block of a segment not pinned is read as Peek
// reads it, and ok is false when that needs a load.
func (p *mapPins) at(blk int64) (Sha, bool) {
	if blk < 0 || blk >= p.m.NBlocks() {
		return Sha{}, true
	}
	shas, ok := p.segs[int(blk/SegmentBlocks)]
	if !ok {
		return p.m.Peek(blk)
	}
	if j := int(blk % SegmentBlocks); j < len(shas) {
		return shas[j], true
	}
	return Sha{}, true
}

// must is at for a block the caller pinned: anything else panics.
func (p *mapPins) must(blk int64) Sha {
	s, ok := p.at(blk)
	if !ok {
		panic(fmt.Sprintf("vold: map block %d read outside its pins", blk))
	}
	return s
}

// forEachSeg runs fn on each segment, 32 at a time, and returns the first
// error.
func forEachSeg(ctx context.Context, segs []int, fn func(i int) error) error {
	if len(segs) == 1 {
		return safely(func() error { return fn(segs[0]) })
	}
	var wg sync.WaitGroup
	var first atomic.Pointer[error]
	sem := make(chan struct{}, 32)
	for _, i := range segs {
		if first.Load() != nil || ctx.Err() != nil {
			break
		}
		sem <- struct{}{}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			if err := safely(func() error { return fn(i) }); err != nil {
				first.CompareAndSwap(nil, &err)
			}
		}()
	}
	wg.Wait()
	if e := first.Load(); e != nil {
		return *e
	}
	return ctx.Err()
}

// Hold loads the segments of blks and keeps them with the map for its life:
// at reads them without a load. A commit holds its dirty blocks' segments of
// its base; the base is replaced once the commit lands.
func (m *ImageMap) Hold(ctx context.Context, blks []int64) error {
	pins, err := m.Pin(ctx, blks)
	if err != nil {
		return err
	}
	defer pins.release()
	for i, shas := range pins.segs {
		s := &m.segs[i]
		if s.own.Load() == nil && s.sha != "" && s.held.Load() == nil {
			sh := shas
			s.held.Store(&sh)
		}
	}
	return nil
}

// Own loads and copies into the map the segments of blks, so that Set can
// change them, from parallel workers too.
func (m *ImageMap) Own(ctx context.Context, blks []int64) error {
	segs := segsOf(blks, m.NBlocks())
	pins, err := m.pinSegs(ctx, segs)
	if err != nil {
		return err
	}
	defer pins.release()
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, i := range segs {
		m.ownLocked(i, pins.segs[i])
	}
	return nil
}

// ownLocked makes segment i the map's own, from stored (its stored
// entries; nil for a hole segment). Under m.mu.
func (m *ImageMap) ownLocked(i int, stored []Sha) {
	s := &m.segs[i]
	if p := s.own.Load(); p != nil && s.sealed.Load() == nil {
		return
	}
	own := make([]Sha, segLenOf(m.NBlocks(), i))
	if p := s.own.Load(); p != nil {
		// Sealed: its entries may be shared with the cache now.
		copy(own, *p)
		s.srcNZ = countNonZero(*p)
		s.sha, s.n = *s.sealed.Load(), len(*p)
		s.sealed.Store(nil)
	} else {
		copy(own, stored)
		s.srcNZ = countNonZero(stored)
	}
	s.own.Store(&own)
}

// Set sets block blk's sha. Its segment must be owned (Own) unless it is a
// hole or in memory and the caller is the only writer.
func (m *ImageMap) Set(blk int64, sha Sha) {
	i, j := int(blk/SegmentBlocks), int(blk%SegmentBlocks)
	s := &m.segs[i]
	if p := s.own.Load(); p != nil && s.sealed.Load() == nil {
		(*p)[j] = sha
		return
	}
	m.mu.Lock()
	if p := s.own.Load(); p == nil || s.sealed.Load() != nil {
		var stored []Sha
		if p == nil && s.sha != "" {
			got, ok, _ := m.stored(nil, i, false)
			if !ok {
				m.mu.Unlock()
				panic(fmt.Sprintf("vold: map block %d set before its segment was loaded", blk))
			}
			stored = got
		}
		m.ownLocked(i, stored)
	}
	m.mu.Unlock()
	(*s.own.Load())[j] = sha
}

// Clone copies the map (copy-on-write base for a commit): the segments it
// owns are copied, the others stay names.
func (m *ImageMap) Clone() *ImageMap {
	c := &ImageMap{SizeBytes: m.SizeBytes, FS: m.FS, src: m.src, segs: make([]mapSeg, len(m.segs)), nonZero: m.nonZero}
	for i := range m.segs {
		s, d := &m.segs[i], &c.segs[i]
		d.sha, d.n, d.srcNZ = s.sha, s.n, s.srcNZ
		d.hint.Store(s.hint.Load())
		if sh := s.sealed.Load(); sh != nil {
			// Its entries are a stored segment's now (Describe put them in
			// the cache): read through it like any other.
			d.sha, d.n = *sh, len(*s.own.Load())
			if *sh == "" {
				d.n = 0
			}
			d.hint.Store(0)
			continue
		}
		if p := s.own.Load(); p != nil {
			own := append([]Sha(nil), *p...)
			d.own.Store(&own)
		}
	}
	return c
}

// growTo extends the map to size bytes (rounded up to whole blocks) with
// holes, and reports whether it grew. A segment that held fewer blocks than
// it does now reads the rest as holes, and Describe encodes it again. Never
// shrinks.
func (m *ImageMap) growTo(size int64) bool {
	nb := (size + BlockSize - 1) / BlockSize
	old := m.NBlocks()
	if nb <= old {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.SizeBytes = nb * BlockSize
	for len(m.segs) < nSegs(nb) {
		m.segs = append(m.segs, mapSeg{})
	}
	if old%SegmentBlocks != 0 {
		last := int(old / SegmentBlocks)
		s := &m.segs[last]
		if p := s.own.Load(); p != nil {
			own := make([]Sha, segLenOf(nb, last))
			copy(own, *p)
			if sh := s.sealed.Load(); sh != nil {
				s.sha, s.n, s.srcNZ = *sh, len(*p), countNonZero(*p)
				s.sealed.Store(nil)
			}
			s.own.Store(&own)
		}
	}
	return true
}

func countNonZero(shas []Sha) int {
	n := 0
	for _, s := range shas {
		if !s.IsZero() {
			n++
		}
	}
	return n
}

// Describe rebuilds the descriptor for m, encoding the segments it owns and
// those whose stored segment is shorter than the image now is; every other
// segment keeps its sha unloaded. It returns the segment bodies to upload
// keyed by segment index, and marks the owned segments sealed: their
// entries are the cache's from now on (seal).
func (m *ImageMap) Describe(ctx context.Context) (*ImageDesc, map[int][]byte, error) {
	nb := m.NBlocks()
	nseg := nSegs(nb)
	d := &ImageDesc{V: 1, BlockSize: BlockSize, SizeBytes: m.SizeBytes, SegmentBlocks: SegmentBlocks, Segments: make([]*string, nseg), FS: m.FS}
	if d.FS.Type == "" {
		d.FS = ImageFS{Type: "ext4", BlockSize: 4096}
	}
	// Short stored segments are owned first: the image grew past them.
	var short []int64
	for i := range m.segs {
		s := &m.segs[i]
		if s.own.Load() == nil && s.sha != "" && s.n != segLenOf(nb, i) {
			short = append(short, int64(i)*SegmentBlocks)
		}
	}
	if len(short) > 0 {
		if err := m.Own(ctx, short); err != nil {
			return nil, nil, err
		}
	}
	nonZero := m.nonZero
	if nonZero < 0 {
		n, err := m.countAll(ctx)
		if err != nil {
			return nil, nil, err
		}
		nonZero = n
	}
	bodies := map[int][]byte{}
	for i := 0; i < nseg; i++ {
		s := &m.segs[i]
		p := s.own.Load()
		if p == nil {
			if s.sha != "" {
				h := s.sha
				d.Segments[i] = &h
			}
			continue
		}
		if sh := s.sealed.Load(); sh != nil {
			if *sh != "" {
				h := *sh
				d.Segments[i] = &h
			}
			continue
		}
		// nonZero counted this segment as srcNZ (named, or countAll).
		nz := countNonZero(*p)
		nonZero += int64(nz - s.srcNZ)
		if nz == 0 {
			continue
		}
		body := EncodeSegment(*p)
		h := sum(body).String()
		d.Segments[i] = &h
		bodies[i] = body
	}
	d.NonZeroBlocks = nonZero
	return d, bodies, nil
}

// countAll counts the blocks with data of every segment, loading the
// stored ones (32 at a time): the descriptor's own count is not trusted.
func (m *ImageMap) countAll(ctx context.Context) (int64, error) {
	var segs []int
	for i := range m.segs {
		segs = append(segs, i)
	}
	var total atomic.Int64
	err := forEachSeg(ctx, segs, func(i int) error {
		s := &m.segs[i]
		if p := s.own.Load(); p != nil {
			if s.sealed.Load() == nil {
				// Counted by Describe from the owned entries (srcNZ is
				// taken as 0 here, so the delta is the whole count).
				total.Add(int64(s.srcNZ))
				return nil
			}
			total.Add(int64(countNonZero(*p)))
			return nil
		}
		if s.sha == "" {
			return nil
		}
		shas, _, err := m.stored(ctx, i, true)
		if err != nil {
			return err
		}
		total.Add(int64(m.src.cache.nonZero(m.src.org, s.sha, shas)))
		return nil
	})
	return total.Load(), err
}

// seal records what Describe encoded, once the bodies are durable on this
// host: each owned segment it named is put in the cache under its sha, and
// later Clones read it there. A body that could not be written stays the
// map's own. d is Describe's descriptor.
func (m *ImageMap) seal(d *ImageDesc, stored map[int]bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for i := range m.segs {
		s := &m.segs[i]
		p := s.own.Load()
		if p == nil || s.sealed.Load() != nil {
			continue
		}
		h := ""
		if d.Segments[i] != nil {
			if !stored[i] || m.src == nil {
				continue
			}
			h = *d.Segments[i]
			m.src.cache.put(m.src.org, h, *p)
		}
		s.sealed.Store(&h)
	}
	// d.NonZeroBlocks counts every segment as Describe found it: one still
	// owned (its body not stored) counts its entries from now on.
	for i := range m.segs {
		s := &m.segs[i]
		if p := s.own.Load(); p != nil && s.sealed.Load() == nil {
			s.srcNZ = countNonZero(*p)
		}
	}
	m.nonZero = d.NonZeroBlocks
}

// segmentShas lists the stored segments the map reads through and the ones
// Describe sealed: the segments this host must keep on disk for it.
func (m *ImageMap) segmentShas(add func(sha string)) {
	for i := range m.segs {
		s := &m.segs[i]
		if s.sha != "" {
			add(s.sha)
		}
		if sh := s.sealed.Load(); sh != nil && *sh != "" {
			add(*sh)
		}
	}
}

// ---- segment cache ----

// segCacheBytes bounds the decoded segments the host keeps in memory beyond
// those a caller holds: 8192 segments, the maps of 32 TiB of images. An
// evicted segment is read again from its file under <DataDir>/maps.
const segCacheBytes = 1 << 30

// segFetchTimeout bounds one try of a segment's fetch. A load tries again,
// backing off, for as long as anyone waits for it, as a block fetch does: a
// guest read waits on its own deadline (guestReadTimeout; none on a root
// disk), never on the store's.
const segFetchTimeout = 2 * time.Minute

// segRetryMax caps the wait between a segment fetch's tries.
const segRetryMax = 5 * time.Second

// errSegCorrupt marks a segment that cannot be right whatever is tried
// again: it does not hash to its name, does not decode, or overruns the
// image.
var errSegCorrupt = errors.New("vold: map segment corrupt")

type segKey struct {
	org string
	sha string
}

type segEntry struct {
	done chan struct{} // closed once shas or err is set
	shas []Sha
	nz   atomic.Int64 // non-zero entries + 1; 0 = not counted
	err  error
	used atomic.Bool  // CLOCK reference bit
	pins atomic.Int32 // callers holding it in memory (mapPins): never evicted
	// waiters are the loads waiting for it to be filled: its fetch tries
	// again while there are any.
	waiters atomic.Int32
}

// segCache is the host's decoded map segments by (org, sha), shared by every
// mount of the host. Segments are immutable, so an entry never goes stale;
// a load of a segment already loading waits for that one (whoever started
// it may give up: the load runs on its own). Entries over the budget are
// evicted by CLOCK; a caller still holding an evicted entry's slice keeps
// reading it.
type segCache struct {
	m      sync.Map // segKey -> *segEntry
	mu     sync.Mutex
	ring   []segKey
	hand   int
	bytes  int64
	budget int64
	loads  atomic.Int64 // segments loaded (for tests and logs)
}

func newSegCache(budget int64) *segCache { return &segCache{budget: budget} }

func (c *segCache) peek(org, sha string) ([]Sha, bool) {
	v, ok := c.m.Load(segKey{org, sha})
	if !ok {
		return nil, false
	}
	e := v.(*segEntry)
	select {
	case <-e.done:
	default:
		return nil, false
	}
	if e.err != nil {
		return nil, false
	}
	if !e.used.Load() {
		e.used.Store(true)
	}
	return e.shas, true
}

// load returns segment sha's entries (at most n: a shorter segment's tail
// reads as holes), loading it with fetch if no caller has. pin holds the
// entry in memory from before the load (release with pins.Add(-1)). The
// fetch tries again while anyone waits; a waiter returns on its own
// context. A load that failed is forgotten, so the next caller starts again.
func (c *segCache) load(ctx context.Context, org, sha string, n int, fetch func(context.Context, string) ([]byte, error), pin bool) ([]Sha, *segEntry, error) {
	if ctx == nil {
		return nil, nil, errors.New("vold: segment load without a context")
	}
	k := segKey{org, sha}
	for {
		var e *segEntry
		start := false
		if v, ok := c.m.Load(k); ok {
			e = v.(*segEntry)
		} else {
			v, loaded := c.m.LoadOrStore(k, &segEntry{done: make(chan struct{})})
			e, start = v.(*segEntry), !loaded
		}
		if pin {
			e.pins.Add(1)
		}
		unpin := func() {
			if pin {
				e.pins.Add(-1)
			}
		}
		e.waiters.Add(1)
		if start {
			// Detached from this caller: the next one waiting must not see
			// its cancellation.
			go c.fill(context.WithoutCancel(ctx), k, e, fetch)
		}
		select {
		case <-e.done:
		case <-ctx.Done():
		}
		e.waiters.Add(-1)
		select {
		case <-e.done:
		default:
			unpin()
			return nil, nil, ctx.Err()
		}
		if e.err != nil {
			unpin()
			if errors.Is(e.err, errSegCorrupt) || errors.Is(e.err, ErrStoreDisabled) || ctx.Err() != nil {
				return nil, nil, e.err
			}
			// Its fetch stopped as its last waiter left, just as this one
			// came: start again.
			continue
		}
		if len(e.shas) > n {
			unpin()
			return nil, nil, fmt.Errorf("%w: %s holds %d blocks, the image names it for %d", errSegCorrupt, sha, len(e.shas), n)
		}
		e.used.Store(true)
		return e.shas, e, nil
	}
}

// fill fetches e, trying again (backing off) while anyone waits for it.
func (c *segCache) fill(ctx context.Context, k segKey, e *segEntry, fetch func(context.Context, string) ([]byte, error)) {
	var err error
	for try := 0; ; try++ {
		err = safely(func() error { return c.fetchOnce(ctx, k, e, fetch) })
		if err == nil || errors.Is(err, errSegCorrupt) || errors.Is(err, ErrStoreDisabled) || e.waiters.Load() == 0 {
			break
		}
		time.Sleep(min(250*time.Millisecond<<min(try, 5), segRetryMax))
		if e.waiters.Load() == 0 {
			break
		}
	}
	if err != nil {
		e.err = err
		c.m.CompareAndDelete(k, e)
		close(e.done)
		return
	}
	c.loads.Add(1)
	close(e.done)
	c.admit(k, int64(len(e.shas))*32)
}

// fetchOnce is one try of a segment's fetch.
func (c *segCache) fetchOnce(ctx context.Context, k segKey, e *segEntry, fetch func(context.Context, string) ([]byte, error)) error {
	if fetch == nil {
		return fmt.Errorf("%w: %.12s cannot be loaded here", errSegCorrupt, k.sha)
	}
	ctx, cancel := context.WithTimeout(ctx, segFetchTimeout)
	defer cancel()
	body, err := fetch(ctx, k.sha)
	if err != nil {
		return err
	}
	if got := sum(body).String(); got != k.sha {
		return fmt.Errorf("%w: %s hashes to %s", errSegCorrupt, k.sha, got)
	}
	shas, err := DecodeSegment(body)
	if err != nil {
		return fmt.Errorf("%w: %s: %v", errSegCorrupt, k.sha, err)
	}
	e.shas = shas
	return nil
}

// put enters a segment this host encoded (a commit's), so that the next
// reader does not load what it already has. shas must not change again.
func (c *segCache) put(org, sha string, shas []Sha) {
	k := segKey{org, sha}
	e := &segEntry{done: make(chan struct{}), shas: shas}
	close(e.done)
	if _, loaded := c.m.LoadOrStore(k, e); !loaded {
		c.admit(k, int64(len(shas))*32)
	}
}

// nonZero is the count of a stored segment's blocks with data, kept with
// its entry.
func (c *segCache) nonZero(org, sha string, shas []Sha) int {
	v, ok := c.m.Load(segKey{org, sha})
	if !ok {
		return countNonZero(shas)
	}
	e := v.(*segEntry)
	if n := e.nz.Load(); n > 0 {
		return int(n - 1)
	}
	n := countNonZero(shas)
	e.nz.Store(int64(n) + 1)
	return n
}

// admit counts a new entry and evicts entries not used since the hand last
// passed them until the cache is within its budget.
func (c *segCache) admit(k segKey, size int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ring = append(c.ring, k)
	c.bytes += size
	for scanned := 0; c.bytes > c.budget && len(c.ring) > 1 && scanned < 2*len(c.ring); scanned++ {
		if c.hand >= len(c.ring) {
			c.hand = 0
		}
		vk := c.ring[c.hand]
		v, ok := c.m.Load(vk)
		if !ok {
			c.ring = append(c.ring[:c.hand], c.ring[c.hand+1:]...)
			continue
		}
		e := v.(*segEntry)
		select {
		case <-e.done:
		default:
			c.hand++
			continue
		}
		if vk == k || e.pins.Load() > 0 || e.used.Swap(false) {
			c.hand++
			continue
		}
		c.m.Delete(vk)
		c.bytes -= int64(len(e.shas)) * 32
		c.ring = append(c.ring[:c.hand], c.ring[c.hand+1:]...)
	}
}

// resident is the number of segments in memory and their bytes.
func (c *segCache) resident() (n int, bytes int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.ring), c.bytes
}

// resident is segment i's entries when they are in memory, without a load
// (nil for a segment of holes; a stored segment may be shorter than the
// image names it for, its tail holes).
func (m *ImageMap) resident(i int) ([]Sha, bool) {
	s := &m.segs[i]
	if p := s.own.Load(); p != nil {
		return *p, true
	}
	if s.sha == "" {
		return nil, true // all holes
	}
	if h := s.held.Load(); h != nil {
		return *h, true
	}
	shas, ok, _ := m.stored(nil, i, false)
	return shas, ok
}

type noSegLoadKey struct{}

// withoutSegLoads marks ctx as a caller that must not load a map segment (it
// holds locks, and loading its segments first failed with err): a read
// through it that needs one fails with err instead.
func withoutSegLoads(ctx context.Context, err error) context.Context {
	return context.WithValue(ctx, noSegLoadKey{}, err)
}

// getFor is Get for ctx: a segment not in memory fails a caller marked
// withoutSegLoads instead of being loaded.
func (m *ImageMap) getFor(ctx context.Context, blk int64) (Sha, error) {
	if err, _ := ctx.Value(noSegLoadKey{}).(error); err != nil {
		if s, ok := m.Peek(blk); ok {
			return s, nil
		}
		return Sha{}, err
	}
	return m.Get(ctx, blk)
}

// holeSeg reports whether segment i is all holes, without a load.
func (m *ImageMap) holeSeg(i int) bool {
	s := &m.segs[i]
	return s.sha == "" && s.own.Load() == nil
}
