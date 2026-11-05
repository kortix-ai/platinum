//go:build linux

package vold

import (
	"container/list"
	"context"
	"errors"
	"io/fs"
	"log"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

// Volume format 3: packed blocks (volimg/locator.go).
//
// A format 3 commit stores its changed blocks whole, in packs, in block
// order, and writes a locator per changed map segment: where each of the
// segment's blocks sits in a pack. A format 3 mount that misses a block in
// L1 (and the L2) asks its segment's locator, reads the block's frame with
// one ranged GET, and starts reading the rest of that pack's blocks the
// image still names in the background (packAhead), so a cold walk of a big
// volume costs about one round trip per pack instead of one per block. Those
// reads go through L1's single flight: a guest read of a block the pack read
// is bringing waits for it instead of asking the store again.
//
// A locator is a hint. Each block read through it is verified against the
// sha the map names, and any failure (no locator, an entry that names
// another block, a pack that is gone, a bad frame) reads the block through
// its recipe or whole object, as every other format does.

// FormatPacked is the volume format of packed blocks (volimg.FormatPacked).
const FormatPacked = 3

// LocEntry is where one block of a segment is stored: the frame of Stored
// bytes at Off in Pack, which decodes to the whole block. A zero Pack: the
// locator does not place it.
type LocEntry struct {
	Pack   Sha
	Off    uint64
	Stored uint32
}

func (e LocEntry) known() bool { return !e.Pack.IsZero() }

// ref is the entry as the chunk ref of block sha.
func (e LocEntry) ref(sha Sha) ChunkRef {
	return ChunkRef{Sha: sha, Pack: e.Pack, Off: e.Off, Stored: e.Stored, FrameRaw: BlockSize, Raw: BlockSize}
}

// locEntryOf is the entry of a whole-block chunk ref.
func locEntryOf(r ChunkRef) (LocEntry, bool) {
	if r.Pack.IsZero() || r.At != 0 || r.Raw != BlockSize || r.FrameRaw != BlockSize || r.Stored == 0 {
		return LocEntry{}, false
	}
	return LocEntry{Pack: r.Pack, Off: r.Off, Stored: r.Stored}, true
}

// Locator places the blocks of one map segment, by position in it.
type Locator struct {
	Entries []LocEntry
}

func (l *Locator) at(i int64) LocEntry {
	if l == nil || i < 0 || i >= int64(len(l.Entries)) {
		return LocEntry{}
	}
	return l.Entries[i]
}

// PackStore is what format 3 needs of the store.
type PackStore interface {
	// GetLocator returns segment seg's locator; an fs.ErrNotExist error
	// when it has none.
	GetLocator(ctx context.Context, org string, seg Sha) (*Locator, error)
	PutLocator(ctx context.Context, org string, seg Sha, l *Locator) error
	// ReadBlocks reads whole blocks out of packs (refs as LocEntry.ref
	// makes them), each verified; a pack that is gone is an fs.ErrNotExist
	// error and is never brought back from the trash.
	ReadBlocks(ctx context.Context, org string, refs []ChunkRef) ([][]byte, error)
}

// Bounds of the packed reads.
const (
	// packGroup: blocks per background request (4 MiB): a pack's rest is
	// read as a few requests at once, so the blocks a guest asks for next
	// arrive about as soon as a lone GET of one would.
	packGroup = 4
	// packAheadAgain: a pack read ahead is not read ahead again for this
	// long (its blocks are in L1, or were evicted for good reason).
	packAheadAgain = 2 * time.Minute
	// locatorCacheMax: decoded locators kept per daemon, the host's one
	// cache of them (the store keeps none; each ~4096 entries of 48 bytes:
	// about 100 MiB at most, some 2 TiB of image).
	locatorCacheMax = 512
	// warmLocatorsPerMount: a mount's locator reads at once when it opens.
	warmLocatorsPerMount = 16
)

// packAheadSem bounds the packs read ahead at once, host-wide: each holds
// at most a pack's blocks (16 MiB) in flight, so 16 of them are 256 MiB.
var packAheadSem = make(chan struct{}, envInt("VOLD_PACK_AHEAD", 16))

// packed reports whether a mount of this format reads through locators.
func (d *Daemon) packed(format int) bool { return format == FormatPacked && d.cfg.Packs != nil }

// packState is the daemon's format 3 read state.
type packState struct {
	mu    sync.Mutex
	locs  map[string]*list.Element
	lru   *list.List
	ahead map[string]time.Time
	hits  map[string]packHit

	Reads, Blocks, Fallbacks, Ahead, AheadBlocks atomic.Int64
	logged, statAt                               atomic.Int64
}

type packHit struct {
	blk int64
	at  time.Time
}

// packHitWindow: two cold reads of one pack this close start its readahead.
const packHitWindow = time.Minute

type locItem struct {
	k string
	l *Locator
}

func (p *packState) init() {
	if p.locs == nil {
		p.locs, p.lru, p.ahead, p.hits = map[string]*list.Element{}, list.New(), map[string]time.Time{}, map[string]packHit{}
	}
}

// cachedLocator reports whether seg's locator is in the cache.
func (d *Daemon) cachedLocator(org string, seg Sha) bool {
	p := &d.packs
	p.mu.Lock()
	defer p.mu.Unlock()
	_, ok := p.locs[org+"/"+seg.String()]
	return ok
}

// locator returns the locator of seg, or nil when there is none or it
// cannot be read (the reads then go through recipes).
func (d *Daemon) locator(ctx context.Context, org string, seg Sha) *Locator {
	k := org + "/" + seg.String()
	p := &d.packs
	p.mu.Lock()
	p.init()
	if e, ok := p.locs[k]; ok {
		p.lru.MoveToFront(e)
		l := e.Value.(locItem).l
		p.mu.Unlock()
		return l
	}
	p.mu.Unlock()
	l, err := d.cfg.Packs.GetLocator(ctx, org, seg)
	if err != nil {
		if !errors.Is(err, fs.ErrNotExist) && ctx.Err() == nil {
			d.packLog("locator %s: %v", seg, err)
		}
		return nil
	}
	p.mu.Lock()
	if _, ok := p.locs[k]; !ok {
		p.locs[k] = p.lru.PushFront(locItem{k, l})
		for p.lru.Len() > locatorCacheMax {
			e := p.lru.Back()
			p.lru.Remove(e)
			delete(p.locs, e.Value.(locItem).k)
		}
	}
	p.mu.Unlock()
	return l
}

// rememberLocator caches a locator this host just wrote.
func (d *Daemon) rememberLocator(org string, seg Sha, l *Locator) {
	k := org + "/" + seg.String()
	p := &d.packs
	p.mu.Lock()
	defer p.mu.Unlock()
	p.init()
	if e, ok := p.locs[k]; ok {
		p.lru.Remove(e)
	}
	p.locs[k] = p.lru.PushFront(locItem{k, l})
	for p.lru.Len() > locatorCacheMax {
		e := p.lru.Back()
		p.lru.Remove(e)
		delete(p.locs, e.Value.(locItem).k)
	}
}

// packStats logs the format 3 read counters at most every 30 s.
func (d *Daemon) packStats() {
	now := time.Now().Unix()
	last := d.packs.statAt.Load()
	if now-last < 30 || !d.packs.statAt.CompareAndSwap(last, now) {
		return
	}
	p := &d.packs
	log.Printf("[vold] packed reads: requests=%d demand_blocks=%d ahead_packs=%d ahead_blocks=%d fallbacks=%d",
		p.Reads.Load(), p.Blocks.Load(), p.Ahead.Load(), p.AheadBlocks.Load(), p.Fallbacks.Load())
}

// packLog logs at most once a second.
func (d *Daemon) packLog(format string, a ...any) {
	now := time.Now().Unix()
	if last := d.packs.logged.Load(); last != now && d.packs.logged.CompareAndSwap(last, now) {
		log.Printf("[vold] packed: "+format, a...)
	}
}

// segLocator is the locator of the segment that holds blk in base, with the
// segment's first block; nil when base does not know the segment's sha.
func (d *Daemon) segLocator(ctx context.Context, org string, base *ImageMap, blk int64) (*Locator, int64) {
	seg := blk / SegmentBlocks
	if base == nil || seg >= int64(len(base.segShas)) || base.segShas[seg] == nil {
		return nil, 0
	}
	s, err := ParseSha(*base.segShas[seg])
	if err != nil {
		return nil, 0
	}
	return d.locator(ctx, org, s), seg * SegmentBlocks
}

// warmLocators reads the locators of base's segments into the cache, a few
// at once, so a mount's first cold reads do not each wait for one. Each read
// also takes one of the host's metadata prefetch slots (metaSem), so the
// mounts opening together share that bound instead of each sending
// warmLocatorsPerMount; a locator already cached costs nothing.
func (d *Daemon) warmLocators(org string, base *ImageMap) {
	if base == nil {
		return
	}
	ctx, cancel := context.WithTimeout(d.lane(d.ctx, "ra/locs/"+org), time.Minute)
	defer cancel()
	sem := make(chan struct{}, warmLocatorsPerMount)
	var wg sync.WaitGroup
	defer wg.Wait()
	for i := range base.segShas {
		if base.segShas[i] == nil {
			continue
		}
		if s, err := ParseSha(*base.segShas[i]); err != nil || d.cachedLocator(org, s) {
			continue
		}
		sem <- struct{}{}
		if d.metaSem != nil {
			select {
			case d.metaSem <- struct{}{}:
			case <-ctx.Done():
				<-sem
				return
			}
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			if d.metaSem != nil {
				defer func() { <-d.metaSem }()
			}
			_ = safely(func() error {
				d.segLocator(ctx, org, base, int64(i)*SegmentBlocks)
				return nil
			})
		}()
	}
}

// fetchAt is the L1 fetch of block blk (sha) of base for a format 3 mount:
// the L2 when the policy has it and it holds the block, else the block's
// pack through its locator, else the recipe or whole block (d.fetch). The
// first read of a pack reads the rest of it ahead.
func (d *Daemon) fetchAt(org string, base *ImageMap, blk int64, sha Sha, useL2 bool) func(context.Context) ([]byte, error) {
	h := sha.String()
	return func(ctx context.Context) ([]byte, error) {
		if blk < 0 || blk >= int64(len(base.Blocks)) || base.Blocks[blk] != sha {
			return d.fetch(ctx, org, h, useL2)
		}
		if useL2 && d.l2.c != nil {
			if b, err := d.l2.get(ctx, org, h); err == nil {
				return b, nil
			}
		}
		loc, lo := d.segLocator(ctx, org, base, blk)
		e := loc.at(blk - lo)
		if !e.known() {
			return d.fetch(ctx, org, h, useL2)
		}
		got, err := d.cfg.Packs.ReadBlocks(ctx, org, []ChunkRef{e.ref(sha)})
		if err != nil || len(got) != 1 || len(got[0]) != BlockSize {
			d.packs.Fallbacks.Add(1)
			if err != nil && ctx.Err() == nil {
				d.packLog("block %d (%s) from pack %s: %v; reading its recipe", blk, h, e.Pack, err)
			}
			return d.fetch(ctx, org, h, useL2)
		}
		d.packs.Reads.Add(1)
		d.packs.Blocks.Add(1)
		d.packAhead(org, base, loc, lo, e.Pack, blk)
		d.packStats()
		return got[0], nil
	}
}

// readBlockAt reads p at off within block blk (sha) of base through L1,
// through the block's pack for a format 3 mount (fetchAt).
func (d *Daemon) readBlockAt(ctx context.Context, org string, base *ImageMap, blk int64, sha Sha, p []byte, off int64, useL2 bool, format int) (bool, error) {
	d.hintBase(org, base, format)
	if !d.packed(format) {
		return d.readBlock(ctx, org, sha, p, off, useL2)
	}
	return d.l1.ReadAt(ctx, org, sha.String(), p, off, d.fetchAt(org, base, blk, sha, useL2))
}

// ensureAt makes block blk (sha) of base present in L1, through its pack for
// a format 3 mount. raw is set when this call fetched it.
func (d *Daemon) ensureAt(ctx context.Context, org string, base *ImageMap, blk int64, sha Sha, useL2 bool, format int, fallback func(context.Context) ([]byte, error)) ([]byte, error) {
	d.hintBase(org, base, format)
	if !d.packed(format) {
		return d.l1.Ensure(ctx, org, sha.String(), fallback)
	}
	return d.l1.Ensure(ctx, org, sha.String(), d.fetchAt(org, base, blk, sha, useL2))
}

// packAhead reads, in the background, the blocks of pack that the segment
// of base starting at lo still names, but skip and those already in L1. It
// takes one readahead slot for the whole pack, and gives up when there is
// none, when the cache stops admitting, or when the pack was read ahead a
// moment ago.
func (d *Daemon) packAhead(org string, base *ImageMap, loc *Locator, lo int64, pack Sha, skip int64) {
	if loc == nil || !d.l1.admits() {
		return
	}
	k := org + "/" + pack.String()
	p := &d.packs
	p.mu.Lock()
	p.init()
	if t, ok := p.ahead[k]; ok && time.Since(t) < packAheadAgain {
		p.mu.Unlock()
		return
	}
	if len(p.ahead) > 1<<16 {
		p.ahead = map[string]time.Time{}
	}
	// The first block read out of a pack reads only itself: a scattered
	// reader (small files all over a big image) touches each pack once, and
	// reading every pack it touches whole would multiply its traffic by the
	// pack's size. A second distinct block of the same pack within
	// packHitWindow is a reader working through what the pack holds.
	if h, ok := p.hits[k]; !ok || h.blk == skip || time.Since(h.at) > packHitWindow {
		if len(p.hits) > 1<<16 {
			p.hits = map[string]packHit{}
		}
		p.hits[k] = packHit{blk: skip, at: time.Now()}
		p.mu.Unlock()
		return
	}
	delete(p.hits, k)
	p.ahead[k] = time.Now()
	p.mu.Unlock()
	var ws []groupBlock
	seen := map[Sha]bool{}
	for i, e := range loc.Entries {
		blk := lo + int64(i)
		if e.Pack != pack || blk == skip || blk >= int64(len(base.Blocks)) {
			continue
		}
		s := base.Blocks[blk]
		if s.IsZero() || seen[s] || d.l1.Has(org, s.String()) {
			continue
		}
		seen[s] = true
		ws = append(ws, groupBlock{s, e})
	}
	if len(ws) == 0 {
		return
	}
	select {
	case packAheadSem <- struct{}{}:
	default:
		p.mu.Lock()
		delete(p.ahead, k)
		p.mu.Unlock()
		return
	}
	sort.Slice(ws, func(i, j int) bool { return ws[i].e.Off < ws[j].e.Off })
	p.Ahead.Add(1)
	go func() {
		defer func() { <-packAheadSem }()
		ctx := d.lane(d.ctx, "ra/pack/"+org)
		var wg sync.WaitGroup
		for g := 0; g < len(ws); g += packGroup {
			grp := ws[g:min(g+packGroup, len(ws))]
			wg.Add(1)
			go func() {
				defer wg.Done()
				_ = safely(func() error {
					d.readGroup(ctx, org, grp)
					return nil
				})
			}()
		}
		wg.Wait()
	}()
}

// groupBlock is one block of a background pack read.
type groupBlock struct {
	sha Sha
	e   LocEntry
}

// readGroup reads blocks of one pack in one request and puts them in L1
// through its single flight: each block's flight is open while the request
// runs, so a reader of one of them waits for it. A failed request only
// costs the speed: each waiter then fetches the block itself.
func (d *Daemon) readGroup(ctx context.Context, org string, grp []groupBlock) {
	type result struct {
		done chan struct{}
		raw  [][]byte
		err  error
	}
	res := &result{done: make(chan struct{})}
	refs := make([]ChunkRef, len(grp))
	for i, b := range grp {
		refs[i] = b.e.ref(b.sha)
	}
	var wg sync.WaitGroup
	for i, b := range grp {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = d.l1.Ensure(ctx, org, b.sha.String(), func(c context.Context) ([]byte, error) {
				select {
				case <-res.done:
				case <-c.Done():
					return nil, c.Err()
				}
				if res.err != nil {
					return nil, res.err
				}
				return res.raw[i], nil
			})
		}()
	}
	res.raw, res.err = d.cfg.Packs.ReadBlocks(ctx, org, refs)
	if res.err == nil && len(res.raw) != len(refs) {
		res.err = errors.New("vold: pack read returned the wrong count")
	}
	if res.err == nil {
		d.packs.AheadBlocks.Add(int64(len(refs)))
		d.packs.Reads.Add(1)
	} else if ctx.Err() == nil {
		d.packs.Fallbacks.Add(1)
		d.packLog("pack %s read ahead: %v", grp[0].e.Pack, res.err)
	}
	close(res.done)
	wg.Wait()
}

// ---- writing ----

// writeLocators writes the locator of each segment of next that this commit
// changed: its new blocks from placed (where the chunk writer stored them),
// the blocks it kept from the base's locator of the same segment. A block
// neither places is left out (its recipe still finds it). A locator is only
// ever a hint: one that fails to go up costs reads their speed, not the
// commit. It runs after the blocks' recipes are stored, so every entry names
// a pack that is there.
func (m *Mount) writeLocators(ctx context.Context, base, next *ImageMap, desc *ImageDesc, placed map[int64]ChunkRef) (wrote, entries int) {
	d := m.d
	if d.cfg.Packs == nil {
		return 0, 0
	}
	org := m.org()
	nb := int64(len(next.Blocks))
	for s, segp := range desc.Segments {
		if segp == nil || (s < len(base.segShas) && base.segShas[s] != nil && *base.segShas[s] == *segp) {
			continue
		}
		seg, err := ParseSha(*segp)
		if err != nil {
			continue
		}
		lo := int64(s) * SegmentBlocks
		hi := min(lo+SegmentBlocks, nb)
		var baseLoc *Locator
		var baseLo int64
		if lo < int64(len(base.Blocks)) {
			baseLoc, baseLo = d.segLocator(ctx, org, base, lo)
		}
		l := &Locator{Entries: make([]LocEntry, hi-lo)}
		n := 0
		for blk := lo; blk < hi; blk++ {
			sha := next.Blocks[blk]
			if sha.IsZero() {
				continue
			}
			if r, ok := placed[blk]; ok && r.Sha == sha {
				if e, ok := locEntryOf(r); ok {
					l.Entries[blk-lo] = e
					n++
					continue
				}
			}
			if baseLoc != nil && blk < int64(len(base.Blocks)) && base.Blocks[blk] == sha {
				if e := baseLoc.at(blk - baseLo); e.known() {
					l.Entries[blk-lo] = e
					n++
				}
			}
		}
		if n == 0 {
			continue
		}
		// The segment's content may already have a locator (another
		// commit made the same segment): keep every block it places that
		// this one does not, so a locator never loses an entry.
		if old := d.locator(ctx, org, seg); old != nil && len(old.Entries) == len(l.Entries) {
			more := 0
			for i, e := range old.Entries {
				if !l.Entries[i].known() && e.known() {
					l.Entries[i] = e
					more++
				}
			}
			n += more
			if sameLocator(old, l) {
				wrote++
				entries += n
				continue
			}
		}
		if err := d.cfg.Packs.PutLocator(ctx, org, seg, l); err != nil {
			log.Printf("[vold] %s locator of segment %d (%s): %v; its blocks read through their recipes", m.key(), s, seg, err)
			continue
		}
		d.rememberLocator(org, seg, l)
		wrote++
		entries += n
	}
	return wrote, entries
}

func sameLocator(a, b *Locator) bool {
	if len(a.Entries) != len(b.Entries) {
		return false
	}
	for i := range a.Entries {
		if a.Entries[i] != b.Entries[i] {
			return false
		}
	}
	return true
}
