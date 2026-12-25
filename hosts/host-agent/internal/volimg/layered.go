package volimg

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"syscall"
)

// Layered is a writable scratch image over an immutable ImageMap. Writes copy
// the 1 MiB block up into memory; Assign points a whole block at an existing
// sha without moving bytes (block sharing). The gateway and the merge actor
// apply pt-volfs changes to it, then Publish uploads what changed.
//
// A partial write to a stored block does not wait for the block: the bytes
// are kept with the ranges they cover (a pending block), and the stored
// bytes around them are read only when something reads the block or at
// Prepare, where all of them are read at once. A merge writing hundreds of
// small files into the free space of head blocks otherwise read each of
// those blocks one at a time, a store round trip per block.
type Layered struct {
	ctx   context.Context
	st    BlockStore
	org   string
	base  *ImageMap
	limit int64

	mu       sync.Mutex
	dirty    map[int64][]byte
	assigned map[int64]SHA // zero sha: hole
	pending  map[int64]*pendingBlock
	used     int64
	// spill (SpillToStore): past the budget, the blocks written least
	// recently are stored and referenced by sha instead of held. order is
	// the copied-up blocks by their last write, oldest first: an entry whose
	// seq is not last[i] was written again since (it is further back) and is
	// skipped. wgen[i] moves on every change to block i's bytes, so a spill
	// keeps a block only as its bytes were when they were stored.
	spill   bool
	spillMu sync.Mutex
	order   []spillEnt
	last    map[int64]uint64
	oseq    uint64
	wgen    map[int64]uint64
	gen     uint64
	// reads are the stored blocks read on demand, in first-read order (see
	// Reads); warm holds blocks Warm read ahead, by sha.
	reads   []int64
	readSet map[int64]bool
	warmMu  sync.Mutex
	warm    map[SHA]*warmBlock
	// read: while a WarmStream runs, the blocks read on demand before it
	// got to them, which it then skips (read ahead, they were never read).
	read map[SHA]bool

	Fetched atomic.Int64 // blocks read from the store
	Spilled atomic.Int64 // copied-up blocks stored early (SpillToStore)
}

// ErrScratchFull means a single mutation touched more blocks than the scratch
// budget allows.
var ErrScratchFull = errors.New("volimg: scratch image over budget")

// NewLayered opens a scratch image. limit bounds the copied-up bytes held in
// memory (default 1 GiB).
func NewLayered(ctx context.Context, st BlockStore, org string, base *ImageMap, limit int64) *Layered {
	if limit <= 0 {
		limit = 1 << 30
	}
	return &Layered{ctx: ctx, st: st, org: org, base: base, limit: limit,
		dirty: map[int64][]byte{}, assigned: map[int64]SHA{}, pending: map[int64]*pendingBlock{},
		readSet: map[int64]bool{}, warm: map[SHA]*warmBlock{}, wgen: map[int64]uint64{}, last: map[int64]uint64{}}
}

// SpillToStore lets the image hold more copied-up bytes than its budget:
// once it holds spillResident (or its budget, if lower), the blocks written
// least recently are stored (a PUT with claim-on-dedup, as Publish does) and
// referenced by sha, and their memory is freed. A block written again is
// read back. Without it, a write past the budget fails with ErrScratchFull,
// and a merge whose side commit touched more blocks than that failed on
// every attempt, whatever its retries: its inputs never change.
func (l *Layered) SpillToStore() {
	l.mu.Lock()
	l.spill = true
	l.mu.Unlock()
}

// spillResident is the most a spilling image holds in memory. Past it,
// memory buys no correctness, only fewer round trips, and a gateway may run
// several large merges at once inside host-agent.
const spillResident = 512 << 20

// budget is the copied-up bytes the image may hold. Callers hold l.mu.
func (l *Layered) budget() int64 {
	if l.spill {
		return min(l.limit, spillResident)
	}
	return l.limit
}

// spillEnt is an order entry: block i as of its seq'th write.
type spillEnt struct {
	i   int64
	seq uint64
}

// touched records a change to block i's bytes; written: by a write (not a
// settle reading its stored bytes), which makes it the most recently
// written block. Callers hold l.mu.
func (l *Layered) touched(i int64, written bool) {
	l.gen++
	l.wgen[i] = l.gen
	if !written || !l.spill {
		return
	}
	l.oseq++
	l.last[i] = l.oseq
	l.order = append(l.order, spillEnt{i, l.oseq})
	if len(l.order) > 2*len(l.last)+1024 {
		kept := l.order[:0]
		for _, e := range l.order {
			if l.last[e.i] == e.seq {
				kept = append(kept, e)
			}
		}
		l.order = kept
	}
}

// spillBatch is how many copied-up blocks one spill round stores.
const spillBatch = 64

// makeRoom stores the blocks written least recently until the image holds at
// most three quarters of its budget in memory (SpillToStore). The order is
// by last write, not first copy-up: the blocks a merge copies up first are
// the superblock, group descriptors, bitmaps and the directories it keeps
// writing, and storing those only had the next write read them back. freed:
// any memory was freed.
func (l *Layered) makeRoom() (freed bool, err error) {
	l.mu.Lock()
	on := l.spill
	l.mu.Unlock()
	if !on {
		return false, nil
	}
	l.spillMu.Lock()
	defer l.spillMu.Unlock()
	type victim struct {
		spillEnt
		b   []byte
		gen uint64
		sha SHA
	}
	// requeue puts entries back at the front, in line for the next round.
	requeue := func(es []spillEnt) {
		l.mu.Lock()
		l.order = append(append(make([]spillEnt, 0, len(es)+len(l.order)), es...), l.order...)
		l.mu.Unlock()
	}
	for {
		l.mu.Lock()
		target := l.budget() - l.budget()/4
		if l.used <= target && freed {
			l.mu.Unlock()
			return freed, nil
		}
		// No more than it takes to get there: the rest are written more
		// recently than these, so storing them too only reads them back.
		want := int((l.used - target + BlockSize - 1) / BlockSize)
		want = min(max(want, 1), spillBatch)
		var cand []spillEnt
		var pend []int64
		k := 0
		for ; k < len(l.order) && len(cand) < want; k++ {
			e := l.order[k]
			if l.last[e.i] != e.seq {
				continue // written again since: further back
			}
			if _, ok := l.pending[e.i]; ok {
				pend = append(pend, e.i)
			} else if _, ok := l.dirty[e.i]; !ok {
				delete(l.last, e.i) // stored or assigned since
				continue
			}
			cand = append(cand, e)
		}
		l.order = l.order[k:]
		l.mu.Unlock()
		if len(cand) == 0 {
			return freed, nil
		}
		// A partly written block is completed with its stored bytes first,
		// all of them at once (each is a store read).
		if len(pend) > 0 {
			g, _ := newGroup(l.ctx, 16)
			for _, i := range pend {
				g.Go(func() error { return l.settle(i) })
			}
			if err := g.Wait(); err != nil {
				requeue(cand)
				return freed, err
			}
		}
		l.mu.Lock()
		var vs []victim
		for _, e := range cand {
			if l.last[e.i] != e.seq {
				continue // written again meanwhile: further back
			}
			b, ok := l.dirty[e.i]
			if !ok {
				if _, ok := l.pending[e.i]; ok {
					l.order = append(l.order, e) // written partly again meanwhile
				}
				continue
			}
			vs = append(vs, victim{spillEnt: e, b: append([]byte(nil), b...), gen: l.wgen[e.i]})
		}
		l.mu.Unlock()
		if len(vs) == 0 {
			continue
		}
		g, gctx := newGroup(l.ctx, 16)
		for k := range vs {
			g.Go(func() error {
				v := &vs[k]
				if IsZero(v.b) {
					return nil // a hole: the zero sha
				}
				s, _, err := l.st.Put(gctx, l.org, v.b)
				if err != nil {
					return err
				}
				v.sha, err = ParseSHA(s)
				return err
			})
		}
		if err := g.Wait(); err != nil {
			// Nothing was assigned: every victim is still held.
			back := make([]spillEnt, 0, len(vs))
			for _, v := range vs {
				back = append(back, v.spillEnt)
			}
			requeue(back)
			return freed, fmt.Errorf("volimg: storing copied-up blocks: %w", err)
		}
		l.mu.Lock()
		for _, v := range vs {
			if _, ok := l.dirty[v.i]; !ok || l.wgen[v.i] != v.gen {
				continue // written while it was stored: held, as written (further back)
			}
			delete(l.dirty, v.i)
			delete(l.last, v.i)
			l.used -= BlockSize
			l.assigned[v.i] = v.sha
			l.Spilled.Add(1)
			freed = true
		}
		l.mu.Unlock()
	}
}

// full reports whether err is the scratch budget running out, after making
// room where the image may spill (retry: the write can go on).
func (l *Layered) full(err error) (retry bool, _ error) {
	if !errors.Is(err, ErrScratchFull) {
		return false, err
	}
	freed, rerr := l.makeRoom()
	if rerr != nil {
		return false, rerr
	}
	if freed {
		return true, nil
	}
	return false, err
}

// maxReads bounds the read-ahead list one image keeps (see Reads).
const maxReads = 128

// noteRead records an on-demand read of stored block i. Callers hold l.mu.
func (l *Layered) noteRead(i int64) {
	if len(l.reads) < maxReads && !l.readSet[i] {
		l.readSet[i] = true
		l.reads = append(l.reads, i)
	}
}

// Reads lists the stored blocks this image read on demand (at most
// maxReads, in first-read order): the inode tables, directories and
// bitmaps pt-volfs walked, and the blocks partial writes needed. The next
// change to the same volume mostly reads the same places.
func (l *Layered) Reads() []int64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]int64(nil), l.reads...)
}

// warmBlock is one block read ahead.
type warmBlock struct {
	done chan struct{}
	raw  []byte
	err  error
	// slots, for a block WarmStream read ahead: the window slot it holds
	// until its first read takes it out of warm (once).
	slots chan struct{}
	freed sync.Once
}

// take removes a streamed block from warm at its first read and frees its
// window slot: the store's block cache serves any later read of it.
func (l *Layered) take(sha SHA, w *warmBlock) {
	if w.slots == nil {
		return
	}
	w.freed.Do(func() {
		l.warmMu.Lock()
		if l.warm[sha] == w {
			delete(l.warm, sha)
		}
		l.warmMu.Unlock()
		<-w.slots
	})
}

// WarmStream reads ahead the stored blocks at idx in the order given, at
// most par at a time and at most window of them read ahead and not read yet,
// so a long list (an apply writing thousands of small files, each in its own
// side block) costs a few round trips' worth of waiting instead of one per
// block, in bounded memory. Warm takes at most maxReads blocks; past them an
// apply read every block on demand, one store round trip after another.
// stop ends the read-ahead (blocks already read stay until read or dropped
// with the image).
func (l *Layered) WarmStream(idx []int64, par, window int) (stop func()) {
	ctx, cancel := context.WithCancel(l.ctx)
	if len(idx) == 0 {
		return cancel
	}
	l.warmMu.Lock()
	if l.read == nil {
		l.read = map[SHA]bool{}
	}
	l.warmMu.Unlock()
	slots := make(chan struct{}, max(window, 1))
	sem := make(chan struct{}, max(par, 1))
	go func() {
		for _, i := range idx {
			sha, _ := l.base.BlockSHA(i)
			if sha.IsZero() {
				continue
			}
			select {
			case slots <- struct{}{}:
			case <-ctx.Done():
				return
			}
			l.warmMu.Lock()
			if l.warm[sha] != nil || l.read[sha] {
				l.warmMu.Unlock()
				<-slots
				continue
			}
			w := &warmBlock{done: make(chan struct{}), slots: slots}
			l.warm[sha] = w
			l.warmMu.Unlock()
			select {
			case sem <- struct{}{}:
			case <-ctx.Done():
				// Never fetched: a reader waiting on it reads it itself.
				w.err = ctx.Err()
				close(w.done)
				return
			}
			go func() {
				defer func() { <-sem }()
				defer close(w.done)
				w.err = Safely(func() error {
					var err error
					w.raw, err = l.st.Get(ctx, l.org, sha.String())
					return err
				})
			}()
		}
	}()
	return cancel
}

// Warm reads the stored blocks at idx (as the image's base has them) in the
// background, at most par at a time, so an on-demand read of one finds it
// in memory or waits for the read already in flight instead of starting its
// own. It only ever reads ahead: what a read returns is still the block its
// sha names, checked as on demand.
func (l *Layered) Warm(idx []int64, par int) {
	l.warmMu.Lock()
	var todo []*warmBlock
	var shas []SHA
	for _, i := range idx {
		if len(l.warm) >= maxReads {
			break
		}
		sha, _ := l.base.BlockSHA(i)
		if sha.IsZero() || l.warm[sha] != nil {
			continue
		}
		w := &warmBlock{done: make(chan struct{})}
		l.warm[sha] = w
		todo = append(todo, w)
		shas = append(shas, sha)
	}
	l.warmMu.Unlock()
	if len(todo) == 0 {
		return
	}
	sem := make(chan struct{}, max(par, 1))
	for k, w := range todo {
		go func() {
			sem <- struct{}{}
			defer func() { <-sem }()
			defer close(w.done)
			w.err = Safely(func() error {
				var err error
				w.raw, err = l.st.Get(l.ctx, l.org, shas[k].String())
				return err
			})
		}()
	}
}

// pendingBlock is a block partially written over stored bytes not read yet:
// buf holds the written bytes at their offsets, spans (sorted, disjoint, not
// touching) say which bytes those are, and sha names the stored bytes under
// the rest.
type pendingBlock struct {
	buf   []byte
	spans []span
	sha   SHA
}

type span struct{ lo, hi int64 }

// add records [lo, hi) as written.
func (pb *pendingBlock) add(lo, hi int64) {
	out := pb.spans[:0:0]
	i := 0
	for ; i < len(pb.spans) && pb.spans[i].hi < lo; i++ {
		out = append(out, pb.spans[i])
	}
	for ; i < len(pb.spans) && pb.spans[i].lo <= hi; i++ {
		lo, hi = min(lo, pb.spans[i].lo), max(hi, pb.spans[i].hi)
	}
	out = append(out, span{lo, hi})
	pb.spans = append(out, pb.spans[i:]...)
}

// covers reports whether [lo, hi) was written whole.
func (pb *pendingBlock) covers(lo, hi int64) bool {
	for _, s := range pb.spans {
		if s.lo <= lo && hi <= s.hi {
			return true
		}
	}
	return false
}

// fill completes buf with the stored bytes outside the written spans.
func (pb *pendingBlock) fill(raw []byte) {
	at := int64(0)
	for _, s := range pb.spans {
		copy(pb.buf[at:s.lo], raw[at:s.lo])
		at = s.hi
	}
	copy(pb.buf[at:], raw[at:])
}

// Size is the image size in bytes.
func (l *Layered) Size() int64 { return l.base.Desc.SizeBytes }

// Base is the image the scratch started from.
func (l *Layered) Base() *ImageMap { return l.base }

// Org is the org whose namespace backs the image.
func (l *Layered) Org() string { return l.org }

// Store is the backing store.
func (l *Layered) Store() BlockStore { return l.st }

func (l *Layered) fetch(sha SHA) ([]byte, error) {
	l.Fetched.Add(1)
	l.warmMu.Lock()
	w := l.warm[sha]
	if w == nil && l.read != nil {
		l.read[sha] = true
	}
	l.warmMu.Unlock()
	var raw []byte
	var err error
	if w != nil {
		select {
		case <-w.done:
		case <-l.ctx.Done():
			return nil, l.ctx.Err()
		}
		raw, err = w.raw, w.err
		l.take(sha, w)
	}
	if w == nil || err != nil {
		// Not read ahead, or the read ahead failed: read it now, and
		// report this read's own error.
		raw, err = l.st.Get(l.ctx, l.org, sha.String())
	}
	if err != nil {
		return nil, err
	}
	// The sha names the bytes, not their length: an upload tail stored
	// under the same namespace is short, and an image block never is.
	if len(raw) != BlockSize {
		return nil, fmt.Errorf("volimg: block %s is %d bytes, not an image block: %w", sha, len(raw), syscall.EIO)
	}
	return raw, nil
}

// blockSource returns the current content source of block i without copying:
// the dirty buffer, or the sha (zero = hole).
func (l *Layered) blockSource(i int64) ([]byte, SHA) {
	if b, ok := l.dirty[i]; ok {
		return b, SHA{}
	}
	if s, ok := l.assigned[i]; ok {
		return nil, s
	}
	s, _ := l.base.BlockSHA(i)
	return nil, s
}

// CurrentSHA reports the sha block i would publish with if it is not dirty.
// dirty=true means its content lives in memory.
func (l *Layered) CurrentSHA(i int64) (sha SHA, dirty bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, ok := l.pending[i]; ok {
		return SHA{}, true
	}
	b, s := l.blockSource(i)
	return s, b != nil
}

// settle reads the stored bytes of pending block i and makes it an ordinary
// copied-up block. Writes landing while the read runs are kept.
func (l *Layered) settle(i int64) error {
	l.mu.Lock()
	pb := l.pending[i]
	l.mu.Unlock()
	if pb == nil {
		return nil
	}
	raw, err := l.fetch(pb.sha)
	if err != nil {
		return err
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.pending[i] != pb { // settled meanwhile, or replaced by Assign
		return nil
	}
	pb.fill(raw)
	l.dirty[i] = pb.buf
	delete(l.pending, i)
	delete(l.assigned, i)
	l.touched(i, false)
	return nil
}

// settleAll settles every pending block, reading them concurrently.
func (l *Layered) settleAll(ctx context.Context) error {
	l.mu.Lock()
	idx := make([]int64, 0, len(l.pending))
	for i := range l.pending {
		idx = append(idx, i)
	}
	l.mu.Unlock()
	g, _ := newGroup(ctx, 32)
	for _, i := range idx {
		g.Go(func() error { return l.settle(i) })
	}
	return g.Wait()
}

// ReadAt reads image bytes. Holes read as zeros.
func (l *Layered) ReadAt(p []byte, off int64) (int, error) {
	if off < 0 || off+int64(len(p)) > l.Size() {
		return 0, fmt.Errorf("volimg: read [%d,+%d) outside image", off, len(p))
	}
	n := 0
	for n < len(p) {
		i := (off + int64(n)) / BlockSize
		bo := (off + int64(n)) % BlockSize
		want := min(int64(len(p)-n), BlockSize-bo)
		l.mu.Lock()
		if pb := l.pending[i]; pb != nil {
			if pb.covers(bo, bo+want) {
				copy(p[n:n+int(want)], pb.buf[bo:bo+want])
				l.mu.Unlock()
				n += int(want)
				continue
			}
			l.noteRead(i)
			l.mu.Unlock()
			if err := l.settle(i); err != nil {
				return n, err
			}
			continue
		}
		b, s := l.blockSource(i)
		if b == nil && !s.IsZero() {
			l.noteRead(i)
		}
		if b != nil {
			copy(p[n:n+int(want)], b[bo:bo+want])
			l.mu.Unlock()
		} else {
			l.mu.Unlock()
			if s.IsZero() {
				clear(p[n : n+int(want)])
			} else {
				raw, err := l.fetch(s)
				if err != nil {
					return n, err
				}
				copy(p[n:n+int(want)], raw[bo:bo+want])
			}
		}
		n += int(want)
	}
	return n, nil
}

// WriteAt writes image bytes, copying partially written blocks up.
func (l *Layered) WriteAt(p []byte, off int64) (int, error) {
	if off < 0 || off+int64(len(p)) > l.Size() {
		return 0, fmt.Errorf("volimg: write [%d,+%d) outside image", off, len(p))
	}
	n := 0
	for n < len(p) {
		i := (off + int64(n)) / BlockSize
		bo := (off + int64(n)) % BlockSize
		want := min(int64(len(p)-n), BlockSize-bo)
		if ok, err := l.writePending(i, bo, p[n:n+int(want)]); err != nil {
			if retry, err := l.full(err); retry {
				continue
			} else {
				return n, err
			}
		} else if ok {
			n += int(want)
			continue
		}
		buf, err := l.writable(i, bo == 0 && want == BlockSize)
		if err != nil {
			if retry, err := l.full(err); retry {
				continue
			} else {
				return n, err
			}
		}
		l.mu.Lock()
		if !l.holds(i, buf) {
			// Stored by a spill before this write reached it: again.
			l.mu.Unlock()
			continue
		}
		copy(buf[bo:bo+want], p[n:n+int(want)])
		l.touched(i, true)
		l.mu.Unlock()
		n += int(want)
	}
	return n, nil
}

// writePending writes p at bo of block i without reading the block, when
// the block is stored and only partly written (see Layered). ok=false: the
// block is in memory already, a hole, or overwritten whole.
func (l *Layered) writePending(i, bo int64, p []byte) (bool, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	pb := l.pending[i]
	if pb == nil {
		if int64(len(p)) == BlockSize {
			return false, nil
		}
		b, s := l.blockSource(i)
		if b != nil || s.IsZero() {
			return false, nil
		}
		if l.used+BlockSize > l.budget() {
			return false, ErrScratchFull
		}
		pb = &pendingBlock{buf: make([]byte, BlockSize), sha: s}
		l.pending[i] = pb
		l.used += BlockSize
	}
	copy(pb.buf[bo:], p)
	pb.add(bo, bo+int64(len(p)))
	l.touched(i, true)
	if len(pb.spans) == 1 && pb.spans[0] == (span{0, BlockSize}) {
		// Written whole after all: nothing stored is left to read.
		l.dirty[i] = pb.buf
		delete(l.pending, i)
		delete(l.assigned, i)
	}
	return true, nil
}

// writable returns the in-memory buffer of block i, copying it up first
// unless the caller overwrites it whole.
func (l *Layered) writable(i int64, whole bool) ([]byte, error) {
	if !whole {
		if err := l.settle(i); err != nil {
			return nil, err
		}
	}
	l.mu.Lock()
	if b, ok := l.dirty[i]; ok {
		l.mu.Unlock()
		return b, nil
	}
	_, s := l.blockSource(i)
	if l.used+BlockSize > l.budget() {
		l.mu.Unlock()
		return nil, ErrScratchFull
	}
	if !whole && !s.IsZero() {
		l.noteRead(i)
	}
	l.mu.Unlock()
	buf := make([]byte, BlockSize)
	if !whole && !s.IsZero() {
		raw, err := l.fetch(s)
		if err != nil {
			return nil, err
		}
		copy(buf, raw)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if b, ok := l.dirty[i]; ok { // lost a race with another writer of i
		return b, nil
	}
	l.dirty[i] = buf
	delete(l.assigned, i)
	l.used += BlockSize
	l.touched(i, true)
	return buf, nil
}

// holds reports whether buf is still block i's copied-up buffer (a spill
// may have stored it since writable returned it). Callers hold l.mu.
func (l *Layered) holds(i int64, buf []byte) bool {
	b, ok := l.dirty[i]
	return ok && len(b) > 0 && len(buf) > 0 && &b[0] == &buf[0]
}

// Assign makes block i an existing stored block (or a hole for the zero sha),
// discarding any copied-up bytes.
func (l *Layered) Assign(i int64, sha SHA) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if _, ok := l.dirty[i]; ok {
		delete(l.dirty, i)
		l.used -= BlockSize
	}
	if _, ok := l.pending[i]; ok {
		delete(l.pending, i)
		l.used -= BlockSize
	}
	l.assigned[i] = sha
}

// Zero punches a byte range to zeros (whole blocks become holes).
func (l *Layered) Zero(off, n int64) error {
	for n > 0 {
		i := off / BlockSize
		bo := off % BlockSize
		want := min(n, BlockSize-bo)
		if bo == 0 && want == BlockSize {
			l.Assign(i, SHA{})
		} else {
			buf, err := l.writable(i, false)
			if err != nil {
				if retry, err := l.full(err); retry {
					continue
				} else {
					return err
				}
			}
			l.mu.Lock()
			if !l.holds(i, buf) {
				l.mu.Unlock()
				continue
			}
			clear(buf[bo : bo+want])
			l.touched(i, true)
			l.mu.Unlock()
		}
		off += want
		n -= want
	}
	return nil
}

// Flush is a no-op: durability is Publish.
func (l *Layered) Flush() error { return nil }

// PublishStats describes one Publish.
type PublishStats struct {
	DirtyBlocks    int
	UploadedBlocks int
	UploadedBytes  int64
	SharedBlocks   int
}

// Prepare hashes every changed block, builds the new map and returns what
// must be uploaded for dir/image.json to be valid: the changed blocks (PUT
// with claim-on-dedup), the shared blocks (claimed), the new map segments and
// image.json itself. Nothing references these objects until the CP commits,
// so the caller uploads them all in one parallel wave (see UploadAll).
func (l *Layered) Prepare(ctx context.Context, dir string) (*ImageMap, string, []Upload, PublishStats, error) {
	var st PublishStats
	if err := l.settleAll(ctx); err != nil {
		return nil, "", nil, st, err
	}
	l.mu.Lock()
	type dblk struct {
		i int64
		b []byte
	}
	dirty := make([]dblk, 0, len(l.dirty))
	for i, b := range l.dirty {
		dirty = append(dirty, dblk{i, b})
	}
	assigned := make(map[int64]SHA, len(l.assigned))
	for i, s := range l.assigned {
		assigned[i] = s
	}
	l.mu.Unlock()

	shas := make([]string, len(dirty))
	g, _ := newGroup(ctx, 16)
	for k := range dirty {
		g.Go(func() error {
			if !IsZero(dirty[k].b) {
				shas[k] = Sum(dirty[k].b).String()
			}
			return nil
		})
	}
	_ = g.Wait()
	changes := make(map[int64]string, len(dirty)+len(assigned))
	var ups []Upload
	for k, d := range dirty {
		// A block written back with the bytes it already had is no change:
		// libext2fs rewrites whole bitmap and descriptor blocks freely.
		if cur, hole := l.base.Block(d.i); (hole && shas[k] == "") || (!hole && cur == shas[k]) {
			continue
		}
		changes[d.i] = shas[k]
		if shas[k] != "" {
			ups = append(ups, Upload{Block: d.b})
		}
	}
	for i, s := range assigned {
		if s.IsZero() {
			changes[i] = ""
			continue
		}
		changes[i] = s.String()
		ups = append(ups, Upload{Claim: s.String()})
	}
	for i, s := range changes {
		cur, hole := l.base.Block(i)
		if (hole && s == "") || (!hole && cur == s) {
			delete(changes, i)
		}
	}
	m, segs := l.base.With(changes)
	for _, s := range segs {
		if s.Raw != nil {
			ups = append(ups, Upload{Kind: KindMaps, Raw: s.Raw})
		}
	}
	raw, sha := m.Encode()
	ups = append(ups, Upload{File: dir + "/image.json", Raw: raw})
	rememberImage(l.org, sha, m)
	st.DirtyBlocks = len(dirty)
	st.SharedBlocks = len(assigned)
	return m, sha, ups, st, nil
}

// Publish is Prepare plus UploadAll.
func (l *Layered) Publish(ctx context.Context, dir string, parallel int) (*ImageMap, string, PublishStats, error) {
	m, sha, ups, st, err := l.Prepare(ctx, dir)
	if err != nil {
		return nil, "", st, err
	}
	res, err := UploadAll(ctx, l.st, l.org, ups, parallel)
	st.UploadedBlocks, st.UploadedBytes = res.Blocks, res.Bytes
	if err != nil {
		return nil, "", st, err
	}
	return m, sha, st, nil
}

// Upload is one object of a commit: a block (Block), a claim of an existing
// block (Claim), a map segment or index page (Kind+Raw) or a commit file
// (File+Raw).
type Upload struct {
	Block []byte
	Claim string
	Kind  Kind
	File  string
	Raw   []byte
}

// UploadResult counts what actually moved.
type UploadResult struct {
	Blocks int
	Bytes  int64
}

// UploadAll uploads a commit's objects concurrently.
func UploadAll(ctx context.Context, st BlockStore, org string, ups []Upload, parallel int) (UploadResult, error) {
	var res UploadResult
	var mu sync.Mutex
	g, gctx := newGroup(ctx, max(parallel, 1))
	for _, u := range ups {
		g.Go(func() error {
			switch {
			case u.Block != nil:
				_, up, err := st.Put(gctx, org, u.Block)
				if err == nil && up {
					mu.Lock()
					res.Blocks++
					res.Bytes += int64(len(u.Block))
					mu.Unlock()
				}
				return err
			case u.Claim != "":
				return st.Claim(gctx, org, u.Claim)
			case u.File != "":
				return st.PutFile(gctx, u.File, u.Raw)
			default:
				_, _, err := st.PutMeta(gctx, u.Kind, org, u.Raw)
				return err
			}
		})
	}
	err := g.Wait()
	return res, err
}
