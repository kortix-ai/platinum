package volimg

import (
	"context"
	"math/bits"
	"sync/atomic"
	"testing"
)

// claimsPerBatch: the claims one batch of n chunks takes in full.
func claimsPerBatch(n int) int { return (n + catalogClaimMax - 1) / catalogClaimMax }

// A fresh write of 50 GB finds nothing in the catalog: it claims in full
// for one window, then samples at 16, 32, 64... batches, one claim of at
// most catalogClaimMax each, instead of four claims a batch to the
// budget. A write smaller than the window claims every chunk.
func TestChunkedClaimGateFreshWrite(t *testing.T) {
	cat := &fakeCatalog{}
	s := newSynthWrite(cat, 50<<30, synthAvgChunk, t.Logf)
	s.run(t)
	full := (claimGateWindow + s.perBat - 1) / s.perBat // batches before the first judgement
	sampled := cat.claims - full*claimsPerBatch(s.perBat)
	// Gaps double from claimGapMin up to claimGapMax, then repeat.
	maxSampled := bits.Len(uint(claimGapMax/claimGapMin)) + s.batches/claimGapMax + 1
	if sampled < 1 || sampled > maxSampled {
		t.Fatalf("%d batches: %d claims, %d sampled (want 1..%d)", s.batches, cat.claims, sampled, maxSampled)
	}
	for i, n := range cat.sizes[full*claimsPerBatch(s.perBat):] {
		if n > catalogClaimMax {
			t.Fatalf("sampled claim %d of %d chunks", i, n)
		}
	}
	if s.cw.res.NewChunks != s.n || cat.stored == 0 {
		t.Fatalf("stored %d of %d chunks, %d reports", s.cw.res.NewChunks, s.n, cat.stored)
	}
	t.Logf("%d chunks in %d batches: %d claims (every batch: %d)", s.n, s.batches, cat.claims, s.batches*claimsPerBatch(s.perBat))

	small := &fakeCatalog{}
	s = newSynthWrite(small, 64<<20, synthAvgChunk, nil)
	s.run(t)
	if s.n >= claimGateWindow || small.asked != s.n {
		t.Fatalf("a write of %d chunks asked about %d", s.n, small.asked)
	}
}

// A write that keeps finding chunks, as one of several committing the same
// files does (pending), claims every batch in full, at 50% and at 3%.
func TestChunkedClaimGateKeepsClaimingOnYield(t *testing.T) {
	for _, tc := range []struct {
		name string
		hit  func(SHA) bool
	}{
		{"50%", func(s SHA) bool { return s[0]&1 == 0 }},
		{"3%", func(s SHA) bool { return s[0] < 8 }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cat := &fakeCatalog{hit: tc.hit}
			s := newSynthWrite(cat, 4<<30, synthAvgChunk, nil)
			s.run(t)
			if cat.asked != s.n {
				t.Fatalf("asked about %d of %d chunks", cat.asked, s.n)
			}
			if len(s.cw.pending) == 0 {
				t.Fatal("no chunk was pending")
			}
		})
	}
}

// Fresh data, then a run of chunks the catalog knows: the first sample
// that finds one resumes claiming every batch, and the write asks about
// every chunk of the run from the next batch on.
func TestChunkedClaimGateResumesOnHit(t *testing.T) {
	const total = 8 << 30
	s0 := newSynthWrite(nil, total, synthAvgChunk, nil)
	hotFrom := s0.n / 2
	hot := map[SHA]int{}
	for i := hotFrom; i < s0.n; i++ {
		hot[synthSha(i)] = i
	}
	cat := &fakeCatalog{hit: func(s SHA) bool { _, ok := hot[s]; return ok }, seen: map[SHA]bool{}}
	s := newSynthWrite(cat, total, synthAvgChunk, t.Logf)
	s.run(t)
	first := -1
	for i := hotFrom; i < s.n; i++ {
		if cat.seen[synthSha(i)] {
			first = i
			break
		}
	}
	if first < 0 {
		t.Fatal("no sample reached the run")
	}
	if late := (first - hotFrom) / s.perBat; late > claimGapMax {
		t.Fatalf("resumed %d batches into the run", late)
	}
	next := (first/s.perBat + 1) * s.perBat
	for i := next; i < s.n; i++ {
		if !cat.seen[synthSha(i)] {
			t.Fatalf("chunk %d (run from %d, first found %d) was not asked about", i, hotFrom, first)
		}
	}
	// Before the run the write sampled.
	asked := 0
	for i := 0; i < hotFrom; i++ {
		if cat.seen[synthSha(i)] {
			asked++
		}
	}
	if asked > hotFrom/4 {
		t.Fatalf("asked about %d of the %d fresh chunks", asked, hotFrom)
	}
}

// A catalog that answers a claim of chunks with nothing has spent this
// upload's budget: the write asks it nothing more, stores the rest, and
// still reports what it stored. One that fails is not mistaken for it
// (TestChunkedClaimBreaker).
func TestChunkedClaimGateSpentStopsClaims(t *testing.T) {
	cat := &fakeCatalog{budget: 1, delay: 1, rtt: 0}
	s := newSynthWrite(cat, 4<<30, synthAvgChunk, t.Logf)
	s.run(t)
	if cat.claims != 2 {
		t.Fatalf("%d claims, want 2 (one answered, one answered with nothing)", cat.claims)
	}
	if s.cw.res.NewChunks != s.n || cat.stored == 0 {
		t.Fatalf("stored %d of %d chunks, %d reports", s.cw.res.NewChunks, s.n, cat.stored)
	}

	// Through WriteChunked: one batch of ~16k chunks, many claims.
	f := newRetryFixture(4<<20, 7)
	small := NewChunker(CDCParams{Min: 64, Avg: 256, Max: 1024})
	sc := &spentCatalog{memCatalog: newMemCatalog(), answer: 3}
	st := NewMemStore()
	res, err := f.write(context.Background(), st, sc, small, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.NewChunks <= 8*catalogClaimMax {
		t.Fatalf("only %d chunks", res.NewChunks)
	}
	if n := sc.claims.Load(); n != sc.answer+1 {
		t.Fatalf("%d claims, want %d", n, sc.answer+1)
	}
	if res.CatalogErrors != 0 {
		t.Fatalf("%d catalog errors for a spent budget", res.CatalogErrors)
	}
	f.check(t, st)
}

// spentCatalog answers its first answer claims, then nothing.
type spentCatalog struct {
	*memCatalog
	answer int64
	claims atomic.Int64
}

func (c *spentCatalog) Claim(ctx context.Context, org, vol, upload string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	if c.claims.Add(1) > c.answer {
		return nil, nil
	}
	return c.memCatalog.Claim(ctx, org, vol, upload, chunks, gone)
}
