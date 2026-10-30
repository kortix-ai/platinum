package vold

// The dirty set between two committed images of one volume, for a late index
// built from an indexed commit that is not its parent (asyncindex.go).
//
// BuildDelta needs a base index and every fs block whose bytes differ
// between the base's image and the new one. Two images of the same volume
// say that exactly through their maps: an equal block sha is equal bytes. So
// the blocks whose shas differ are compared 4 KiB at a time, and only the
// units that differ are dirty. Nothing here depends on the base being an
// ancestor: any two images of the volume diff correctly, an older ancestor
// is only cheaper.
//
// The dirty set is a superset, never less: a hole reads as zeros on either
// side, an image that grew compares its new blocks against zeros, and a
// block either side cannot read counts dirty whole. BuildDelta's own
// fallbacks (dirent_cap, unplaced) stay behind it.
//
// Bounds, before any block is read: more differing blocks than
// max(diffMinBlocks, a tenth of the image's data blocks), or more inodes in
// the differing parts of the inode tables than diffMaxCandidates, and the
// diff gives up (errTooDifferent): the late index then walks the whole
// filesystem, as it did before.

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"sync"
	"sync/atomic"
)

// errTooDifferent: the images differ too much for a diff to pay off.
var errTooDifferent = errors.New("vold: the images differ too much to diff")

const (
	// diffMinBlocks is the fewest differing 1 MiB blocks the diff always
	// takes, and the most it takes when the filesystem's geometry is not
	// known (256 blocks of inode tables are at most 2M inodes).
	diffMinBlocks = 256
	// diffMaxCandidates bounds the inodes BuildDelta would load from the
	// differing inode-table blocks (candidateBytes each, 256 MiB here).
	diffMaxCandidates = 1 << 20
	// diffReadAhead is how many blocks the diff reads at once.
	diffReadAhead = 16
)

// blockFetch reads all of block sha into p (BlockSize bytes).
type blockFetch func(ctx context.Context, sha Sha, p []byte) error

// imageDiffs counts the diffs run (tests).
var imageDiffs atomic.Int64

// differingBlocks lists the blocks of img whose sha differs from base's, in
// order. A block past base's end compares against a hole. A segment whose
// sha both maps know and share is equal block for block, and is skipped.
func differingBlocks(base, img *ImageMap) []int64 {
	nb := len(img.Blocks)
	var out []int64
	for s := 0; s*SegmentBlocks < nb; s++ {
		lo := s * SegmentBlocks
		hi := min(lo+SegmentBlocks, nb)
		if s < len(base.segShas) && s < len(img.segShas) && base.segShas[s] != nil && img.segShas[s] != nil &&
			*base.segShas[s] == *img.segShas[s] && hi <= len(base.Blocks) {
			continue
		}
		for b := lo; b < hi; b++ {
			var old Sha
			if b < len(base.Blocks) {
				old = base.Blocks[b]
			}
			if old != img.Blocks[b] {
				out = append(out, int64(b))
			}
		}
	}
	return out
}

// diffBlockCap is the most differing blocks a diff of img takes.
func diffBlockCap(img *ImageMap, geom *ext4Geom) int64 {
	if geom == nil {
		return diffMinBlocks
	}
	var data int64
	for _, b := range img.Blocks {
		if !b.IsZero() {
			data++
		}
	}
	return max(diffMinBlocks, data/10)
}

// tableInodesIn counts the inodes the inode tables hold inside blocks (1 MiB
// image blocks, sorted): what BuildDelta would load at most if every one of
// them were dirty.
func (g *ext4Geom) tableInodesIn(blocks []int64) int64 {
	type span struct{ lo, hi int64 }
	tlen := g.inodesPerGroup * g.inodeSize
	spans := make([]span, 0, len(g.groups))
	for _, gr := range g.groups {
		if lo := gr.inodeTable * g.bs; lo >= 0 && tlen > 0 {
			spans = append(spans, span{lo, lo + tlen})
		}
	}
	sort.Slice(spans, func(i, j int) bool { return spans[i].lo < spans[j].lo })
	// The union: a crafted descriptor table may overlap its tables.
	merged := spans[:0]
	for _, s := range spans {
		if n := len(merged); n > 0 && s.lo <= merged[n-1].hi {
			merged[n-1].hi = max(merged[n-1].hi, s.hi)
			continue
		}
		merged = append(merged, s)
	}
	var bytes int64
	for _, b := range blocks {
		lo, hi := b*BlockSize, (b+1)*BlockSize
		i := sort.Search(len(merged), func(i int) bool { return merged[i].hi > lo })
		for ; i < len(merged) && merged[i].lo < hi; i++ {
			bytes += min(hi, merged[i].hi) - max(lo, merged[i].lo)
		}
	}
	return (bytes + g.inodeSize - 1) / g.inodeSize
}

// dirtyBetween returns the 4 KiB units of img that differ from base, as
// sorted, merged extents, and how many 1 MiB blocks differ. geom is img's
// filesystem layout (nil when it could not be read: the block bound is then
// diffMinBlocks). A block either side cannot read is dirty whole.
func dirtyBetween(ctx context.Context, base, img *ImageMap, geom *ext4Geom, fetch blockFetch) ([]Extent, int, error) {
	imageDiffs.Add(1)
	blocks := differingBlocks(base, img)
	if len(blocks) == 0 {
		return []Extent{}, 0, nil
	}
	if limit := diffBlockCap(img, geom); int64(len(blocks)) > limit {
		return nil, len(blocks), fmt.Errorf("%w: %d blocks differ, the most a diff takes is %d", errTooDifferent, len(blocks), limit)
	}
	if geom != nil {
		if n := geom.tableInodesIn(blocks); n > diffMaxCandidates {
			return nil, len(blocks), fmt.Errorf("%w: %d inodes in the differing inode tables, the most a diff takes is %d", errTooDifferent, n, diffMaxCandidates)
		}
	}
	// One bit per unit of each differing block.
	masks := make([][unitsPerBlock / 64]uint64, len(blocks))
	var next atomic.Int64
	var wg sync.WaitGroup
	for w := 0; w < min(diffReadAhead, len(blocks)); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			old, cur := make([]byte, BlockSize), make([]byte, BlockSize)
			read := func(sha Sha, p []byte) bool {
				if sha.IsZero() {
					clear(p)
					return true
				}
				return safely(func() error { return fetch(ctx, sha, p) }) == nil
			}
			for {
				i := int(next.Add(1) - 1)
				if i >= len(blocks) || ctx.Err() != nil {
					return
				}
				b := blocks[i]
				var was Sha
				if b < int64(len(base.Blocks)) {
					was = base.Blocks[b]
				}
				if !read(was, old) || !read(img.Blocks[b], cur) {
					for k := range masks[i] {
						masks[i][k] = ^uint64(0)
					}
					continue
				}
				for u := 0; u < unitsPerBlock; u++ {
					o := u * UnitSize
					if string(old[o:o+UnitSize]) != string(cur[o:o+UnitSize]) {
						masks[i][u/64] |= 1 << (u % 64)
					}
				}
			}
		}()
	}
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return nil, len(blocks), err
	}
	out := []Extent{}
	for i, b := range blocks {
		for u := int64(0); u < unitsPerBlock; u++ {
			if masks[i][u/64]&(1<<(u%64)) == 0 {
				continue
			}
			off := b*BlockSize + u*UnitSize
			if n := len(out); n > 0 && out[n-1].Off+out[n-1].Len == off {
				out[n-1].Len += UnitSize
				continue
			}
			out = append(out, Extent{Off: off, Len: UnitSize})
		}
	}
	return out, len(blocks), nil
}
