//go:build linux

package vold

import (
	"context"
	"log"
)

// FormatChunked is the volume format of chunked block storage
// (volimg.FormatChunked, Policy.Format).
const FormatChunked = 2

// epochChunksMax bounds the chunks an epoch remembers across commit tries
// (about 100 B each): some 32 GiB of new data at the average chunk.
const epochChunksMax = 1 << 20

// writeChunked stores a format 2 commit's changed blocks through the chunk
// writer. A changed block that composed back to its base's sha is already
// stored (its base reaches it, recipe or whole), and a hole needs nothing.
// A retry reuses the chunks earlier tries stored: the epoch keeps its commit
// id, and the writer claims each one's pack again before it reuses it.
func (m *Mount) writeChunked(ctx context.Context, e *epoch, base, next *ImageMap, dirty []int64, files []FileExtents, whole bool) (ChunkedResult, error) {
	blocks := map[int64]Sha{}
	bases := map[int64]Sha{}
	for _, blk := range dirty {
		sha := next.Blocks[blk]
		if sha.IsZero() || sha == base.Blocks[blk] {
			continue
		}
		blocks[blk] = sha
		bases[blk] = base.Blocks[blk]
	}
	if len(blocks) == 0 {
		return ChunkedResult{}, nil
	}
	pin := &layerSet{frozen: []*epoch{e}, base: base}
	format := FormatChunked
	if whole {
		format = FormatPacked
	}
	res, err := m.d.cfg.Chunks.WriteChunked(m.d.format(ctx, format), ChunkedReq{
		Whole: whole,
		Org:   m.org(), VolumeID: m.st.VolumeID, CommitID: e.commitID,
		Image:  view{ls: pin, br: m},
		Dirty:  func(u int64) bool { return e.bm.state(u) != unitNone || e.replay.Has(u) },
		Blocks: blocks, Base: bases, Files: files,
		Known: func(s Sha) (ChunkRef, bool) {
			r, ok := e.chunks[s]
			return r, ok
		},
	})
	if len(res.Stored) > 0 && e.chunks == nil {
		e.chunks = make(map[Sha]ChunkRef, len(res.Stored))
	}
	for _, r := range res.Stored {
		if len(e.chunks) >= epochChunksMax {
			// A retry stores the rest again (the catalog may still name
			// them): said once per epoch, as the next commit's cost.
			if !e.chunksFull {
				e.chunksFull = true
				log.Printf("[vold] %s commit %s: remembers %d chunks, its most; a retry stores the rest again", m.key(), e.commitID, epochChunksMax)
			}
			break
		}
		e.chunks[r.Sha] = r
	}
	return res, err
}
