package volimg

import (
	"context"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// quorumWait is how long a read waits for its quorum before it fails the plan.
// It only ends a plan that will never reach the quorum.
const quorumWait = 30 * time.Second

// slowRecipes holds every recipe read until quorum of them are in flight at
// once, then answers after a delay, counting how many are in flight. A plan
// that reads fewer at a time never reaches the quorum and fails on its first
// read.
type slowRecipes struct {
	*MemStore
	delay                time.Duration
	quorum               int64
	reached              chan struct{}
	reach                sync.Once
	gets, inFlight, peak atomic.Int64
}

func (s *slowRecipes) GetRecipe(ctx context.Context, org, sha string) (*Recipe, error) {
	s.gets.Add(1)
	n := s.inFlight.Add(1)
	defer s.inFlight.Add(-1)
	for p := s.peak.Load(); n > p && !s.peak.CompareAndSwap(p, n); p = s.peak.Load() {
	}
	if n >= s.quorum {
		s.reach.Do(func() { close(s.reached) })
	}
	select {
	case <-s.reached:
	case <-time.After(quorumWait):
		return nil, fmt.Errorf("%d reads in flight after %s, wanted %d at once", s.peak.Load(), quorumWait, s.quorum)
	}
	time.Sleep(s.delay)
	return s.MemStore.GetRecipe(ctx, org, sha)
}

// A plan reads the base recipes of the blocks it partly rewrites a full window
// at a time and never more, and never reads one for a block it rewrites whole.
// The window is proved by counting reads in flight, not by timing the plan:
// a timed bound also measures how busy the machine is.
func TestPlanReadsBaseRecipesAhead(t *testing.T) {
	const n, whole, delay = 48, 8, 50 * time.Millisecond
	st := NewMemStore()
	img := cdcData(3, n*BlockSize)
	blocks := make([]int64, n)
	base := map[int64]SHA{}
	for b := range blocks {
		blocks[b] = int64(b)
		base[int64(b)] = Sum(img[b*BlockSize : (b+1)*BlockSize])
	}
	read := func(off int64, p []byte) error { copy(p, img[off:]); return nil }
	if _, err := WriteChunked(context.Background(), ChunkedWrite{Org: "org", VolumeID: "vol", Upload: "vc_base", Store: st, Shas: base,
		Plan: ChunkPlanIn{Blocks: blocks, Read: read, Dirty: func(int64) bool { return true }}}); err != nil {
		t.Fatal(err)
	}

	// The next commit rewrites one unit of each block, and the first few whole.
	img = append([]byte(nil), img...)
	for b := 0; b < n; b++ {
		copy(img[b*BlockSize:], cdcData(uint64(100+b), UnitSize))
	}
	slow := &slowRecipes{MemStore: st, delay: delay, quorum: min(baseAhead, n-whole), reached: make(chan struct{})}
	plan, err := PlanChunks(ChunkPlanIn{Blocks: blocks, Read: read,
		Dirty: func(u int64) bool { return u%unitsPerBlock == 0 || u/unitsPerBlock < whole },
		Base: func(blk int64) (*Recipe, error) {
			return slow.GetRecipe(context.Background(), "org", base[blk].String())
		}})
	if err != nil {
		t.Fatal(err)
	}
	if g := slow.gets.Load(); g != n-whole {
		t.Fatalf("%d base recipe reads for %d partly rewritten blocks", g, n-whole)
	}
	if plan.Stats.Inherited == 0 {
		t.Fatal("nothing inherited from the base")
	}
	if p := slow.peak.Load(); p > baseAhead {
		t.Fatalf("%d reads in flight, bound is %d", p, baseAhead)
	}
	t.Logf("%d base recipes, peak %d reads in flight", n-whole, slow.peak.Load())
}
