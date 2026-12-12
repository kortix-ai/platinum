package volimg

import (
	"container/list"
	"context"
	"sync"
	"sync/atomic"
	"time"
)

// CatalogCache remembers, per org, where chunks are stored: what the control plane's catalog answered
// "stored" and what this host's uploads stored themselves. A write asks the catalog only about the chunks
// the cache does not know.
//
// Why: near-identical boxes (one template, one boot) committing in a burst ask the catalog about the same
// chunks again and again. Prod 2026-11-09, the catalog's own tallies ([vol] catalog: lines): 14:53-15:23
// claims looked up as many as 42.6k chunks a minute (p50 14.3k), every one of them already stored, in the
// 81 M-row catalog table; 16:45-17:30 hosts reported 4.0 M stored chunks, 3.68 M of them already there.
//
// Why it is safe: an answer from here is a hint exactly like the catalog's. Every pack a write reuses is
// claimed in the object store once per write (claimPack), and a pack that is missing marks itself gone,
// its chunks are stored again and the cache forgets it. A stale entry costs dedup, never data. Entries
// expire after ttl, far inside the sweep's quarantine-then-trash window, and are keyed by org: one org
// never learns what another stored.
type CatalogCache struct {
	mu  sync.Mutex
	ttl time.Duration
	max int
	now func() time.Time
	ll  *list.List // front: most recently used
	m   map[catalogKey]*list.Element

	hits, asked atomic.Int64 // chunks answered here / passed to the catalog, since start
	footers     atomic.Int64 // pack footers read into the cache, since start
	nothing     atomic.Int64 // claims the catalog answered nothing (busy, or an upload's budget spent), since start
}

type catalogKey struct {
	org string
	sha SHA
}

type catalogEntry struct {
	key catalogKey
	ref ChunkRef
	at  time.Time
}

// NewCatalogCache keeps at most max refs, each for ttl.
func NewCatalogCache(max int, ttl time.Duration) *CatalogCache {
	return &CatalogCache{ttl: ttl, max: max, now: time.Now, ll: list.New(), m: make(map[catalogKey]*list.Element)}
}

func (c *CatalogCache) get(org string, sha SHA, raw uint32) (ChunkRef, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.m[catalogKey{org, sha}]
	if !ok {
		return ChunkRef{}, false
	}
	v := e.Value.(*catalogEntry)
	if c.now().Sub(v.at) > c.ttl {
		c.ll.Remove(e)
		delete(c.m, v.key)
		return ChunkRef{}, false
	}
	// A stored chunk of another length is not this chunk (the catalog answers it the same way).
	if v.ref.Raw != raw {
		return ChunkRef{}, false
	}
	c.ll.MoveToFront(e)
	return v.ref, true
}

func (c *CatalogCache) put(org string, refs ...ChunkRef) {
	if c.max <= 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	for _, r := range refs {
		k := catalogKey{org, r.Sha}
		if e, ok := c.m[k]; ok {
			v := e.Value.(*catalogEntry)
			v.ref, v.at = r, now
			c.ll.MoveToFront(e)
			continue
		}
		c.m[k] = c.ll.PushFront(&catalogEntry{key: k, ref: r, at: now})
		for c.ll.Len() > c.max {
			old := c.ll.Back()
			c.ll.Remove(old)
			delete(c.m, old.Value.(*catalogEntry).key)
		}
	}
}

// forgetPacks drops every ref of the org that names a pack a writer found missing.
func (c *CatalogCache) forgetPacks(org string, gone []SHA) {
	if len(gone) == 0 {
		return
	}
	g := make(map[SHA]bool, len(gone))
	for _, p := range gone {
		g[p] = true
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for e := c.ll.Front(); e != nil; {
		next := e.Next()
		v := e.Value.(*catalogEntry)
		if v.key.org == org && g[v.ref.Pack] {
			c.ll.Remove(e)
			delete(c.m, v.key)
		}
		e = next
	}
}

// Len is the number of refs held (tests, metrics).
func (c *CatalogCache) Len() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.ll.Len()
}

// Counts are, since start, the chunks claims had answered here, the chunks passed on to the catalog, and
// the claims the catalog answered nothing.
func (c *CatalogCache) Counts() (hits, asked, nothing int64) {
	if c == nil {
		return 0, 0, 0
	}
	return c.hits.Load(), c.asked.Load(), c.nothing.Load()
}

// Wrap puts the cache in front of a catalog. nil stays nil (no catalog). With packs, the catalog is
// sampled (catalogsample.go): a claim asks it only about hooks and anchors, and a pack it names is read
// from its footer into the cache; without, every chunk is asked about.
func (c *CatalogCache) Wrap(cat ChunkCatalog, packs PackFooterReader) ChunkCatalog {
	if cat == nil || c == nil {
		return cat
	}
	return &cachedCatalog{c: c, cat: cat, packs: packs}
}

// cachedCatalog is one write's view: Wrap is called per write, so the nothing streak is that upload's.
type cachedCatalog struct {
	c       *CatalogCache
	cat     ChunkCatalog
	packs   PackFooterReader
	nothing atomic.Int32 // claims in a row the catalog answered nothing

	mu sync.Mutex
	// ties: a chunk answered pending because a hook or anchor of its claim was, to that chunk. A poll of
	// the chunk asks about it again: once it is stored, its pack's footer answers the chunk.
	ties map[SHA]CatalogChunk
	// tailed: chunks once tied to the next claims (tailTie), never again.
	tailed map[SHA]bool
	// lastKnown: the last chunk of the last claim was known (its first chunk may be a run break).
	lastKnown bool
}

// cacheNothingMax: claims in a row the catalog answers nothing before this write stops asking it (the
// writer's own claimEmptyMax: one alone may be a timeout).
const cacheNothingMax = 2

// Bounds of a sampled claim: the packs whose footers one claim reads, and how many at once; the ties a
// write keeps.
const (
	footersPerClaim = 32
	footerWidth     = 8
	tiesMax         = 1 << 16
)

// Claim answers what the cache knows as stored and asks the catalog about the rest. A gone pack is
// forgotten before anything is answered, and reaches the catalog, which drops its rows for every host,
// unless this write has stopped asking it (cacheNothingMax below: the catalog was answering it nothing). A failed claim fails as it would have, so the writer's breaker sees the catalog's errors.
//
// A claim the catalog answers nothing still answers the hits: that is when the cache matters most. The
// catalog answers nothing when it is busy (no database connection within its wait, or a call past its
// 3 s bound) or the upload's budget there is spent, and after two such answers in a row the writer stores
// the rest of its write without asking. Prod 2026-11-09 17:08-17:13, host .125: big commits (up to 55.5k
// new chunks, or 1.0 GB raw, a commit) logged two nothing answers in a row, one commit after another, and
// stored the rest of their chunks again; in the three biggest report minutes the catalog counted 95.0-96.8%
// of the reported chunks as already stored. After cacheNothingMax such answers in a row this write asks the
// catalog nothing more and answers from here.
//
// Sampled (packs set), the catalog is asked only about the hooks and anchors of the misses (and the
// hooks a polled chunk is tied to); each pack its stored answers name is read from its footer into the
// cache, and the misses are answered from the cache again. A miss still unknown is the writer's to
// store, or pending when one of the claim's hooks or anchors is.
func (cc *cachedCatalog) Claim(ctx context.Context, org, volumeID, upload string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	cc.c.forgetPacks(org, gone)
	if cc.packs != nil {
		return cc.claimSampled(ctx, org, volumeID, upload, chunks, gone)
	}
	var hits []CatalogEntry
	miss := chunks[:0:0]
	for _, ch := range chunks {
		if ref, ok := cc.c.get(org, ch.Sha, ch.Raw); ok {
			hits = append(hits, CatalogEntry{Sha: ch.Sha, State: CatalogStored, Ref: ref})
			continue
		}
		miss = append(miss, ch)
	}
	cc.c.hits.Add(int64(len(hits)))
	if (len(miss) == 0 && len(gone) == 0) || cc.nothing.Load() >= cacheNothingMax {
		return hits, nil
	}
	got, err := cc.ask(ctx, org, volumeID, upload, miss, gone)
	if err != nil {
		return nil, err
	}
	return append(hits, got...), nil
}

// ask passes a claim to the catalog, keeps what it answered stored, and counts a claim answered nothing.
func (cc *cachedCatalog) ask(ctx context.Context, org, volumeID, upload string, ask []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	cc.c.asked.Add(int64(len(ask)))
	got, err := cc.cat.Claim(ctx, org, volumeID, upload, ask, gone)
	if err != nil {
		return nil, err
	}
	if len(ask) > 0 {
		if len(got) == 0 {
			cc.c.nothing.Add(1)
			cc.nothing.Add(1)
		} else {
			cc.nothing.Store(0)
		}
	}
	for _, e := range got {
		if e.State == CatalogStored {
			cc.c.put(org, e.Ref)
		}
	}
	return got, nil
}

// claimSampled answers a claim through the sampled catalog (catalogsample.go). The catalog is asked
// about the claim's hooks, the hooks its tied chunks wait on, and its run breaks: a chunk the cache does
// not know right after one it knows (the claim's first chunk counts when the last claim ended on a known
// one) is likely the first chunk of the next pack of the run being deduplicated, which is that pack's
// anchor. Each pack a stored answer names is read from its footer into the cache; the breaks that reveals
// are asked in a second round trip (at most breaksMax). Then every chunk is answered from the cache, from
// its own answer, or as pending: tied to a pending hook of the claim, or, after the claim's last known
// chunk, to the next claims (tailTie).
func (cc *cachedCatalog) claimSampled(ctx context.Context, org, volumeID, upload string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	known := make([]bool, len(chunks))
	misses := 0
	for i, ch := range chunks {
		_, known[i] = cc.c.get(org, ch.Sha, ch.Raw)
		if !known[i] {
			misses++
		}
	}
	cc.c.hits.Add(int64(len(chunks) - misses))
	answers := map[SHA]CatalogEntry{}
	asked := map[SHA]bool{}
	cc.mu.Lock()
	lastKnown := cc.lastKnown
	cc.mu.Unlock()
	// breaks: the unknown chunks right after a known one, not asked yet.
	breaks := func(limit int) []CatalogChunk {
		var out []CatalogChunk
		for i, ch := range chunks {
			prev := lastKnown
			if i > 0 {
				prev = known[i-1]
			}
			if !known[i] && prev && !asked[ch.Sha] && len(out) < limit {
				out = append(out, ch)
			}
		}
		return out
	}
	// rawOf: the length of each chunk asked, which a miss tied to it is asked again with. A tie that
	// carried only the sha was asked with raw 0, which the catalog refuses, and the refusal took the
	// whole claim with it (prod 2026-11-26..28: 856 claims and polls refused in 48 h on one host).
	rawOf := map[SHA]uint32{}
	round := func(ask []CatalogChunk, gone []SHA) error {
		for _, a := range ask {
			asked[a.Sha] = true
			rawOf[a.Sha] = a.Raw
		}
		got, err := cc.ask(ctx, org, volumeID, upload, ask, gone)
		if err != nil {
			return err
		}
		var packs []SHA
		seen := map[SHA]bool{}
		for _, e := range got {
			answers[e.Sha] = e
			if e.State == CatalogStored && !seen[e.Ref.Pack] && len(packs) < footersPerClaim {
				seen[e.Ref.Pack] = true
				packs = append(packs, e.Ref.Pack)
			}
		}
		cc.readFooters(ctx, org, packs)
		for i, ch := range chunks {
			if !known[i] {
				_, known[i] = cc.c.get(org, ch.Sha, ch.Raw)
			}
		}
		return nil
	}
	if (misses > 0 || len(gone) > 0) && cc.nothing.Load() < cacheNothingMax {
		var ask []CatalogChunk
		for i, ch := range chunks {
			if !known[i] && IsCatalogHook(ch.Sha) {
				ask = append(ask, ch)
				asked[ch.Sha] = true
			}
		}
		ask = append(ask, breaks(breaksMax)...)
		cc.mu.Lock()
		for i, ch := range chunks {
			if t, ok := cc.ties[ch.Sha]; ok && !known[i] && !t.Sha.IsZero() && t.Raw > 0 && !asked[t.Sha] {
				ask = append(ask, t)
				asked[t.Sha] = true
			}
		}
		cc.mu.Unlock()
		if err := round(ask, gone); err != nil {
			return nil, err
		}
		if more := breaks(breaksMax); len(more) > 0 && cc.nothing.Load() < cacheNothingMax {
			if err := round(more, nil); err != nil {
				return nil, err
			}
		}
	}
	var pending *CatalogChunk
	for _, e := range answers {
		if e.State == CatalogPending && rawOf[e.Sha] > 0 {
			pending = &CatalogChunk{Sha: e.Sha, Raw: rawOf[e.Sha]}
			break
		}
	}
	last := -1
	for i := range chunks {
		if known[i] {
			last = i
		}
	}
	tail := 0
	out := make([]CatalogEntry, 0, len(chunks))
	for i, ch := range chunks {
		if ref, ok := cc.c.get(org, ch.Sha, ch.Raw); ok {
			out = append(out, CatalogEntry{Sha: ch.Sha, State: CatalogStored, Ref: ref})
			cc.untie(ch.Sha)
			continue
		}
		if e, ok := answers[ch.Sha]; ok {
			out = append(out, e) // its own answer: pending, mine, or stored of another length
			continue
		}
		wait := pending
		if wait == nil && last >= 0 && i > last && tail < tailMax {
			wait = &tailTie
		}
		if cc.tie(ch.Sha, wait, answers) {
			out = append(out, CatalogEntry{Sha: ch.Sha, State: CatalogPending})
			if wait == &tailTie {
				tail++
			}
		}
	}
	if len(chunks) > 0 {
		cc.mu.Lock()
		cc.lastKnown = known[len(chunks)-1]
		cc.mu.Unlock()
	}
	return out, nil
}

// tailTie ties a miss to the next claims of the write rather than to a hook: the writer polls it, and it
// is stored once the cache knows it, or the writer's to store when a poll finds it still unknown. tailMax
// bounds such misses per claim: their bytes are read back from the image when they are stored.
var tailTie CatalogChunk

const (
	tailMax = 64
	// breaksMax: the run breaks one round trip of a claim asks about.
	breaksMax = 16
)

// tie says whether a miss waits on a pending hook or anchor: the one it was tied to while that is still
// pending, else this claim's first pending one, to which it is tied now.
func (cc *cachedCatalog) tie(s SHA, pending *CatalogChunk, byS map[SHA]CatalogEntry) bool {
	cc.mu.Lock()
	defer cc.mu.Unlock()
	if t, ok := cc.ties[s]; ok {
		if t.Sha.IsZero() { // a tail tie: polled once, and not found
			delete(cc.ties, s)
			return false
		}
		if e, ok := byS[t.Sha]; ok && e.State == CatalogPending {
			return true
		}
		delete(cc.ties, s)
		return false
	}
	if pending == nil || len(cc.ties) >= tiesMax || pending == &tailTie && (cc.tailed[s] || len(cc.tailed) >= tiesMax) {
		return false
	}
	if cc.ties == nil {
		cc.ties, cc.tailed = map[SHA]CatalogChunk{}, map[SHA]bool{}
	}
	if pending == &tailTie {
		cc.tailed[s] = true
	}
	cc.ties[s] = *pending
	return true
}

func (cc *cachedCatalog) untie(s SHA) {
	cc.mu.Lock()
	delete(cc.ties, s)
	cc.mu.Unlock()
}

// readFooters puts every chunk of the packs into the cache, footerWidth at a time. A pack that cannot be
// read is skipped: its chunks are stored again (a pack found gone is reported by the writer's claim).
func (cc *cachedCatalog) readFooters(ctx context.Context, org string, packs []SHA) {
	var wg sync.WaitGroup
	sem := make(chan struct{}, footerWidth)
	for _, p := range packs {
		sem <- struct{}{}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			refs, err := cc.packs.PackFooter(ctx, org, p)
			if err != nil {
				return
			}
			cc.c.footers.Add(1)
			cc.c.put(org, refs...)
		}()
	}
	wg.Wait()
}

// Stored records the refs with the catalog (sampled: only what it keeps, CatalogKeep), and every ref in
// the cache once the catalog has them.
func (cc *cachedCatalog) Stored(ctx context.Context, org, volumeID, upload string, refs []ChunkRef) error {
	send := refs
	if cc.packs != nil {
		send = CatalogKeep(refs)
	}
	if err := cc.cat.Stored(ctx, org, volumeID, upload, send); err != nil {
		return err
	}
	cc.c.put(org, refs...)
	return nil
}
