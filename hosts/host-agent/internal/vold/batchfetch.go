//go:build linux

package vold

import (
	"context"
	"errors"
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

// RecipeWarmer is what a store with an on-disk recipe cache offers
// (volimg.RecipeWarmer).
type RecipeWarmer interface {
	WarmRecipes(ctx context.Context, org string, shas []string, parallel int) int
}

// batchBlocks is how many blocks one batch reads: a demand read that joins
// the batch waits for its chunk ranges, so it stays small.
const batchBlocks = 8

// recipeWarmParallel is how many recipes one mount's prefetch reads at once,
// and recipeWarmSlots how many images' prefetches run on the host at once.
var (
	recipeWarmParallel = int(envInt("VOLD_RECIPE_WARM_PARALLEL", 16))
	recipeWarmSlots    = make(chan struct{}, envInt("VOLD_RECIPE_WARM_SLOTS", 2))
)

// batcher returns the store's batch reader when reads of a mount of this
// format with this L2 policy can use it. Format 1 blocks are whole objects,
// format 3 reads through its locators, and a read the L2 serves goes block by
// block through it.
func (d *Daemon) batcher(format int, useL2 bool) BlockBatcher {
	if format != FormatChunked || d.packed(format) || (useL2 && d.l2.c != nil) {
		return nil
	}
	b, _ := d.cfg.Store.(BlockBatcher)
	return b
}

// ensureBatch makes the blocks shas of org present in L1 with one batched
// read. A block the batch cannot read as a recipe (a format 1 block inside a
// format 2 image, a block only the L2 holds yet) is read as a single block by
// fallback.
func (d *Daemon) ensureBatch(ctx context.Context, bb BlockBatcher, org string, shas []Sha, fallback func(ctx context.Context, h string) ([]byte, error)) []manyResult {
	hs := make([]string, len(shas))
	for i, s := range shas {
		hs[i] = s.String()
	}
	return d.l1.EnsureMany(ctx, org, hs, func(c context.Context, idx []int, done func(i int, raw []byte, err error)) {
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

// prefetchBatch is prefetch for a run of blocks of a format 2 mount: they
// take one readahead slot and are read together, in batches.
func (d *Daemon) prefetchBatch(bb BlockBatcher, org string, shas []Sha) {
	var want []Sha
	seen := map[Sha]bool{}
	for _, s := range shas {
		if !s.IsZero() && !seen[s] && !d.l1.Has(org, s.String()) {
			seen[s] = true
			want = append(want, s)
		}
	}
	if len(want) == 0 || !d.l1.admits() {
		return
	}
	select {
	case d.raSem <- struct{}{}:
	default:
		return
	}
	go func() {
		defer func() { <-d.raSem }()
		for len(want) > 0 && d.ctx.Err() == nil && d.l1.admits() {
			n := min(batchBlocks, len(want))
			group := want[:n]
			want = want[n:]
			_ = safely(func() error {
				d.ensureBatch(d.ctx, bb, org, group, func(c context.Context, h string) ([]byte, error) {
					b, err := d.fetch(c, org, h, false)
					if errors.Is(err, fs.ErrNotExist) && d.l2.c != nil {
						// A fast-acked block is on the L2 before it is in S3.
						return d.l2.get(c, org, h)
					}
					return b, err
				})
				return nil
			})
		}
	}()
}

// warmRecipes reads the recipes of every block of base into the host's
// recipe cache, in the background and in a lane of their own, so a cold read
// of any of them is one ranged read instead of two dependent ones.
func (d *Daemon) warmRecipes(org, key string, base *ImageMap) {
	w, ok := d.cfg.Store.(RecipeWarmer)
	if !ok {
		return
	}
	var shas []string
	seen := map[Sha]bool{}
	for _, s := range base.Blocks {
		if !s.IsZero() && !seen[s] {
			seen[s] = true
			shas = append(shas, s.String())
		}
	}
	if len(shas) == 0 {
		return
	}
	select {
	case recipeWarmSlots <- struct{}{}:
		defer func() { <-recipeWarmSlots }()
	case <-d.ctx.Done():
		return
	}
	start := time.Now()
	ctx, cancel := context.WithTimeout(d.ctx, prewarmTimeout)
	defer cancel()
	ctx = d.format(d.lane(ctx, "ra/recipes/"+key), FormatChunked)
	n := 0
	_ = safely(func() error { n = w.WarmRecipes(ctx, org, shas, recipeWarmParallel); return nil })
	if n > 0 {
		log.Printf("[vold] %s: %d of %d recipes fetched in %d ms", key, n, len(shas), time.Since(start).Milliseconds())
	}
}
