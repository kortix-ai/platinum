//go:build linux

package vold

import (
	"context"
	"errors"
	"os"
	"sync/atomic"
	"testing"
	"time"
)

// metaReady is a metadata mount whose geometry is loaded and whose first
// window has landed.
func metaReady(t *testing.T, x *synthExt4) *Mount {
	t.Helper()
	m := metaMount(t, x)
	p := make([]byte, 4096)
	if err := m.readAt(context.Background(), p, x.inodeOff(0, 0)); err != nil {
		t.Fatal(err)
	}
	waitMeta(t, "the geometry", func() bool { mm := m.meta.cur.Load(); return mm != nil && mm.geom != nil })
	waitMeta(t, "the first window", func() bool { return govIdle(m) && !m.meta.loading.Load() })
	return m
}

// metaHas reports whether group g's metadata block is in L1.
func metaHas(m *Mount, x *synthExt4, g int64) bool {
	return m.d.l1.Has("org", x.img.Blocks[x.metaBlock(g)].String())
}

// saturate takes every free governor slot and returns their release.
func saturate(m *Mount) func() {
	n := 0
	for m.d.gov.tryAcquire() {
		n++
	}
	return func() {
		for i := 0; i < n; i++ {
			m.d.gov.release()
		}
	}
}

// Another mount's commit in its compose or index walk (in its upload wave,
// putting nothing) no longer turns the host's metadata prefetch off.
func TestMetaPrefetchDuringOtherMountCommitIndex(t *testing.T) {
	x := newSynthExt4(t, 8<<30, 1000, 0)
	m := metaReady(t, x)
	m.d.commitUploads.Add(1) // the other mount's index walk
	defer m.d.commitUploads.Add(-1)
	issued := m.d.metaIssued.Load()
	p := make([]byte, 4096)
	if err := m.readAt(context.Background(), p, x.inodeOff(45, 5)); err != nil {
		t.Fatal(err)
	}
	waitMeta(t, "the window during the walk", func() bool {
		for g := int64(46); g <= 55; g++ {
			if !metaHas(m, x, g) {
				return false
			}
		}
		return true
	})
	if m.d.metaIssued.Load() == issued {
		t.Fatal("no metadata prefetch issued")
	}
	if s := m.d.PrefetchStats(); s.ColdReadsDuringUploads == 0 || s.ColdReadsDuringPuts != 0 {
		t.Fatalf("cold reads during uploads/puts = %d/%d, want >0/0", s.ColdReadsDuringUploads, s.ColdReadsDuringPuts)
	}
}

// A window refused for want of slots is issued once they free, with no
// second miss.
func TestMetaPrefetchDeferredWindowDrains(t *testing.T) {
	x := newSynthExt4(t, 8<<30, 1000, 0)
	m := metaReady(t, x)
	free := saturate(m)
	demand := x.store.lane("r/")
	p := make([]byte, 4096)
	if err := m.readAt(context.Background(), p, x.inodeOff(45, 5)); err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond)
	if metaHas(m, x, 46) {
		t.Fatal("prefetched with every slot taken")
	}
	free()
	waitMeta(t, "the deferred window", func() bool {
		for g := int64(37); g < x.groups; g++ {
			if g != 45 && !metaHas(m, x, g) {
				return false
			}
		}
		return true
	})
	if n := x.store.lane("r/") - demand; n != 1 {
		t.Fatalf("%d demand reads, want the 1 miss", n)
	}
	if m.d.gov.drained.Load() == 0 || m.d.gov.refused.Load() == 0 {
		t.Fatalf("drained=%d refused=%d", m.d.gov.drained.Load(), m.d.gov.refused.Load())
	}
}

// While a commit puts to the store the prefetch keeps to a quarter of its
// slots, but keeps going.
func TestMetaPrefetchCappedDuringPuts(t *testing.T) {
	x := newSynthExt4(t, 8<<30, 1000, 0)
	m := metaReady(t, x)
	x.store.latency = 20 * time.Millisecond
	x.store.metaPeak.Store(0)
	m.d.commitPuts.Add(1)
	defer m.d.commitPuts.Add(-1)
	p := make([]byte, 4096)
	if err := m.readAt(context.Background(), p, x.inodeOff(45, 5)); err != nil {
		t.Fatal(err)
	}
	waitMeta(t, "the window under the cap", func() bool {
		for g := int64(37); g < x.groups; g++ {
			if g != 45 && !metaHas(m, x, g) {
				return false
			}
		}
		return true
	})
	want := int64(max(1, metaSlots(64)/4))
	if peak := x.store.metaPeak.Load(); peak < 1 || peak > want {
		t.Fatalf("%d metadata reads in flight during puts, want 1..%d", peak, want)
	}
	if s := m.d.PrefetchStats(); s.ColdReadsDuringPuts != 1 {
		t.Fatalf("%d cold reads counted during puts, want 1", s.ColdReadsDuringPuts)
	}
}

func TestPrefetchGovAIMD(t *testing.T) {
	g := newPrefetchGov(nil, 16, nil)
	var down []int
	for i := 0; i < 11; i++ {
		g.adjustLocked(true)
		down = append(down, g.allowance)
	}
	want := []int{12, 9, 7, 6, 5, 4, 3, 2, 1, 1, 1}
	for i := range want {
		if down[i] != want[i] {
			t.Fatalf("backoff = %v, want %v", down, want)
		}
	}
	// Growth needs govGrowAfter ticks in a row under target.
	for i := 0; i < govGrowAfter-1; i++ {
		g.adjustLocked(false)
	}
	g.adjustLocked(true)
	g.adjustLocked(false)
	if g.allowance != 1 {
		t.Fatalf("grew to %d without %d quiet ticks in a row", g.allowance, govGrowAfter)
	}
	for i := 0; i < 1000; i++ {
		g.adjustLocked(false)
	}
	if g.allowance != 16 {
		t.Fatalf("grew to %d, want the ceiling 16", g.allowance)
	}
	g.allowance, g.under = 15, 0
	for i := 0; i < govGrowAfter; i++ {
		g.adjustLocked(false)
	}
	if g.allowance != 16 {
		t.Fatalf("a step from 15 = %d, want +1", g.allowance)
	}

	// The knob is the ceiling.
	old := metaPrefetchParallel
	metaPrefetchParallel = 3
	if got := newPrefetchGov(nil, metaSlots(64), nil).ceiling; got != 3 {
		t.Fatalf("ceiling with VOLD_META_PREFETCH_PARALLEL=3: %d", got)
	}
	metaPrefetchParallel = old

	// Puts cap it at a quarter.
	puts := true
	for _, c := range []struct{ ceiling, want int }{{16, 4}, {64, 16}, {3, 1}, {1, 1}} {
		g := newPrefetchGov(nil, c.ceiling, func() bool { return puts })
		n := 0
		for g.tryAcquire() {
			n++
		}
		if n != c.want {
			t.Fatalf("ceiling %d during puts: %d slots, want %d", c.ceiling, n, c.want)
		}
	}

	// The tick runs only while there is work.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	g = newPrefetchGov(ctx, 4, nil)
	g.every = 2 * time.Millisecond
	if !g.tryAcquire() {
		t.Fatal("no slot")
	}
	waitMeta(t, "a tick", func() bool { return g.ticks.Load() > 2 })
	g.release()
	waitMeta(t, "the ticker to stop", func() bool { g.mu.Lock(); defer g.mu.Unlock(); return !g.ticking })
	n := g.ticks.Load()
	time.Sleep(20 * time.Millisecond)
	if g.ticks.Load() != n {
		t.Fatal("the ticker runs with nothing to do")
	}
}

// A cache disk slowing down (the store as fast as ever) drives the
// allowance to the floor.
func TestPrefetchGovL1WriteLatency(t *testing.T) {
	l1, err := NewL1(t.TempDir(), 0)
	if err != nil {
		t.Fatal(err)
	}
	g := newPrefetchGov(nil, 16, nil)
	l1.onWrite = g.observeWrite
	var delay atomic.Int64
	l1.clone = func(dst, _ *os.File, _, n int64) error {
		time.Sleep(time.Duration(delay.Load()))
		_, err := dst.WriteAt(make([]byte, n), 0)
		return err
	}
	src, err := os.CreateTemp(t.TempDir(), "src")
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()
	k := 0
	write := func() {
		k++
		raw := make([]byte, 8)
		raw[0], raw[1] = byte(k), byte(k>>8)
		if _, err := l1.insertClone("org", sum(raw).String(), src, 0, 4096); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 16; i++ {
		write()
		g.observeFetch(50 * time.Millisecond)
	}
	g.tick()
	if a, _ := g.state(); a != 16 {
		t.Fatalf("allowance %d on a fast disk, want 16", a)
	}
	delay.Store(int64(20 * time.Millisecond))
	for i := 0; i < 12; i++ {
		for j := 0; j < 4; j++ {
			write()
			g.observeFetch(50 * time.Millisecond)
		}
		g.tick()
	}
	if a, _ := g.state(); a != 1 {
		t.Fatalf("allowance %d with the cache disk 100x slower, want the floor 1", a)
	}
}

// However many misses pile up behind a full governor, a mount keeps one
// window of at most the window's size; a close or a new base drops it.
func TestPendingWindowBounded(t *testing.T) {
	x := newSynthExt4(t, 16<<30, 100, 0) // 128 groups
	m := metaReady(t, x)
	free := saturate(m)
	for i := 0; i < 10000; i++ {
		m.noteMetaMiss(x.metaBlock(int64(i % int(x.groups))))
	}
	m.meta.pmu.Lock()
	w := m.meta.pending
	m.meta.pmu.Unlock()
	if w == nil || len(w.blks) > metaPrefetchWindow+metaPrefetchWindow/4 {
		t.Fatalf("pending window %v, want one of at most %d blocks", w, metaPrefetchWindow+metaPrefetchWindow/4)
	}
	m.d.gov.mu.Lock()
	queued := len(m.d.gov.waiting)
	m.d.gov.mu.Unlock()
	if queued > 1 {
		t.Fatalf("the mount is queued %d times", queued)
	}

	// A new base: the old base's blocks are not fetched.
	before := x.store.lane("ra/meta/")
	ls := m.ls.Load()
	m.ls.Store(&layerSet{active: ls.active, base: x.img.Clone()})
	free()
	time.Sleep(50 * time.Millisecond)
	if n := x.store.lane("ra/meta/") - before; n != 0 {
		t.Fatalf("%d blocks of the old base fetched", n)
	}
	m.meta.pmu.Lock()
	w = m.meta.pending
	m.meta.pmu.Unlock()
	if w != nil {
		t.Fatal("the old base's window is still pending")
	}

	// A close drops it.
	m.ls.Store(ls)
	free = saturate(m)
	m.noteMetaMiss(x.metaBlock(60))
	m.meta.pmu.Lock()
	w = m.meta.pending
	m.meta.pmu.Unlock()
	if w == nil {
		t.Fatal("no window pending")
	}
	m.closed.Store(true)
	m.dropMetaWindow()
	free()
	time.Sleep(20 * time.Millisecond)
	if m.meta.pending != nil || x.store.lane("ra/meta/") != before {
		t.Fatal("a closed mount's window survived")
	}
}

// A cache that admits nothing stops the prefetch outright: no fetch, no
// window kept, no retry loop.
func TestPrefetchStopsWhenL1Refuses(t *testing.T) {
	x := newSynthExt4(t, 8<<30, 1000, 0)
	m := metaReady(t, x)
	var asks atomic.Int64
	m.d.l1.admit = func() bool { asks.Add(1); return false }
	before := x.store.lane("ra/meta/")
	p := make([]byte, 4096)
	if err := m.readAt(context.Background(), p, x.inodeOff(45, 5)); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	if n := x.store.lane("ra/meta/") - before; n != 0 {
		t.Fatalf("%d prefetches into a cache that admits nothing", n)
	}
	if m.meta.pending != nil {
		t.Fatal("a window kept while the cache refuses")
	}
	if n := asks.Load(); n > 4 {
		t.Fatalf("the cache was asked %d times: a retry loop", n)
	}
}

// panicIndex panics in its build: safely turns it into the try's error.
type panicIndex struct{}

func (panicIndex) Build(context.Context, IndexReq) (IndexResult, error) { panic("index bug") }

// Every way a commit try ends leaves no put and no upload counted.
func TestCommitPutsCounterAllExits(t *testing.T) {
	check := func(t *testing.T, m *Mount) {
		t.Helper()
		waitMeta(t, "the counters", func() bool {
			return m.d.commitPuts.Load() == 0 && m.d.commitUploads.Load() == 0
		})
	}
	t.Run("success", func(t *testing.T) {
		m, _, idx := finalMount(t, errIntentFenced, 1<<30)
		idx.full = 300 * time.Millisecond
		var walkPuts, walkUploads atomic.Int64
		go func() {
			<-idx.started
			// The walk itself puts nothing, once the blocks are stored.
			deadline := time.Now().Add(250 * time.Millisecond)
			for m.d.commitPuts.Load() != 0 && time.Now().Before(deadline) {
				time.Sleep(time.Millisecond)
			}
			walkPuts.Store(m.d.commitPuts.Load())
			walkUploads.Store(m.d.commitUploads.Load())
		}()
		if _, err := m.commitEpoch(context.Background(), takeEpoch(t, m)); err != nil {
			t.Fatal(err)
		}
		if walkPuts.Load() != 0 || walkUploads.Load() != 1 {
			t.Fatalf("during the index walk puts=%d uploads=%d, want 0 and 1", walkPuts.Load(), walkUploads.Load())
		}
		check(t, m)
	})
	for name, refuse := range map[string]error{"volume_deleted": errIntentVolumeDeleted, "fenced": errIntentFenced} {
		t.Run(name, func(t *testing.T) {
			m, cp, idx := finalMount(t, refuse, 0)
			cp.gate = idx.started
			if _, err := m.commitEpoch(context.Background(), takeEpoch(t, m)); err == nil {
				t.Fatal("committed")
			}
			check(t, m)
		})
	}
	t.Run("cancelled", func(t *testing.T) {
		m, _, idx := finalMount(t, errIntentFenced, 1<<30)
		ctx, cancel := context.WithCancel(context.Background())
		go func() { <-idx.started; cancel() }()
		if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err == nil {
			t.Fatal("committed")
		}
		check(t, m)
	})
	t.Run("panic", func(t *testing.T) {
		m, _, _ := finalMount(t, errIntentFenced, 1<<30)
		m.d.cfg.Index = panicIndex{}
		if _, err := m.commitEpoch(context.Background(), takeEpoch(t, m)); err == nil {
			t.Fatal("committed")
		}
		check(t, m)
	})
	t.Run("not_exist", func(t *testing.T) {
		m, _, _ := finalMount(t, errIntentFenced, 1<<30)
		m.d.cfg.Index = errIndex{fsErr: os.ErrNotExist}
		_, err := m.commitEpoch(context.Background(), takeEpoch(t, m))
		if !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("err = %v", err)
		}
		check(t, m)
	})
}

// errIndex fails its build with fsErr.
type errIndex struct{ fsErr error }

func (x errIndex) Build(context.Context, IndexReq) (IndexResult, error) {
	return IndexResult{}, x.fsErr
}

// The write-behind still waits out a commit's whole upload wave.
func TestWriteBehindStillPausesDuringCommit(t *testing.T) {
	prev := wbAlloc
	wbAlloc = true
	defer func() { wbAlloc = prev }()
	const size = 48 * BlockSize
	m := newTestMount(t, size)
	m.d.wb = &writeBehind{d: m.d, enabled: true, sem: make(chan struct{}, 4)}
	ctx := context.Background()
	for blk := int64(0); blk < 40; blk++ {
		if err := m.writeAt(ctx, []byte("idle block"), blk*BlockSize); err != nil {
			t.Fatal(err)
		}
	}
	m.d.commitUploads.Add(1)
	m.d.wb.scan(m)
	m.d.wb.scan(m)
	waitWB(t, m)
	if n := m.d.wb.uploaded.Load(); n != 0 {
		t.Fatalf("the write-behind uploaded %d blocks during a commit's wave", n)
	}
	m.d.commitUploads.Add(-1)
	m.d.wb.scan(m)
	waitWB(t, m)
	if m.d.wb.uploaded.Load() == 0 {
		t.Fatal("the write-behind uploaded nothing after the wave")
	}
}

// A block a background fill stored counts once when a read first uses it,
// and as unused when it is evicted unread. Blocks found at start are
// nobody's prefetch.
func TestPrefetchFirstHitAndEvictedUnhitCounters(t *testing.T) {
	dir := t.TempDir()
	l1, err := NewL1(dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	blk := func(i byte) ([]byte, string) {
		b := make([]byte, BlockSize)
		b[0] = i
		return b, sum(b).String()
	}
	fill := func(i byte) string {
		raw, h := blk(i)
		if _, err := l1.Ensure(withPrefetch(ctx), "org", h, func(context.Context) ([]byte, error) { return raw, nil }); err != nil {
			t.Fatal(err)
		}
		return h
	}
	none := func(context.Context) ([]byte, error) { return nil, os.ErrNotExist }
	p := make([]byte, 16)

	a := fill(1)
	if _, err := l1.ReadAt(withPrefetch(ctx), "org", a, p, 0, none); err != nil {
		t.Fatal(err)
	}
	if l1.FirstHits.Load() != 0 {
		t.Fatal("a prefetch read counted as a use")
	}
	for i := 0; i < 3; i++ {
		if _, err := l1.ReadAt(ctx, "org", a, p, 0, none); err != nil {
			t.Fatal(err)
		}
	}
	if n := l1.FirstHits.Load(); n != 1 {
		t.Fatalf("first hits = %d, want 1", n)
	}

	b := fill(2)
	if !l1.Evict("org", b) || l1.EvictedUnhit.Load() != 1 {
		t.Fatalf("evicted unhit = %d, want 1", l1.EvictedUnhit.Load())
	}
	if !l1.Evict("org", a) || l1.EvictedUnhit.Load() != 1 {
		t.Fatal("a used block counted as unhit")
	}
	// A demand fill is nobody's prefetch.
	raw, c := blk(3)
	if _, err := l1.ReadAt(ctx, "org", c, p, 0, func(context.Context) ([]byte, error) { return raw, nil }); err != nil {
		t.Fatal(err)
	}
	l1.EvictTo(0)
	if l1.EvictedUnhit.Load() != 1 {
		t.Fatal("a demand fill counted as an unused prefetch")
	}

	// Blocks adopted at start are unflagged.
	fill(4)
	l2, err := NewL1(dir, 0)
	if err != nil {
		t.Fatal(err)
	}
	waitMeta(t, "the scan", l2.scanned.Load)
	l2.EvictTo(0)
	if l2.EvictedUnhit.Load() != 0 {
		t.Fatal("a block found at start counted as an unused prefetch")
	}
}
