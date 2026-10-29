package volimg

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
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
// memory can refuse it: a commit that changed a few thousand paths is never
// held up by a large walk running beside it.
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
type WalkHold struct {
	used  atomic.Int64
	outer *WalkHold // nil for the outermost hold
}

type walkHoldKey struct{}

// WithWalkHold returns ctx carrying a new hold: the walks (BuildDelta,
// FullIndex), the page writes (BuildIndex) and the chunk write
// (WriteChunked) under it charge the host's pool, and release gives it all
// back. Under a ctx that already carries a hold the new one is its scope: a
// commit holds what its index build keeps (KeepHeld) and its chunk write
// plans past the build, while the build's walk is given back when the build
// returns.
func WithWalkHold(ctx context.Context) (context.Context, func()) {
	h := &WalkHold{outer: holdOf(ctx)}
	var once sync.Once
	return context.WithValue(ctx, walkHoldKey{}, h), func() {
		once.Do(func() {
			n := h.used.Swap(0)
			walkHeld.Add(-n)
			for o := h.outer; o != nil; o = o.outer {
				o.used.Add(-n)
			}
			walkFirst.CompareAndSwap(h, nil)
		})
	}
}

// walkFirst is the oldest hold past smallWalkBytes still held: the pool
// never refuses it. Two large commits that start together would otherwise
// both pass the pool, both fail busy, and both retry together again, for
// as long as they keep in step (each failed while the other's charges
// were still counted); the first one goes on instead, and the other waits
// for it to end.
var walkFirst atomic.Pointer[WalkHold]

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
// the outermost one holds now.
func (h *WalkHold) add(n int64) int64 {
	used := h.used.Add(n)
	for o := h.outer; o != nil; o = o.outer {
		used = o.used.Add(n)
	}
	return used
}

// charge adds n bytes to the hold, and fails with ErrWalkBusy once the held
// walks together pass the pool. A nil hold is not pooled. A hold of no more
// than smallWalkBytes (its outermost one's, for a scope) is never refused.
func (h *WalkHold) charge(n int64) error {
	if h == nil {
		return nil
	}
	used := h.add(n)
	held := walkHeld.Add(n)
	if used <= smallWalkBytes {
		return nil
	}
	r := h.root()
	if walkFirst.CompareAndSwap(nil, r) || walkFirst.Load() == r {
		return nil
	}
	if held > walkPool.Load() {
		return fmt.Errorf("%w: the host's index walks hold %d MiB of %d MiB", ErrWalkBusy, held>>20, walkPool.Load()>>20)
	}
	return nil
}

func (h *WalkHold) release(n int64) {
	if h != nil && n > 0 {
		h.add(-n)
		walkHeld.Add(-n)
	}
}

// KeepHeld counts n bytes ctx's hold keeps from now on (what a finished
// index build hands its commit), without failing: the memory is already in
// use, and the walks and writes that charge after it are what wait for it.
func KeepHeld(ctx context.Context, n int64) {
	if h := holdOf(ctx); h != nil && n > 0 {
		if h.add(n) > smallWalkBytes {
			walkFirst.CompareAndSwap(nil, h.root())
		}
		walkHeld.Add(n)
	}
}

// HeldNow is what the host's held walks and writes hold now.
func HeldNow() int64 { return walkHeld.Load() }

// ChargeHeld counts n bytes an index build under ctx's hold keeps beside its
// paths (the pages it encodes): it fails with ErrWalkBusy like a walk.
func ChargeHeld(ctx context.Context, n int64) error { return holdOf(ctx).charge(n) }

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
