package volimg

import (
	"fmt"
	"math/rand"
	"os"
	"sort"
	"strconv"
	"testing"
	"time"
)

// TestAncestorDeltaTiming times what a late index without an indexed parent
// costs: before, a full walk of the commit's filesystem (FullIndex, every
// page written); now, a delta from an older indexed commit over the blocks
// the two images differ in (BuildDelta, the changed pages written). The
// volume holds a directory of 70,000 files, and 3 commits of churn separate
// the two images. Opt-in (PT_INCIDX_TIMING=<runs>): it only reports times.
func TestAncestorDeltaTiming(t *testing.T) {
	runs, err := strconv.Atoi(os.Getenv("PT_INCIDX_TIMING"))
	if err != nil || runs < 1 {
		t.Skip("PT_INCIDX_TIMING is not set")
	}
	r := newDeltaRigSized(t, 256<<20, 120000)
	rng := rand.New(rand.NewSource(1))
	ch := newChurn(r, rng)
	r.commit("big directory", func(fs *Volfs) { ch.bigDir(fs, 70000) })
	from := ancestorSnap{sums: r.prev, idx: r.base}
	for c := 0; c < 3; c++ {
		r.commit(fmt.Sprintf("churn %d", c), func(fs *Volfs) { ch.step(fs) })
	}
	dirty := dirtyBlocks(from.sums, r.prev)
	var full, delta []time.Duration
	for range runs {
		fs := r.open(false)
		id := r.commitID()
		t0 := time.Now()
		ops, err := FullIndex(r.ctx, fs, VidOf(id))
		r.must(err)
		_, err = WriteIndex(r.ctx, NewMemStore(), "org", nil, ops)
		r.must(err)
		full = append(full, time.Since(t0))
		t0 = time.Now()
		dops, _, err := BuildDelta(r.ctx, fs, from.idx, dirty, id)
		r.must(err)
		_, err = WriteIndex(r.ctx, r.st, "org", from.idx, dops) // the base's pages are in r.st
		r.must(err)
		delta = append(delta, time.Since(t0))
		fs.Kill()
	}
	median := func(d []time.Duration) time.Duration {
		sort.Slice(d, func(a, b int) bool { return d[a] < d[b] })
		return d[len(d)/2]
	}
	t.Logf("entries=%d dirty_blocks=%d runs=%d full_median=%s delta_median=%s",
		len(ch.big), len(dirty), runs, median(full).Round(time.Millisecond), median(delta).Round(time.Millisecond))
}
