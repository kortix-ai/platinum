//go:build linux

package vold

import (
	"context"
	"log"
	"time"
)

// Recipe bundles (volimg/bundle.go): one object holds the recipes of a group
// of neighbouring blocks of an image, so a cold walk of a format 2 image reads
// its recipes a group at a time instead of one request per block. A reader
// names its image's blocks to the store once (hintBase), and a commit's
// changed groups get their bundle written once its recipes are stored
// (bundleCommit). A store without them, or an image whose blocks have no
// bundle, reads as before.

// RecipeBundler is what a store with recipe bundles offers
// (volimg.S3Store). at(i) is block i's sha of an image of n blocks, holes
// zero.
type RecipeBundler interface {
	HintImage(org string, n int, at func(i int) [32]byte) uint64
	BundleGen() uint64
	PutRecipeBundles(ctx context.Context, org string, n int, at func(i int) [32]byte, changed []int64) (int, error)
}

// readImageBlock reads p at off within block sha of base through L1, naming
// base's blocks to the store first (hintBase).
func (d *Daemon) readImageBlock(ctx context.Context, org string, base *ImageMap, blk int64, sha Sha, p []byte, off int64, useL2 bool, format int) (bool, error) {
	d.hintBase(org, base, format, blk)
	return d.readBlock(ctx, org, sha, p, off, useL2)
}

// ensureImageBlock makes block sha of base present in L1, naming base's
// blocks to the store first. raw is set when this call fetched it.
func (d *Daemon) ensureImageBlock(ctx context.Context, org string, base *ImageMap, blk int64, sha Sha, format int, fallback func(context.Context) ([]byte, error)) ([]byte, error) {
	d.hintBase(org, base, format, blk)
	return d.l1.Ensure(ctx, org, sha.String(), fallback)
}

// hintBase names the blocks of blk's map segment of base to the store, once
// per segment and hint generation, before a read of a format 2 block in it:
// the store takes the recipes of a group from its bundle. A segment not in
// memory is not loaded for it (the read that resolved blk loaded it). Bundle
// groups never cross a segment (SegmentBlocks is a multiple of their size).
func (d *Daemon) hintBase(org string, base *ImageMap, format int, blk int64) {
	if format != FormatChunked || base == nil || blk < 0 || blk >= base.NBlocks() {
		return
	}
	rb, ok := d.cfg.Store.(RecipeBundler)
	if !ok {
		return
	}
	i := int(blk / SegmentBlocks)
	s := &base.segs[i]
	if g := rb.BundleGen() + 1; s.hint.Load() != g {
		shas, ok := base.resident(i)
		if !ok {
			return
		}
		if len(shas) > 0 { // a segment of holes names nothing
			g = rb.HintImage(org, len(shas), func(i int) [32]byte { return shas[i] }) + 1
		}
		s.hint.Store(g)
	}
}

// bundleSlots bounds the commits' bundle writes running on the host.
var bundleSlots = make(chan struct{}, envInt("VOLD_RECIPE_BUNDLE_SLOTS", 2))

// bundleTimeout bounds one commit's bundle writes.
const bundleTimeout = 2 * time.Minute

// bundleCommit writes the bundles of the groups of next that the blocks a
// commit changed are in, in the background and in a lane of their own: the
// commit does not wait for them and they never fail it. A bundle that is not
// written costs readers the per-block recipe reads they made before.
func (d *Daemon) bundleCommit(org, key string, next *ImageMap, changed []int64) {
	rb, ok := d.cfg.Store.(RecipeBundler)
	if !ok || next == nil || len(changed) == 0 || d.ctx.Err() != nil {
		return
	}
	changed = append([]int64(nil), changed...)
	select {
	case bundleSlots <- struct{}{}:
	default:
		return // busy: the group's readers read its recipes one by one
	}
	go func() {
		defer func() { <-bundleSlots }()
		ctx, cancel := context.WithTimeout(d.format(d.lane(d.ctx, "bundle/"+key), FormatChunked), bundleTimeout)
		defer cancel()
		start := time.Now()
		_ = safely(func() error {
			// A group never crosses a segment: the changed blocks' segments
			// hold every member of their groups.
			pins, err := next.Pin(ctx, changed)
			if err != nil {
				return nil
			}
			defer pins.release()
			n, err := rb.PutRecipeBundles(ctx, org, int(next.NBlocks()), func(i int) [32]byte { return pins.must(int64(i)) }, changed)
			if err != nil && ctx.Err() == nil {
				log.Printf("[vold] %s: recipe bundles: %d written, %v", key, n, err)
			} else if n > 0 {
				log.Printf("[vold] %s: %d recipe bundles for %d changed blocks in %d ms", key, n, len(changed), time.Since(start).Milliseconds())
			}
			return nil
		})
	}()
}
