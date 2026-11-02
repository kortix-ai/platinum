package volimg

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// widthStore is a MemStore with a share of a request budget, that records
// the most pack and recipe PUTs it saw in flight at once (and both
// together) and the host's write memory at each pack PUT. A barrier holds
// the PUTs of a kind until it has that many in flight, so a peak does not
// hang on the scheduler.
type widthStore struct {
	*MemStore
	share             atomic.Int64
	packDelay         time.Duration
	recipeDelay       time.Duration
	packHold, recHold barrier
	packs, recipes    atomic.Int64
	maxPack, maxRec   atomic.Int64
	all, maxAll       atomic.Int64
	maxMem            atomic.Int64
	lastPack          atomic.Int64 // unix nanos the last PutPack returned
	putPacks, putRec  atomic.Int64
	// packSeq numbers the pack PUTs as they start; maxLate is the most in
	// flight when one numbered past lateAfter started.
	packSeq, lateAfter, maxLate atomic.Int64
}

func (s *widthStore) Share() int { return int(s.share.Load()) }

// barrier holds callers until want of them are in flight (cur), then runs
// onPeak once and lets every caller through; past a deadline it gives up.
type barrier struct {
	want     int64
	onPeak   func()
	once     sync.Once
	reached  atomic.Bool
	deadline time.Time
}

func (b *barrier) hold(cur *atomic.Int64) {
	if b.want <= 0 {
		return
	}
	for !b.reached.Load() && time.Now().Before(b.deadline) {
		if cur.Load() >= b.want {
			b.once.Do(func() {
				if b.onPeak != nil {
					b.onPeak()
				}
				b.reached.Store(true)
			})
		}
		time.Sleep(time.Millisecond)
	}
}

func newWidthStore(share int64) *widthStore {
	s := &widthStore{MemStore: NewMemStore()}
	s.share.Store(share)
	s.packHold.deadline = time.Now().Add(20 * time.Second)
	s.recHold.deadline = s.packHold.deadline
	return s
}

func peak(cur, max *atomic.Int64) int64 {
	n := cur.Add(1)
	for {
		m := max.Load()
		if n <= m || max.CompareAndSwap(m, n) {
			return n
		}
	}
}

func (s *widthStore) PutPack(ctx context.Context, org string, sha SHA, body []byte) error {
	n := peak(&s.packs, &s.maxPack)
	defer s.packs.Add(-1)
	peak(&s.all, &s.maxAll)
	defer s.all.Add(-1)
	if after := s.lateAfter.Load(); s.packSeq.Add(1) > after && after > 0 {
		for {
			m := s.maxLate.Load()
			if n <= m || s.maxLate.CompareAndSwap(m, n) {
				break
			}
		}
	}
	writeMem.mu.Lock()
	used := writeMem.used
	writeMem.mu.Unlock()
	for {
		m := s.maxMem.Load()
		if used <= m || s.maxMem.CompareAndSwap(m, used) {
			break
		}
	}
	s.packHold.hold(&s.packs)
	time.Sleep(s.packDelay)
	s.putPacks.Add(1)
	defer func() { s.lastPack.Store(time.Now().UnixNano()) }()
	return s.MemStore.PutPack(ctx, org, sha, body)
}

func (s *widthStore) PutRecipe(ctx context.Context, org, sha string, rec *Recipe) error {
	peak(&s.recipes, &s.maxRec)
	defer s.recipes.Add(-1)
	peak(&s.all, &s.maxAll)
	defer s.all.Add(-1)
	s.recHold.hold(&s.recipes)
	time.Sleep(s.recipeDelay)
	s.putRec.Add(1)
	return s.MemStore.PutRecipe(ctx, org, sha, rec)
}

func (f *retryFixture) writeWide(ctx context.Context, st ChunkWriteStore, cat ChunkCatalog, upload string) (ChunkedResult, error) {
	return f.writeWideLog(ctx, st, cat, upload, nil)
}

func (f *retryFixture) writeWideLog(ctx context.Context, st ChunkWriteStore, cat ChunkCatalog, upload string, logf func(string, ...any)) (ChunkedResult, error) {
	return WriteChunked(ctx, ChunkedWrite{Org: "org", VolumeID: "vol", Upload: upload, Store: st, Catalog: cat, Shas: f.shas, Logf: logf,
		Plan: ChunkPlanIn{Blocks: f.blocks, Files: f.files,
			Read:  func(off int64, p []byte) error { copy(p, f.img[off:]); return nil },
			Dirty: func(int64) bool { return true }}})
}

// The writer's widths follow the store's share: at the full share packs go
// 16 wide and recipes 32; while a snapshot upload has lowered the share to
// a quarter, both drop to main's 8.
func TestChunkedWidthFollowsShare(t *testing.T) {
	f := newRetryFixture(160<<20, 5)
	for _, tc := range []struct{ share, packs, recipes int64 }{{64, packWidthMax, putWidthMax}, {16, 8, 8}} {
		st := newWidthStore(tc.share)
		st.packHold.want, st.recHold.want = tc.packs, tc.recipes
		res, err := f.writeWide(context.Background(), st, nil, "vc_width")
		if err != nil {
			t.Fatal(err)
		}
		if p := st.maxPack.Load(); p != tc.packs {
			t.Fatalf("share %d: %d pack PUTs in flight, want %d", tc.share, p, tc.packs)
		}
		if r := st.maxRec.Load(); r != tc.recipes {
			t.Fatalf("share %d: %d recipe PUTs in flight, want %d", tc.share, r, tc.recipes)
		}
		if int(st.putRec.Load()) != res.Recipes || res.Recipes != len(f.blocks) {
			t.Fatalf("share %d: %d recipe PUTs, %d recipes, %d blocks", tc.share, st.putRec.Load(), res.Recipes, len(f.blocks))
		}
		f.check(t, st.MemStore)
		t.Logf("share %d: %d packs, peak %d pack and %d recipe PUTs", tc.share, res.Packs, st.maxPack.Load(), st.maxRec.Load())
	}
}

// The pack width is read at every PUT: once the share drops part way, a
// pack that starts after it waits until fewer than 8 are in flight.
func TestChunkedPackWidthFollowsShareDrop(t *testing.T) {
	f := newRetryFixture(20*PackTarget, 10)
	st := newWidthStore(64)
	st.packDelay = 50 * time.Millisecond
	st.packHold.want = packWidthMax
	// The 16 held PUTs are admitted under the full share; the drop comes
	// before any of them returns, so every later one is admitted under it.
	st.packHold.onPeak = func() { st.share.Store(16); st.lateAfter.Store(packWidthMax) }
	res, err := f.writeWide(context.Background(), st, nil, "vc_drop")
	if err != nil {
		t.Fatal(err)
	}
	if p := st.maxPack.Load(); p != packWidthMax {
		t.Fatalf("%d pack PUTs in flight before the drop, want %d", p, packWidthMax)
	}
	if res.Packs <= packWidthMax {
		t.Fatalf("only %d packs", res.Packs)
	}
	if l := st.maxLate.Load(); l == 0 || l > 8 {
		t.Fatalf("a pack PUT started after the drop with %d in flight, want 1-8", l)
	}
	f.check(t, st.MemStore)
}

// The widths are the host's: two large commits at once together keep no
// more than half the store's share in flight, packs and recipes alike, so
// the store keeps its spare quarter for other mounts' hedges.
func TestChunkedConcurrentWritesShareWidth(t *testing.T) {
	a, b := newRetryFixture(96<<20, 11), newRetryFixture(96<<20, 12)
	st := newWidthStore(64)
	st.packDelay, st.recipeDelay = 50*time.Millisecond, 20*time.Millisecond
	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i, f := range []*retryFixture{a, b} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, errs[i] = f.writeWide(context.Background(), st, nil, fmt.Sprintf("vc_two%d", i))
		}()
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if p := st.maxPack.Load(); p > packWidthMax {
		t.Fatalf("%d pack PUTs in flight across two writes, want at most %d", p, packWidthMax)
	}
	if n, spare := st.maxAll.Load(), int64(64-64/4); n > putWidthMax || n >= spare {
		t.Fatalf("%d store requests in flight across two writes, want at most %d (hedges need under %d)", n, putWidthMax, spare)
	}
	a.check(t, st.MemStore)
	b.check(t, st.MemStore)
	t.Logf("two writes: peak %d packs, %d recipes, %d together", st.maxPack.Load(), st.maxRec.Load(), st.maxAll.Load())
}

// panicCatalog panics on its n-th claim: a bug on the planner's goroutine.
type panicCatalog struct {
	*memCatalog
	n, claims atomic.Int64
}

func (c *panicCatalog) Claim(ctx context.Context, org, vol, upload string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	if c.claims.Add(1) == c.n.Load() {
		panic("catalog decode")
	}
	return c.memCatalog.Claim(ctx, org, vol, upload, chunks, gone)
}

// panicPackStore keeps a real pack upload active until the writer cancels it.
type panicPackStore struct {
	*MemStore
	started chan struct{}
	once    sync.Once
	active  atomic.Int64
}

func (s *panicPackStore) PutPack(ctx context.Context, org string, sha SHA, body []byte) error {
	s.active.Add(1)
	defer s.active.Add(-1)
	s.once.Do(func() { close(s.started) })
	<-ctx.Done()
	return ctx.Err()
}

// A panic out of the write, with packs still uploading, leaves no
// reporter (nor anything else) behind once those uploads end: vold
// recovers it and retries the commit, each try on a fresh writer.
func TestChunkedPanicLeavesNoGoroutine(t *testing.T) {
	f := newRetryFixture(96<<20, 13)
	for range 3 {
		before := runtime.NumGoroutine()
		st := newWidthStore(64)
		st.packDelay = 200 * time.Millisecond
		cat := &panicCatalog{memCatalog: newMemCatalog()}
		cat.n.Store(2)
		func() {
			defer func() {
				if p := recover(); p != "catalog decode" {
					t.Fatalf("recovered %v", p)
				}
			}()
			_, _ = f.writeWide(context.Background(), st, cat, "vc_panic")
			t.Fatal("WriteChunked returned")
		}()
		goroutinesSettle(t, before)
	}
	t.Run("join uploads before unwind", func(t *testing.T) {
		before := runtime.NumGoroutine()
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer func() { cancel(); goroutinesSettle(t, before) }()
		st := &panicPackStore{MemStore: NewMemStore(), started: make(chan struct{})}
		var callbacks atomic.Int64
		func() {
			defer func() {
				if p := recover(); p != "known lookup" {
					t.Fatalf("recovered %v", p)
				}
			}()
			_, _ = WriteChunked(ctx, ChunkedWrite{Org: "org", VolumeID: "vol", Upload: "vc_panic_join", Store: st, Catalog: newMemCatalog(), Shas: f.shas,
				Known: func(SHA) (ChunkRef, bool) {
					select {
					case <-st.started:
						panic("known lookup")
					default:
						return ChunkRef{}, false
					}
				},
				OnStored: func([]ChunkRef) error { callbacks.Add(1); return nil },
				Plan: ChunkPlanIn{Blocks: f.blocks, Files: f.files,
					Read:  func(off int64, p []byte) error { copy(p, f.img[off:]); return nil },
					Dirty: func(int64) bool { return true }}})
			t.Fatal("WriteChunked returned")
		}()
		if n := st.active.Load(); n != 0 {
			t.Errorf("%d pack uploads outlived the panic; journal/hold can already be unloaded", n)
		}
		if n := callbacks.Load(); n != 0 {
			t.Errorf("%d callbacks from cancelled pack uploads", n)
		}
	})
}

// heldStoredCatalog answers claims at once and holds every report until
// the store has taken packs pack PUTs (or a deadline passes), then takes
// delay over it.
type heldStoredCatalog struct {
	*memCatalog
	st       *widthStore
	packs    int64
	deadline time.Time
	delay    time.Duration
	stored   atomic.Int64
	first    atomic.Int64 // unix nanos the first report returned
}

func (c *heldStoredCatalog) Stored(ctx context.Context, org, vol, upload string, refs []ChunkRef) error {
	for c.st.putPacks.Load() < c.packs && time.Now().Before(c.deadline) {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(c.delay)
	c.stored.Add(1)
	c.first.CompareAndSwap(0, time.Now().UnixNano())
	return c.memCatalog.Stored(ctx, org, vol, upload, refs)
}

// A report holds no pack slot: with one pack PUT at a time and more packs
// than reporters (and than main's 8 upload slots), every pack is stored
// while no report has returned. The write still waits for its reports,
// which run side by side, and every one lands.
func TestChunkedSlowReportsHoldNoPackSlot(t *testing.T) {
	// Every report here waits until all packs are stored, so on a slow
	// runner their summed wait passes the write's catalog budget and the
	// last reports are skipped by design. This test is about slots, not
	// that budget.
	oldBudget := catalogBudget
	catalogBudget = 10 * time.Minute
	t.Cleanup(func() { catalogBudget = oldBudget })
	const packs = 20
	f := newRetryFixture(packs*PackTarget, 6)
	st := newWidthStore(2) // one pack PUT at a time
	cat := &heldStoredCatalog{memCatalog: newMemCatalog(), st: st, packs: packs,
		deadline: time.Now().Add(30 * time.Second), delay: 300 * time.Millisecond}
	res, err := f.writeWide(context.Background(), st, cat, "vc_slowrep")
	done := time.Now()
	if err != nil {
		t.Fatal(err)
	}
	if res.Packs != packs {
		t.Fatalf("%d packs, want %d", res.Packs, packs)
	}
	if p := st.maxPack.Load(); p != 1 {
		t.Fatalf("%d pack PUTs in flight at share 2", p)
	}
	if last, first := st.lastPack.Load(), cat.first.Load(); last >= first {
		t.Fatalf("the last pack was stored %s after the first report returned", time.Duration(last-first))
	}
	if n := cat.stored.Load(); n != int64(res.Packs) {
		t.Fatalf("%d reports for %d packs", n, res.Packs)
	}
	rounds := (res.Packs + reportWidth - 1) / reportWidth
	if took := done.Sub(time.Unix(0, st.lastPack.Load())); took >= time.Duration(rounds+2)*cat.delay {
		t.Fatalf("reports took %s after the packs: its %d reports ran one after another", took, res.Packs)
	}
	f.check(t, st.MemStore)
}

// The host's write memory bounds the packs of every writer together: two
// writes at once never hold more than writeMemMax, both land, and none of
// it is left held, including by a write that is cut off.
func TestChunkedHostWriteMemory(t *testing.T) {
	old := writeMemMax
	writeMemMax = 5 * PackTarget // two packs compressing, or a few bodies
	t.Cleanup(func() { writeMemMax = old })
	a, b := newRetryFixture(64<<20, 7), newRetryFixture(64<<20, 8)
	st := newWidthStore(64)
	st.packDelay = 30 * time.Millisecond
	var logged atomic.Bool
	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i, f := range []*retryFixture{a, b} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, errs[i] = WriteChunked(context.Background(), ChunkedWrite{Org: "org", VolumeID: "vol", Upload: "vc_mem", Store: st, Shas: f.shas,
				Logf: func(format string, _ ...any) {
					if strings.HasPrefix(format, "waited on the host's write memory") {
						logged.Store(true)
					}
				},
				Plan: ChunkPlanIn{Blocks: f.blocks, Files: f.files,
					Read:  func(off int64, p []byte) error { copy(p, f.img[off:]); return nil },
					Dirty: func(int64) bool { return true }}})
		}()
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if m := st.maxMem.Load(); m > writeMemMax {
		t.Fatalf("%d MiB of write memory held, max %d", m>>20, writeMemMax>>20)
	}
	if !logged.Load() {
		t.Fatal("no write logged waiting on the host's write memory")
	}
	a.check(t, st.MemStore)
	b.check(t, st.MemStore)

	ctx, cancel := context.WithCancel(context.Background())
	hs := &hangStore{MemStore: NewMemStore(), ok: 1, hung: cancel}
	if _, err := newRetryFixture(64<<20, 9).writeWide(ctx, hs, nil, "vc_cut"); !errors.Is(err, context.Canceled) {
		t.Fatalf("cut-off write: %v", err)
	}
	writeMem.mu.Lock()
	used := writeMem.used
	writeMem.mu.Unlock()
	if used != 0 {
		t.Fatalf("%d bytes of write memory left held", used)
	}
}
