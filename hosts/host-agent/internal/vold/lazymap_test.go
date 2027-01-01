//go:build linux

package vold

import (
	"bytes"
	"context"
	"errors"
	"math/rand/v2"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// slowObjects is an object store whose map segment GETs take a while and
// fail some of the time.
type slowObjects struct {
	*memObjects
	failPct atomic.Int32
	maxWait time.Duration
	gets    atomic.Int64
	fails   atomic.Int64
	mu      sync.Mutex
	rng     *rand.Rand
}

func (o *slowObjects) GetMap(ctx context.Context, org, sha string) ([]byte, error) {
	o.gets.Add(1)
	o.mu.Lock()
	wait := time.Duration(o.rng.Int64N(int64(o.maxWait) + 1))
	fail := o.rng.IntN(100) < int(o.failPct.Load())
	o.mu.Unlock()
	select {
	case <-time.After(wait):
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	if fail {
		o.fails.Add(1)
		return nil, errors.New("injected: segment GET failed")
	}
	return o.memObjects.GetMap(ctx, org, sha)
}

// mountOn opens a mount of ref the way a cold host does: its map lazy (or
// loaded whole first), no segment on local disk, blocks from src's store.
func mountOn(t *testing.T, src *Mount, objs ObjectStore, ref CommitRef, whole bool) *Mount {
	t.Helper()
	ctx := context.Background()
	m, _, _ := newFastMount(t, ref.SizeBytes, false)
	m.d.cfg.Objects, m.d.cfg.Store = objs, src.d.cfg.Store
	// Every segment comes from the store (no local copy is kept), and no
	// decoded one is kept beside the maps: the worst a cold host sees.
	_ = os.RemoveAll(filepath.Join(m.d.cfg.DataDir, "maps"))
	m.d.segc.max = 1
	img, _, err := m.d.loadImageLazy(ctx, "org", "vol_fast", ref)
	if err != nil {
		t.Fatal(err)
	}
	if whole {
		if err := img.LoadAll(ctx, 32); err != nil {
			t.Fatal(err)
		}
	}
	ls := m.ls.Load()
	m.ls.Store(&layerSet{active: ls.active, base: img})
	m.st.BaseRef, m.st.BaseCommitID, m.st.MountedCommit = ref, ref.CommitID, ref
	return m
}

// TestLazyMapMatchesLoaded drives a mount whose map segments load as they
// are read (slow, failing GETs; a background fill racing the guest) and a
// mount of the same image loaded whole, through the same random reads,
// writes, discards, commits and forks. A read either returns what the whole
// map's mount returns or fails with the segment's error, never other bytes;
// a commit publishes the same image; a fork of either reads the same.
func TestLazyMapMatchesLoaded(t *testing.T) {
	const nseg = 64
	const size = nseg * SegmentBlocks * BlockSize // 256 GiB, sparse
	ctx := context.Background()
	for seed := uint64(1); seed <= 6; seed++ {
		// Odd seeds fill the map in the background, racing every op; even
		// ones load only what the ops ask for, so most run on a partial map.
		t.Run("", func(t *testing.T) { lazyMatches(t, ctx, size, seed, seed%2 == 1) })
	}
}

func lazyMatches(t *testing.T, ctx context.Context, size int64, seed uint64, fill bool) {
	rng := rand.New(rand.NewPCG(seed, 99))
	nb := size / BlockSize
	// The image both open: data in every segment.
	src, _, objs := newFastMount(t, size, false)
	buf := make([]byte, 64<<10)
	for i := 0; i < 300; i++ {
		n := (rng.IntN(16) + 1) * 4096
		for j := range buf[:n] {
			buf[j] = byte(rng.Uint32())
		}
		off := rng.Int64N(nb)*BlockSize + int64(rng.IntN(240))*4096
		if err := src.writeAt(ctx, buf[:n], off); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := src.commitEpoch(ctx, takeEpoch(t, src)); err != nil {
		t.Fatal(err)
	}
	head := src.BaseRef()

	slow := &slowObjects{memObjects: objs, maxWait: 2 * time.Millisecond, rng: rand.New(rand.NewPCG(seed, 7))}
	slow.failPct.Store(40)
	lazy := mountOn(t, src, slow, head, false)
	whole := mountOn(t, src, objs, head, true)
	if lazy.ls.Load().base.Complete() || !whole.ls.Load().base.Complete() {
		t.Fatal("the lazy mount's map is whole, or the whole one's is not")
	}
	if fill {
		lazy.fillBase() // races every op below
	}
	partialOps, partialCommits := 0, 0

	segErrs := 0
	// retry runs op on the lazy mount until it succeeds. Each failure must
	// be a map segment's error: an op that fails part way left nothing the
	// guest can read (it is repeated, as a guest's retry would).
	retry := func(what string, op func() error) {
		for try := 0; ; try++ {
			err := op()
			if err == nil {
				return
			}
			var se *errMapSegment
			if !errors.As(err, &se) {
				t.Fatalf("%s: %v (not a map segment's error)", what, err)
			}
			segErrs++
			if try > 200 {
				t.Fatalf("%s: still failing after %d tries: %v", what, try, err)
			}
		}
	}
	randRange := func() (int64, int) {
		n := (rng.IntN(24) + 1) * 512
		if rng.IntN(5) == 0 {
			n = BlockSize + rng.IntN(BlockSize)
		}
		off := rng.Int64N(nb)*BlockSize + int64(rng.IntN(BlockSize/512))*512
		return min(off, size-int64(n)), n
	}
	compareRead := func(off int64, n int) {
		got, want := make([]byte, n), make([]byte, n)
		retry("read", func() error { return lazy.readAt(ctx, got, off) })
		if err := whole.readAt(ctx, want, off); err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, want) {
			t.Fatalf("read %d+%d: the lazy map's mount returned other bytes", off, n)
		}
	}
	forks := 0
	for step := 0; step < 200; step++ {
		k := rng.IntN(20)
		if !lazy.ls.Load().base.Complete() {
			partialOps++
			if k >= 15 && k < 18 {
				partialCommits++
			}
		}
		switch {
		case k < 8:
			// Several reads at once, beside the fill.
			var wg sync.WaitGroup
			type rd struct {
				off int64
				n   int
			}
			rs := make([]rd, 4)
			for i := range rs {
				rs[i].off, rs[i].n = randRange()
			}
			var mu sync.Mutex
			for _, r := range rs {
				wg.Add(1)
				go func() {
					defer wg.Done()
					got, want := make([]byte, r.n), make([]byte, r.n)
					var err error
					for try := 0; try < 200; try++ {
						if err = lazy.readAt(ctx, got, r.off); err == nil {
							break
						}
						var se *errMapSegment
						if !errors.As(err, &se) {
							break
						}
						mu.Lock()
						segErrs++
						mu.Unlock()
					}
					werr := whole.readAt(ctx, want, r.off)
					if err != nil || werr != nil || !bytes.Equal(got, want) {
						t.Errorf("read %d+%d: lazy %v, whole %v, same bytes %v", r.off, r.n, err, werr, bytes.Equal(got, want))
					}
				}()
			}
			wg.Wait()
			if t.Failed() {
				t.FailNow()
			}
		case k < 13:
			off, n := randRange()
			p := make([]byte, n)
			for j := range p {
				p[j] = byte(rng.Uint32())
			}
			retry("write", func() error { return lazy.writeAt(ctx, p, off) })
			if err := whole.writeAt(ctx, p, off); err != nil {
				t.Fatal(err)
			}
			compareRead(off, n)
		case k < 15:
			off, n := randRange()
			retry("discard", func() error { return lazy.zeroRange(ctx, off, int64(n)) })
			if err := whole.zeroRange(ctx, off, int64(n)); err != nil {
				t.Fatal(err)
			}
			compareRead(off, n)
		case k < 18:
			le, lerr := lazy.switchEpoch(false)
			we, werr := whole.switchEpoch(false)
			if lerr != nil || werr != nil || (le == nil) != (we == nil) {
				t.Fatalf("switch epoch: %v %v %v %v", le, lerr, we, werr)
			}
			if le == nil {
				continue // nothing written since the last commit
			}
			retry("commit", func() error { _, err := lazy.commitEpoch(ctx, le); return err })
			if _, err := whole.commitEpoch(ctx, we); err != nil {
				t.Fatal(err)
			}
			lazy.baseWG.Wait()
			if l, w := lazy.BaseRef().ImageSha, whole.BaseRef().ImageSha; l != w {
				t.Fatalf("step %d: the lazy map's commit published image %.12s, the whole map's %.12s", step, l, w)
			}
		default:
			// A fork: a clone of each map, written apart, then a mount of
			// the lazy one's head on its host (the segment cache shared).
			forks++
			lb, wb := lazy.ls.Load().base, whole.ls.Load().base
			lc, wc := lb.Clone(), wb.Clone()
			for i := 0; i < 8; i++ {
				blk := rng.Int64N(nb)
				s := sum([]byte{byte(i), byte(step)})
				var lerr error
				for try := 0; try < 200; try++ {
					if lerr = lc.Ready(ctx, blk, blk+1); lerr == nil {
						break
					}
				}
				if lerr != nil {
					t.Fatal(lerr)
				}
				lc.Set(blk, s)
				wc.Set(blk, s)
				if got, err := lb.AtErr(ctx, blk); err == nil && got != wb.At(blk) {
					t.Fatalf("a Set on a clone changed its source's block %d", blk)
				}
			}
			for i := 0; i < 32; i++ {
				blk := rng.Int64N(nb)
				var got Sha
				var err error
				for try := 0; try < 200; try++ {
					if got, err = lc.AtErr(ctx, blk); err == nil {
						break
					}
				}
				if err != nil || got != wc.At(blk) {
					t.Fatalf("fork: block %d of the lazy clone differs (%v)", blk, err)
				}
			}
			// A mount of the lazy one's head on the same host (its segment
			// cache shared), against the whole map's base: the same image.
			img, _, err := lazy.d.loadImageLazy(ctx, "org", "vol_fast", lazy.BaseRef())
			if err != nil {
				t.Fatal(err)
			}
			for i := 0; i < 64; i++ {
				blk := rng.Int64N(nb)
				var got Sha
				for try := 0; try < 200; try++ {
					if got, err = img.AtErr(ctx, blk); err == nil {
						break
					}
				}
				if err != nil || got != wb.At(blk) {
					t.Fatalf("fork of the head: block %d differs (%v)", blk, err)
				}
			}
		}
	}
	// Whole at last: the fill (faults off) leaves the same map.
	slow.failPct.Store(0)
	lb := lazy.ls.Load().base
	if err := lb.LoadAll(ctx, 32); err != nil {
		t.Fatal(err)
	}
	wb := whole.ls.Load().base
	if lb.NonZero() != wb.NonZero() {
		t.Fatalf("non-zero blocks: lazy %d, whole %d", lb.NonZero(), wb.NonZero())
	}
	for s := int64(0); s*SegmentBlocks < nb; s++ {
		lo, hi := s*SegmentBlocks, min((s+1)*SegmentBlocks, nb)
		a, b := lb.Range(lo, hi), wb.Range(lo, hi)
		for i := range a {
			if a[i] != b[i] {
				t.Fatalf("block %d: lazy %x, whole %x", lo+int64(i), a[i][:4], b[i][:4])
			}
		}
	}
	t.Logf("seed %d (fill %v): %d segment GETs (%d failed), %d ops failed with a segment error and were retried; %d of 200 ops (%d commits) on a partial map, %d forks",
		seed, fill, slow.gets.Load(), slow.fails.Load(), segErrs, partialOps, partialCommits, forks)
}

// A cold lazy open fetches no segment; the first read fetches its own.
func TestLazyOpenFetchesOnlyWhatIsRead(t *testing.T) {
	const size = 8 * SegmentBlocks * BlockSize
	ctx := context.Background()
	src, _, objs := newFastMount(t, size, false)
	for s := int64(0); s < 8; s++ {
		if err := src.writeAt(ctx, bytes.Repeat([]byte{byte(s + 1)}, 4096), s*SegmentBlocks*BlockSize+5*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := src.commitEpoch(ctx, takeEpoch(t, src)); err != nil {
		t.Fatal(err)
	}
	slow := &slowObjects{memObjects: objs, rng: rand.New(rand.NewPCG(1, 1))}
	m := mountOn(t, src, slow, src.BaseRef(), false)
	if n := slow.gets.Load(); n != 0 {
		t.Fatalf("the open fetched %d segments", n)
	}
	p := make([]byte, 4096)
	if err := m.readAt(ctx, p, 3*SegmentBlocks*BlockSize+5*BlockSize); err != nil || p[0] != 4 {
		t.Fatalf("read: %v %d", err, p[0])
	}
	if n := slow.gets.Load(); n != 1 {
		t.Fatalf("the first read fetched %d segments, want its own", n)
	}
	if m.ls.Load().base.Pending() != 7 {
		t.Fatalf("pending %d, want 7", m.ls.Load().base.Pending())
	}
	// A failed fetch is an I/O error, never a hole, and leaves it pending.
	slow.failPct.Store(100)
	err := m.readAt(ctx, p, 6*SegmentBlocks*BlockSize+5*BlockSize)
	var se *errMapSegment
	if !errors.As(err, &se) {
		t.Fatalf("read over a failing segment: %v", err)
	}
	if m.ls.Load().base.Pending() != 7 {
		t.Fatal("a failed fetch changed what is pending")
	}
	slow.failPct.Store(0)
	m.fillBase()
	deadline := time.Now().Add(10 * time.Second)
	for !m.ls.Load().base.Complete() && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if !m.ls.Load().base.Complete() {
		t.Fatal("the background fill did not load the map")
	}
	if err := m.readAt(ctx, p, 6*SegmentBlocks*BlockSize+5*BlockSize); err != nil || p[0] != 7 {
		t.Fatalf("read after the fill: %v %d", err, p[0])
	}
}
