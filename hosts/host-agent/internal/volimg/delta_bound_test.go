package volimg

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestColdRegionsAndWindow(t *testing.T) {
	const bs = 4096
	// Three blocks in region 0, two in region 2, one in region 5.
	blocks := []uint64{0, 1, 255, 512, 600, 1280}
	if n := coldRegions(blocks, bs); n != 3 {
		t.Fatalf("%d regions, want 3", n)
	}
	if n := coldRegions(nil, bs); n != 0 {
		t.Fatalf("%d regions of none", n)
	}
	// One block in each of many regions: windows are whole batches, no
	// more than warmWindowRegions cache blocks, and together cover every
	// block with no gap (a scan batch is never half outside its window).
	var many []uint64
	for r := uint64(0); r < 5*warmWindowRegions+17; r++ {
		many = append(many, r*256)
	}
	for i := 0; i < len(many); {
		end := warmWindow(many, i, bs)
		if end <= i {
			t.Fatalf("empty window at %d", i)
		}
		if end != len(many) && (end-i)%direntBatch != 0 {
			t.Fatalf("window [%d,%d) is not whole batches", i, end)
		}
		if n := coldRegions(many[i:end], bs); n > warmWindowRegions {
			t.Fatalf("a window of %d cache blocks", n)
		}
		i = end
	}
	// A batch touching more regions than a window holds is a window alone.
	if end := warmWindow(many, 0, bs); end != direntBatch {
		t.Fatalf("first window ends at %d, want %d", end, direntBatch)
	}
}

func TestWalkColdBytes(t *testing.T) {
	g := Geometry{InodeSize: 256}
	s := StatFS{Inodes: 1000, FreeInodes: 100, FirstIno: 11}
	if got, want := walkColdBytes(g, s), int64(890)*(256+direntBytes); got != want {
		t.Fatalf("walk bytes %d, want %d", got, want)
	}
	if walkColdBytes(g, StatFS{}) > 1024 {
		t.Fatal("an empty StatFS has a cost")
	}
}

type warmGateIO struct {
	cur, peak atomic.Int64
	hold      time.Duration
}

func (g *warmGateIO) ReadAt(p []byte, off int64) (int, error) {
	n := g.cur.Add(1)
	for {
		pk := g.peak.Load()
		if n <= pk || g.peak.CompareAndSwap(pk, n) {
			break
		}
	}
	time.Sleep(g.hold)
	g.cur.Add(-1)
	return len(p), nil
}

func (g *warmGateIO) WriteAt(p []byte, off int64) (int, error) { return 0, nil }

// Several commits' warm reads together stay inside the host's warm slots,
// and each one's inside readAheadPages.
func TestWarmImageSharesTheHostBound(t *testing.T) {
	const bs = 4096
	var blocks []uint64
	for r := uint64(0); r < 200; r++ {
		blocks = append(blocks, r*256)
	}
	io := &warmGateIO{hold: 2 * time.Millisecond}
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			d := &deltaRun{ctx: context.Background(), fs: &Volfs{img: io}}
			d.warmImage(blocks, bs)
		}()
	}
	wg.Wait()
	if p := io.peak.Load(); p > int64(cap(hostWarm)) {
		t.Fatalf("%d warm reads in flight, the host bound is %d", p, cap(hostWarm))
	}
	if len(hostWarm) != 0 {
		t.Fatalf("%d warm slots leaked", len(hostWarm))
	}
}

// A warm read waiting for a host slot gives up with its context.
func TestWarmImageHonoursItsContext(t *testing.T) {
	for i := 0; i < cap(hostWarm); i++ {
		hostWarm <- struct{}{}
	}
	defer func() {
		for i := 0; i < cap(hostWarm); i++ {
			<-hostWarm
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	io := &warmGateIO{}
	d := &deltaRun{ctx: ctx, fs: &Volfs{img: io}}
	var blocks []uint64
	for r := uint64(0); r < 40; r++ {
		blocks = append(blocks, r*256)
	}
	done := make(chan struct{})
	go func() { d.warmImage(blocks, 4096); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("warmImage waits on a full host bound past its context")
	}
	if io.peak.Load() != 0 {
		t.Fatal("a warm read ran with no slot")
	}
}

func withStatFS(t *testing.T, fn func() (StatFS, error), budget int64) {
	t.Helper()
	oldS, oldB := testStatFS, minColdBudget
	testStatFS, minColdBudget = fn, budget
	t.Cleanup(func() { testStatFS, minColdBudget = oldS, oldB })
}

func smallFS() (StatFS, error) {
	return StatFS{Inodes: 100, FreeInodes: 90, FirstIno: 11, BlockSize: 4096}, nil
}

// writeInPlace overwrites one block of each file in the image, as writes
// whose inodes never reached the disk do: scattered dirty blocks no changed
// inode holds, each in its own cache block.
func writeInPlace(r *deltaRig, paths []string, nblk int) {
	for _, p := range paths {
		e, ok, err := r.base.Lookup(r.ctx, p)
		r.must(err)
		if !ok || len(e.Extents) == 0 {
			r.t.Fatalf("%s: no data in the base index", p)
		}
		off := int64(e.Extents[0].ImageOff)
		prev := r.raw
		r.raw = func() {
			if prev != nil {
				prev()
			}
			_, err := r.f.WriteAt(bytes.Repeat([]byte{0x5a}, nblk*FSBlockSize), off)
			r.must(err)
		}
	}
}

func scatteredRig(t *testing.T, files int) (*deltaRig, []string) {
	r := newDeltaRigSized(t, 256<<20, 20_000)
	var paths []string
	r.commit("populate, big files", func(fs *Volfs) {
		populate(r, fs)
		for i := 0; i < files; i++ {
			p := fmt.Sprintf("b/big%d", i)
			mkfilled(r, fs, p, 512, byte(i+1)) // 2 MiB each: its own cache blocks
			paths = append(paths, p)
		}
	})
	return r, paths
}

// Dirty blocks scattered over more cache blocks than the walk's cold bytes
// fall back to the full walk, and the index is the walk's.
func TestDirentScanIsBoundedInColdBytes(t *testing.T) {
	r, paths := scatteredRig(t, 8)
	withStatFS(t, smallFS, 2<<20)
	// The bound applies to a cold image, which the probe measures: make
	// the image cold rather than rely on the runner's disk and page cache.
	r.wrap = func(io ImageIO) ImageIO { return &imgDelayIO{ImageIO: io, cold: 15 * time.Millisecond} }
	writeInPlace(r, paths, 1)
	r.commit("a block in each of 8 files, in place; mv a/f1", func(fs *Volfs) { r.must(fs.Rename("a/f1", "b/moved")) })
	st := r.stats[len(r.stats)-1]
	if !st.FullRescan || st.Why != "dirent_cold" {
		t.Fatalf("not the full walk over the cold bound: %+v", st)
	}
}

// Within the cold bytes the same commit stays a delta, and its index equals
// the walk's (the rig checks).
func TestDirentScanWithinColdBytesStaysADelta(t *testing.T) {
	r, paths := scatteredRig(t, 8)
	withStatFS(t, smallFS, 64<<20)
	writeInPlace(r, paths, 1)
	r.commit("a block in each of 8 files, in place; mv a/f1", func(fs *Volfs) { r.must(fs.Rename("a/f1", "b/moved")) })
	st := r.stats[len(r.stats)-1]
	if st.FullRescan || st.DirentBlocks == 0 || !st.DataWalk {
		t.Fatalf("not a delta over the scattered blocks: %+v", st)
	}
}

// A StatFS that fails leaves the dirent scan on its default bound: the
// delta is neither aborted nor made a full walk.
func TestDirentScanSurvivesAFailingStatFS(t *testing.T) {
	r := newDeltaRig(t)
	r.commit("populate", func(fs *Volfs) { populate(r, fs) })
	withStatFS(t, func() (StatFS, error) { return StatFS{}, errors.New("helper gone") }, 0)
	r.commit("mv a/f1 b/moved", func(fs *Volfs) { r.must(fs.Rename("a/f1", "b/moved")) })
	st := r.stats[len(r.stats)-1]
	if st.FullRescan || st.DirentBlocks == 0 {
		t.Fatalf("a failing StatFS changed the delta: %+v", st)
	}
}

// With the bound raised for a disk of many files, more in-place data than
// the data walk takes (the base's pages are read for its owners) falls
// back to the full walk.
func TestDirentScanBoundsTheDataWalk(t *testing.T) {
	r := newDeltaRigSized(t, 256<<20, 20_000)
	r.commit("populate, one big file", func(fs *Volfs) {
		populate(r, fs)
		mkfilled(r, fs, "b/huge", 20480, 7) // 80 MiB
	})
	big := func() (StatFS, error) {
		return StatFS{Inodes: 2_000_000, FreeInodes: 0, FirstIno: 11, BlockSize: 4096}, nil
	}
	withStatFS(t, big, 1<<40)
	writeInPlace(r, []string{"b/huge"}, 20480)
	r.commit("all of b/huge, in place; mv a/f1", func(fs *Volfs) { r.must(fs.Rename("a/f1", "b/moved")) })
	st := r.stats[len(r.stats)-1]
	if !st.FullRescan || st.Why != "data_cap" {
		t.Fatalf("not the full walk past the data bound: %+v", st)
	}
}

// imgDelayIO delays the first read of each 1 MiB region by cold, as a cold
// image does; a warm image has cold = 0.
type imgDelayIO struct {
	ImageIO
	cold time.Duration
	mu   sync.Mutex
	seen map[int64]bool
}

func (g *imgDelayIO) ReadAt(p []byte, off int64) (int, error) {
	g.mu.Lock()
	if g.seen == nil {
		g.seen = map[int64]bool{}
	}
	first := !g.seen[off/imageWarmRegion]
	g.seen[off/imageWarmRegion] = true
	g.mu.Unlock()
	if first && g.cold > 0 {
		time.Sleep(g.cold)
	}
	return g.ImageIO.ReadAt(p, off)
}

func TestImageColdMeasuresTheReads(t *testing.T) {
	const bs = 4096
	var blocks []uint64
	for r := uint64(0); r < 40; r++ {
		blocks = append(blocks, r*256)
	}
	for _, c := range []struct {
		cold time.Duration
		want bool
	}{{0, false}, {20 * time.Millisecond, true}} {
		d := &deltaRun{ctx: context.Background(), fs: &Volfs{img: &imgDelayIO{ImageIO: &recordIO{}, cold: c.cold}}}
		if got := d.imageCold(blocks, bs); got != c.want {
			t.Fatalf("cold %v: imageCold=%v", c.cold, got)
		}
	}
	// Too few regions to sample is not cold, and reads nothing.
	rec := &recordIO{}
	d := &deltaRun{ctx: context.Background(), fs: &Volfs{img: rec}}
	if d.imageCold(blocks[:coldProbeSamples-1], bs) || len(rec.offs) != 0 {
		t.Fatal("a short scan was probed")
	}
	if len(hostWarm) != 0 {
		t.Fatal("probe leaked warm slots")
	}
}

// Over the cold bound, a warm image stays a delta: the regions are in the
// cache, so nothing the bound prices is fetched. The same commit on a cold
// image falls back.
func TestDirentScanColdBoundIsForColdImages(t *testing.T) {
	for _, c := range []struct {
		name string
		cold time.Duration
		full bool
	}{{"warm", 0, false}, {"cold", 15 * time.Millisecond, true}} {
		t.Run(c.name, func(t *testing.T) {
			r, paths := scatteredRig(t, 12)
			withStatFS(t, smallFS, 2<<20)
			r.wrap = func(io ImageIO) ImageIO { return &imgDelayIO{ImageIO: io, cold: c.cold} }
			writeInPlace(r, paths, 1)
			r.commit("a block in each of 12 files, in place; mv a/f1", func(fs *Volfs) { r.must(fs.Rename("a/f1", "b/moved")) })
			st := r.stats[len(r.stats)-1]
			if st.FullRescan != c.full {
				t.Fatalf("%s: %+v", c.name, st)
			}
			if c.full && st.Why != "dirent_cold" {
				t.Fatalf("%s: why=%q", c.name, st.Why)
			}
		})
	}
}

// The data bound is an input bound: the scan stops after the batch that
// takes it past the bound (the later check on the unowned set is not what
// stops it).
func TestDirentScanStopsAtTheDataBound(t *testing.T) {
	r := newDeltaRigSized(t, 256<<20, 20_000)
	r.commit("populate, one big file", func(fs *Volfs) {
		populate(r, fs)
		mkfilled(r, fs, "b/huge", 20480, 7)
	})
	withStatFS(t, func() (StatFS, error) {
		return StatFS{Inodes: 2_000_000, FreeInodes: 0, FirstIno: 11, BlockSize: 4096}, nil
	}, 1<<40)
	writeInPlace(r, []string{"b/huge"}, 20480)
	r.commit("all of b/huge, in place; mv a/f1", func(fs *Volfs) { r.must(fs.Rename("a/f1", "b/moved")) })
	st := r.stats[len(r.stats)-1]
	if !st.FullRescan || st.Why != "data_cap" {
		t.Fatalf("%+v", st)
	}
}

// A failing StatFS disables the cold bound (it is not a 64 MiB bound):
// scattered blocks over many cache blocks stay a delta on a cold image.
func TestFailingStatFSDisablesTheColdBound(t *testing.T) {
	r, paths := scatteredRig(t, 12)
	withStatFS(t, func() (StatFS, error) { return StatFS{}, errors.New("helper gone") }, 2<<20)
	r.wrap = func(io ImageIO) ImageIO { return &imgDelayIO{ImageIO: io, cold: 15 * time.Millisecond} }
	writeInPlace(r, paths, 1)
	r.commit("12 in-place blocks; mv a/f1", func(fs *Volfs) { r.must(fs.Rename("a/f1", "b/moved")) })
	if st := r.stats[len(r.stats)-1]; st.FullRescan {
		t.Fatalf("%+v", st)
	}
}
