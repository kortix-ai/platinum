package metad

import (
	"errors"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
)

// One chunk store per org: shared volumes keep their file contents in the
// block volumes' store, <vol-root>/<org>/ (packs/, recipes/, the control
// plane's trash/), so a block volume's chunks and a shared volume's are the
// same objects, deduplicated in one namespace and collected by one sweep.
//
// A volume's org comes from its first client (wire2.Hello.Org, from the
// control plane's attach payload, or the files API's org parameter) and is
// kept with the volume (volorg.go); a chunk request names it (?o=). Each
// org's store is a ChunkStore of its own: a local dir <chunks>/o/<org>, an
// upload queue, and the S3 view rooted at the org's prefix. They share the
// S3 client, the local cache budget (orgStores.used) and the disk.
//
// The base store (org "") is the -chunks dir and the -s3-prefix root: what
// metad stored before it knew orgs (the old 1 MiB loose objects, chunks/),
// and the chunks of a client that names no org. An org store that misses a
// chunk reads it from there and stores it in format 2 under the org
// (fetchS3), so a volume moves to its org's store as it is read
// (metad-rehome reads all of one at once).

type orgStores struct {
	base    *ChunkStore
	volRoot string // "" = every org uses the base store (no -vol-root)
	dir     string
	mu      sync.Mutex
	m       map[string]*ChunkStore
	used    atomic.Int64 // local bytes across every store (the cache budget is shared)
}

// validOrg: an org id as the control plane writes them (org_<ulid>, _platform).
func validOrg(o string) bool {
	if o == "" || len(o) > 64 {
		return false
	}
	for _, r := range o {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_') {
			return false
		}
	}
	return true
}

var errBadOrg = errors.New("bad org")

func newOrgStores(base *ChunkStore, volRoot string) *orgStores {
	g := &orgStores{base: base, volRoot: strings.Trim(volRoot, "/"), dir: base.dir, m: map[string]*ChunkStore{}}
	base.group = g
	return g
}

// For is org's store (the base store for "" or without -vol-root).
func (g *orgStores) For(org string) (*ChunkStore, error) {
	if org == "" || g == nil || g.volRoot == "" || g.base.s3 == nil {
		if g == nil {
			return nil, errors.New("no chunk store")
		}
		return g.base, nil
	}
	if !validOrg(org) {
		return nil, errBadOrg
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if s := g.m[org]; s != nil {
		return s, nil
	}
	s, err := g.open(org)
	if err != nil {
		return nil, err
	}
	g.m[org] = s
	return s, nil
}

// open makes org's store (g.mu held): its dir, S3 view and workers.
func (g *orgStores) open(org string) (*ChunkStore, error) {
	b := g.base
	s, err := newChunkStore(filepath.Join(g.dir, "o", org), b.fsync, b.peer, b.peerTLS)
	if err != nil {
		return nil, err
	}
	s.org, s.legacy, s.group = org, b, g
	s.syncDir, s.openDir, s.auth, s.link = b.syncDir, b.openDir, b.auth, b.link
	c := *b.s3
	c.Prefix = g.volRoot + "/" + org + "/"
	if err := s.enableS3(&c, b.durability, b.cacheMax, b.quit, 1<<16); err != nil {
		return nil, err
	}
	return s, nil
}

// openExisting opens the store of every org with a local dir (its chunks
// not yet uploaded are queued again).
func (g *orgStores) openExisting() {
	if g.volRoot == "" || g.base.s3 == nil {
		return
	}
	es, err := os.ReadDir(filepath.Join(g.dir, "o"))
	if err != nil {
		return
	}
	for _, e := range es {
		if e.IsDir() && validOrg(e.Name()) {
			if _, err := g.For(e.Name()); err != nil {
				log.Printf("metad chunks: org %s: %v", e.Name(), err)
			}
		}
	}
}

// all is every open store, the base first.
func (g *orgStores) all() []*ChunkStore {
	out := []*ChunkStore{g.base}
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, s := range g.m {
		out = append(out, s)
	}
	return out
}

// DropCache drops every store's cache (cold-read tests).
func (g *orgStores) DropCache(recipes bool) int {
	n := 0
	for _, s := range g.all() {
		n += s.DropCache(recipes)
	}
	return n
}

// Stats sums the stores' counters.
func (g *orgStores) Stats() map[string]int64 {
	var out map[string]int64
	stores := g.all()
	for _, s := range stores {
		st := s.Stats()
		if out == nil {
			out = st
			continue
		}
		for k, v := range st {
			switch k {
			case "disk_free", "disk_total", "disk_low", "cache_max":
				out[k] = v
			default:
				out[k] += v
			}
		}
	}
	out["org_stores"] = int64(len(stores) - 1)
	return out
}

// S3Status merges the stores' upload queue states.
func (g *orgStores) S3Status(limit int) map[string]any {
	out := g.base.S3Status(limit)
	for _, s := range g.all()[1:] {
		st := s.S3Status(limit)
		for _, k := range []string{"pending", "unconfirmed", "failing", "stuck"} {
			out[k] = toInt64(out[k]) + toInt64(st[k])
		}
		out["stuck_chunks"] = append(out["stuck_chunks"].([]UploadStuck), st["stuck_chunks"].([]UploadStuck)...)
	}
	return out
}

func toInt64(v any) int64 {
	switch x := v.(type) {
	case int:
		return int64(x)
	case int64:
		return x
	}
	return 0
}

// evictTarget is what store s keeps when the shared cache is over budget:
// its share of target, by its share of the bytes held.
func (s *ChunkStore) evictTarget(target int64) int64 {
	g := s.group
	if g == nil {
		return target
	}
	total := g.used.Load()
	if total <= target {
		return -2 // under budget: nothing to evict
	}
	s.mu.Lock()
	mine := s.used
	s.mu.Unlock()
	if total <= 0 {
		return mine
	}
	return int64(float64(mine) * float64(target) / float64(total))
}

// addUsed moves the store's local byte count (s.mu held) and the group's.
func (s *ChunkStore) addUsed(n int64) {
	s.used += n
	if s.group != nil {
		s.group.used.Add(n)
	}
}
