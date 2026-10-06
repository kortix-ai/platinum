package volimg

import (
	"errors"
	"fmt"
)

// MaxPathLen is the longest path an index holds (CleanPath).
const MaxPathLen = 4096

// MaxWalkPathBytes caps the path bytes one walk of an image may build. A walk
// builds each path from its parent's, so the guest that wrote the image picks
// the cost: a chain of N one-letter directories costs N² bytes, and a few
// million files under a 4 KiB-deep directory cost gigabytes. 256 MiB is a
// few million ordinary paths, and a walk holds several times its path bytes
// while it runs.
const MaxWalkPathBytes = 256 << 20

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
func NewPathBudget() *PathBudget { return &PathBudget{limit: MaxWalkPathBytes} }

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
