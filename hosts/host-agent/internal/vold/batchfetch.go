//go:build linux

package vold

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"time"
)

// Range-batched reads of format 2 blocks. A format 2 block is a recipe over
// chunks in packs, so a cold read is a recipe GET and then ranged GETs, and
// the readahead paths used to pay that per block. A batch reads the recipes
// of several blocks at once and plans one set of ranged reads over the union
// of their chunks (the store's planReads), so blocks whose chunks sit close
// in a pack share a request, and fills L1 through the same single flight a
// guest read joins (L1.EnsureMany).

// BlockBatcher is what a store offers to read several format 2 blocks at
// once (volimg.BlockBatcher): done is called per block as it is assembled and
// verified or has failed, possibly from several goroutines.
type BlockBatcher interface {
	GetBlocks(ctx context.Context, org string, shas []string, done func(i int, raw []byte, err error))
}

// BatchBudget is what a store offers to take a batch's memory before the
// batch claims its blocks (volimg.BatchBudget).
type BatchBudget interface {
	AcquireBatch(ctx context.Context, blocks int) (release func(), err error)
	BatchHeld(ctx context.Context) context.Context
}

// RecipeWarmer is what a store with an on-disk recipe cache offers
// (volimg.RecipeWarmer).
type RecipeWarmer interface {
	WarmRecipes(ctx context.Context, org string, shas []string, parallel int) int
}

// batchBlocks is how many blocks one batch reads: a demand read that joins
// the batch waits for its chunk ranges, so it stays small.
var batchBlocks = clampBatchBlocks(envInt("VOLD_RA_BATCH_BLOCKS", 8))

// batchBlocksCap bounds batchBlocks: a batch is planned and held as one.
const batchBlocksCap = 64

// clampBatchBlocks keeps a batch to between one block (a batch that read
// none would never launch) and batchBlocksCap.
func clampBatchBlocks(n int64) int64 {
	c := min(max(n, 1), batchBlocksCap)
	if c != n {
		log.Printf("[vold] batch of %d blocks out of range, using %d", n, c)
	}
	return c
}

// recipeWarmParallel is how many recipes one mount's prefetch reads at once,
// and recipeWarmSlots how many images' prefetches run on the host at once.
var (
	recipeWarmParallel = int(envInt("VOLD_RECIPE_WARM_PARALLEL", 16))
	recipeWarmSlots    = make(chan struct{}, envInt("VOLD_RECIPE_WARM_SLOTS", 2))
)

// batcher returns the store's batch reader when reads of a mount of this
// format with this L2 policy can use it. Format 1 blocks are whole objects,
// and a read the L2 serves goes block by block through it.
func (d *Daemon) batcher(format int, useL2 bool) BlockBatcher {
	if format != FormatChunked || (useL2 && d.l2.c != nil) {
		return nil
	}
	b, _ := d.cfg.Store.(BlockBatcher)
	return b
}

// ensureBatch makes the blocks shas of org present in L1 with one batched
// read. A block the batch cannot read as a recipe (a format 1 block inside a
// format 2 image, a block only the L2 holds yet) is read as a single block by
// fallback.
func (d *Daemon) ensureBatch(ctx context.Context, bb BlockBatcher, org string, shas []Sha, fallback func(ctx context.Context, h string) ([]byte, error)) (res []manyResult) {
	// A panic in the batch fails its blocks; it does not take down the
	// worker (prewarm) or the process that called.
	defer func() {
		if p := recover(); p != nil {
			log.Printf("[vold] batch read panicked: %v", p)
			res = make([]manyResult, len(shas))
			for i := range res {
				res[i].Err = fmt.Errorf("vold: panic: %v", p)
			}
		}
	}()
	hs := make([]string, len(shas))
	for i, s := range shas {
		hs[i] = s.String()
	}
	// The batch's memory is acquired before its blocks are claimed: a claim
	// is a promise that the block is being fetched, so it is not made while
	// the batch waits for memory.
	release := func() {}
	if bud, ok := bb.(BatchBudget); ok {
		actx, cancel := context.WithTimeout(ctx, batchFetchTimeout)
		rel, err := bud.AcquireBatch(actx, len(hs))
		cancel()
		if err != nil {
			res = make([]manyResult, len(shas))
			for i := range res {
				res[i].Err = err
			}
			return res
		}
		release = rel
		ctx = bud.BatchHeld(ctx)
	}
	defer release()
	return d.l1.EnsureMany(ctx, org, hs, func(c context.Context, idx []int, done func(i int, raw []byte, err error)) {
		defer release()
		sub := make([]string, len(idx))
		for j, i := range idx {
			sub[j] = hs[i]
		}
		bb.GetBlocks(c, org, sub, func(j int, raw []byte, err error) {
			if err != nil && errors.Is(err, fs.ErrNotExist) && fallback != nil {
				raw, err = fallback(c, sub[j])
			}
			done(idx[j], raw, err)
		})
	})
}

// prefetchBatch is prefetch for a run of blocks of a format 2 mount: the
// blocks are read in batches, each batch on a readahead slot of its own and
// all of them at once, so the window is in flight as deep as the one-block
// prefetch had it. A batch that finds no free slot is dropped, as a block
// was. It returns how many of the leading shas it dealt with (scheduled, or
// already in L1), so a caller can ask again for the rest.
func (d *Daemon) prefetchBatch(bb BlockBatcher, org string, shas []Sha) int {
	var group []Sha
	seen := map[Sha]bool{}
	first := 0 // index in shas of group's first block
	launch := func() bool {
		if !d.l1.admits() {
			return false
		}
		select {
		case d.raSem <- struct{}{}:
		default:
			return false
		}
		g := group
		group = nil
		go func() {
			defer func() { <-d.raSem }()
			if d.ctx.Err() != nil {
				return
			}
			_ = safely(func() error {
				d.ensureBatch(d.ctx, bb, org, g, func(c context.Context, h string) ([]byte, error) {
					b, err := d.fetch(c, org, h, false)
					if errors.Is(err, fs.ErrNotExist) && d.l2.c != nil {
						// A fast-acked block is on the L2 before it is in S3.
						return d.l2.get(c, org, h)
					}
					return b, err
				})
				return nil
			})
		}()
		return true
	}
	for i, s := range shas {
		if s.IsZero() || seen[s] || d.l1.Has(org, s.String()) {
			continue
		}
		seen[s] = true
		if len(group) == 0 {
			first = i
		}
		group = append(group, s)
		if len(group) == int(batchBlocks) && !launch() {
			return first
		}
	}
	if len(group) > 0 && !launch() {
		return first
	}
	return len(shas)
}

// recipeWarmBlocks bounds how many blocks of an image one mount open
// prefetches recipes for: the start of an image, where its filesystem
// metadata and most of a boot are read, never the whole of a large one. (The
// blocks a boot trace names are read in batches by the prewarm, which fetches
// their recipes itself.)
var recipeWarmBlocks = int(envInt("VOLD_RECIPE_WARM_BLOCKS", 4096))

// warmRecipes reads the recipes of the first blocks of base into the host's
// recipe cache, in the background and in a lane of their own, so a cold read
// of any of them is one ranged read instead of two dependent ones. It ends
// with the mount (stop) and is bounded in requests (recipeWarmBlocks) and in
// bytes (the store's share of its disk cache).
func (d *Daemon) warmRecipes(org, key string, base *ImageMap, stop <-chan struct{}) {
	w, ok := d.cfg.Store.(RecipeWarmer)
	if !ok {
		return
	}
	select {
	case recipeWarmSlots <- struct{}{}:
		defer func() { <-recipeWarmSlots }()
	case <-stop:
		return
	case <-d.ctx.Done():
		return
	}
	var shas []string
	seen := map[Sha]bool{}
	// The map is read a segment at a time as the walk reaches it (a segment
	// of holes is skipped unread), and each segment's blocks are named to
	// the store as it is (hintBase).
	mctx, mcancel := context.WithCancel(d.lane(d.ctx, "ra/recipes/"+key))
	defer mcancel()
	go func() {
		select {
		case <-stop:
			mcancel()
		case <-mctx.Done():
		}
	}()
	for blk := int64(0); blk < base.NBlocks() && len(shas) < recipeWarmBlocks; blk++ {
		if blk%SegmentBlocks == 0 {
			if base.holeSeg(int(blk / SegmentBlocks)) {
				blk += SegmentBlocks - 1
				continue
			}
		}
		s, err := base.Get(mctx, blk)
		if err != nil {
			return
		}
		if blk%SegmentBlocks == 0 {
			d.hintBase(org, base, FormatChunked, blk)
		}
		if !s.IsZero() && !seen[s] {
			seen[s] = true
			if d.l1.Has(org, s.String()) {
				continue // in the cache: its recipe is not wanted
			}
			shas = append(shas, s.String())
		}
	}
	if len(shas) == 0 {
		return
	}
	start := time.Now()
	wctx, cancel := context.WithTimeout(d.ctx, prewarmTimeout)
	defer cancel()
	go func() {
		select {
		case <-stop:
			cancel()
		case <-wctx.Done():
		}
	}()
	ctx := d.format(d.lane(wctx, "ra/recipes/"+key), FormatChunked)
	n := 0
	_ = safely(func() error { n = w.WarmRecipes(ctx, org, shas, recipeWarmParallel); return nil })
	if n > 0 {
		log.Printf("[vold] %s: %d of %d recipes fetched in %d ms", key, n, len(shas), time.Since(start).Milliseconds())
	}
}
