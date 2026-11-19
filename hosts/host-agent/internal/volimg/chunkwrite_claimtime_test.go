package volimg

import (
	"context"
	"encoding/binary"
	"os"
	"strconv"
	"sync"
	"testing"
	"time"
)

// synthAvgChunk is the average chunk measured on fresh rig commits
// (2026-10-28): ~900 chunks, four claims, per 32 MiB batch.
const synthAvgChunk = 37_400

// synthWrite is a format 2 write fed synthetic chunks the way the planner
// feeds flushBatch, a batch per chunkBatchBytes of new data, without the
// data: a fresh commit of tens of GB, each chunk 8 bytes standing in for
// one of avg. The catalog sees what it would see from the real commit.
type synthWrite struct {
	cw      *chunkWriter
	perBat  int
	n       int
	batches int
}

func newSynthWrite(cat ChunkCatalog, total int64, avg int, logf func(string, ...any)) *synthWrite {
	if logf == nil {
		logf = func(string, ...any) {}
	}
	w := &ChunkedWrite{Org: "org", VolumeID: "vol", Upload: "vc_synth", Store: NewMemStore(), Catalog: cat,
		Parallel: 8, PendingWait: time.Millisecond, Logf: logf}
	cw := &chunkWriter{w: w, ctx: context.Background(), gone: map[SHA]bool{}, claimed: map[SHA]*packClaim{},
		pb: NewPackBuilder(), pbIdx: map[SHA][]int{}, packsAhead: make(chan struct{}, packsAheadMax)}
	cw.repCond = sync.NewCond(&cw.repMu)
	for range w.Parallel {
		cw.reporters.Add(1)
		go cw.reporter()
	}
	return &synthWrite{cw: cw, perBat: chunkBatchBytes / avg, n: int(total / int64(avg))}
}

func synthSha(idx int) SHA {
	var raw [8]byte
	binary.LittleEndian.PutUint64(raw[:], uint64(idx))
	return Sum(raw[:])
}

// run feeds every chunk, flushing a batch every perBat chunks, and waits
// for the packs.
func (s *synthWrite) run(t testing.TB) {
	t.Helper()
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
		s.batches++
	}
	s.cw.stopRegister()
	s.cw.finishPack()
	s.cw.uploads.Wait()
	s.cw.closeReports()
	s.cw.reporters.Wait()
	if err := s.cw.upErrNow(); err != nil {
		t.Fatal(err)
	}
}

// fakeCatalog answers each claim after delay: pending for the chunks hit
// says another upload is storing, mine for the rest. budget > 0 is the
// control plane's per-upload budget (apps/api/src/vol/chunks.ts): once its
// claims have taken that long it answers every claim with nothing, after
// rtt.
type fakeCatalog struct {
	delay, budget, rtt time.Duration
	hit                func(SHA) bool

	mu     sync.Mutex
	claims int
	asked  int
	sizes  []int
	spent  time.Duration
	seen   map[SHA]bool // chunks asked about, when non-nil
	stored int
}

func (c *fakeCatalog) Claim(_ context.Context, _, _, _ string, chunks []CatalogChunk, _ []SHA) ([]CatalogEntry, error) {
	c.mu.Lock()
	c.claims++
	c.asked += len(chunks)
	c.sizes = append(c.sizes, len(chunks))
	for _, ch := range chunks {
		if c.seen != nil {
			c.seen[ch.Sha] = true
		}
	}
	over := c.budget > 0 && c.spent >= c.budget
	if !over {
		c.spent += c.delay
	}
	c.mu.Unlock()
	if over {
		time.Sleep(c.rtt)
		return nil, nil
	}
	time.Sleep(c.delay)
	out := make([]CatalogEntry, len(chunks))
	for i, ch := range chunks {
		st := CatalogMine
		if c.hit != nil && c.hit(ch.Sha) {
			st = CatalogPending
		}
		out[i] = CatalogEntry{Sha: ch.Sha, State: st}
	}
	return out, nil
}

func (c *fakeCatalog) Stored(context.Context, string, string, string, []ChunkRef) error {
	c.mu.Lock()
	c.stored++
	c.mu.Unlock()
	return nil
}

// Claims time of a fresh write behind a catalog that answers in 400 ms,
// at 10 and 50 GB: without a control-plane budget (a pre-budget catalog)
// and with its 20 s per upload, past which it answers nothing in 30 ms.
// Takes real time (a minute a case on a write that claims to its budget),
// so it runs only with PT_CLAIMGATE_MEASURE=1.
func TestChunkedClaimTimeFreshWrite(t *testing.T) {
	if os.Getenv("PT_CLAIMGATE_MEASURE") == "" {
		t.Skip("PT_CLAIMGATE_MEASURE unset")
	}
	for _, gb := range []int64{10, 50} {
		for _, cp := range []struct {
			name   string
			budget time.Duration
		}{{"no-cp-budget", 0}, {"cp-budget-20s", 20 * time.Second}} {
			t.Run(cp.name+"/"+strconv.FormatInt(gb, 10)+"GB", func(t *testing.T) {
				t.Parallel()
				cat := &fakeCatalog{delay: 400 * time.Millisecond, budget: cp.budget, rtt: 30 * time.Millisecond}
				s := newSynthWrite(cat, gb<<30, synthAvgChunk, nil)
				t0 := time.Now()
				s.run(t)
				t.Logf("%d GB fresh: %d chunks, %d batches: %d claims (%d chunks asked), claims took %s, write %s; new %d",
					gb, s.n, s.batches, cat.claims, cat.asked, s.cw.lanes().plan.spent.Round(time.Millisecond), time.Since(t0).Round(time.Millisecond), s.cw.res.NewChunks)
			})
		}
	}
}
