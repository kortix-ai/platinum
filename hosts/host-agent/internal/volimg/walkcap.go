package volimg

import (
	"errors"
	"fmt"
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
// 8 GiB is about five million paths of 200 bytes, what the earlier cap of
// 1 GiB of path bytes let through. That cap counted path bytes only, the
// same on every host: it let ten times the memory through for short paths
// and stopped long ones early, so prod hosts with hundreds of GiB failed the
// commits of a volume of 4.2 million files for days (2026-10).
const MinWalkBytes = 8 << 30

// walkMemoryShare: a host lets one walk hold this share of its memory
// (SetWalkMemory), never less than MinWalkBytes. An eighth leaves room for
// the garbage collector's headroom and for a second walk at once (the late
// index runs two, and every mount's commit indexes on its own).
const walkMemoryShare = 8

// maxWalkBytes is the budget in force: MinWalkBytes unless SetWalkMemory,
// SetMaxWalkBytes (the host's PT_VOL_WALK_MAX_MIB) or a test set it.
var maxWalkBytes atomic.Int64

func init() { maxWalkBytes.Store(MinWalkBytes) }

// SetWalkMemory sizes the budget of walks that start from now on to a host
// with total bytes of memory: an eighth of it, at least MinWalkBytes. A
// 377 GiB host indexes about 28 million paths of 200 bytes.
func SetWalkMemory(total int64) int64 {
	n := max(int64(MinWalkBytes), total/walkMemoryShare)
	maxWalkBytes.Store(n)
	return n
}

// SetMaxWalkBytes sets the budget for walks that start from now on; n <= 0
// restores MinWalkBytes.
func SetMaxWalkBytes(n int64) {
	if n <= 0 {
		n = MinWalkBytes
	}
	maxWalkBytes.Store(n)
}

// MaxWalkBytes returns the budget in force.
func MaxWalkBytes() int64 { return maxWalkBytes.Load() }

// ErrWalkTooLarge fails a walk whose paths would outgrow its budget.
var ErrWalkTooLarge = errors.New("volimg: the volume's tree is too large to index")

// PathBudget bounds the paths one image walk keeps. Join refuses a path the
// index cannot hold before allocating it, so nothing below it is walked
// either, and fails the walk once what it keeps would pass the budget.
type PathBudget struct {
	used    int64
	limit   int64
	kept    int
	Skipped int // paths over MaxPathLen that were not built
}

// NewPathBudget returns the budget for one walk.
func NewPathBudget() *PathBudget { return &PathBudget{limit: maxWalkBytes.Load()} }

// Charge counts a path of n bytes the walk keeps without building it (one
// it already holds, from the base index): it fails the walk like Join.
func (b *PathBudget) Charge(n int) error {
	b.kept++
	if b.used += walkCost(n); b.used > b.limit {
		return fmt.Errorf("%w: over %d MiB for %d paths", ErrWalkTooLarge, b.limit>>20, b.kept)
	}
	return nil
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
