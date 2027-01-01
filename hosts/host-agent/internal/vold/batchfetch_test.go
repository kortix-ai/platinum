//go:build linux

package vold

import (
	"context"
	"sync/atomic"
	"testing"
)

// batchStore is a store that reads format 2 blocks in batches.
type batchStore struct {
	*countingStore
	batches, blocks atomic.Int64
}

func (s *batchStore) GetBlocks(ctx context.Context, org string, shas []string, done func(i int, raw []byte, err error)) {
	s.batches.Add(1)
	s.blocks.Add(int64(len(shas)))
	for i, h := range shas {
		raw, err := s.memStore.Get(ctx, org, h)
		done(i, raw, err)
	}
}

// A format 2 prewarm reads its blocks through the store's batch reader, and
// every block still lands in L1.
func TestPrewarmBatchesFormat2(t *testing.T) {
	d, st, ref := prewarmFixture(t)
	bs := &batchStore{countingStore: st}
	d.cfg.Store = bs
	r, err := d.Prewarm(context.Background(), PrewarmReq{OrgID: "org", VolumeID: "vol_1", Commit: ref, Format: FormatChunked})
	if err != nil || r.Failed != 0 || r.Fetched+r.Local != 7 {
		t.Fatalf("prewarm %+v, %v", r, err)
	}
	if bs.batches.Load() == 0 {
		t.Fatal("no batched read")
	}
	m, _, _ := d.loadImage(context.Background(), "org", "vol_1", ref)
	for i, s := range m.Range(0, m.NBlocks()) {
		if !s.IsZero() && !d.l1.Has("org", s.String()) {
			t.Fatalf("block %d not in L1", i)
		}
	}
}

// A batch fills L1, finds blocks already there, and reads a block the store
// lacks as a single block through the fallback.
func TestEnsureBatchFallback(t *testing.T) {
	d, st, _ := prewarmFixture(t)
	bs := &batchStore{countingStore: st}
	d.cfg.Store = bs
	var shas []Sha
	for _, b := range []byte{1, 2, 3} {
		raw := make([]byte, BlockSize)
		raw[0] = b
		h, _, _ := bs.Put(context.Background(), "org", raw)
		s, _ := ParseSha(h)
		shas = append(shas, s)
	}
	res := d.ensureBatch(context.Background(), bs, "org", shas, nil)
	for i, r := range res {
		if r.Err != nil || !r.Fetched || !d.l1.Has("org", shas[i].String()) {
			t.Fatalf("block %d: %+v", i, r)
		}
	}
	res = d.ensureBatch(context.Background(), bs, "org", shas, nil)
	for _, r := range res {
		if !r.Local || r.Fetched {
			t.Fatalf("second batch %+v", r)
		}
	}
	var missing Sha
	missing[0] = 9
	res = d.ensureBatch(context.Background(), bs, "org", []Sha{shas[0], missing}, func(context.Context, string) ([]byte, error) {
		raw := make([]byte, BlockSize)
		raw[5] = 5
		return raw, nil
	})
	if res[0].Err != nil || !res[0].Local || res[1].Err != nil || !res[1].Fetched {
		t.Fatalf("fallback batch %+v", res)
	}
}
