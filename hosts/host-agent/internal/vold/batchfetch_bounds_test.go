//go:build linux

package vold

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// A guest read of a block a batch has claimed does not wait out the batch:
// after a short grace it reads the block itself.
func TestDemandReadDoesNotWaitForBatch(t *testing.T) {
	d, _, _ := prewarmFixture(t)
	raw := make([]byte, BlockSize)
	raw[0] = 7
	h := sum(raw).String()

	release := make(chan struct{})
	started := make(chan struct{})
	var batch sync.WaitGroup
	batch.Add(1)
	go func() {
		defer batch.Done()
		d.l1.EnsureMany(context.Background(), "org", []string{h}, func(ctx context.Context, idx []int, done func(int, []byte, error)) {
			close(started)
			<-release // a slow batch
			done(idx[0], raw, nil)
		})
	}()
	<-started

	t0 := time.Now()
	var own atomic.Int64
	p := make([]byte, 16)
	_, err := d.l1.ReadAt(context.Background(), "org", h, p, 0, func(context.Context) ([]byte, error) {
		own.Add(1)
		return raw, nil
	})
	if err != nil || p[0] != 7 {
		t.Fatalf("demand read: %v %v", err, p[0])
	}
	if own.Load() != 1 || time.Since(t0) > 2*time.Second {
		t.Fatalf("the demand read waited on the batch (own fetches %d, %v)", own.Load(), time.Since(t0))
	}
	close(release)
	batch.Wait()
	if !d.l1.Has("org", h) {
		t.Fatal("block missing after the batch landed")
	}
	// A background reader still joins the batch's fetch instead of reading itself.
}

// Without a batch claim a demand read behaves as before: it joins a single
// flight and does not fetch twice.
func TestDemandReadJoinsSingleFlight(t *testing.T) {
	d, _, _ := prewarmFixture(t)
	raw := make([]byte, BlockSize)
	raw[0] = 9
	h := sum(raw).String()
	var fetches atomic.Int64
	gate := make(chan struct{})
	fetch := func(context.Context) ([]byte, error) {
		fetches.Add(1)
		<-gate
		return raw, nil
	}
	var wg sync.WaitGroup
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			p := make([]byte, 4)
			if _, err := d.l1.ReadAt(context.Background(), "org", h, p, 0, fetch); err != nil {
				t.Error(err)
			}
		}()
	}
	time.Sleep(3 * demandJoinGrace)
	close(gate)
	wg.Wait()
	if fetches.Load() != 1 {
		t.Fatalf("%d fetches for one block", fetches.Load())
	}
}

type blockingBatcher struct {
	cur, max atomic.Int64
	hold     chan struct{}
}

func (b *blockingBatcher) GetBlocks(ctx context.Context, org string, shas []string, done func(int, []byte, error)) {
	n := b.cur.Add(1)
	for {
		m := b.max.Load()
		if n <= m || b.max.CompareAndSwap(m, n) {
			break
		}
	}
	select {
	case <-b.hold:
	case <-time.After(300 * time.Millisecond):
	}
	b.cur.Add(-1)
	for i := range shas {
		done(i, nil, errors.New("not here"))
	}
}

// A readahead window of 64 blocks is read in batches that are in flight
// together, as deep as the block-by-block prefetch had it.
func TestPrefetchBatchRunsBatchesConcurrently(t *testing.T) {
	d, _, _ := prewarmFixture(t)
	d.raSem = make(chan struct{}, 128)
	bb := &blockingBatcher{hold: make(chan struct{})}
	var shas []Sha
	for i := 0; i < 64; i++ {
		var s Sha
		s[0], s[1] = byte(i+1), 0xAB
		shas = append(shas, s)
	}
	d.prefetchBatch(bb, "org", shas)
	deadline := time.Now().Add(2 * time.Second)
	for bb.cur.Load() < 8 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	close(bb.hold)
	if bb.max.Load() < 8 {
		t.Fatalf("only %d batches of the window ran at once, want 8", bb.max.Load())
	}
	// With the slots taken, the window is dropped, not queued.
	d2, _, _ := prewarmFixture(t)
	d2.raSem = make(chan struct{}, 2)
	d2.raSem <- struct{}{}
	d2.raSem <- struct{}{}
	bb2 := &blockingBatcher{hold: make(chan struct{})}
	close(bb2.hold)
	d2.prefetchBatch(bb2, "org", shas)
	time.Sleep(50 * time.Millisecond)
	if bb2.max.Load() != 0 {
		t.Fatal("a batch ran with no readahead slot free")
	}
}

type panicBatcher struct{}

func (panicBatcher) GetBlocks(context.Context, string, []string, func(int, []byte, error)) {
	panic("boom")
}

// A batch that panics fails its blocks and returns: it does not take the
// prewarm worker down, and it releases what it claimed.
func TestEnsureBatchSurvivesPanic(t *testing.T) {
	d, _, _ := prewarmFixture(t)
	var a, b Sha
	a[0], b[0] = 1, 2
	res := d.ensureBatch(context.Background(), panicBatcher{}, "org", []Sha{a, b}, nil)
	if len(res) != 2 || res[0].Err == nil || res[1].Err == nil {
		t.Fatalf("results %+v", res)
	}
	d.l1.mu.Lock()
	n := len(d.l1.flight)
	d.l1.mu.Unlock()
	if n != 0 {
		t.Fatalf("%d claims left after a panicked batch", n)
	}
}

type warmRecorder struct {
	memStore
	shas []string
	wait bool
}

func (w *warmRecorder) WarmRecipes(ctx context.Context, org string, shas []string, parallel int) int {
	w.shas = shas
	if w.wait {
		<-ctx.Done()
	}
	return 0
}

// The mount-open recipe prefetch names a bounded number of blocks of a large
// image (the start of it), never the whole image.
func TestWarmRecipesBoundedByBlockCount(t *testing.T) {
	d, _, _ := prewarmFixture(t)
	w := &warmRecorder{memStore: memStore{m: map[string][]byte{}}}
	d.cfg.Store = w
	old := recipeWarmBlocks
	recipeWarmBlocks = 100
	defer func() { recipeWarmBlocks = old }()
	base := &ImageMap{SizeBytes: 100000 * BlockSize, Blocks: make([]Sha, 100000)}
	for i := range base.Blocks {
		base.Blocks[i][0], base.Blocks[i][1], base.Blocks[i][2] = byte(i), byte(i>>8), byte(i>>16)
		base.Blocks[i][3] = 1
	}
	d.warmRecipes("org", "k", base, make(chan struct{}))
	if len(w.shas) != 100 {
		t.Fatalf("a 100000-block image prefetched %d recipes, want 100", len(w.shas))
	}
	if w.shas[0] != base.Blocks[0].String() {
		t.Fatal("the prefetch is not of the start of the image")
	}
}

// The prefetch ends when its mount does, and a mount that is gone before it
// gets a slot never builds a list.
func TestWarmRecipesEndsWithMount(t *testing.T) {
	d, _, _ := prewarmFixture(t)
	w := &warmRecorder{memStore: memStore{m: map[string][]byte{}}, wait: true}
	d.cfg.Store = w
	base := &ImageMap{SizeBytes: 4 * BlockSize, Blocks: make([]Sha, 4)}
	for i := range base.Blocks {
		base.Blocks[i][0] = byte(i + 1)
	}
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() { d.warmRecipes("org", "k", base, stop); close(done) }()
	time.Sleep(50 * time.Millisecond)
	close(stop)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("the prefetch outlived its mount")
	}

	// Slots all taken, mount already gone.
	for i := 0; i < cap(recipeWarmSlots); i++ {
		recipeWarmSlots <- struct{}{}
	}
	defer func() {
		for i := 0; i < cap(recipeWarmSlots); i++ {
			<-recipeWarmSlots
		}
	}()
	w.shas = nil
	stop2 := make(chan struct{})
	close(stop2)
	d.warmRecipes("org", "k", base, stop2)
	if w.shas != nil {
		t.Fatal("a stopped mount's prefetch ran")
	}
}

// Guest reads of a block a slow batch holds do not each fetch it: one
// fetches, the rest join it.
func TestDemandReadersShareOneSelfFetch(t *testing.T) {
	d, _, _ := prewarmFixture(t)
	raw := make([]byte, BlockSize)
	raw[0] = 5
	h := sum(raw).String()
	release := make(chan struct{})
	started := make(chan struct{})
	var batch sync.WaitGroup
	batch.Add(1)
	go func() {
		defer batch.Done()
		d.l1.EnsureMany(context.Background(), "org", []string{h}, func(ctx context.Context, idx []int, done func(int, []byte, error)) {
			close(started)
			<-release
			done(idx[0], raw, nil)
		})
	}()
	<-started
	var own atomic.Int64
	fetch := func(context.Context) ([]byte, error) {
		own.Add(1)
		time.Sleep(150 * time.Millisecond)
		return raw, nil
	}
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			p := make([]byte, 8)
			if _, err := d.l1.ReadAt(context.Background(), "org", h, p, 0, fetch); err != nil || p[0] != 5 {
				t.Errorf("read: %v %v", err, p[0])
			}
		}()
	}
	wg.Wait()
	close(release)
	batch.Wait()
	if n := own.Load(); n != 1 {
		t.Fatalf("%d self-fetches of one block, want 1", n)
	}
}

// A demand read whose own fetch fails still takes the block when the batch
// lands it.
func TestDemandFetchFailureJoinsBatch(t *testing.T) {
	d, _, _ := prewarmFixture(t)
	raw := make([]byte, BlockSize)
	raw[0] = 6
	h := sum(raw).String()
	release := make(chan struct{})
	started := make(chan struct{})
	var batch sync.WaitGroup
	batch.Add(1)
	go func() {
		defer batch.Done()
		d.l1.EnsureMany(context.Background(), "org", []string{h}, func(ctx context.Context, idx []int, done func(int, []byte, error)) {
			close(started)
			<-release
			done(idx[0], raw, nil)
		})
	}()
	<-started
	go func() { time.Sleep(200 * time.Millisecond); close(release) }()
	p := make([]byte, 8)
	_, err := d.l1.ReadAt(context.Background(), "org", h, p, 0, func(context.Context) ([]byte, error) {
		return nil, errors.New("s3 hiccup")
	})
	batch.Wait()
	if err != nil || p[0] != 6 {
		t.Fatalf("read after a failed self-fetch: %v %v", err, p[0])
	}
}

// budgetBatcher blocks AcquireBatch until opened, and counts what it reads.
type budgetBatcher struct {
	open  chan struct{}
	reads atomic.Int64
	held  atomic.Bool
}

func (b *budgetBatcher) AcquireBatch(ctx context.Context, n int) (func(), error) {
	select {
	case <-b.open:
		return func() {}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}
func (b *budgetBatcher) BatchHeld(ctx context.Context) context.Context {
	b.held.Store(true)
	return ctx
}
func (b *budgetBatcher) GetBlocks(ctx context.Context, org string, shas []string, done func(int, []byte, error)) {
	b.reads.Add(1)
	for i := range shas {
		raw := make([]byte, BlockSize)
		done(i, raw, nil)
	}
}

// A batch waiting for memory has claimed nothing, so a guest read of its
// blocks fetches them like any other read instead of waiting out a grace.
func TestBatchClaimsOnlyAfterMemory(t *testing.T) {
	d, _, _ := prewarmFixture(t)
	bb := &budgetBatcher{open: make(chan struct{})}
	var a Sha
	a[0] = 3
	done := make(chan struct{})
	go func() {
		d.ensureBatch(context.Background(), bb, "org", []Sha{a}, nil)
		close(done)
	}()
	time.Sleep(100 * time.Millisecond)
	d.l1.mu.Lock()
	n := len(d.l1.flight)
	d.l1.mu.Unlock()
	if n != 0 {
		t.Fatalf("%d blocks claimed while the batch waits for memory", n)
	}
	close(bb.open)
	<-done
	if bb.reads.Load() != 1 || !bb.held.Load() {
		t.Fatalf("reads %d held %v", bb.reads.Load(), bb.held.Load())
	}
}

// The mount-open recipe prefetch leaves out blocks the L1 already holds.
func TestWarmRecipesSkipsCachedBlocks(t *testing.T) {
	d, _, _ := prewarmFixture(t)
	w := &warmRecorder{memStore: memStore{m: map[string][]byte{}}}
	d.cfg.Store = w
	l1, err := NewL1(t.TempDir(), 1<<30)
	if err != nil {
		t.Fatal(err)
	}
	d.l1 = l1
	raw := make([]byte, BlockSize)
	raw[0] = 1
	have := sum(raw)
	if err := d.l1.Insert("org", have.String(), raw); err != nil {
		t.Fatal(err)
	}
	var other Sha
	other[0] = 9
	base := &ImageMap{SizeBytes: 2 * BlockSize, Blocks: []Sha{have, other}}
	d.warmRecipes("org", "k", base, make(chan struct{}))
	if len(w.shas) != 1 || w.shas[0] != other.String() {
		t.Fatalf("prefetched %v", w.shas)
	}
}
