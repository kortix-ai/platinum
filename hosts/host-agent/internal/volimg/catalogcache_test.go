package volimg

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

// countingCatalog answers every chunk from its own map and counts what it was asked.
type countingCatalog struct {
	stored map[string]map[SHA]ChunkRef // org -> sha -> ref
	asked  int                         // chunks asked about, all claims
	claims int
	gone   [][]SHA
	fail   error
}

func (k *countingCatalog) Claim(_ context.Context, org, _, _ string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	k.claims++
	k.asked += len(chunks)
	k.gone = append(k.gone, gone)
	if k.fail != nil {
		return nil, k.fail
	}
	var out []CatalogEntry
	for _, ch := range chunks {
		if r, ok := k.stored[org][ch.Sha]; ok && r.Raw == ch.Raw {
			out = append(out, CatalogEntry{Sha: ch.Sha, State: CatalogStored, Ref: r})
		} else {
			out = append(out, CatalogEntry{Sha: ch.Sha, State: CatalogMine})
		}
	}
	return out, nil
}

func (k *countingCatalog) Stored(_ context.Context, org, _, _ string, refs []ChunkRef) error {
	if k.fail != nil {
		return k.fail
	}
	if k.stored[org] == nil {
		k.stored[org] = map[SHA]ChunkRef{}
	}
	for _, r := range refs {
		k.stored[org][r.Sha] = r
	}
	return nil
}

func catSha(b byte) SHA { var s SHA; s[0] = b; return s }

func catRef(b, pack byte, raw uint32) ChunkRef {
	return ChunkRef{Sha: catSha(b), Pack: catSha(pack), Raw: raw, FrameRaw: raw, Stored: raw / 2}
}

func catChunks(raw uint32, bs ...byte) []CatalogChunk {
	out := make([]CatalogChunk, len(bs))
	for i, b := range bs {
		out[i] = CatalogChunk{Sha: catSha(b), Raw: raw}
	}
	return out
}

func catStates(es []CatalogEntry) map[SHA]string {
	m := map[SHA]string{}
	for _, e := range es {
		m[e.Sha] = e.State
	}
	return m
}

// A burst of near-identical boxes (prod 2026-11-09): box after box commits the same chunks. The first box
// asks the catalog; the boxes after it ask only about what is new to them.
func TestCatalogCacheAnswersRepeatedChunksWithoutAskingTheCatalog(t *testing.T) {
	inner := &countingCatalog{stored: map[string]map[SHA]ChunkRef{"org_a": {
		catSha(1): catRef(1, 9, 100), catSha(2): catRef(2, 9, 100), catSha(3): catRef(3, 9, 100)}}}
	cat := NewCatalogCache(1000, time.Hour).Wrap(inner, nil)
	ctx := context.Background()

	got, err := cat.Claim(ctx, "org_a", "vol_1", "up_1", catChunks(100, 1, 2, 3, 4), nil)
	if err != nil || inner.asked != 4 {
		t.Fatalf("first box: err %v, asked %d, want 4", err, inner.asked)
	}
	if st := catStates(got); st[catSha(1)] != CatalogStored || st[catSha(4)] != CatalogMine {
		t.Fatalf("first box answers %v", st)
	}
	// It stores its new chunk; the catalog records it.
	if err := cat.Stored(ctx, "org_a", "vol_1", "up_1", []ChunkRef{catRef(4, 8, 100)}); err != nil {
		t.Fatal(err)
	}
	for box := 2; box <= 10; box++ {
		got, err := cat.Claim(ctx, "org_a", "vol_1", "up_x", catChunks(100, 1, 2, 3, 4), nil)
		if err != nil {
			t.Fatal(err)
		}
		for s, st := range catStates(got) {
			if st != CatalogStored {
				t.Fatalf("box %d: %x answered %s", box, s[:1], st)
			}
		}
	}
	if inner.asked != 4 || inner.claims != 1 {
		t.Fatalf("nine more boxes asked the catalog %d chunks in %d claims; want none after the first", inner.asked-4, inner.claims-1)
	}
}

func TestCatalogCacheAsksAgainAfterTheTTLAndForAnotherLength(t *testing.T) {
	inner := &countingCatalog{stored: map[string]map[SHA]ChunkRef{"org_a": {catSha(1): catRef(1, 9, 100)}}}
	c := NewCatalogCache(1000, time.Minute)
	now := time.Unix(1_000_000, 0)
	c.now = func() time.Time { return now }
	cat := c.Wrap(inner, nil)
	ctx := context.Background()
	if _, err := cat.Claim(ctx, "org_a", "v", "u", catChunks(100, 1), nil); err != nil {
		t.Fatal(err)
	}
	cat.Claim(ctx, "org_a", "v", "u", catChunks(100, 1), nil)
	if inner.asked != 1 {
		t.Fatalf("inside the TTL asked %d, want 1", inner.asked)
	}
	cat.Claim(ctx, "org_a", "v", "u", catChunks(200, 1), nil) // same sha, another length: not this chunk
	if inner.asked != 2 {
		t.Fatalf("another length asked %d, want 2", inner.asked)
	}
	now = now.Add(2 * time.Minute)
	cat.Claim(ctx, "org_a", "v", "u", catChunks(100, 1), nil)
	if inner.asked != 3 {
		t.Fatalf("after the TTL asked %d, want 3", inner.asked)
	}
}

// A pack a writer found missing is forgotten before anything is answered from it.
func TestCatalogCacheForgetsAGonePack(t *testing.T) {
	inner := &countingCatalog{stored: map[string]map[SHA]ChunkRef{"org_a": {catSha(1): catRef(1, 9, 100), catSha(2): catRef(2, 7, 100)}}}
	c := NewCatalogCache(1000, time.Hour)
	cat := c.Wrap(inner, nil)
	ctx := context.Background()
	cat.Claim(ctx, "org_a", "v", "u", catChunks(100, 1, 2), nil)
	if c.Len() != 2 {
		t.Fatalf("cached %d, want 2", c.Len())
	}
	delete(inner.stored["org_a"], catSha(1)) // the catalog dropped the gone pack's rows too
	got, _ := cat.Claim(ctx, "org_a", "v", "u", catChunks(100, 1, 2), []SHA{catSha(9)})
	if st := catStates(got); st[catSha(1)] != CatalogMine || st[catSha(2)] != CatalogStored {
		t.Fatalf("after pack 9 went: %v", st)
	}
	if last := inner.gone[len(inner.gone)-1]; len(last) != 1 || last[0] != catSha(9) {
		t.Fatalf("the gone pack must still reach the catalog, got %v", last)
	}
}

func TestCatalogCacheNeverAnswersOneOrgFromAnothers(t *testing.T) {
	inner := &countingCatalog{stored: map[string]map[SHA]ChunkRef{"org_a": {catSha(1): catRef(1, 9, 100)}}}
	cat := NewCatalogCache(1000, time.Hour).Wrap(inner, nil)
	ctx := context.Background()
	cat.Claim(ctx, "org_a", "v", "u", catChunks(100, 1), nil)
	got, _ := cat.Claim(ctx, "org_b", "v", "u", catChunks(100, 1), nil)
	if st := catStates(got); st[catSha(1)] != CatalogMine {
		t.Fatalf("org_b was answered %v from org_a's chunk", st)
	}
	if inner.asked != 2 {
		t.Fatalf("org_b's claim did not reach the catalog: asked %d", inner.asked)
	}
}

func TestCatalogCacheKeepsAtMostMaxAndEvictsTheLeastRecent(t *testing.T) {
	c := NewCatalogCache(2, time.Hour)
	c.put("org_a", catRef(1, 9, 100), catRef(2, 9, 100))
	if _, ok := c.get("org_a", catSha(1), 100); !ok { // 1 is now the most recent
		t.Fatal("1 missing")
	}
	c.put("org_a", catRef(3, 9, 100))
	if c.Len() != 2 {
		t.Fatalf("len %d, want 2", c.Len())
	}
	if _, ok := c.get("org_a", catSha(2), 100); ok {
		t.Fatal("2 was the least recent and should have gone")
	}
	for _, b := range []byte{1, 3} {
		if _, ok := c.get("org_a", catSha(b), 100); !ok {
			t.Fatalf("%d should be kept", b)
		}
	}
}

func TestCatalogCacheFailsAClaimAsTheCatalogDoesAndCachesNoFailedStore(t *testing.T) {
	boom := errors.New("catalog down")
	inner := &countingCatalog{stored: map[string]map[SHA]ChunkRef{}, fail: boom}
	c := NewCatalogCache(1000, time.Hour)
	cat := c.Wrap(inner, nil)
	ctx := context.Background()
	if _, err := cat.Claim(ctx, "org_a", "v", "u", catChunks(100, 1), nil); !errors.Is(err, boom) {
		t.Fatalf("claim err %v, want the catalog's", err)
	}
	if err := cat.Stored(ctx, "org_a", "v", "u", []ChunkRef{catRef(1, 9, 100)}); !errors.Is(err, boom) {
		t.Fatalf("stored err %v", err)
	}
	if c.Len() != 0 {
		t.Fatalf("a report the catalog refused was cached: %d", c.Len())
	}
	if NewCatalogCache(10, time.Hour).Wrap(nil, nil) != nil {
		t.Fatal("no catalog must stay no catalog")
	}
}

// A gone pack reaches the catalog even when every chunk was answered here: the catalog drops its rows
// for every other host, which this host's cache cannot do.
func TestCatalogCacheSendsAGonePackWhenEveryChunkIsAHit(t *testing.T) {
	inner := &countingCatalog{stored: map[string]map[SHA]ChunkRef{"org_a": {catSha(1): catRef(1, 9, 100)}}}
	cat := NewCatalogCache(1000, time.Hour).Wrap(inner, nil)
	ctx := context.Background()
	cat.Claim(ctx, "org_a", "v", "u", catChunks(100, 1), nil)
	got, err := cat.Claim(ctx, "org_a", "v", "u", catChunks(100, 1), []SHA{catSha(7)}) // 7: a pack nothing cached names
	if err != nil || inner.claims != 2 {
		t.Fatalf("err %v, claims %d: the gone pack never reached the catalog", err, inner.claims)
	}
	if last := inner.gone[len(inner.gone)-1]; len(last) != 1 || last[0] != catSha(7) {
		t.Fatalf("gone sent %v", last)
	}
	if st := catStates(got); st[catSha(1)] != CatalogStored || inner.asked != 1 {
		t.Fatalf("answers %v, asked %d: the hit must stay answered here", st, inner.asked)
	}
}

// nothingCatalog answers nothing, as the catalog does once an upload's budget there is spent.
type nothingCatalog struct{ countingCatalog }

func (k *nothingCatalog) Claim(ctx context.Context, org, v, u string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	k.countingCatalog.Claim(ctx, org, v, u, chunks, gone)
	return nil, nil
}

// Big commits on prod (2026-11-09 17:08-17:13, host .125): the catalog answered their claims nothing twice in
// a row, and the writer stored the rest of each commit again. The hits are still answered here; after cacheNothingMax
// nothing answers in a row the write asks the catalog no more; a claim with no hit is still answered
// nothing, so the writer's own streak sees the catalog as it is.
func TestCatalogCacheAnswersHitsWhenTheCatalogAnswersNothing(t *testing.T) {
	inner := &nothingCatalog{countingCatalog{stored: map[string]map[SHA]ChunkRef{}}}
	c := NewCatalogCache(1000, time.Hour)
	c.put("org_a", catRef(1, 9, 100), catRef(2, 9, 100))
	cat := c.Wrap(inner, nil)
	ctx := context.Background()
	got, err := cat.Claim(ctx, "org_a", "v", "u", catChunks(100, 1, 3), nil)
	if st := catStates(got); err != nil || len(got) != 1 || st[catSha(1)] != CatalogStored {
		t.Fatalf("got %v, err %v; want the hit answered", st, err)
	}
	if got, _ := cat.Claim(ctx, "org_a", "v", "u", catChunks(100, 4), nil); len(got) != 0 {
		t.Fatalf("no hit and the catalog's nothing: got %d answers", len(got))
	}
	if inner.claims != 2 {
		t.Fatalf("claims %d, want 2 before the streak", inner.claims)
	}
	got, _ = cat.Claim(ctx, "org_a", "v", "u", catChunks(100, 2, 5), []SHA{catSha(8)})
	if inner.claims != 2 || len(got) != 1 || got[0].Sha != catSha(2) {
		t.Fatalf("after %d nothing answers the write still asked the catalog (claims %d) or lost the hit (%d answers)", cacheNothingMax, inner.claims, len(got))
	}
	if _, _, nothing := c.Counts(); nothing != 2 {
		t.Fatalf("nothing count %d, want 2", nothing)
	}
	// Another write (its own budget) asks again.
	c.Wrap(inner, nil).Claim(ctx, "org_a", "v", "u2", catChunks(100, 5), nil)
	if inner.claims != 3 {
		t.Fatalf("a new write did not ask the catalog: claims %d", inner.claims)
	}
}

// One nothing answer between answers is a timeout, not a spent budget: the streak starts over.
func TestCatalogCacheNothingStreakStartsOverOnAnAnswer(t *testing.T) {
	inner := &flakyCatalog{countingCatalog: countingCatalog{stored: map[string]map[SHA]ChunkRef{}}, nothingOn: map[int]bool{1: true, 3: true}}
	cat := NewCatalogCache(1000, time.Hour).Wrap(inner, nil)
	for i := 0; i < 5; i++ {
		cat.Claim(context.Background(), "org_a", "v", "u", catChunks(100, byte(10+i)), nil)
	}
	if inner.claims != 5 {
		t.Fatalf("claims %d, want 5: two nothing answers apart must not stop the write asking", inner.claims)
	}
}

type flakyCatalog struct {
	countingCatalog
	nothingOn map[int]bool // claim number (1-based) answered nothing
}

func (k *flakyCatalog) Claim(ctx context.Context, org, v, u string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	got, err := k.countingCatalog.Claim(ctx, org, v, u, chunks, gone)
	if k.nothingOn[k.claims] {
		return nil, nil
	}
	return got, err
}

// Every write on the host claims at once (lanes, prefetch): the cache is shared. Run with -race.
func TestCatalogCacheConcurrentClaims(t *testing.T) {
	stored := map[SHA]ChunkRef{}
	for b := byte(0); b < 64; b++ {
		stored[catSha(b)] = catRef(b, 9, 100)
	}
	c := NewCatalogCache(32, time.Hour) // smaller than the working set: evictions race the hits
	var mu sync.Mutex
	inner := &lockedCatalog{mu: &mu, k: &countingCatalog{stored: map[string]map[SHA]ChunkRef{"org_a": stored}}}
	cat := c.Wrap(inner, nil)
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := 0; i < 200; i++ {
				bs := []byte{byte((g*7 + i) % 64), byte((g*13 + i*3) % 64), byte(i % 64)}
				got, err := cat.Claim(context.Background(), "org_a", "v", "u", catChunks(100, bs...), []SHA{catSha(200)}[:i%2])
				if err != nil {
					t.Error(err)
					return
				}
				for _, e := range got {
					if e.State != CatalogStored || e.Ref.Pack != catSha(9) {
						t.Errorf("%x answered %s pack %x", e.Sha[:1], e.State, e.Ref.Pack[:1])
						return
					}
				}
			}
		}(g)
	}
	wg.Wait()
	if c.Len() > 32 {
		t.Fatalf("held %d, max 32", c.Len())
	}
	hits, asked, _ := c.Counts()
	if hits+asked != 8*200*3 {
		t.Fatalf("hits %d + asked %d != %d chunks claimed", hits, asked, 8*200*3)
	}
}

type lockedCatalog struct {
	mu *sync.Mutex
	k  *countingCatalog
}

func (l *lockedCatalog) Claim(ctx context.Context, org, v, u string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.k.Claim(ctx, org, v, u, chunks, gone)
}

func (l *lockedCatalog) Stored(ctx context.Context, org, v, u string, refs []ChunkRef) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.k.Stored(ctx, org, v, u, refs)
}

// pendingHookCatalog answers its hook pending and every other chunk mine, and refuses a claim that asks
// about a chunk of length 0, as the control plane's catalog did.
type pendingHookCatalog struct {
	hook  SHA
	asked []CatalogChunk
}

func (k *pendingHookCatalog) Claim(_ context.Context, _, _, _ string, chunks []CatalogChunk, _ []SHA) ([]CatalogEntry, error) {
	k.asked = append(k.asked, chunks...)
	out := make([]CatalogEntry, 0, len(chunks))
	for _, ch := range chunks {
		if ch.Raw == 0 {
			return nil, errors.New("status=400 raw: Too small")
		}
		state := CatalogMine
		if ch.Sha == k.hook {
			state = CatalogPending
		}
		out = append(out, CatalogEntry{Sha: ch.Sha, State: state})
	}
	return out, nil
}

func (k *pendingHookCatalog) Stored(context.Context, string, string, string, []ChunkRef) error {
	return nil
}

type noFooters struct{}

func (noFooters) PackFooter(context.Context, string, SHA) ([]ChunkRef, error) {
	return nil, ErrNotFound
}

// A miss tied to a pending hook asks about that hook again on the next claim (a poll), with the hook's
// own length: a tie kept only the sha, the hook was asked with raw 0, and the catalog refused the whole
// claim.
func TestSampledCatalogAsksATiedHookWithItsLength(t *testing.T) {
	hook := catSha(0x01)
	if !IsCatalogHook(hook) || IsCatalogHook(catSha(0x50)) {
		t.Fatal("test shas: 0x01 must be a hook, 0x50 not")
	}
	k := &pendingHookCatalog{hook: hook}
	cat := NewCatalogCache(1000, time.Hour).Wrap(k, noFooters{})
	ctx := context.Background()
	first := []CatalogChunk{{Sha: hook, Raw: 100}, {Sha: catSha(0x50), Raw: 200}, {Sha: catSha(0x51), Raw: 300}}
	got, err := cat.Claim(ctx, "org", "vol", "up", first, nil)
	if err != nil {
		t.Fatalf("first claim: %v", err)
	}
	if st := catStates(got); st[catSha(0x50)] != CatalogPending || st[hook] != CatalogPending {
		t.Fatalf("first claim: %v, want the hook and its tied miss pending", st)
	}
	k.asked = nil
	got, err = cat.Claim(ctx, "org", "vol", "up", first[1:], nil)
	if err != nil {
		t.Fatalf("poll of the tied misses: %v", err)
	}
	hookAsked := false
	for _, ch := range k.asked {
		if ch.Raw == 0 {
			t.Fatalf("asked the catalog about %s with raw 0", ch.Sha)
		}
		if ch.Sha == hook {
			hookAsked = ch.Raw == 100
		}
	}
	if !hookAsked {
		t.Fatalf("the poll did not ask about the tied hook with its length: %+v", k.asked)
	}
	if st := catStates(got); st[catSha(0x50)] != CatalogPending {
		t.Fatalf("poll: %v, want the miss still pending on its hook", st)
	}
}
