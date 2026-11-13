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

// Wrap puts the cache in front of a catalog. nil stays nil (no catalog).
func (c *CatalogCache) Wrap(cat ChunkCatalog) ChunkCatalog {
	if cat == nil || c == nil {
		return cat
	}
	return &cachedCatalog{c: c, cat: cat}
}

// cachedCatalog is one write's view: Wrap is called per write, so the nothing streak is that upload's.
type cachedCatalog struct {
	c       *CatalogCache
	cat     ChunkCatalog
	nothing atomic.Int32 // claims in a row the catalog answered nothing
}

// cacheNothingMax: claims in a row the catalog answers nothing before this write stops asking it (the
// writer's own claimEmptyMax: one alone may be a timeout).
const cacheNothingMax = 2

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
func (cc *cachedCatalog) Claim(ctx context.Context, org, volumeID, upload string, chunks []CatalogChunk, gone []SHA) ([]CatalogEntry, error) {
	cc.c.forgetPacks(org, gone)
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
	cc.c.asked.Add(int64(len(miss)))
	got, err := cc.cat.Claim(ctx, org, volumeID, upload, miss, gone)
	if err != nil {
		return nil, err
	}
	if len(miss) > 0 {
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
	return append(hits, got...), nil
}

// Stored records the refs with the catalog, and in the cache once the catalog has them.
func (cc *cachedCatalog) Stored(ctx context.Context, org, volumeID, upload string, refs []ChunkRef) error {
	if err := cc.cat.Stored(ctx, org, volumeID, upload, refs); err != nil {
		return err
	}
	cc.c.put(org, refs...)
	return nil
}
