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
	var got [][]byte
	if len(refs) > 0 {
		var err error
		if got, err = cs.ReadChunks(ctx, org, refs); err != nil {
			got = nil // every block is read on its own below
		}
	}
	var rg sync.WaitGroup
	for i := range shas {
		if bad[i] {
			continue
		}
		if recs[i] == nil || got == nil {
			rg.Add(1)
			go func() {
				defer rg.Done()
				_ = Safely(func() error { single(i); return nil })
			}()
			continue
		}
		buf := make([]byte, BlockSize)
		err := recs[i].Assemble(ctx, buf, func(_ context.Context, rs []ChunkRef) ([][]byte, error) {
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
		if err == nil && Sum(buf) != wants[i] {
			err = fmt.Errorf("volimg: block %s assembled from its recipe failed verification", shas[i])
		}
		if err != nil {
			// Read it on its own: a cached recipe that no longer fits is
			// dropped and read again there.
			rg.Add(1)
			go func() {
				defer rg.Done()
				_ = Safely(func() error { single(i); return nil })
			}()
			continue
		}
		done(i, buf, nil)
	}
	rg.Wait()
}
