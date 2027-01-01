package volimg

import (
	"bytes"
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// retryFixture is one new file laid out from the image's start: a commit of
// only new chunks.
type retryFixture struct {
	img    []byte
	blocks []int64
	shas   map[int64]SHA
	files  []FileExtents
}

func newRetryFixture(n int, seed uint64) *retryFixture {
	nb := (n + BlockSize - 1) / BlockSize
	f := &retryFixture{img: make([]byte, nb*BlockSize), shas: map[int64]SHA{}}
	copy(f.img, cdcData(seed, n))
	for b := int64(0); b < int64(nb); b++ {
		f.blocks = append(f.blocks, b)
		f.shas[b] = Sum(f.img[b*BlockSize : (b+1)*BlockSize])
	}
	f.files = []FileExtents{{Ino: 12, Extents: []Extent{{ImageOff: 0, Len: uint64(nb * BlockSize)}}}}
	return f
}

func (f *retryFixture) write(ctx context.Context, st ChunkWriteStore, cat ChunkCatalog, cdc *Chunker, known map[SHA]ChunkRef) (ChunkedResult, error) {
	w := ChunkedWrite{Org: "org", VolumeID: "vol", Upload: "vc_retry", Store: st, Catalog: cat, Shas: f.shas, Parallel: 1,
		Plan: ChunkPlanIn{Blocks: f.blocks, Files: f.files, CDC: cdc,
			Read:  func(off int64, p []byte) error { copy(p, f.img[off:]); return nil },
			Dirty: func(int64) bool { return true }}}
	if known != nil {
		w.Known = func(s SHA) (ChunkRef, bool) { r, ok := known[s]; return r, ok }
	}
	return WriteChunked(ctx, w)
}

func (f *retryFixture) check(t *testing.T, st *MemStore) {
	t.Helper()
	for _, b := range f.blocks {
		got, err := st.Get(context.Background(), "org", f.shas[b].String())
		if err != nil || !bytes.Equal(got, f.img[b*BlockSize:(b+1)*BlockSize]) {
			t.Fatalf("block %d does not read back: %v", b, err)
		}
	}
}

// hangStore stores ok packs, then holds every later one until the write
// is cut off (hung is called once it holds one): a try that runs out of time
// part way.
type hangStore struct {
	*MemStore
	ok      int64 // <0: no limit
	hung    func()
	puts    atomic.Int64
	claimed atomic.Int64
}

func (s *hangStore) PutPack(ctx context.Context, org string, sha SHA, body []byte) error {
	if s.ok >= 0 && s.puts.Load() >= s.ok {
		s.hung()
		<-ctx.Done()
		return ctx.Err()
	}
	s.puts.Add(1)
	return s.MemStore.PutPack(ctx, org, sha, body)
}

func (s *hangStore) ClaimPack(ctx context.Context, org string, sha SHA) error {
	s.claimed.Add(1)
	return s.MemStore.ClaimPack(ctx, org, sha)
}

// A try that runs out of time keeps what it stored: the next try of the
// commit, with the catalog no help, stores only the rest, claims each pack
// it reuses, and stores again the chunks of a pack that went meanwhile.
func TestChunkedRetryKeepsStoredChunks(t *testing.T) {
	f := newRetryFixture(40<<20, 1)
	cold, err := f.write(context.Background(), NewMemStore(), nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	st := &hangStore{MemStore: NewMemStore(), ok: 2, hung: cancel}
	cat := newMemCatalog()
	cat.fail = true
	first, err := f.write(ctx, st, cat, nil, nil)
	cancel()
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("first try: %v", err)
	}
	if len(first.Stored) == 0 || len(first.Stored) >= cold.NewChunks {
		t.Fatalf("first try stored %d of %d chunks", len(first.Stored), cold.NewChunks)
	}
	known := map[SHA]ChunkRef{}
	packs := map[SHA]int{}
	for _, r := range first.Stored {
		known[r.Sha] = r
		packs[r.Pack]++
	}
	// The sweep takes one of them before the retry.
	var swept SHA
	for p := range packs {
		swept = p
		break
	}
	st.Delete(ObjectKey("org", KindPacks, swept.String()))

	st.ok = -1
	st.puts.Store(0)
	second, err := f.write(context.Background(), st, cat, nil, known)
	if err != nil {
		t.Fatal(err)
	}
	if want := cold.NewChunks - len(first.Stored) + packs[swept]; second.NewChunks != want {
		t.Fatalf("retry stored %d chunks, want %d (%d total, %d kept, %d swept)", second.NewChunks, want, cold.NewChunks, len(first.Stored), packs[swept])
	}
	for _, r := range second.Stored {
		if k, ok := known[r.Sha]; ok && k.Pack != swept {
			t.Fatalf("chunk %s stored again", r.Sha)
		}
	}
	if n := st.claimed.Load(); n != int64(len(packs)) {
		t.Fatalf("%d pack claims for %d reused packs", n, len(packs))
	}
	f.check(t, st.MemStore)
	t.Logf("first try stored %d chunks in %d packs; retry stored %d of %d", len(first.Stored), len(packs), second.NewChunks, cold.NewChunks)
}

// slowCatalog fails every claim after delay, as a catalog past the client's
// timeout does, and still takes reports of what was stored.
type slowCatalog struct {
	delay          time.Duration
	claims, stored atomic.Int64
}

func (c *slowCatalog) Claim(ctx context.Context, _, _, _ string, _ []CatalogChunk, _ []SHA) ([]CatalogEntry, error) {
	c.claims.Add(1)
	time.Sleep(c.delay)
	return nil, errors.New("Client.Timeout exceeded")
}

func (c *slowCatalog) Stored(context.Context, string, string, string, []ChunkRef) error {
	c.stored.Add(1)
	return nil
}

// A catalog that times out costs a write a couple of timeouts, not one per
// claim: the write stops asking it, and still reports what it stored.
func TestChunkedClaimBreaker(t *testing.T) {
	f := newRetryFixture(4<<20, 2)
	small := NewChunker(CDCParams{Min: 64, Avg: 256, Max: 1024}) // ~16k chunks: 4 claims
	cat := &slowCatalog{delay: 200 * time.Millisecond}
	st := NewMemStore()
	res, err := f.write(context.Background(), st, cat, small, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.NewChunks <= 2*catalogClaimMax {
		t.Fatalf("only %d chunks: the write needs more than two claims", res.NewChunks)
	}
	if n := cat.claims.Load(); n != claimFailMax {
		t.Fatalf("%d claims to a failing catalog, want %d", n, claimFailMax)
	}
	if cat.stored.Load() == 0 {
		t.Fatal("stored chunks were not reported")
	}
	f.check(t, st)
}

// stuckStoredCatalog answers claims and fails every Stored after delay, as
// a catalog past the client's timeout does.
type stuckStoredCatalog struct {
	delay  time.Duration
	stored atomic.Int64
}

func (c *stuckStoredCatalog) Claim(context.Context, string, string, string, []CatalogChunk, []SHA) ([]CatalogEntry, error) {
	return nil, nil
}

func (c *stuckStoredCatalog) Stored(context.Context, string, string, string, []ChunkRef) error {
	c.stored.Add(1)
	time.Sleep(c.delay)
	return errors.New("Client.Timeout exceeded")
}

// A catalog that times out on Stored would cost every report its timeout:
// the write stops reporting after a couple of failures.
func TestChunkedStoredBreaker(t *testing.T) {
	f := newRetryFixture(6*PackTarget, 3)
	cat := &stuckStoredCatalog{delay: 200 * time.Millisecond}
	st := NewMemStore()
	res, err := f.write(context.Background(), st, cat, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Packs <= 2*claimFailMax {
		t.Fatalf("only %d packs: the write needs more than %d", res.Packs, 2*claimFailMax)
	}
	if n := cat.stored.Load(); n != claimFailMax {
		t.Fatalf("%d Stored calls to a failing catalog, want %d", n, claimFailMax)
	}
	f.check(t, st)
}

// latentCatalog answers every claim correctly, after delay: a catalog that
// is slow but never past the client's timeout, which claimFailMax cannot see.
type latentCatalog struct {
	*memCatalog
	delay          time.Duration
	claims, stored atomic.Int64
	maxClaim       atomic.Int64
	// busy: the time at least one claim was in flight.
	bmu       sync.Mutex
	in        int
	busySince time.Time
	busy      time.Duration
}

func (c *latentCatalog) Claim(ctx context.Context, org, vol, upload string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	c.claims.Add(1)
	c.bmu.Lock()
	if c.in == 0 {
		c.busySince = time.Now()
	}
	c.in++
	c.bmu.Unlock()
	defer func() {
		c.bmu.Lock()
		if c.in--; c.in == 0 {
			c.busy += time.Since(c.busySince)
		}
		c.bmu.Unlock()
	}()
	for {
		m := c.maxClaim.Load()
		if int64(len(chunks)) <= m || c.maxClaim.CompareAndSwap(m, int64(len(chunks))) {
			break
		}
	}
	time.Sleep(c.delay)
	return c.memCatalog.Claim(ctx, org, vol, upload, chunks, gone)
}

func (c *latentCatalog) Stored(ctx context.Context, org, vol, upload string, refs []ChunkRef) error {
	c.stored.Add(1)
	time.Sleep(c.delay)
	return c.memCatalog.Stored(ctx, org, vol, upload, refs)
}

// claimsWithin is the most claims one lane can begin before it has spent
// budget, with a catalog that takes at least delay to answer each: one at
// first, then one more in flight than were answered, never more than the
// write's width. On a busy machine a claim takes longer and fewer fit, so this
// holds there too; a limit on how long the claims took does not.
func claimsWithin(budget, delay time.Duration) (n int) {
	for spent := time.Duration(0); spent < budget; spent += delay {
		n = min(2*n+1, n+claimWidthMax)
	}
	return n
}

// main2, 2026-10-28: a backlog of thousands of chunks behind a catalog
// that answers every claim slowly. The write asks in claims of at most
// catalogClaimMax, stops asking once it has spent catalogBudget on claims
// (and on reports), and stores the rest without it: its time is bounded by
// the budget, not by claims x latency. Every block reads back.
func TestChunkedBacklogBehindSlowCatalog(t *testing.T) {
	old := catalogBudget
	// Five answers: with four the claim gate stays open and the registrar idle.
	catalogBudget = 250 * time.Millisecond
	t.Cleanup(func() { catalogBudget = old })
	f := newRetryFixture(48<<20, 4)
	small := NewChunker(CDCParams{Min: 256, Avg: 1024, Max: 4096}) // tens of thousands of chunks
	cat := &latentCatalog{memCatalog: newMemCatalog(), delay: 50 * time.Millisecond}
	st := NewMemStore()
	t0 := time.Now()
	res, err := f.write(context.Background(), st, cat, small, nil)
	if err != nil {
		t.Fatal(err)
	}
	took := time.Since(t0)
	if res.NewChunks < 20_000 {
		t.Fatalf("only %d chunks: not a backlog", res.NewChunks)
	}
	if m := cat.maxClaim.Load(); m > catalogClaimMax {
		t.Fatalf("a claim of %d chunks, max %d", m, catalogClaimMax)
	}
	unbounded := time.Duration((res.NewChunks+catalogClaimMax-1)/catalogClaimMax) * cat.delay
	// The budget is the time a claim is in flight, per lane: the planner's and
	// the registrar's each begin claims until they have spent catalogBudget.
	if n, most := int(cat.claims.Load()), 2*claimsWithin(catalogBudget, cat.delay); n > most {
		t.Fatalf("%d claims, two lanes begin at most %d in a %s budget", n, most, catalogBudget)
	}
	if res.CatalogClaims < catalogBudget {
		t.Fatalf("the planner's claims were in flight only %s: the budget was never reached", res.CatalogClaims)
	}
	if n := cat.stored.Load(); time.Duration(n-1)*cat.delay >= catalogBudget {
		t.Fatalf("%d reports past a %s budget", n, catalogBudget)
	}
	if cat.claims.Load() == 0 || cat.stored.Load() == 0 {
		t.Fatal("the catalog was never asked")
	}
	f.check(t, st)
	t.Logf("%d chunks, %d packs in %s: %d claims, %d reports (unbounded claims alone: %s)", res.NewChunks, res.Packs, took.Round(time.Millisecond), cat.claims.Load(), cat.stored.Load(), unbounded)
}
