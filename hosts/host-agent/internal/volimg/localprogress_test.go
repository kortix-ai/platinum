package volimg

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// A retry whose chunks the first try stored plans and resolves them without
// one store request (MemStore reports none): its progress is the work it
// does locally, at least once per segment laid out and per batch resolved.
// Before, such a retry reported nothing from its first chunk to its last,
// and a commit deadline that follows progress saw it as stuck.
func TestAllKnownRetryReportsLocalProgress(t *testing.T) {
	f := newRetryFixture(64<<20, 7)
	st := NewMemStore()
	first, err := f.write(context.Background(), st, nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	known := map[SHA]ChunkRef{}
	for _, r := range first.Stored {
		known[r.Sha] = r
	}
	var n atomic.Int64
	ctx := WithProgress(context.Background(), func() { n.Add(1) })
	second, err := f.write(ctx, st, nil, nil, known)
	if err != nil {
		t.Fatal(err)
	}
	if second.NewChunks != 0 || second.Packs != 0 {
		t.Fatalf("the retry stored %d chunks in %d packs, want none", second.NewChunks, second.Packs)
	}
	segs := second.Plan.FileBytes / planSegBytes
	batches := second.Plan.FileBytes / chunkBatchBytes
	if got := n.Load(); got < segs+batches {
		t.Fatalf("an all-known retry of %d MiB reported progress %d time(s), want at least %d (segments) + %d (batches)",
			second.Plan.FileBytes>>20, got, segs, batches)
	}
	f.check(t, st)
}

// A plan that inherits every unit from its base calls New for nothing, and
// still reports progress once per segment it lays out: one per block here.
func TestInheritedPlanReportsProgress(t *testing.T) {
	const n = 16
	st := NewMemStore()
	img := cdcData(5, n*BlockSize)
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
	var news, progress int
	plan, err := PlanChunks(ChunkPlanIn{Blocks: blocks, Read: read,
		Dirty: func(int64) bool { return false },
		Base: func(blk int64) (*Recipe, error) {
			return st.GetRecipe(context.Background(), "org", base[blk].String())
		},
		New:      func(int, SHA, []byte) error { news++; return nil },
		Progress: func() { progress++ }})
	if err != nil {
		t.Fatal(err)
	}
	if news != 0 || plan.Stats.InheritedBytes != n*BlockSize {
		t.Fatalf("new=%d inherited=%dB, want 0 and %dB", news, plan.Stats.InheritedBytes, n*BlockSize)
	}
	if progress != n {
		t.Fatalf("progress reported %d time(s) over %d inherited blocks", progress, n)
	}
}

// A plan stops once its context is done, at the next segment at the latest:
// the commit deadline's stall and cap stop a plan, not only what follows it.
func TestPlanStopsWithItsContext(t *testing.T) {
	const size = 32 << 20
	img := cdcData(9, size)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var laid int
	t0 := time.Now()
	_, err := PlanChunks(ChunkPlanIn{Blocks: blocksOf(size), Ctx: ctx,
		Files: []FileExtents{{Ino: 12, Extents: []Extent{{ImageOff: 0, Len: size}}}},
		Read: func(off int64, p []byte) error {
			time.Sleep(5 * time.Millisecond) // a plan that takes a while
			copy(p, img[off:])
			return nil
		},
		Dirty: func(int64) bool { return true },
		Progress: func() {
			if laid++; laid == 2 {
				cancel()
			}
		}})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want the context's", err)
	}
	if laid != 2 {
		t.Fatalf("the plan laid out %d segments, %d past its cancel", laid, laid-2)
	}
	if took := time.Since(t0); took > 2*time.Second {
		t.Fatalf("a cancelled plan took %s to return", took)
	}
	// Already done: nothing is laid out at all.
	var none int
	if _, err := PlanChunks(ChunkPlanIn{Blocks: blocksOf(size), Ctx: ctx,
		Files: []FileExtents{{Ino: 12, Extents: []Extent{{ImageOff: 0, Len: size}}}},
		Read:  func(off int64, p []byte) error { copy(p, img[off:]); return nil },
		Dirty: func(int64) bool { return true }, Progress: func() { none++ }}); !errors.Is(err, context.Canceled) || none != 0 {
		t.Fatalf("a plan under a done context: err=%v progress=%d", err, none)
	}
}

func blocksOf(size int64) []int64 {
	var out []int64
	for b := int64(0); b*BlockSize < size; b++ {
		out = append(out, b)
	}
	return out
}

// FullIndex and a full rescan report progress once per directory they list;
// they ask the store nothing on a warm base.
func TestFullIndexAndRescanReportProgressPerDirectory(t *testing.T) {
	r := newDeltaRig(t)
	r.commit("populate", func(fs *Volfs) { populate(r, fs) })
	fs := r.open(false)
	var n atomic.Int64
	ctx := WithProgress(context.Background(), func() { n.Add(1) })
	ops, err := FullIndex(ctx, fs, VidOf("vc_full"))
	fs.Kill()
	r.must(err)
	var dirs int64
	for _, op := range ops {
		if op.Entry != nil && op.Entry.Type == TypeDir {
			dirs++
		}
	}
	if got := n.Load(); got != dirs {
		t.Fatalf("FullIndex over %d directories reported progress %d time(s)", dirs, got)
	}

	old := maxDirentScan
	maxDirentScan = -1 // the next commit rescans in full
	t.Cleanup(func() { maxDirentScan = old })
	n.Store(0)
	r.ctx = ctx
	r.commit("mkfile", func(fs *Volfs) { mkfile(r, fs, "a/new") })
	if st := r.stats[len(r.stats)-1]; !st.FullRescan {
		t.Fatalf("the commit did not rescan in full: %+v", st)
	}
	if got := n.Load(); got < dirs {
		t.Fatalf("a full rescan over %d directories reported progress %d time(s)", dirs, got)
	}
}

// An incremental delta that adds a new tree under an existing directory
// walks that tree locally, and reports progress once per new directory it
// lists, not once for the whole tree.
func TestIncrementalDeltaReportsProgressPerNewDirectory(t *testing.T) {
	r := newDeltaRig(t)
	r.commit("populate", func(fs *Volfs) { populate(r, fs) })
	var n atomic.Int64
	r.ctx = WithProgress(context.Background(), func() { n.Add(1) })
	const dirs = 40
	r.commit("subtree", func(fs *Volfs) {
		mkdir(r, fs, "a/new")
		for i := 0; i < dirs; i++ {
			mkdir(r, fs, fmt.Sprintf("a/new/d%d", i))
			mkfile(r, fs, fmt.Sprintf("a/new/d%d/f", i))
		}
	})
	st := r.stats[len(r.stats)-1]
	if st.FullRescan {
		t.Fatalf("the commit rescanned in full, want the rescan of a: %+v", st)
	}
	if got := n.Load(); got < dirs {
		t.Fatalf("a delta adding %d directories reported progress %d time(s): %+v", dirs, got, st)
	}
}

// gateIO holds every read once closed, until opened again: a pt-volfs whose
// image reads hang.
type gateIO struct {
	fileIO
	mu   sync.Mutex
	shut chan struct{} // nil: open
}

func (g *gateIO) ReadAt(p []byte, off int64) (int, error) {
	g.mu.Lock()
	c := g.shut
	g.mu.Unlock()
	if c != nil {
		<-c
	}
	return g.fileIO.ReadAt(p, off)
}

// A FullIndex whose image reads hang reports no progress while they do: the
// commit deadline still ends a try behind a wedged pt-volfs.
func TestFullIndexBehindAHungImageReportsNothing(t *testing.T) {
	r := newDeltaRig(t)
	r.commit("populate", func(fs *Volfs) { populate(r, fs) })
	g := &gateIO{fileIO: fileIO{r.f}}
	fs, err := StartVolfs(context.Background(), VolfsOptions{Helper: r.helper}, g)
	r.must(err)
	defer fs.Kill()
	release := make(chan struct{})
	g.mu.Lock()
	g.shut = release
	g.mu.Unlock()
	var n atomic.Int64
	ctx := WithProgress(context.Background(), func() { n.Add(1) })
	done := make(chan error, 1)
	go func() {
		_, err := FullIndex(ctx, fs, VidOf("vc_hung"))
		done <- err
	}()
	time.Sleep(100 * time.Millisecond)
	before := n.Load()
	time.Sleep(300 * time.Millisecond)
	select {
	case err := <-done:
		t.Fatalf("FullIndex finished behind hung reads: %v", err)
	default:
	}
	if after := n.Load(); after != before || after >= 3 {
		t.Fatalf("progress went from %d to %d while every image read hung", before, after)
	}
	close(release)
	r.must(<-done)
}
