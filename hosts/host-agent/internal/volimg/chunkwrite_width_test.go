package volimg

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// widthStore is a MemStore with a share of a request budget, that records
// the most pack and recipe PUTs it saw in flight at once and the host's
// write memory at each pack PUT.
type widthStore struct {
	*MemStore
	share            atomic.Int64
	packDelay        time.Duration
	recipeDelay      time.Duration
	packs, recipes   atomic.Int64
	maxPack, maxRec  atomic.Int64
	maxMem           atomic.Int64
	lastPack         atomic.Int64 // unix nanos the last PutPack returned
	putPacks, putRec atomic.Int64
}

func (s *widthStore) Share() int { return int(s.share.Load()) }

func peak(cur, max *atomic.Int64) {
	n := cur.Add(1)
	for {
		m := max.Load()
		if n <= m || max.CompareAndSwap(m, n) {
			return
		}
	}
}

func (s *widthStore) PutPack(ctx context.Context, org string, sha SHA, body []byte) error {
	peak(&s.packs, &s.maxPack)
	defer s.packs.Add(-1)
	writeMem.mu.Lock()
	used := writeMem.used
	writeMem.mu.Unlock()
	for {
		m := s.maxMem.Load()
		if used <= m || s.maxMem.CompareAndSwap(m, used) {
			break
		}
	}
	time.Sleep(s.packDelay)
	s.putPacks.Add(1)
	defer func() { s.lastPack.Store(time.Now().UnixNano()) }()
	return s.MemStore.PutPack(ctx, org, sha, body)
}

func (s *widthStore) PutRecipe(ctx context.Context, org, sha string, rec *Recipe) error {
	peak(&s.recipes, &s.maxRec)
	defer s.recipes.Add(-1)
	time.Sleep(s.recipeDelay)
	s.putRec.Add(1)
	return s.MemStore.PutRecipe(ctx, org, sha, rec)
}

func (f *retryFixture) writeWide(ctx context.Context, st ChunkWriteStore, cat ChunkCatalog, upload string) (ChunkedResult, error) {
	return WriteChunked(ctx, ChunkedWrite{Org: "org", VolumeID: "vol", Upload: upload, Store: st, Catalog: cat, Shas: f.shas,
		Plan: ChunkPlanIn{Blocks: f.blocks, Files: f.files,
			Read:  func(off int64, p []byte) error { copy(p, f.img[off:]); return nil },
			Dirty: func(int64) bool { return true }}})
}

// The writer's widths follow the store's share: at the full share recipes
// go 32 wide and packs at most 16; while a snapshot upload has lowered the
// share to a quarter, both drop to main's 8.
func TestChunkedWidthFollowsShare(t *testing.T) {
	f := newRetryFixture(160<<20, 5)
	for _, tc := range []struct{ share, packs, recipes int64 }{{64, packWidthMax, recipeWidthMax}, {16, 8, 8}} {
		st := &widthStore{MemStore: NewMemStore(), packDelay: 100 * time.Millisecond, recipeDelay: 20 * time.Millisecond}
		st.share.Store(tc.share)
		res, err := f.writeWide(context.Background(), st, nil, "vc_width")
		if err != nil {
			t.Fatal(err)
		}
		if p := st.maxPack.Load(); p > tc.packs {
			t.Fatalf("share %d: %d pack PUTs in flight, want at most %d", tc.share, p, tc.packs)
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

// slowStoredCatalog answers claims at once and takes delay over each report.
type slowStoredCatalog struct {
	*memCatalog
	delay  time.Duration
	stored atomic.Int64
}

func (c *slowStoredCatalog) Stored(ctx context.Context, org, vol, upload string, refs []ChunkRef) error {
	time.Sleep(c.delay)
	c.stored.Add(1)
	return c.memCatalog.Stored(ctx, org, vol, upload, refs)
}

// A slow report holds no pack slot: one pack PUT at a time, every pack is
// stored before the first report returns. The write still waits for its
// reports, which run side by side, and every one lands.
func TestChunkedSlowReportsHoldNoPackSlot(t *testing.T) {
	f := newRetryFixture(6*PackTarget, 6)
	st := &widthStore{MemStore: NewMemStore()}
	st.share.Store(2) // one pack PUT at a time
	cat := &slowStoredCatalog{memCatalog: newMemCatalog(), delay: 2 * time.Second}
	t0 := time.Now()
	res, err := f.writeWide(context.Background(), st, cat, "vc_slowrep")
	took := time.Since(t0)
	if err != nil {
		t.Fatal(err)
	}
	if res.Packs < 6 {
		t.Fatalf("only %d packs", res.Packs)
	}
	if p := st.maxPack.Load(); p != 1 {
		t.Fatalf("%d pack PUTs in flight at share 2", p)
	}
	if packsDone := time.Duration(st.lastPack.Load() - t0.UnixNano()); packsDone >= cat.delay {
		t.Fatalf("packs took %s behind %s reports", packsDone, cat.delay)
	}
	if n := cat.stored.Load(); n != int64(res.Packs) {
		t.Fatalf("%d reports for %d packs", n, res.Packs)
	}
	if took >= 2*cat.delay {
		t.Fatalf("write took %s: its %d reports ran one after another", took, res.Packs)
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
	st := &widthStore{MemStore: NewMemStore(), packDelay: 30 * time.Millisecond}
	st.share.Store(64)
	var logged atomic.Bool
	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i, f := range []*retryFixture{a, b} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, errs[i] = WriteChunked(context.Background(), ChunkedWrite{Org: "org", VolumeID: "vol", Upload: "vc_mem", Store: st, Shas: f.shas,
				Logf: func(string, ...any) { logged.Store(true) },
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
