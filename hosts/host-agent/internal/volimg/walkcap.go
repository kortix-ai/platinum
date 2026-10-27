package volimg

import (
	"errors"
	"fmt"
	"sync/atomic"
)

// MaxPathLen is the longest path an index holds (CleanPath).
const MaxPathLen = 4096

// MaxWalkPathBytes caps the path bytes one walk of an image may keep. A walk
// builds each path from its parent's, so the guest that wrote the image picks
// the cost: a chain of N one-letter directories costs N² bytes, and a few
// million files under a 4 KiB-deep directory cost gigabytes. Only the paths a
// walk keeps are charged: a full index keeps every path, a delta (and its
// full-rescan fallback, which diffs directory by directory) keeps only the
// paths that changed. A walk holds a few times its path bytes while it runs.
//
// 1 GiB is about ten million paths of 100 bytes. 256 MiB (the cap before)
// was 2.7 million: a development box with a few pnpm worktrees, their store
// and Docker's data (4.2 million files, 2026-10-27) outgrew it and its root
// disk stopped saving.
const MaxWalkPathBytes = 1 << 30

// maxWalkPathBytes is the cap in force: MaxWalkPathBytes unless
// SetMaxWalkPathBytes (the host's PT_VOL_WALK_MAX_PATH_MIB) or a test set it.
var maxWalkPathBytes atomic.Int64

func init() { maxWalkPathBytes.Store(MaxWalkPathBytes) }

// SetMaxWalkPathBytes sets the cap for walks that start from now on; n <= 0
// restores MaxWalkPathBytes.
func SetMaxWalkPathBytes(n int64) {
	if n <= 0 {
		n = MaxWalkPathBytes
	}
	maxWalkPathBytes.Store(n)
}

// ErrWalkTooLarge fails a walk whose paths would outgrow MaxWalkPathBytes.
var ErrWalkTooLarge = errors.New("volimg: the volume's tree is too large to index")

// PathBudget bounds the paths one image walk builds. Join refuses a path the
// index cannot hold before allocating it, so nothing below it is walked
// either, and fails the walk once the total would pass MaxWalkPathBytes.
type PathBudget struct {
	used    int64
	limit   int64
	Skipped int // paths over MaxPathLen that were not built
}

// NewPathBudget returns the budget for one walk.
func NewPathBudget() *PathBudget { return &PathBudget{limit: maxWalkPathBytes.Load()} }

// Charge counts the bytes of a path the walk keeps without building it (one
// it already holds, from the base index): it fails the walk like Join.
func (b *PathBudget) Charge(n int) error {
	if b.used += int64(n); b.used > b.limit {
		return fmt.Errorf("%w: over %d MiB of paths", ErrWalkTooLarge, b.limit>>20)
	}
	return nil
}

// Join returns dir/name. ok is false for a path over MaxPathLen, which the
// caller skips together with its subtree; err is ErrWalkTooLarge once the
// walk has built more than its budget.
func (b *PathBudget) Join(dir, name string) (p string, ok bool, err error) {
	n := len(dir) + len(name)
	if dir != "" {
		n++
	}
	if n > MaxPathLen {
		b.Skipped++
		return "", false, nil
	}
	if b.used += int64(n); b.used > b.limit {
		return "", false, fmt.Errorf("%w: over %d MiB of paths", ErrWalkTooLarge, b.limit>>20)
	}
	return Join(dir, name), true, nil
}
