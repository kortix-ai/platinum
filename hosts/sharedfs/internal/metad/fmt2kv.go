package metad

import (
	"encoding/binary"
	"errors"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// The format 2 tier's rows in the metadata store. Three keyspaces, shared by
// every volume of the prefix like the list blocks and blob rows:
//
//   (prefix-f2c, piece sha)       -> where a piece is stored (the catalog)
//   (prefix-f2r, chunk sha)       -> the packs the chunk's recipe names
//   (prefix-f2g, kind, sha)       -> the sweep's per-object state
//
// The catalog is a hint, as the block volumes' chunk catalog is: a piece
// whose pack is gone is stored again. The recipe rows let the sweep find the
// packs every retained recipe names without reading the recipes from S3.
// The state rows are the fence between writers and the sweep (sweep.go).

func (s *ChunkStore) f2cKey(h volfmt.SHA) []byte { return cat(pack(s.kvPrefix+"-f2c"), h[:]) }
func (s *ChunkStore) f2rKey(h volfmt.SHA) []byte { return cat(pack(s.kvPrefix+"-f2r"), h[:]) }
func (s *ChunkStore) f2gKey(kind byte, h volfmt.SHA) []byte {
	return cat(pack(s.kvPrefix+"-f2g"), []byte{kind}, h[:])
}

// Object kinds of a state row.
const (
	gkChunk byte = 'r' // a chunk: its recipe (or its pre-format-2 loose object)
	gkPack  byte = 'p'
)

// Object states. A writer that is about to rely on an object stored earlier
// (a dedupe hit, a chunk the store already has) claims it; the sweep marks an
// unreferenced object, tombstones it a run later, deletes it, and records
// the deletion. Every transition is a read-modify-write of the one row, so
// a claim and a tombstone of the same object serialize: whichever commits
// second sees the other.
const (
	gsClaim   byte = 'C' // a writer relies on it (live for the trash window)
	gsPending byte = 'P' // a sweep found it unreferenced (deleted only if a later run agrees)
	gsTomb    byte = 'T' // a sweep is deleting it: writers must not rely on it
	gsDeleted byte = 'D' // gone from the store (kept so stale caches learn it)
)

type gstate struct {
	st byte
	at int64 // unix ms
}

func encG(g gstate) []byte {
	b := make([]byte, 9)
	b[0] = g.st
	binary.BigEndian.PutUint64(b[1:], uint64(g.at))
	return b
}

func decG(b []byte) (gstate, bool) {
	if len(b) != 9 {
		return gstate{}, false
	}
	return gstate{st: b[0], at: int64(binary.BigEndian.Uint64(b[1:]))}, true
}

// staleTomb: a tombstone this old belongs to a sweep that stopped (a run
// tombstones and deletes deleteBatch objects at a time, in minutes).
const staleTomb = 30 * time.Minute

// errBusy: the sweep is deleting the object right now; retry later.
var errBusy = errors.New("object is being swept")

// claimFresh: a claim made by this process this recently is not written
// again (the sweep never touches an object claimed within its trash window,
// which is far longer).
const claimFresh = time.Hour

type claimCache struct {
	mu sync.Mutex
	m  map[[33]byte]int64
}

func (c *claimCache) fresh(kind byte, h volfmt.SHA, now int64) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	var k [33]byte
	k[0] = kind
	copy(k[1:], h[:])
	t, ok := c.m[k]
	return ok && now-t < claimFresh.Milliseconds()
}

func (c *claimCache) put(kind byte, h volfmt.SHA, now int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil || len(c.m) > 1<<20 {
		c.m = map[[33]byte]int64{}
	}
	var k [33]byte
	k[0] = kind
	copy(k[1:], h[:])
	c.m[k] = now
}

func (c *claimCache) drop(kind byte, h volfmt.SHA) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var k [33]byte
	k[0] = kind
	copy(k[1:], h[:])
	delete(c.m, k)
}

// claim records that this writer relies on the objects hs (of one kind).
// For each it returns the state the row held before (absent = 0): gsTomb
// means the claim was refused (the sweep is deleting it), gsDeleted that the
// object is known gone (the claim stands: the caller stores it again).
// Without a metadata store (tests, no S3) it claims nothing.
func (s *ChunkStore) claim(kind byte, hs []volfmt.SHA) ([]byte, error) {
	prev := make([]byte, len(hs))
	if s.kv == nil || len(hs) == 0 {
		return prev, nil
	}
	now := time.Now().UnixMilli()
	var idx []int
	for i, h := range hs {
		if !s.claims.fresh(kind, h, now) {
			idx = append(idx, i)
		}
	}
	if len(idx) == 0 {
		return prev, nil
	}
	_, _, _, err := s.kv.Update(func(tx Tx) (any, error) {
		fs := make([]Future, len(idx))
		for j, i := range idx {
			fs[j] = tx.Get(s.f2gKey(kind, hs[i]))
		}
		for j, i := range idx {
			prev[i] = 0
			if g, ok := decG(must(fs[j])); ok {
				prev[i] = g.st
				if g.st == gsTomb && now-g.at < staleTomb.Milliseconds() {
					continue
				}
				if g.st == gsTomb {
					// a sweep that stopped mid-batch: the object may or may
					// not be gone, so the caller stores it again
					prev[i] = gsDeleted
				}
			}
			tx.Set(s.f2gKey(kind, hs[i]), encG(gstate{gsClaim, now}))
		}
		return nil, nil
	})
	if err != nil {
		return nil, err
	}
	for _, i := range idx {
		if prev[i] != gsTomb {
			s.claims.put(kind, hs[i], now)
		}
	}
	return prev, nil
}

// ---- catalog ----

const catRefLen = 32 + 8 + 4 + 4 + 4 + 4

func encRef(r volfmt.ChunkRef) []byte {
	b := make([]byte, 0, catRefLen)
	b = append(b, r.Pack[:]...)
	b = binary.BigEndian.AppendUint64(b, r.Off)
	b = binary.BigEndian.AppendUint32(b, r.Stored)
	b = binary.BigEndian.AppendUint32(b, r.FrameRaw)
	b = binary.BigEndian.AppendUint32(b, r.At)
	b = binary.BigEndian.AppendUint32(b, r.Raw)
	return b
}

func decRef(sha volfmt.SHA, b []byte) (volfmt.ChunkRef, bool) {
	if len(b) != catRefLen {
		return volfmt.ChunkRef{}, false
	}
	r := volfmt.ChunkRef{Sha: sha}
	copy(r.Pack[:], b[:32])
	r.Off = binary.BigEndian.Uint64(b[32:])
	r.Stored = binary.BigEndian.Uint32(b[40:])
	r.FrameRaw = binary.BigEndian.Uint32(b[44:])
	r.At = binary.BigEndian.Uint32(b[48:])
	r.Raw = binary.BigEndian.Uint32(b[52:])
	return r, r.Validate() == nil
}

// catalogGet looks pieces up in the catalog.
func (s *ChunkStore) catalogGet(hs []volfmt.SHA) (map[volfmt.SHA]volfmt.ChunkRef, error) {
	out := map[volfmt.SHA]volfmt.ChunkRef{}
	if s.kv == nil || len(hs) == 0 {
		return out, nil
	}
	for a := 0; a < len(hs); a += 4096 {
		part := hs[a:min(a+4096, len(hs))]
		_, err := s.kv.Read(func(tx Tx) (any, error) {
			fs := make([]Future, len(part))
			for i, h := range part {
				fs[i] = tx.SnapGet(s.f2cKey(h))
			}
			for i, h := range part {
				if r, ok := decRef(h, must(fs[i])); ok {
					out[h] = r
				}
			}
			return nil, nil
		})
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

// catalogPut records where pieces are stored (blind sets: a later store of
// the same piece elsewhere replaces the hint).
func (s *ChunkStore) catalogPut(refs []volfmt.ChunkRef) error {
	if s.kv == nil || len(refs) == 0 {
		return nil
	}
	return inParts(len(refs), 2000, func(a, b int) error {
		_, _, _, err := s.kv.Update(func(tx Tx) (any, error) {
			for _, r := range refs[a:b] {
				tx.Set(s.f2cKey(r.Sha), encRef(r))
			}
			return nil, nil
		})
		return err
	})
}

// catalogDrop removes the rows of pieces that name pack (whose pack is gone).
func (s *ChunkStore) catalogDrop(pk volfmt.SHA, pieces []volfmt.SHA) error {
	if s.kv == nil || len(pieces) == 0 {
		return nil
	}
	return inParts(len(pieces), 2000, func(a, b int) error {
		_, _, _, err := s.kv.Update(func(tx Tx) (any, error) {
			part := pieces[a:b]
			fs := make([]Future, len(part))
			for i, h := range part {
				fs[i] = tx.Get(s.f2cKey(h))
			}
			for i, h := range part {
				if r, ok := decRef(h, must(fs[i])); ok && r.Pack == pk {
					tx.Clear(s.f2cKey(h))
				}
			}
			return nil, nil
		})
		return err
	})
}

// ---- recipe rows ----

// recipePacksPut adds packs to the rows of chunks' recipes (a union: a row
// may name a pack a losing writer's recipe would have named, which only
// keeps that pack longer).
func (s *ChunkStore) recipePacksPut(m map[volfmt.SHA][]volfmt.SHA) error {
	if s.kv == nil || len(m) == 0 {
		return nil
	}
	type ent struct {
		h  volfmt.SHA
		ps []volfmt.SHA
	}
	var es []ent
	for h, ps := range m {
		es = append(es, ent{h, ps})
	}
	return inParts(len(es), 1000, func(a, b int) error {
		_, _, _, err := s.kv.Update(func(tx Tx) (any, error) {
			part := es[a:b]
			fs := make([]Future, len(part))
			for i, e := range part {
				fs[i] = tx.Get(s.f2rKey(e.h))
			}
			for i, e := range part {
				have := splitShas(must(fs[i]))
				seen := map[volfmt.SHA]bool{}
				for _, p := range have {
					seen[p] = true
				}
				add := false
				for _, p := range e.ps {
					if !seen[p] {
						seen[p] = true
						have = append(have, p)
						add = true
					}
				}
				if add || len(have) == 0 {
					tx.Set(s.f2rKey(e.h), joinShas(have))
				}
			}
			return nil, nil
		})
		return err
	})
}

func joinShas(hs []volfmt.SHA) []byte {
	b := make([]byte, 0, 32*len(hs))
	for _, h := range hs {
		b = append(b, h[:]...)
	}
	return b
}

func splitShas(b []byte) []volfmt.SHA {
	out := make([]volfmt.SHA, len(b)/32)
	for i := range out {
		copy(out[i][:], b[32*i:])
	}
	return out
}

// deletedKeep: how long the sweep keeps a deleted object's row, so a local
// copy confirmed before the deletion learns of it. A local copy confirmed
// longer ago than this has outlived that record and is uploaded again
// (cheap: the upload finds an existing recipe and stops there).
const deletedKeep = 7 * 24 * time.Hour

// Missing answers POST /chunks/missing: the chunks this store holds neither
// locally nor in its upload queue. A client then relies on the rest without
// uploading them, so every confirmed local copy among them is claimed (the
// sweep does not delete it from S3 within its trash window), and a copy
// whose S3 object the sweep deleted, or may have, is uploaded again.
func (s *ChunkStore) Missing(shas []string) ([]string, error) {
	missing := []string{}
	var conf []volfmt.SHA
	var confSha []string
	var confAt []int64
	for _, sh := range shas {
		if !validSha(sh) {
			missing = append(missing, sh)
			continue
		}
		s.mu.Lock()
		e := s.ents[sh]
		var c bool
		var at int64
		if e != nil {
			c, at = e.confirmed, e.conf
		}
		s.mu.Unlock()
		if e == nil {
			if !s.Has(sh) {
				missing = append(missing, sh)
			}
			continue
		}
		if c && s.s3 != nil {
			conf = append(conf, mustSHA(sh))
			confSha = append(confSha, sh)
			confAt = append(confAt, at)
		}
	}
	if len(conf) == 0 {
		return missing, nil
	}
	prev, err := s.claim(gkChunk, conf)
	if err != nil {
		return nil, err
	}
	old := time.Now().Add(-deletedKeep).UnixNano()
	for i, sh := range confSha {
		if prev[i] == gsTomb || prev[i] == gsDeleted || (prev[i] == 0 && confAt[i] < old) {
			s.unconfirm(sh)
		}
	}
	return missing, nil
}
