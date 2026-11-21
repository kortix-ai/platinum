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

// sparseHinter is a RecipeBundler that can skip an image's holes when it is
// named its blocks (volimg.S3Store.HintImageSparse).
type sparseHinter interface {
	HintImageSparse(org string, n int, at func(i int) [32]byte, next func(i int) int) uint64
}

// readImageBlock reads p at off within block sha of base through L1, naming
// base's blocks to the store first (hintBase).
func (d *Daemon) readImageBlock(ctx context.Context, org string, base *ImageMap, sha Sha, p []byte, off int64, useL2 bool, format int) (bool, error) {
	d.hintBase(org, base, format)
	return d.readBlock(ctx, org, sha, p, off, useL2)
}

// ensureImageBlock makes block sha of base present in L1, naming base's
// blocks to the store first. raw is set when this call fetched it.
func (d *Daemon) ensureImageBlock(ctx context.Context, org string, base *ImageMap, sha Sha, format int, fallback func(context.Context) ([]byte, error)) ([]byte, error) {
	d.hintBase(org, base, format)
	return d.l1.Ensure(ctx, org, sha.String(), fallback)
}

// hintBase names base's blocks to the store, once per image and hint
// generation, before a read of a format 2 block of it: the store takes the
// recipes of a group from its bundle.
func (d *Daemon) hintBase(org string, base *ImageMap, format int) {
	if format != FormatChunked || base == nil || int(base.NBlocks()) == 0 {
		return
	}
	rb, ok := d.cfg.Store.(RecipeBundler)
	if !ok {
		return
	}
	// A map still loading names its blocks once it is whole (the next read
	// after that hints it): naming them now would load it all here.
	if g := rb.BundleGen() + 1; base.hint.Load() != g && base.Complete() {
		at := func(i int) [32]byte { return base.At(int64(i)) }
		if sp, ok := rb.(sparseHinter); ok {
			g = sp.HintImageSparse(org, int(base.NBlocks()), at, func(i int) int { return int(base.nextHeld(int64(i))) }) + 1
		} else {
			g = rb.HintImage(org, int(base.NBlocks()), at) + 1
		}
		base.hint.Store(g)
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
			if err := next.LoadAll(ctx, 8); err != nil {
				return err
			}
			n, err := rb.PutRecipeBundles(ctx, org, int(next.NBlocks()), func(i int) [32]byte { return next.At(int64(i)) }, changed)
			if err != nil && ctx.Err() == nil {
				log.Printf("[vold] %s: recipe bundles: %d written, %v", key, n, err)
			} else if n > 0 && time.Since(start) >= time.Second {
				// Only a slow one: on prod they take 41 ms at p50 (max 483),
				// one per commit, and the commit's own line is the record.
				log.Printf("[vold] %s: %d recipe bundles for %d changed blocks in %d ms", key, n, len(changed), time.Since(start).Milliseconds())
			}
			return nil
		})
	}()
}
