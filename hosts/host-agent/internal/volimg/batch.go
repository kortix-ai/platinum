package volimg

import (
	"context"
	"errors"
	"fmt"
	"sync"
)

// BlockBatcher reads several format 2 blocks at once: the recipes in
// parallel, then every chunk the blocks need in one planned set of ranged
// reads (planReads over the union), so neighbouring blocks whose chunks sit
// near each other in a pack share a request instead of costing one each.
type BlockBatcher interface {
	// GetBlocks assembles the blocks named by shas, and calls done once per
	// block as soon as it is assembled and verified (raw) or has failed
	// (err), possibly from several goroutines at once. A block that fails in
	// the batch is read on its own first (a stale cached recipe, a
	// format 1 block), so err is what a single read of it reports.
	GetBlocks(ctx context.Context, org string, shas []string, done func(i int, raw []byte, err error))
}

// batchRecipeParallel bounds the recipe reads one batch has in flight.
const batchRecipeParallel = 16

func (s *S3Store) GetBlocks(ctx context.Context, org string, shas []string, done func(i int, raw []byte, err error)) {
	assembleBatch(ctx, s, org, shas, done)
}

func (m *MemStore) GetBlocks(ctx context.Context, org string, shas []string, done func(i int, raw []byte, err error)) {
	assembleBatch(ctx, m, org, shas, done)
}

func assembleBatch(ctx context.Context, cs ChunkStore, org string, shas []string, done func(i int, raw []byte, err error)) {
	single := func(i int) {
		raw, err := assembleBlock(ctx, cs, org, shas[i])
		done(i, raw, err)
	}
	if len(shas) == 1 {
		single(0)
		return
	}
	wants := make([]SHA, len(shas))
	recs := make([]*Recipe, len(shas))
	bad := make([]bool, len(shas)) // not a sha: already reported
	var wg sync.WaitGroup
	sem := make(chan struct{}, batchRecipeParallel)
	for i := range shas {
		w, err := ParseSHA(shas[i])
		if err != nil {
			bad[i] = true
			done(i, nil, err)
			continue
		}
		wants[i] = w
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer func() { <-sem; wg.Done() }()
			_ = Safely(func() error {
				rec, err := cs.GetRecipe(ctx, org, shas[i])
				if err == nil {
					recs[i] = rec
				}
				return nil
			})
		}()
	}
	wg.Wait()

	// The union of the chunks every block needs, each once.
	at := map[ChunkRef]int{}
	var refs []ChunkRef
	for _, rec := range recs {
		if rec == nil {
			continue
		}
		for _, sp := range rec.Spans {
			if _, ok := at[rec.Chunks[sp.Chunk]]; !ok {
				at[rec.Chunks[sp.Chunk]] = len(refs)
				refs = append(refs, rec.Chunks[sp.Chunk])
			}
		}
	}
	// Chunks are read through recipes that may come from a cache, so no
	// quarantined pack is restored here: a block this cannot read is read on
	// its own, which reads its recipe afresh before it may restore.
	rctx := withoutRestore(ctx)
	if _, held := ctx.Value(batchHeldKey{}).(bool); len(refs) > 0 && !held {
		// Hold the batch's transient memory (the chunks it reads and the
		// blocks it assembles) against the host-wide budget, unless the
		// caller took it before it claimed the blocks (AcquireBatch).
		release, err := batchMem.acquire(ctx, int64(len(shas))*2*BlockSize)
		if err != nil {
			for i := range shas {
				if !bad[i] {
					done(i, nil, err)
				}
			}
			return
		}
		defer release()
	}
	var got [][]byte
	var gotErr error
	if len(refs) > 0 {
		got, gotErr = cs.ReadChunks(rctx, org, refs)
	}
	var rg sync.WaitGroup
	for i := range shas {
		if bad[i] {
			continue
		}
		rg.Add(1)
		go func() {
			defer rg.Done()
			_ = Safely(func() error {
				if recs[i] == nil {
					single(i)
					return nil
				}
				var buf []byte
				var err error
				if gotErr == nil {
					buf, err = assembleFrom(rctx, recs[i], wants[i], shas[i], func(rs []ChunkRef) ([][]byte, error) {
						out := make([][]byte, len(rs))
						for j, r := range rs {
							k, ok := at[r]
							if !ok {
								return nil, errors.New("volimg: chunk missing from the batch")
							}
							out[j] = got[k]
						}
						return out, nil
					})
				} else {
					// One range of the union failed: this block's own chunks
					// are read alone (the ranges that arrived are cached), so
					// one stale recipe does not cost its neighbours.
					buf, err = assembleFrom(rctx, recs[i], wants[i], shas[i], func(rs []ChunkRef) ([][]byte, error) {
						return cs.ReadChunks(rctx, org, rs)
					})
				}
				if err != nil {
					// Read it on its own: a cached recipe that no longer fits
					// is dropped and read again there.
					single(i)
					return nil
				}
				done(i, buf, nil)
				return nil
			})
		}()
	}
	rg.Wait()
}

func assembleFrom(ctx context.Context, rec *Recipe, want SHA, sha string, read func([]ChunkRef) ([][]byte, error)) ([]byte, error) {
	buf := make([]byte, BlockSize)
	err := rec.Assemble(ctx, buf, func(_ context.Context, rs []ChunkRef) ([][]byte, error) { return read(rs) })
	if err == nil && Sum(buf) != want {
		err = fmt.Errorf("volimg: block %s assembled from its recipe failed verification", sha)
	}
	return buf, err
}

type batchHeldKey struct{}

// BatchBudget is a store whose batch reads can have their memory acquired
// ahead of the read: a caller that claims blocks for the batch (so readers
// join it) acquires first, so a claim is never held while the batch waits
// for memory, and marks the context it then reads under (BatchHeld).
type BatchBudget interface {
	AcquireBatch(ctx context.Context, blocks int) (release func(), err error)
	BatchHeld(ctx context.Context) context.Context
}

func acquireBatch(ctx context.Context, blocks int) (func(), error) {
	return batchMem.acquire(ctx, int64(blocks)*2*BlockSize)
}

func batchHeld(ctx context.Context) context.Context {
	return context.WithValue(ctx, batchHeldKey{}, true)
}

func (s *S3Store) AcquireBatch(ctx context.Context, blocks int) (func(), error) {
	return acquireBatch(ctx, blocks)
}
func (s *S3Store) BatchHeld(ctx context.Context) context.Context { return batchHeld(ctx) }

func (m *MemStore) AcquireBatch(ctx context.Context, blocks int) (func(), error) {
	return acquireBatch(ctx, blocks)
}
func (m *MemStore) BatchHeld(ctx context.Context) context.Context { return batchHeld(ctx) }

// batchMem bounds the memory the batched reads of the whole host hold at
// once; SetBatchMemory sizes it from the L1 budget.
var batchMem = newMemBudget(256 << 20)

// SetBatchMemory bounds the transient memory of batched block reads (the
// chunks read and the blocks assembled, until they are handed on).
func SetBatchMemory(bytes int64) { batchMem.resize(bytes) }

// BatchMemory is the host's batch memory bound (SetBatchMemory).
func BatchMemory() int64 {
	batchMem.mu.Lock()
	defer batchMem.mu.Unlock()
	return batchMem.max
}

// memBudget is a byte budget acquired whole, with a waiting that ends with
// the caller's context.
type memBudget struct {
	mu     sync.Mutex
	max    int64
	used   int64
	wakeup chan struct{}
}

func newMemBudget(max int64) *memBudget {
	return &memBudget{max: max, wakeup: make(chan struct{})}
}

func (b *memBudget) resize(max int64) {
	if max <= 0 {
		return
	}
	b.mu.Lock()
	b.max = max
	b.mu.Unlock()
	b.broadcast()
}

func (b *memBudget) broadcast() {
	b.mu.Lock()
	close(b.wakeup)
	b.wakeup = make(chan struct{})
	b.mu.Unlock()
}

// acquire waits for n bytes (at most the whole budget) and returns what
// releases them.
func (b *memBudget) acquire(ctx context.Context, n int64) (func(), error) {
	for {
		b.mu.Lock()
		want := min(n, b.max)
		if b.used == 0 || b.used+want <= b.max {
			b.used += want
			b.mu.Unlock()
			var once sync.Once
			return func() {
				once.Do(func() {
					b.mu.Lock()
					b.used -= want
					b.mu.Unlock()
					b.broadcast()
				})
			}, nil
		}
		w := b.wakeup
		b.mu.Unlock()
		select {
		case <-w:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}
