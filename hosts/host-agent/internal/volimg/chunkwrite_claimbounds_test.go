package volimg

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// boundCatalog answers after delay, tracks the claims in flight (in all, and
// per upload) and the time at least one was in flight, and, with failAfter
// set, fails every claim past the first failAfter ones.
type boundCatalog struct {
	*memCatalog
	delay     time.Duration
	failAfter int64

	mu           sync.Mutex
	calls        int64
	in, maxIn    int
	byUp         map[string]int
	maxByUp      map[string]int
	busy         time.Duration
	busySince    time.Time
	first, last  time.Time // the first claim's start and the last claim's end
	maxClaimSize int
}

func newBoundCatalog(delay time.Duration) *boundCatalog {
	return &boundCatalog{memCatalog: newMemCatalog(), delay: delay, byUp: map[string]int{}, maxByUp: map[string]int{}}
}

func (c *boundCatalog) Claim(ctx context.Context, org, vol, upload string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	c.mu.Lock()
	c.calls++
	n := c.calls
	if c.in == 0 {
		c.busySince = time.Now()
	}
	if c.first.IsZero() {
		c.first = c.busySince
	}
	c.in++
	c.maxIn = max(c.maxIn, c.in)
	c.byUp[upload]++
	c.maxByUp[upload] = max(c.maxByUp[upload], c.byUp[upload])
	c.maxClaimSize = max(c.maxClaimSize, len(chunks))
	c.mu.Unlock()
	time.Sleep(c.delay)
	c.mu.Lock()
	c.byUp[upload]--
	if c.in--; c.in == 0 {
		c.busy += time.Since(c.busySince)
	}
	c.last = time.Now()
	c.mu.Unlock()
	if c.failAfter > 0 && n > c.failAfter {
		return nil, errors.New("Client.Timeout exceeded")
	}
	return c.memCatalog.Claim(ctx, org, vol, upload, chunks, gone)
}

func chunkReq(n int, salt byte) []CatalogChunk {
	req := make([]CatalogChunk, n)
	for i := range req {
		req[i] = CatalogChunk{Sha: Sum([]byte{salt, byte(i), byte(i >> 8), byte(i >> 16)}), Raw: 100}
	}
	return req
}

func boundWriter(cat ChunkCatalog, upload string) *chunkWriter {
	cw := newClaimWriter(context.Background(), NewMemStore(), nil)
	cw.w.Catalog, cw.w.Upload, cw.w.VolumeID = cat, upload, "vol"
	cw.pbIdx = map[SHA][]int{}
	cw.pb = NewPackBuilder()
	cw.packsAhead = make(chan struct{}, packsAheadMax)
	return cw
}

// The planner's, the registrar's and the polls' claims of one write share
// one width, and every write's claims share the host's slots: three lanes
// each wanting claimWidthMax are claimWidthMax in all, and several writes
// are no more than claimSlots.
func TestChunkedClaimWidthSharedByLanes(t *testing.T) {
	cat := newBoundCatalog(15 * time.Millisecond)
	var wg sync.WaitGroup
	cws := make([]*chunkWriter, 4)
	for i := range cws {
		cws[i] = boundWriter(cat, "vc_w"+string(rune('a'+i)))
		ls := cws[i].lanes()
		for j, l := range []*claimLane{ls.plan, ls.reg, ls.poll} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				cws[i].claim(l, chunkReq(30*catalogClaimMax, byte(10*i+j)))
			}()
		}
	}
	wg.Wait()
	for up, m := range cat.maxByUp {
		if m > claimWidthMax {
			t.Errorf("%s had %d claims in flight, want at most %d (one width for all its lanes)", up, m, claimWidthMax)
		}
	}
	if cat.maxIn > cap(claimSlots) {
		t.Errorf("%d claims in flight on the host, want at most %d", cat.maxIn, cap(claimSlots))
	}
	if cat.maxIn <= claimWidthMax {
		t.Errorf("only %d claims in flight across 4 writes: the host's slots were not exercised", cat.maxIn)
	}
}

// The catalog budget is the time a claim is in flight: with the planner's
// lane alone, a slow catalog is asked for the budget plus the claims in
// flight when it ran out, no more.
func TestChunkedClaimBudgetIsTight(t *testing.T) {
	old := catalogBudget
	catalogBudget = 300 * time.Millisecond
	t.Cleanup(func() { catalogBudget = old })
	cat := newBoundCatalog(40 * time.Millisecond)
	cw := boundWriter(cat, "vc_budget")
	cw.claim(cw.lanes().plan, chunkReq(400*catalogClaimMax, 1))
	cat.mu.Lock()
	defer cat.mu.Unlock()
	// Spent: the claims went on until the budget ran out, to within one
	// claim. Measured as the span from the first claim to the last, not as
	// cat.busy: busy leaves out the gaps between one claim's end and the next
	// one's start, which a loaded CI runner stretches to a few ms each. Prod
	// host roll 42047165970 (2026-11-05) failed here with busy 292.99 ms of a
	// 300 ms budget that was spent.
	if span := cat.last.Sub(cat.first); span < catalogBudget-cat.delay {
		t.Fatalf("claims ran %s, under the %s budget less one claim (%s): it was never spent", span, catalogBudget, cat.delay)
	}
	if limit := catalogBudget + cat.delay + 60*time.Millisecond; cat.busy > limit {
		t.Fatalf("claims were in flight %s of a %s budget, want at most %s", cat.busy, catalogBudget, limit)
	}
	if cat.calls >= 400 {
		t.Fatalf("%d claims: the budget stopped nothing", cat.calls)
	}
}

// A catalog that stops answering once the write has been answered a few
// times in a row is asked for the claims in flight then and the breaker's
// few, not for every claim left: the claims in flight are one more than the
// answers in a row.
func TestChunkedClaimFailureAfterWarmUpWastesFew(t *testing.T) {
	const answered = 6
	cat := newBoundCatalog(20 * time.Millisecond)
	cat.failAfter = answered
	cw := boundWriter(cat, "vc_fail")
	cw.claim(cw.lanes().plan, chunkReq(200*catalogClaimMax, 2))
	if max := int64(2*answered + 1 + claimFailMax); cat.calls > max {
		t.Fatalf("%d claims, want at most %d (answered %d, then those in flight, then the breaker)", cat.calls, max, answered)
	}
	if cat.calls < answered+claimFailMax {
		t.Fatalf("%d claims: the failures did not reach the breaker", cat.calls)
	}
	if cw.catErrs.Load() < claimFailMax {
		t.Fatalf("%d catalog errors counted", cw.catErrs.Load())
	}
	// Cold, a failing catalog costs the breaker's calls alone.
	cat2 := newBoundCatalog(10 * time.Millisecond)
	cat2.failAfter = 0
	cat2.memCatalog.fail = true
	cw2 := boundWriter(cat2, "vc_cold")
	cw2.claim(cw2.lanes().plan, chunkReq(100*catalogClaimMax, 3))
	if cat2.calls != claimFailMax {
		t.Fatalf("%d claims against a catalog that fails from the start, want %d", cat2.calls, claimFailMax)
	}
}

// pendingCatalog answers Pending for every chunk, records which it was asked
// about and how big each claim was, and fails once broken is set.
type pendingCatalog struct {
	*memCatalog
	mu     sync.Mutex
	asked  map[SHA]int
	sizes  []int
	broken bool
}

func (c *pendingCatalog) Claim(ctx context.Context, org, vol, upload string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sizes = append(c.sizes, len(chunks))
	if c.broken {
		return nil, errors.New("down")
	}
	out := make([]CatalogEntry, len(chunks))
	for i, ch := range chunks {
		c.asked[ch.Sha]++
		out[i] = CatalogEntry{Sha: ch.Sha, State: CatalogPending}
	}
	return out, nil
}

func pendingList(n int) []pendingChunk {
	req := chunkReq(n, 9)
	out := make([]pendingChunk, n)
	for i, r := range req {
		out[i] = pendingChunk{idx: i, sha: r.Sha, raw: r.Raw, since: time.Now()}
	}
	return out
}

// A poll during planning asks about one claim's worth of the pending chunks,
// the next ones each time, not the whole list; it spends the polls' lane, not
// the planner's claims' budget or breakers; and a catalog that fails stops it
// after claimFailMax claims.
func TestChunkedPollPendingIsBounded(t *testing.T) {
	cat := &pendingCatalog{memCatalog: newMemCatalog(), asked: map[SHA]int{}}
	cw := boundWriter(cat, "vc_poll")
	cw.pending = pendingList(5 * catalogClaimMax)
	for range 5 {
		cw.lastPoll = time.Time{}
		if err := cw.pollPending(false); err != nil {
			t.Fatal(err)
		}
	}
	if len(cat.sizes) != 5 {
		t.Fatalf("%d claims in 5 polls, want one each", len(cat.sizes))
	}
	for _, n := range cat.sizes {
		if n > catalogClaimMax {
			t.Fatalf("a poll claimed %d chunks, max %d", n, catalogClaimMax)
		}
	}
	for _, p := range cw.pending {
		if cat.asked[p.sha] != 1 {
			t.Fatalf("a pending chunk asked about %d times in a full rotation, want 1", cat.asked[p.sha])
		}
	}
	if len(cw.pending) != 5*catalogClaimMax {
		t.Fatalf("%d pending left of %d: waiting chunks were dropped", len(cw.pending), 5*catalogClaimMax)
	}
	pl := cw.lanes().plan
	if pl.calls != 0 || pl.spent != 0 || pl.fails != 0 {
		t.Fatalf("polls took the planner's lane: %d calls, %s spent, %d fails", pl.calls, pl.spent, pl.fails)
	}
	// Polls rate-limited: a second poll inside pendingPollEvery asks nothing.
	cw.lastPoll = time.Now()
	_ = cw.pollPending(false)
	if len(cat.sizes) != 5 {
		t.Fatalf("a poll within %s of the last asked the catalog", pendingPollEvery)
	}
	// A catalog that fails ends the polls, and never closes the planner's lane.
	cat.broken = true
	for range 6 {
		cw.lastPoll = time.Time{}
		_ = cw.pollPending(false)
	}
	if n := len(cat.sizes) - 5; n != claimFailMax {
		t.Fatalf("%d failing poll claims, want %d", n, claimFailMax)
	}
	if !cw.lanes().plan.openLocked(context.Background()) {
		t.Fatal("failing polls closed the planner's claims")
	}
}

// A pending chunk another upload stores while this one plans is reused by a
// poll then, and one still pending PendingWait after it was named is stored
// again at the final poll, whatever the plan took.
func TestChunkedPendingResolvedMidPlanAndExpired(t *testing.T) {
	cat := newMemCatalog()
	st := NewMemStore()
	cw := boundWriter(cat, "vc_me")
	cw.w.Store = st
	cw.w.PendingWait = time.Minute
	raws := [][]byte{[]byte("one chunk of data"), []byte("two chunks of data"), []byte("three chunks of data")}
	for _, r := range raws {
		if _, err := cat.Claim(context.Background(), "org", "vol", "vc_other", []CatalogChunk{{Sha: Sum(r), Raw: uint32(len(r))}}, nil); err != nil {
			t.Fatal(err)
		}
	}
	cw.plan = &ChunkPlan{}
	for i, r := range raws {
		cw.plan.Chunks = append(cw.plan.Chunks, PlanChunk{Sha: Sum(r), Raw: uint32(len(r)), Src: []Extent{{ImageOff: uint64(i * 64), Len: uint64(len(r))}}})
		cw.pending = append(cw.pending, pendingChunk{idx: i, sha: Sum(r), raw: uint32(len(r)), since: time.Now()})
	}
	img := make([]byte, 3*64)
	for i, r := range raws {
		copy(img[i*64:], r)
	}
	cw.w.Plan.Read = func(off int64, p []byte) error { copy(p, img[off:]); return nil }

	// Still pending: nothing resolves, nothing is stored.
	if err := cw.pollPending(false); err != nil || len(cw.pending) != 3 || cw.res.NewChunks != 0 {
		t.Fatalf("pending %d, new %d, err %v", len(cw.pending), cw.res.NewChunks, err)
	}
	// The other upload stores the first chunk: the next poll reuses it.
	pb := NewPackBuilder()
	pb.Add(Sum(raws[0]), raws[0])
	body, sha, refs := pb.Finish()
	if err := st.PutPack(context.Background(), "org", sha, body); err != nil {
		t.Fatal(err)
	}
	if err := cat.Stored(context.Background(), "org", "vol", "vc_other", refs); err != nil {
		t.Fatal(err)
	}
	cw.lastPoll = time.Time{}
	if err := cw.pollPending(false); err != nil {
		t.Fatal(err)
	}
	if len(cw.pending) != 2 || cw.res.WaitedChunks != 1 || cw.res.DedupChunks != 1 {
		t.Fatalf("pending %d, waited %d, dedup %d: the stored chunk was not reused mid-plan", len(cw.pending), cw.res.WaitedChunks, cw.res.DedupChunks)
	}
	if _, ok := cw.refs.get(0); !ok {
		t.Fatal("the reused chunk has no ref")
	}
	// The second chunk was named pending longer ago than PendingWait: the final
	// poll stores it; the third, named just now, keeps waiting.
	for i := range cw.pending {
		if cw.pending[i].idx == 1 {
			cw.pending[i].since = time.Now().Add(-2 * time.Minute)
		}
	}
	cw.lastPoll = time.Time{}
	if err := cw.pollPending(true); err != nil {
		t.Fatal(err)
	}
	if cw.expired != 1 || len(cw.pending) != 1 || cw.pending[0].idx != 2 {
		t.Fatalf("expired %d, pending %v", cw.expired, cw.pending)
	}
	if len(cw.pbIdx[Sum(raws[1])]) != 1 || len(cw.pbIdx[Sum(raws[2])]) != 0 {
		t.Fatalf("stored again: %v", cw.pbIdx)
	}
}

// gateStore counts the pack claims in flight.
type gateStore struct {
	*MemStore
	delay     time.Duration
	in, maxIn atomic.Int64
	claims    atomic.Int64
}

func (s *gateStore) ClaimPack(ctx context.Context, org string, sha SHA) error {
	s.claims.Add(1)
	n := s.in.Add(1)
	defer s.in.Add(-1)
	for {
		m := s.maxIn.Load()
		if n <= m || s.maxIn.CompareAndSwap(m, n) {
			break
		}
	}
	time.Sleep(s.delay)
	return s.MemStore.ClaimPack(ctx, org, sha)
}

// The pack claims of a batch (HEAD, and a copy of an old pack) are store
// requests: every write's, together, stay within the host's store request
// width, as the writes' PUTs do.
func TestChunkedClaimPacksUnderHostWriteWidth(t *testing.T) {
	const width = 4
	st := &gateStore{MemStore: NewMemStore(), delay: 10 * time.Millisecond}
	var packs []SHA
	for i := range 40 {
		body := []byte{byte(i), 'x', 'p', 'k'}
		if err := st.PutPack(context.Background(), "org", Sum(body), body); err != nil {
			t.Fatal(err)
		}
		packs = append(packs, Sum(body))
	}
	var wg sync.WaitGroup
	for range 5 {
		cw := newClaimWriter(context.Background(), st, nil)
		cw.w.Parallel = width
		wg.Add(1)
		go func() { defer wg.Done(); cw.claimPacks(packs) }()
	}
	wg.Wait()
	if m := st.maxIn.Load(); m > width {
		t.Fatalf("%d pack claims in flight across 5 writes, want at most %d", m, width)
	}
	if st.maxIn.Load() < 2 || st.claims.Load() != 5*40 {
		t.Fatalf("max in flight %d, %d claims of %d", st.maxIn.Load(), st.claims.Load(), 5*40)
	}
}

// A pack claim that panics ends the claim as failed for whoever waits on the
// same pack, and the panic is the caller's.
func TestChunkedPackClaimPanicReleasesWaiters(t *testing.T) {
	st := &panicClaimStore{MemStore: NewMemStore(), in: make(chan struct{})}
	cw := newClaimWriter(context.Background(), st, nil)
	p := testPack(7)
	panicked := make(chan any, 1)
	go func() {
		defer func() { panicked <- recover() }()
		_ = cw.claimPack(p)
	}()
	<-st.in
	waiter := make(chan error, 1)
	go func() { waiter <- cw.claimPack(p) }()
	time.Sleep(20 * time.Millisecond)
	close(st.release)
	select {
	case err := <-waiter:
		if err == nil {
			t.Fatal("a waiter on a pack whose claim panicked was told it was claimed")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a waiter on a pack whose claim panicked is still waiting")
	}
	if p := <-panicked; p != "store decode" {
		t.Fatalf("recovered %v", p)
	}
}

type panicClaimStore struct {
	*MemStore
	in      chan struct{}
	release chan struct{}
	once    sync.Once
}

func (s *panicClaimStore) ClaimPack(context.Context, string, SHA) error {
	s.once.Do(func() { s.release = make(chan struct{}); close(s.in) })
	<-s.release
	panic("store decode")
}

// A panic in the store's pack claim, from the goroutines that claim a
// batch's packs, is rethrown on WriteChunked's caller, and nothing hangs.
func TestChunkedStoreClaimPanicRethrown(t *testing.T) {
	f := newRetryFixture(8<<20, 21)
	small := NewChunker(CDCParams{Min: 256, Avg: 1024, Max: 4096})
	st := NewMemStore()
	if _, err := f.write(context.Background(), st, newMemCatalog(), small, nil); err != nil {
		t.Fatal(err)
	}
	// A second write of the same data finds its chunks stored: it claims
	// their packs, and the store panics on the claim.
	ps := &claimPanicStore{MemStore: st}
	known := map[SHA]ChunkRef{}
	for _, r := range storedRefs(t, st, f, small) {
		known[r.Sha] = r
	}
	done := make(chan any, 1)
	go func() {
		defer func() { done <- recover() }()
		_, _ = f.write(context.Background(), ps, newMemCatalog(), small, known)
	}()
	select {
	case p := <-done:
		if p != "claim decode" {
			t.Fatalf("recovered %v", p)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the write hung on a panicked pack claim")
	}
}

type claimPanicStore struct{ *MemStore }

func (s *claimPanicStore) ClaimPack(context.Context, string, SHA) error { panic("claim decode") }

// storedRefs recovers every chunk the first write stored, by writing the
// same data again with OnStored.
func storedRefs(t *testing.T, st *MemStore, f *retryFixture, cdc *Chunker) []ChunkRef {
	t.Helper()
	var mu sync.Mutex
	var out []ChunkRef
	w := ChunkedWrite{Org: "org", VolumeID: "vol", Upload: "vc_collect", Store: st, Catalog: nil, Shas: f.shas, Parallel: 1,
		OnStored: func(r []ChunkRef) error { mu.Lock(); out = append(out, r...); mu.Unlock(); return nil },
		Plan: ChunkPlanIn{Blocks: f.blocks, Files: f.files, CDC: cdc,
			Read:  func(off int64, p []byte) error { copy(p, f.img[off:]); return nil },
			Dirty: func(int64) bool { return true }}}
	if _, err := WriteChunked(context.Background(), w); err != nil {
		t.Fatal(err)
	}
	return out
}

// The batches handed to the flushers are bounded host-wide: writes whose
// resolution is slow hold no more than flushMemMax of them between them
// (the old inline resolution held one batch per write).
func TestChunkedHandedOffBatchesBoundedHostWide(t *testing.T) {
	oldMax := flushMemMax
	flushMemMax = chunkBatchBytes + 8<<20 // one batch
	t.Cleanup(func() { flushMemMax = oldMax })
	var peak atomic.Int64
	stop := make(chan struct{})
	sampled := make(chan struct{})
	go func() {
		defer close(sampled)
		for {
			select {
			case <-stop:
				return
			default:
			}
			flushMem.mu.Lock()
			u := flushMem.used
			flushMem.mu.Unlock()
			for {
				p := peak.Load()
				if u <= p || peak.CompareAndSwap(p, u) {
					break
				}
			}
			time.Sleep(time.Millisecond)
		}
	}()
	small := NewChunker(CDCParams{Min: 256, Avg: 1024, Max: 4096})
	var wg sync.WaitGroup
	for i := range 3 {
		f := newRetryFixture(80<<20, uint64(30+i))
		wg.Add(1)
		go func() {
			defer wg.Done()
			cat := newBoundCatalog(150 * time.Millisecond)
			st := NewMemStore()
			if _, err := f.write(context.Background(), st, cat, small, nil); err != nil {
				t.Error(err)
				return
			}
			f.check(t, st)
		}()
	}
	wg.Wait()
	close(stop)
	<-sampled
	if p := peak.Load(); p > flushMemMax {
		t.Fatalf("%d MiB of handed-off batches held at once, want at most %d MiB", p>>20, flushMemMax>>20)
	} else if p < chunkBatchBytes {
		t.Fatalf("peak %d MiB: no batch was ever handed off", p>>20)
	}
	if u := flushMem.used; u != 0 {
		t.Fatalf("%d bytes of batch memory never released", u)
	}
}
