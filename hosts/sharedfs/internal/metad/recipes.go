package metad

import (
	"container/list"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/volfmt"
)

// Recipes, the piece catalog and claims: metad as a writer of the block
// volumes' store.
//
// A chunk's recipe is an object of the store, exactly as a block's is
// (hosts/host-agent/internal/volimg chunkstore.go PutRecipe):
//
//	<root>recipes/<sha[:2]>/<sha>   volfmt.Encode(volfmt.EncodeRecipe(r))
//
// keyed by the sha256 of the chunk's raw bytes. A full 1 MiB chunk and an
// image block of the same bytes have the same name, so one recipe serves
// both, written by whichever came last (a recipe is replaced, never kept
// beside another: both assemble the same bytes). Nothing per chunk is kept
// in the metadata store.
//
// Garbage collection of an org store is the control plane's block sweep
// (apps/api/src/vol/sweep.ts): it keeps a recipe while a reach names its
// chunk (a block volume's retained maps, a shared volume's reach,
// GET /v1/volumes/{vol}/reach) and a pack while a kept recipe names it, and
// takes only objects older than its trash window (at least 48 h) whose
// LastModified did not move. metad deletes nothing there. It follows the
// block writers' rules so that a chunk it relies on is never taken:
//
//   - a recipe PUT names only packs this process PUT, or claimed, within
//     knownTTL;
//   - a claim refreshes the LastModified of an object older than
//     dedupRefreshAge (a metadata-replacing self copy) and puts back one the
//     sweep moved to trash;
//   - a recipe another writer stored is relied on only once each pack it
//     names is claimed (a writer PUTs a recipe beside its packs, so a pack
//     it names may be missing if that PUT failed).
//
// The piece catalog (which pieces this store holds, and where) is a hint
// kept in memory: the pieces of the packs this process wrote and of the
// recipes it read. A piece it does not know is stored again (dedupe, never
// data).

// dedupRefreshAge and knownTTL are volimg store.go's. Variables only so a
// rig run of the block sweep with a short trash window can scale them with
// it (claimscale.go, build tag sfs_claimscale); never set otherwise.
var (
	dedupRefreshAge = 24 * time.Hour
	knownTTL        = 12 * time.Hour
)

const (
	knownMax       = 2 << 20
	recipeCacheMax = 256 << 20 // encoded recipes held in memory
	// pieces the catalog remembers (dropped whole when full): ~280 bytes
	// of heap each (measured), per org store; 4M of them held 1.1 GiB
	catalogMax = 1 << 20
)

var errGone = errors.New("object gone")

// ---- objects this process wrote or claimed recently ----

type knownSet struct {
	mu sync.Mutex
	m  map[[33]byte]int64
}

func kkey(kind byte, h volfmt.SHA) [33]byte {
	var k [33]byte
	k[0] = kind
	copy(k[1:], h[:])
	return k
}

const (
	okRecipe byte = 'r'
	okPack   byte = 'p'
)

func (k *knownSet) has(kind byte, h volfmt.SHA) bool {
	k.mu.Lock()
	defer k.mu.Unlock()
	t, ok := k.m[kkey(kind, h)]
	return ok && time.Since(time.Unix(0, t)) < knownTTL
}

func (k *knownSet) put(kind byte, h volfmt.SHA) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.m == nil || len(k.m) > knownMax {
		k.m = map[[33]byte]int64{}
	}
	k.m[kkey(kind, h)] = time.Now().UnixNano()
}

func (k *knownSet) del(kind byte, h volfmt.SHA) {
	k.mu.Lock()
	defer k.mu.Unlock()
	delete(k.m, kkey(kind, h))
}

// ---- recipe cache ----

type recipeCache struct {
	mu    sync.Mutex
	m     map[volfmt.SHA]*list.Element
	ll    list.List
	bytes int
}

type rcEnt struct {
	h   volfmt.SHA
	raw []byte
}

func (c *recipeCache) get(h volfmt.SHA) []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e := c.m[h]; e != nil {
		c.ll.MoveToFront(e)
		return e.Value.(*rcEnt).raw
	}
	return nil
}

func (c *recipeCache) put(h volfmt.SHA, raw []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil {
		c.m = map[volfmt.SHA]*list.Element{}
	}
	if e := c.m[h]; e != nil {
		c.bytes += len(raw) - len(e.Value.(*rcEnt).raw)
		e.Value.(*rcEnt).raw = raw
		c.ll.MoveToFront(e)
	} else {
		c.m[h] = c.ll.PushFront(&rcEnt{h, raw})
		c.bytes += len(raw)
	}
	for c.bytes > recipeCacheMax && c.ll.Len() > 0 {
		e := c.ll.Back()
		r := e.Value.(*rcEnt)
		c.ll.Remove(e)
		delete(c.m, r.h)
		c.bytes -= len(r.raw)
	}
}

func (c *recipeCache) del(h volfmt.SHA) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e := c.m[h]; e != nil {
		c.bytes -= len(e.Value.(*rcEnt).raw)
		c.ll.Remove(e)
		delete(c.m, h)
	}
}

func (c *recipeCache) clear() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.m, c.bytes = nil, 0
	c.ll.Init()
}

// ---- piece catalog ----

type pieceCatalog struct {
	mu sync.Mutex
	m  map[volfmt.SHA]volfmt.ChunkRef
}

func (c *pieceCatalog) add(refs []volfmt.ChunkRef) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil || len(c.m)+len(refs) > catalogMax {
		c.m = make(map[volfmt.SHA]volfmt.ChunkRef, len(refs))
	}
	for _, r := range refs {
		c.m[r.Sha] = r
	}
}

func (c *pieceCatalog) lookup(hs []volfmt.SHA) map[volfmt.SHA]volfmt.ChunkRef {
	out := map[volfmt.SHA]volfmt.ChunkRef{}
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, h := range hs {
		if r, ok := c.m[h]; ok {
			out[h] = r
		}
	}
	return out
}

// dropPack forgets the pieces of a pack found gone.
func (c *pieceCatalog) dropPack(pk volfmt.SHA) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for h, r := range c.m {
		if r.Pack == pk {
			delete(c.m, h)
		}
	}
}

// ---- recipes ----

// recipeGet reads chunk h's recipe (raw, as volfmt.DecodeRecipe takes it):
// the cache, else the store (put back from trash if the sweep took it). nil
// when the store has none.
func (s *ChunkStore) recipeGet(h volfmt.SHA) ([]byte, error) {
	if raw := s.recipes.get(h); raw != nil {
		return raw, nil
	}
	key := s.s3.objKey(kRecipes, h.String())
	var blob []byte
	var err error
	for i := 0; i < 5; i++ {
		blob, err = s.s3.getObject(key, 4<<20)
		if errors.Is(err, ErrNotFound) && i == 0 {
			if s.s3.copyObject(s.s3.trashKey(kRecipes, h.String()), key) == nil {
				s.restored.Add(1)
				continue
			}
			return nil, nil
		}
		if errors.Is(err, ErrNotFound) {
			return nil, nil
		}
		if err == nil || !retryable(err) {
			break
		}
		time.Sleep(backoff(i))
	}
	if err != nil {
		return nil, err
	}
	raw, err := volfmt.Decode(blob)
	if err != nil {
		return nil, fmt.Errorf("recipe %.12s: %w", h, err)
	}
	rec, err := volfmt.DecodeRecipe(raw)
	if err != nil {
		return nil, fmt.Errorf("recipe %.12s: %w", h, err)
	}
	s.recipeGets.Add(1)
	s.recipes.put(h, raw)
	s.catalog.add(rec.Chunks)
	return raw, nil
}

// recipePut stores chunk h's recipe (replacing any), as a block's is stored.
func (s *ChunkStore) recipePut(h volfmt.SHA, raw []byte) error {
	blob := volfmt.Encode(raw)
	if err := s.putRetry(s.s3.objKey(kRecipes, h.String()), [][]byte{blob}, shaHex(blob), false); err != nil {
		return err
	}
	s.recipes.put(h, raw)
	s.known.put(okRecipe, h)
	s.recipePuts.Add(1)
	return nil
}

// claimPack makes pack pk safe to name in a recipe this process writes
// now: false when it is gone (its pieces are stored again).
func (s *ChunkStore) claimPack(pk volfmt.SHA) (bool, error) {
	if s.known.has(okPack, pk) {
		return true, nil
	}
	ok, err := s.claimObject(kPacks, pk)
	if err != nil || !ok {
		if ok == false && err == nil {
			s.catalog.dropPack(pk)
		}
		return ok, err
	}
	s.known.put(okPack, pk)
	return true, nil
}

// claimObject: HEAD the object; refresh it when older than dedupRefreshAge;
// put it back from trash when the sweep took it. false: it is gone.
func (s *ChunkStore) claimObject(kind string, h volfmt.SHA) (bool, error) {
	key := s.s3.objKey(kind, h.String())
	oi, ok, err := s.s3.head(key)
	if err != nil {
		return false, err
	}
	if ok {
		if time.Since(oi.MTime) < dedupRefreshAge {
			s.claims.Add(1)
			return true, nil
		}
		err := s.s3.touch(key)
		if err == nil {
			s.claims.Add(1)
			s.refreshes.Add(1)
			return true, nil
		}
		if !errors.Is(err, ErrNotFound) {
			return false, err
		}
		// swept between the HEAD and the copy: look in trash
	}
	if err := s.s3.copyObject(s.s3.trashKey(kind, h.String()), key); err != nil {
		if errors.Is(err, ErrNotFound) {
			return false, nil
		}
		return false, err
	}
	s.restored.Add(1)
	return true, nil
}

// claimChunk makes chunk h's stored recipe safe to rely on now (a whole
// chunk dedupe hit, or a local copy confirmed long ago): false when the
// store has none that can be relied on (the chunk is stored again).
func (s *ChunkStore) claimChunk(h volfmt.SHA) (bool, error) {
	if s.known.has(okRecipe, h) {
		return true, nil
	}
	key := s.s3.objKey(kRecipes, h.String())
	oi, ok, err := s.s3.head(key)
	if err != nil || !ok {
		return false, err
	}
	// its packs are checked (claimed) whatever its age: a writer PUTs a
	// recipe beside its packs, so a young recipe may name a pack whose PUT
	// failed
	s.recipes.del(h) // read it as stored now
	raw, err := s.recipeGet(h)
	if err != nil || raw == nil {
		return false, err
	}
	rec, err := volfmt.DecodeRecipe(raw)
	if err != nil {
		return false, nil
	}
	for _, pk := range rec.Packs() {
		ok, err := s.claimPack(pk)
		if err != nil || !ok {
			return false, err
		}
	}
	if time.Since(oi.MTime) >= dedupRefreshAge {
		if err := s.s3.touch(key); err != nil {
			if errors.Is(err, ErrNotFound) {
				return false, nil
			}
			return false, err
		}
		s.refreshes.Add(1)
	}
	s.known.put(okRecipe, h)
	return true, nil
}

// Missing answers POST /chunks/missing: the chunks this store holds neither
// locally nor in its upload queue. A client then relies on the rest without
// uploading them, so every local copy confirmed longer ago than knownTTL is
// claimed in the store again (claimChunk), and one the store no longer has
// is uploaded again.
func (s *ChunkStore) Missing(shas []string) ([]string, error) {
	missing := []string{}
	var old []string
	cutoff := time.Now().Add(-knownTTL).UnixNano()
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
		if c && s.s3 != nil && at < cutoff && sh != zeroChunk {
			old = append(old, sh)
		}
	}
	if len(old) == 0 {
		return missing, nil
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	var first error
	sem := make(chan struct{}, recipePutPar)
	for _, sh := range old {
		wg.Add(1)
		sem <- struct{}{}
		go func(sh string) {
			defer wg.Done()
			defer func() { <-sem }()
			ok, err := s.claimChunk(mustSHA(sh))
			if err != nil {
				mu.Lock()
				if first == nil {
					first = err
				}
				mu.Unlock()
				return
			}
			if !ok {
				s.unconfirm(sh)
				return
			}
			s.mu.Lock()
			if e := s.ents[sh]; e != nil {
				e.conf = time.Now().UnixNano()
			}
			s.mu.Unlock()
		}(sh)
	}
	wg.Wait()
	if first != nil {
		return nil, first
	}
	return missing, nil
}
