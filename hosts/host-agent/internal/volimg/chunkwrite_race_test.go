package volimg

import (
	"bytes"
	"context"
	"testing"
	"time"
)

// slowPacks stores each pack after a delay, so an upload sealed while the
// plan runs is still storing when the plan is done.
type slowPacks struct {
	*MemStore
	delay time.Duration
}

func (s *slowPacks) PutPack(ctx context.Context, org string, sha SHA, body []byte) error {
	time.Sleep(s.delay)
	return s.MemStore.PutPack(ctx, org, sha, body)
}

// A commit that inherits chunks from its base and seals packs while it
// plans: the uploads set their chunks' refs while the writer records the
// inherited ones. Under -race this caught the writer doing so without its
// lock (vold died of a concurrent map write, 2026-10-29).
func TestChunkedInheritedRefsWhileUploading(t *testing.T) {
	const n, rewritten = 56, 48 // 48 MiB new: a full batch, four packs, sealed mid-plan
	st := NewMemStore()
	img := cdcData(7, n*BlockSize)
	blocks := make([]int64, n)
	base := map[int64]SHA{}
	for b := range blocks {
		blocks[b] = int64(b)
		base[int64(b)] = Sum(img[b*BlockSize : (b+1)*BlockSize])
	}
	read := func(off int64, p []byte) error { copy(p, img[off:]); return nil }
	if _, err := WriteChunked(context.Background(), ChunkedWrite{Org: "org", VolumeID: "vol", Upload: "vc_base", Store: st, Shas: base,
		Plan: ChunkPlanIn{Blocks: blocks, Read: read, Dirty: func(int64) bool { return true }}}); err != nil {
		t.Fatal(err)
	}

	// The next commit rewrites the first blocks whole and one unit of each
	// of the rest, whose other units are the base's.
	img = append([]byte(nil), img...)
	for b := 0; b < n; b++ {
		size := UnitSize
		if b < rewritten {
			size = BlockSize
		}
		copy(img[b*BlockSize:], cdcData(uint64(200+b), size))
	}
	shas := map[int64]SHA{}
	for _, b := range blocks {
		shas[b] = Sum(img[b*BlockSize : (b+1)*BlockSize])
	}
	slow := &slowPacks{MemStore: st, delay: 200 * time.Millisecond}
	res, err := WriteChunked(context.Background(), ChunkedWrite{Org: "org", VolumeID: "vol", Upload: "vc_next", Store: slow, Shas: shas,
		Plan: ChunkPlanIn{Blocks: blocks, Read: read,
			Dirty: func(u int64) bool { return u/unitsPerBlock < rewritten || u%unitsPerBlock == 0 },
			Base: func(blk int64) (*Recipe, error) {
				return st.GetRecipe(context.Background(), "org", base[blk].String())
			}}})
	if err != nil {
		t.Fatal(err)
	}
	if res.Plan.Inherited == 0 || res.Packs < 2 {
		t.Fatalf("inherited %d chunks in %d packs: the commit needs both", res.Plan.Inherited, res.Packs)
	}
	for _, b := range blocks {
		got, err := st.Get(context.Background(), "org", shas[b].String())
		if err != nil || !bytes.Equal(got, img[b*BlockSize:(b+1)*BlockSize]) {
			t.Fatalf("block %d does not read back: %v", b, err)
		}
	}
}
