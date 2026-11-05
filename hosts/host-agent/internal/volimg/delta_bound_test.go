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
	// One block in each of 3*warmWindowRegions regions: a window ends
	// after warmWindowRegions of them.
	var many []uint64
	for r := uint64(0); r < 3*warmWindowRegions; r++ {
		many = append(many, r*256)
	}
	end := warmWindow(many, 0, bs)
	if end != warmWindowRegions {
		t.Fatalf("window ends at %d, want %d", end, warmWindowRegions)
	}
	if e2 := warmWindow(many, end, bs); e2 != 2*warmWindowRegions {
		t.Fatalf("second window ends at %d", e2)
	}
	if e3 := warmWindow(many, 2*warmWindowRegions, bs); e3 != len(many) {
		t.Fatalf("last window ends at %d, want %d", e3, len(many))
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

// Warm windows are bounded: a scan over many cache blocks never has more
// than warmWindowRegions of them warmed ahead of the block it reads.
func TestWarmWindowsStayAheadOfTheScanByAWindow(t *testing.T) {
	const bs = 4096
	var blocks []uint64
	for r := uint64(0); r < 5*warmWindowRegions+3; r++ {
		blocks = append(blocks, r*256)
	}
	for i := 0; i < len(blocks); {
		j := warmWindow(blocks, i, bs)
		if n := coldRegions(blocks[i:j], bs); n > warmWindowRegions {
			t.Fatalf("a window of %d cache blocks", n)
		}
		i = j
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
	withStatFS(t, func() (StatFS, error) { return StatFS{}, errors.New("helper gone") }, 64<<20)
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
