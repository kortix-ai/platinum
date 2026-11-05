package volimg

import (
	"context"
	"encoding/binary"
	"math/bits"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// claimsPerBatch: the claims one batch of n chunks takes in full.
func claimsPerBatch(n int) int { return (n + catalogClaimMax - 1) / catalogClaimMax }

// A fresh write of 50 GB finds nothing in the catalog: it claims in full
// for one window, then samples at 16, 32, 64... batches, one claim of at
// most catalogClaimMax each, instead of four claims a batch to the
// budget. A write smaller than the window claims every chunk.
func TestChunkedClaimGateFreshWrite(t *testing.T) {
	setRegisterQueue(t, 0)
	cat := &fakeCatalog{}
	s := newSynthWrite(cat, 50<<30, synthAvgChunk, testLogf(t))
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
	setRegisterQueue(t, 0)
	const total = 8 << 30
	s0 := newSynthWrite(nil, total, synthAvgChunk, nil)
	hotFrom := s0.n / 2
	hot := map[SHA]int{}
	for i := hotFrom; i < s0.n; i++ {
		hot[synthSha(i)] = i
	}
	cat := &fakeCatalog{hit: func(s SHA) bool { _, ok := hot[s]; return ok }, seen: map[SHA]bool{}}
	s := newSynthWrite(cat, total, synthAvgChunk, testLogf(t))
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

// A catalog that answers claims of chunks with nothing, twice in a row,
// has spent this upload's budget: the write asks it nothing more, stores the rest, and
// still reports what it stored. One that fails is not mistaken for it
// (TestChunkedClaimBreaker).
func TestChunkedClaimGateSpentStopsClaims(t *testing.T) {
	// One claim at a time: claims asked together before the first empty
	// answer returns are not counted by the breaker (TestChunkedClaimsRunTogether).
	oldWidth := claimWidthMax
	claimWidthMax = 1
	t.Cleanup(func() { claimWidthMax = oldWidth })
	cat := &fakeCatalog{budget: 1, delay: 1, rtt: 0}
	s := newSynthWrite(cat, 4<<30, synthAvgChunk, testLogf(t))
	s.run(t)
	if cat.claims != 1+claimEmptyMax {
		t.Fatalf("%d claims, want %d (one answered, then %d answered with nothing)", cat.claims, 1+claimEmptyMax, claimEmptyMax)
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
	if n := sc.claims.Load(); n != sc.answer+claimEmptyMax {
		t.Fatalf("%d claims, want %d", n, sc.answer+claimEmptyMax)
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

// One answer of nothing (a timed-out call on one control-plane process)
// does not end the write's claims; the next answered one resets the count.
func TestChunkedClaimGateOneEmptyKeepsClaiming(t *testing.T) {
	oldWidth := claimWidthMax
	claimWidthMax = 1 // claims numbered in order
	t.Cleanup(func() { claimWidthMax = oldWidth })
	setRegisterQueue(t, 0)
	sc := &flakyEmptyCatalog{memCatalog: newMemCatalog(), empty: map[int64]bool{2: true, 5: true}}
	s := newSynthWrite(sc, 64<<20, synthAvgChunk, testLogf(t))
	s.run(t)
	if s.cw.catalogSpent {
		t.Fatal("two answers of nothing apart took the budget for spent")
	}
	if n := sc.claims.Load(); n < 6 || s.cw.claimAnswered != s.n-2*catalogClaimMax {
		t.Fatalf("%d claims, %d of %d chunks answered", n, s.cw.claimAnswered, s.n)
	}
}

// flakyEmptyCatalog answers the claims numbered in empty with nothing.
type flakyEmptyCatalog struct {
	*memCatalog
	empty  map[int64]bool
	claims atomic.Int64
}

func (c *flakyEmptyCatalog) Claim(ctx context.Context, org, vol, upload string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	if c.empty[c.claims.Add(1)] {
		return nil, nil
	}
	return c.memCatalog.Claim(ctx, org, vol, upload, chunks, gone)
}

func setRegisterQueue(t *testing.T, n int) {
	old := registerQueue
	registerQueue = n
	t.Cleanup(func() { registerQueue = old })
}

// The first of two writes committing the same fresh data samples its
// claims, yet still claims every chunk off the planner's path: the second
// finds each one pending, and waits for it instead of storing a copy.
func TestChunkedClaimGateFirstWriterRegisters(t *testing.T) {
	setRegisterQueue(t, 1<<20)                           // drop nothing
	cat := &noReportCatalog{memCatalog: newMemCatalog()} // a still storing
	a := newSynthWrite(cat, 4<<30, synthAvgChunk, testLogf(t))
	a.run(t)
	if a.cw.claimGap == 0 {
		t.Fatal("the first write did not sample")
	}
	if a.cw.claimCalls*4 > a.batches*claimsPerBatch(a.perBat) {
		t.Fatalf("%d claims on the planner's path of %d batches", a.cw.claimCalls, a.batches)
	}
	b := newSynthWrite(cat, 4<<30, synthAvgChunk, nil)
	b.cw.w.Upload = "vc_synth_b"
	b.run(t)
	if len(b.cw.pending) != b.n || b.cw.res.NewChunks != 0 {
		t.Fatalf("second write: %d of %d chunks pending, %d stored", len(b.cw.pending), b.n, b.cw.res.NewChunks)
	}
	if b.cw.claimGap != 0 {
		t.Fatal("the second write sampled")
	}
}

// noReportCatalog never records Stored: the writer is still storing.
type noReportCatalog struct{ *memCatalog }

func (noReportCatalog) Stored(context.Context, string, string, string, []ChunkRef) error { return nil }

// A run of chunks the catalog holds, after fresh data: a registration
// that finds one resumes claiming every batch within a batch or two,
// whatever the sampling gap.
func TestChunkedClaimGateRegisterResumes(t *testing.T) {
	setRegisterQueue(t, 1<<20)
	const total = 8 << 30
	s0 := newSynthWrite(nil, total, synthAvgChunk, nil)
	hotFrom := s0.n / 2
	hot := map[SHA]bool{}
	for i := hotFrom; i < s0.n; i++ {
		hot[synthSha(i)] = true
	}
	cat := &fakeCatalog{hit: func(s SHA) bool { return hot[s] }}
	s := newSynthWrite(cat, total, synthAvgChunk, testLogf(t))
	// The planner waits for each registration here, so the test sees the
	// registrar's answer as soon as it can arrive.
	pending0 := 0
	for idx := 0; idx < s.n; {
		for k := 0; k < s.perBat && idx < s.n; k++ {
			raw := make([]byte, 8)
			binary.LittleEndian.PutUint64(raw, uint64(idx))
			s.cw.batch = append(s.cw.batch, batchChunk{idx: idx, sha: Sum(raw), raw: raw})
			idx++
		}
		if err := s.cw.flushBatch(); err != nil {
			t.Fatal(err)
		}
		for s.cw.regCh != nil && len(s.cw.regCh) > 0 {
			time.Sleep(time.Millisecond)
		}
		time.Sleep(2 * time.Millisecond)
		if idx <= hotFrom {
			pending0 = len(s.cw.pending)
		}
	}
	s.cw.stopRegister()
	s.cw.finishPack()
	s.cw.uploads.Wait()
	if s.cw.claimGap != 0 {
		t.Fatal("still sampling at the end of the run")
	}
	// All but the run's first few batches were claimed, and found pending.
	want := s.n - hotFrom - 3*s.perBat
	if got := len(s.cw.pending) - pending0; got < want {
		t.Fatalf("%d of the run's %d chunks found pending (want >= %d)", got, s.n-hotFrom, want)
	}
}

// A catalog too slow to keep up with the registrations never slows the
// planner: what the queue cannot hold is dropped. The registrar's claims
// are held until every batch is planned, so a register that waited on the
// queue would never return; the planner's own claims answer at once.
func TestChunkedClaimGateRegisterNeverBlocks(t *testing.T) {
	cat := &heldRegistrar{release: make(chan struct{})}
	s := newSynthWrite(cat, 4<<30, synthAvgChunk, nil)
	planned := make(chan struct{})
	go func() {
		defer close(planned)
		for idx := 0; idx < s.n; {
			for k := 0; k < s.perBat && idx < s.n; k++ {
				raw := make([]byte, 8)
				binary.LittleEndian.PutUint64(raw, uint64(idx))
				s.cw.batch = append(s.cw.batch, batchChunk{idx: idx, sha: Sum(raw), raw: raw})
				idx++
			}
			if err := s.cw.flushBatch(); err != nil {
				t.Error(err)
				return
			}
			s.batches++
		}
	}()
	select {
	case <-planned:
	case <-time.After(2 * time.Minute):
		close(cat.release)
		t.Fatal("the planner waited on registrations the catalog held")
	}
	// Held: the registrar is in at most one claim, and its queue is full.
	held, regs := cat.counts()
	if held > 1 || regs > 0 {
		t.Fatalf("%d registrar claims entered, %d answered, while held", held, regs)
	}
	if s.cw.regCh == nil || len(s.cw.regCh) > registerQueue {
		t.Fatalf("register queue: %v", s.cw.regCh)
	}
	close(cat.release)
	s.cw.stopRegister()
	s.cw.finishPack()
	s.cw.uploads.Wait()
	s.cw.closeReports()
	s.cw.reporters.Wait()
	if err := s.cw.upErrNow(); err != nil {
		t.Fatal(err)
	}
	// Only what the queue held, and the claim in flight, were registered.
	_, regs = cat.counts()
	if max := (registerQueue + 1) * claimsPerBatch(s.perBat); regs > max {
		t.Fatalf("%d registrar claims after the release, want <= %d (the rest dropped)", regs, max)
	}
	if cat.asked >= s.n {
		t.Fatalf("asked about %d of %d chunks: nothing was dropped", cat.asked, s.n)
	}
}

// heldRegistrar answers the planner's claims at once and holds every claim
// the registrar goroutine makes until release is closed.
type heldRegistrar struct {
	fakeCatalog
	release chan struct{}

	hmu           sync.Mutex
	entered, regs int
}

func (c *heldRegistrar) Claim(ctx context.Context, org, vol, upload string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	buf := make([]byte, 64<<10)
	if strings.Contains(string(buf[:runtime.Stack(buf, false)]), ").registrar") {
		c.hmu.Lock()
		c.entered++
		c.hmu.Unlock()
		<-c.release
		c.hmu.Lock()
		c.regs++
		c.hmu.Unlock()
	}
	return c.fakeCatalog.Claim(ctx, org, vol, upload, chunks, gone)
}

func (c *heldRegistrar) counts() (entered, regs int) {
	c.hmu.Lock()
	defer c.hmu.Unlock()
	return c.entered, c.regs
}
