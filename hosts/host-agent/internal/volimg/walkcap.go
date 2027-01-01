package volimg

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"
)

// MaxPathLen is the longest path an index holds (CleanPath).
const MaxPathLen = 4096

// A walk keeps every path it emits until the index pages are written, and
// each kept path costs far more than its bytes: the entry, its op, the
// sorted and deduplicated copies BuildIndex makes and the encoded pages.
// Measured as the peak heap of FullIndex and BuildIndex, a kept path of n
// bytes costs about walkEntryBytes + walkPathFactor*n: 1.46 KB a path for an
// image of 3 million files under pnpm-style paths of 136 bytes, 1.0 KB at
// 60-byte paths and 1.5 KB at 200 (2 million synthetic entries).
const (
	walkEntryBytes = 900
	walkPathFactor = 4
)

// walkCost is what keeping one path of n bytes is charged.
func walkCost(n int) int64 { return walkEntryBytes + walkPathFactor*int64(n) }

// MinWalkBytes is the least one walk of an image may hold (the budget of a
// host whose memory is unknown or small). A walk builds each path from its
// parent's, so the guest that wrote the image picks the cost: a chain of N
// one-letter directories costs N² bytes, and millions of files cost
// gigabytes. Only the paths a walk keeps are charged: a full index keeps
// every path, a delta (and its full-rescan fallback, which diffs directory
// by directory) keeps only the paths that changed.
//
// 12 GiB is about eight million paths of 136 bytes (the mean measured on
// pnpm-style trees), what the earlier cap of 1 GiB of path bytes let
// through. That cap counted path bytes only, the same on every host: it let
// ten times the memory through for short paths and stopped long ones early,
// so prod hosts with hundreds of GiB failed the commits of a volume of 4.2
// million files for days (2026-10).
const MinWalkBytes = 12 << 30

// walkMemoryShare: a host lets its walks hold this share of its memory
// (SetWalkMemory), never less than MinWalkBytes. It is one pool: the walks
// that run at once (every mount's commit indexes on its own, the late index
// runs two) share it rather than each taking it.
const walkMemoryShare = 8

// walkFloorShare caps the floor on a small host: MinWalkBytes is 40% of a
// 30 GiB host, whose guests hold most of the rest, and two walks of four
// million paths (about 5.6 GiB each) fit under it at once, which is more
// than such a host can spare its daemon (OOM-killed eight times in a day,
// 2026-10-29). A quarter of 30 GiB still holds over five million paths of
// 136 bytes.
const walkFloorShare = 4

// smallWalkBytes is what a walk holds before the pool or the host's spare
// memory can refuse it: a commit that changed a few thousand paths is not
// held up by a large walk running beside it (only by many such commits at
// once, smallPoolShare).
const smallWalkBytes = 256 << 20

var (
	// maxWalkBytes is the most one walk may hold, past which its tree is
	// too large (ErrWalkTooLarge): MinWalkBytes unless SetWalkMemory,
	// SetMaxWalkBytes (the host's PT_VOL_WALK_MAX_MIB) or a test set it.
	maxWalkBytes atomic.Int64
	// walkPool is what the held walks (WithWalkHold) hold between them, and
	// walkHeld what they hold now.
	walkPool atomic.Int64
	walkHeld atomic.Int64
	// walkSpare, when set, reads the memory the host can spare now
	// (MemAvailable); a walk may hold half of what it read when it started.
	walkSpare atomic.Pointer[func() int64]
)

func init() {
	maxWalkBytes.Store(MinWalkBytes)
	walkPool.Store(MinWalkBytes)
}

// SetWalkMemory sizes the budget of walks that start from now on to a host
// with total bytes of memory: an eighth of it, at least MinWalkBytes or a
// quarter of the host if that is less, for one walk and for all the held
// walks together. A 377 GiB host indexes about 28 million paths of 200
// bytes.
func SetWalkMemory(total int64) int64 {
	n := WalkMemoryBytes(total)
	SetMaxWalkBytes(n)
	return n
}

// WalkMemoryBytes is the budget SetWalkMemory sets for a host with total
// bytes of memory (MinWalkBytes when it is unknown).
func WalkMemoryBytes(total int64) int64 {
	if total <= 0 {
		return MinWalkBytes
	}
	return max(min(int64(MinWalkBytes), total/walkFloorShare), total/walkMemoryShare)
}

// SetMaxWalkBytes sets the budget (one walk's and the pool's) for walks that
// start from now on; n <= 0 restores MinWalkBytes.
func SetMaxWalkBytes(n int64) {
	if n <= 0 {
		n = MinWalkBytes
	}
	maxWalkBytes.Store(n)
	walkPool.Store(n)
}

// MaxWalkBytes returns the budget in force.
func MaxWalkBytes() int64 { return maxWalkBytes.Load() }

// SetWalkSpare sets what reads the memory the host can spare now (0 when
// unknown); nil stops reading it.
func SetWalkSpare(f func() int64) {
	if f == nil {
		walkSpare.Store(nil)
		return
	}
	walkSpare.Store(&f)
}

// ErrWalkTooLarge fails a walk whose paths would outgrow its budget.
var ErrWalkTooLarge = errors.New("volimg: the volume's tree is too large to index")

// ErrWalkBusy fails a walk the host cannot spare the memory for now: the
// other walks hold the pool, or the host has little memory free. Unlike
// ErrWalkTooLarge the tree may well fit; a retry once they finish indexes it.
var ErrWalkBusy = errors.New("volimg: no memory to spare for the index walk now")

// A WalkHold is what one index build holds in the host's pool: the paths of
// its walks and the pages it writes, given back together when the build is
// done with them (WithWalkHold). A hold made under another (a commit's) is a
// scope of it: what it charges counts as the outer hold's too, and its
// release gives back only its own.
//
// Past the pool, the large holds (past smallWalkBytes) give way youngest
// first: the youngest is refused (ErrWalkBusy, retried), and an older one
// waits for the host's other holds to give back rather than pass the pool.
// Two large commits that charge in step therefore never both fail, and a
// commit admitted earlier (its chunk write charges once, up front) is never
// overrun by an older one's walk. A commit's age is its first try's
// (WithCommitHold), so a retried commit is not overtaken by newer ones.
type WalkHold struct {
	used  atomic.Int64
	outer *WalkHold // nil for the outermost hold
	dead  bool      // released: charges to it are not counted (under the root's mu)

	// The outermost hold's own.
	mu    sync.Mutex // orders charges with releases
	ctx   context.Context
	since int64  // the age that decides who gives way (unix ns)
	seq   uint64 // breaks ties of since
	peak  int64  // the most it held (under mu)
	// plan is what the hold charged ahead for its chunk write's plan
	// (WithCommitHold, KeepPlan): the write takes it before it charges.
	plan atomic.Int64
}

type walkHoldKey struct{}

// holds are the outermost holds not yet released.
var holds = struct {
	sync.Mutex
	live map[*WalkHold]struct{}
	seq  uint64
}{live: map[*WalkHold]struct{}{}}

// walkFreed is closed (and replaced) whenever a hold gives memory back: an
// older hold waiting for the pool looks again.
var walkFreed = struct {
	sync.Mutex
	ch chan struct{}
}{ch: make(chan struct{})}

func freedCh() chan struct{} {
	walkFreed.Lock()
	defer walkFreed.Unlock()
	return walkFreed.ch
}

func notifyFreed() {
	walkFreed.Lock()
	close(walkFreed.ch)
	walkFreed.ch = make(chan struct{})
	walkFreed.Unlock()
}

// WithWalkHold returns ctx carrying a new hold: the walks (BuildDelta,
// FullIndex), the page writes (BuildIndex) and the chunk write
// (WriteChunked) under it charge the host's pool, and release gives it all
// back. Under a ctx that already carries a hold the new one is its scope: a
// commit holds what its index build keeps (KeepHeld) and its chunk write
// plans past the build, while the build's walk is given back when the build
// returns. An outermost hold made here is as old as now.
func WithWalkHold(ctx context.Context) (context.Context, func()) {
	ctx, release := newHold(ctx, time.Now())
	return ctx, func() { release() }
}

func newHold(ctx context.Context, since time.Time) (context.Context, func() int64) {
	h := &WalkHold{outer: holdOf(ctx)}
	if h.outer == nil {
		h.ctx, h.since = ctx, since.UnixNano()
		holds.Lock()
		holds.seq++
		h.seq = holds.seq
		holds.live[h] = struct{}{}
		holds.Unlock()
	}
	var once sync.Once
	var peak int64
	return context.WithValue(ctx, walkHoldKey{}, h), func() int64 {
		once.Do(func() { peak = h.close() })
		return peak
	}
}

// WithCommitHold returns ctx carrying a commit try's hold, as old as since
// (the commit's first try), and its release, which returns the most the
// hold held. A commit that will chunk blocks dirty blocks charges their
// plan now, before it reads any of them, and one that needed need bytes on
// an earlier try (what release returned) fails busy now unless the pool
// can hold them or it is the oldest large hold: a retry refused is refused
// before it composes, indexes or uploads anything.
func WithCommitHold(ctx context.Context, since time.Time, need int64, blocks int) (context.Context, func() int64, error) {
	hctx, release := newHold(ctx, since)
	r := holdOf(hctx)
	if blocks > 0 {
		n := int64(blocks) * chunksPerBlock * plannedChunkBytes
		r.plan.Store(n)
		if err := r.charge(n); err != nil {
			release()
			return ctx, func() int64 { return 0 }, err
		}
	}
	pool := walkPool.Load()
	if more := min(need, pool) - r.used.Load(); more > 0 && HeldNow()+more > pool {
		if yield, _ := r.standing(true); yield {
			release()
			return ctx, func() int64 { return 0 }, fmt.Errorf("%w: the commit needed %d MiB on its last try; the host's commits hold %d MiB of %d MiB",
				ErrWalkBusy, need>>20, HeldNow()>>20, pool>>20)
		}
	}
	return hctx, release, nil
}

// close gives back what h holds. Released, a hold counts nothing more: a
// chunk write still running after its commit ended (a recovered panic)
// neither leaks charges nor holds the pool.
func (h *WalkHold) close() int64 {
	r := h.root()
	r.mu.Lock()
	if !h.gone() {
		n := h.used.Load()
		for o := h; o != nil; o = o.outer {
			o.used.Add(-n)
		}
		walkHeld.Add(-n)
		h.dead = true
	}
	peak := r.peak
	r.mu.Unlock()
	if h == r {
		holds.Lock()
		delete(holds.live, h)
		holds.Unlock()
	}
	notifyFreed()
	return peak
}

// gone reports h or a hold it is a scope of released (under the root's mu).
func (h *WalkHold) gone() bool {
	for o := h; o != nil; o = o.outer {
		if o.dead {
			return true
		}
	}
	return false
}

// root is the outermost hold h is a scope of (h itself if none).
func (h *WalkHold) root() *WalkHold {
	for h.outer != nil {
		h = h.outer
	}
	return h
}

func holdOf(ctx context.Context) *WalkHold {
	h, _ := ctx.Value(walkHoldKey{}).(*WalkHold)
	return h
}

// add counts n bytes in h and every hold it is a scope of, and returns what
// the outermost one and the host hold now; ok is false for a released hold,
// which counts nothing.
func (h *WalkHold) add(n int64) (used, held int64, ok bool) {
	r := h.root()
	r.mu.Lock()
	defer r.mu.Unlock()
	if h.gone() {
		return 0, 0, false
	}
	for o := h; o != nil; o = o.outer {
		used = o.used.Add(n)
	}
	r.peak = max(r.peak, used)
	return used, walkHeld.Add(n), true
}

// older orders holds by age (the oldest gives way last).
func (h *WalkHold) older(o *WalkHold) bool {
	return h.since < o.since || h.since == o.since && h.seq < o.seq
}

// standing reports how r stands among the large holds (past
// smallWalkBytes) past the pool: yield, another large hold is older and
// none is younger; alone, no other is large. Alone, r does not give way
// (what the small holds beside it hold, they give back soon). asIf counts r
// as large.
func (r *WalkHold) standing(asIf bool) (yield, alone bool) {
	holds.Lock()
	defer holds.Unlock()
	if !asIf && r.used.Load() <= smallWalkBytes {
		return false, false
	}
	olderLarge := false
	for o := range holds.live {
		if o == r || o.used.Load() <= smallWalkBytes {
			continue
		}
		if r.older(o) {
			return false, false
		}
		olderLarge = true
	}
	return olderLarge, !olderLarge
}

// smallPoolShare: the small holds, never refused by the large ones, may
// together hold this share of the pool past it before they are refused too
// (many mounts each committing a few thousand paths at once).
const smallPoolShare = 4

// smallHeld is what the small holds (no more than smallWalkBytes) hold now.
func smallHeld() int64 {
	holds.Lock()
	defer holds.Unlock()
	var n int64
	for o := range holds.live {
		if u := o.used.Load(); u <= smallWalkBytes {
			n += u
		}
	}
	return n
}

// charge adds n bytes to the hold. A nil hold is not pooled. A hold of no
// more than smallWalkBytes (its outermost one's, for a scope) is refused
// only past the pool, once the small holds together hold a quarter of it. Past the pool, a large
// hold is refused if it is the youngest of them, and waits for the others
// to give back otherwise. One commit larger than the pool on its own (a
// push of hundreds of GiB plans millions of chunks) is not refused for it:
// it waits until no other large hold is left, and runs alone.
func (h *WalkHold) charge(n int64) error {
	if h == nil {
		return nil
	}
	used, held, ok := h.add(n)
	if !ok {
		return nil
	}
	pool := walkPool.Load()
	if used <= smallWalkBytes {
		if held > pool && smallHeld() > pool/smallPoolShare {
			return fmt.Errorf("%w: the host's small commits hold %d MiB, past %d MiB", ErrWalkBusy, smallHeld()>>20, pool/smallPoolShare>>20)
		}
		return nil
	}
	return h.root().waitPool(pool)
}

// waitPoll bounds a wait between two looks at the pool.
var waitPoll = 250 * time.Millisecond

// waitPool returns once the host holds no more than pool (or r, larger than
// the pool, is the only large hold), or fails busy once r is the hold that
// gives way (or its context ends).
func (r *WalkHold) waitPool(pool int64) error {
	for {
		ch := freedCh()
		if walkHeld.Load() <= pool {
			return nil
		}
		// Read again after the holds: a hold gone from them has given
		// its bytes back (close), so a younger one that just gave way
		// does not make r the youngest of a pool it no longer fills.
		yield, alone := r.standing(false)
		held := walkHeld.Load()
		if held <= pool {
			return nil
		}
		if yield {
			return fmt.Errorf("%w: the host's index walks hold %d MiB of %d MiB", ErrWalkBusy, held>>20, pool>>20)
		}
		if alone && r.used.Load() > pool {
			return nil
		}
		t := time.NewTimer(waitPoll)
		select {
		case <-ch:
		case <-t.C:
		case <-r.ctx.Done():
			t.Stop()
			return fmt.Errorf("%w: waiting for the host's other commits: %w", ErrWalkBusy, context.Cause(r.ctx))
		}
		t.Stop()
	}
}

func (h *WalkHold) release(n int64) {
	if h == nil || n <= 0 {
		return
	}
	if _, _, ok := h.add(-n); ok {
		notifyFreed()
	}
}

// KeepHeld counts n bytes ctx's hold keeps from now on (what a finished
// index build hands its commit), without failing: the memory is already in
// use, and the walks and writes that charge after it are what wait for it.
func KeepHeld(ctx context.Context, n int64) {
	if h := holdOf(ctx); h != nil && n > 0 {
		h.add(n)
	}
}

// KeepPlan keeps, like KeepHeld, what the chunk plan of chunks more chunks
// will hold, charged ahead for the commit's chunk write: the files a
// finished index build hands its commit go from its walk's charge to the
// plan's with nothing that can refuse them in between.
func KeepPlan(ctx context.Context, chunks int) {
	if h := holdOf(ctx); h != nil && chunks > 0 {
		n := int64(chunks) * plannedChunkBytes
		if _, _, ok := h.add(n); ok {
			h.root().plan.Add(n)
		}
	}
}

// chargePlan charges ctx's hold n bytes for a chunk plan, less what was
// charged ahead for it (WithCommitHold, KeepPlan): only a plan larger than
// that can be refused, and the surplus is given back.
func chargePlan(ctx context.Context, n int64) error {
	h := holdOf(ctx)
	if h == nil {
		return nil
	}
	r := h.root()
	d := n - r.plan.Swap(0)
	if d <= 0 {
		r.release(-d)
		return nil
	}
	return r.charge(d)
}

// HeldNow is what the host's held walks and writes hold now.
func HeldNow() int64 { return walkHeld.Load() }

// ChargeHeld counts n bytes an index build under ctx's hold keeps beside its
// paths (the pages it encodes): it fails with ErrWalkBusy like a walk.
func ChargeHeld(ctx context.Context, n int64) error { return holdOf(ctx).charge(n) }

// ReleaseHeld gives back memory charged by ChargeHeld once its last owner
// drops it. It does not release the rest of the commit's hold.
func ReleaseHeld(ctx context.Context, n int64) { holdOf(ctx).release(n) }

// PathBudget bounds the paths one image walk keeps. Join refuses a path the
// index cannot hold before allocating it, so nothing below it is walked
// either, and fails the walk once what it keeps would pass the budget.
type PathBudget struct {
	used    int64
	limit   int64
	spare   int64 // past this the host cannot spare it: ErrWalkBusy (0: no bound)
	kept    int
	hold    *WalkHold
	Skipped int // paths over MaxPathLen that were not built
}

// NewPathBudget returns the budget for one walk, held in no pool.
func NewPathBudget() *PathBudget { return newPathBudget(context.Background()) }

// newPathBudget returns the budget for one walk, charged to ctx's hold. A
// walk may hold half the memory the host could spare when it started.
func newPathBudget(ctx context.Context) *PathBudget {
	b := &PathBudget{limit: maxWalkBytes.Load(), hold: holdOf(ctx)}
	if f := walkSpare.Load(); f != nil {
		if n := (*f)() / 2; n > 0 {
			b.spare = max(n, smallWalkBytes)
		}
	}
	return b
}

// drop gives back what the walk was charged, once the paths it kept are let
// go (a delta that starts over as a full diff).
func (b *PathBudget) drop() {
	b.hold.release(b.used)
	b.used, b.kept = 0, 0
}

// Charge counts a path of n bytes the walk keeps without building it (one
// it already holds, from the base index): it fails the walk like Join.
func (b *PathBudget) Charge(n int) error {
	b.kept++
	c := walkCost(n)
	b.used += c
	herr := b.hold.charge(c) // the hold always counts what b.used does
	if b.used > b.limit {
		return fmt.Errorf("%w: over %d MiB for %d paths", ErrWalkTooLarge, b.limit>>20, b.kept)
	}
	if b.spare > 0 && b.used > b.spare {
		return fmt.Errorf("%w: %d paths hold %d MiB, the host could spare %d MiB", ErrWalkBusy, b.kept, b.used>>20, b.spare>>20)
	}
	return herr
}

// walkPathExtents is how many extents of a file walkCost covers: it was
// measured on trees of small files, one extent or two each.
const walkPathExtents = 2

// HoldExtents counts the extent list of n extents a walk keeps (once per
// inode), past the ones walkCost covers: it fails the walk like Join once what
// the walk keeps passes its budget. Paths alone were charged, so a walk could
// keep any number of extents (65k links of a 25k-extent file: 39 GB) under a
// budget of GiBs.
func (b *PathBudget) HoldExtents(n int) error {
	if n <= walkPathExtents {
		return nil
	}
	c := int64(n-walkPathExtents) * int64(extentSize)
	b.used += c
	herr := b.hold.charge(c) // the hold always counts what b.used does
	if b.used > b.limit {
		return fmt.Errorf("%w: over %d MiB for %d paths and their extents", ErrWalkTooLarge, b.limit>>20, b.kept)
	}
	if b.spare > 0 && b.used > b.spare {
		return fmt.Errorf("%w: %d paths and their extents hold %d MiB, the host could spare %d MiB", ErrWalkBusy, b.kept, b.used>>20, b.spare>>20)
	}
	return herr
}

// ManyLinksOrExtents reports whether a walk should keep e's inode to share or
// skip its extent list when another path names it: a file with links, or
// enough extents that copying them per path costs more than the path. Its
// nlink is the guest's to write, so a large list counts whatever it says.
func ManyLinksOrExtents(e *Entry) bool { return e.Nlink > 1 || len(e.Extents) > 16 }

// joinLen is the length of dir/name.
func joinLen(dir, name string) int {
	if dir == "" {
		return len(name)
	}
	return len(dir) + 1 + len(name)
}

// Fits reports whether dir/name is short enough for the index, without
// building or charging it: a walk that only compares a path, and keeps it
// only when it changed, charges it then. A path that does not fit is skipped
// with its subtree (and counted in Skipped).
func (b *PathBudget) Fits(dir, name string) bool {
	if joinLen(dir, name) > MaxPathLen {
		b.Skipped++
		return false
	}
	return true
}

// Join returns dir/name, charged as kept. ok is false for a path over
// MaxPathLen, which the caller skips together with its subtree; err is
// ErrWalkTooLarge once the walk keeps more than its budget. Both are
// decided before the path is built.
func (b *PathBudget) Join(dir, name string) (p string, ok bool, err error) {
	if !b.Fits(dir, name) {
		return "", false, nil
	}
	if err := b.Charge(joinLen(dir, name)); err != nil {
		return "", false, err
	}
	return Join(dir, name), true, nil
}
