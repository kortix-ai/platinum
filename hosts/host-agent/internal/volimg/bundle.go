package volimg

import (
	"bytes"
	"container/list"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"sort"
	"sync"
	"sync/atomic"
	"time"
)

// Recipe bundles: a read accelerator for format 2.
//
// A cold read of a format 2 block costs a recipe GET (recipes/<sha>, one
// small object per block) before the ranged reads of its chunks, and a cold
// walk of a volume pays that per 1 MiB block: about half of all its requests.
// A bundle holds the recipes of the blocks of one group of an image, so one
// GET brings the recipes of up to BundleBlocks neighbours.
//
// A group is BundleBlocks consecutive blocks of an image map, and the bundle
// is named by the sha256 of the group's block shas (BundleKey, in map order,
// holes as zero): a reader that has the map computes the name itself, with no
// index to look up, and two images with the same group share the bundle. It
// is stored at rbundles/<xx>/<key> under the org, and holds the stored bytes
// of recipes/<sha> for the blocks it knows, each addressed by its block's sha.
//
// A bundle is derived, never authoritative:
//   - recipes/<sha> stays the one copy GC, dedupe and every writer use. A
//     bundle is never the only copy of a recipe, and nothing reaches a pack
//     or a block through one: the sweep neither lists nor reads rbundles/,
//     and drops those it finds past a day-count (apps/api/src/vol/bundles.ts).
//   - A recipe taken from a bundle is a hint, like one from the recipe cache:
//     the block it assembles is verified against its sha, the chunk reads
//     under it never restore a quarantined pack, and a recipe that fails to
//     assemble is dropped from the hints and read again from recipes/<sha>.
//   - A missing, partial, stale or corrupt bundle costs one request and the
//     per-block reads the reader made before; it never costs correctness.
//
// A host that does not know bundles ignores them. A writer builds the bundle
// of each group its commit changed after the commit's recipes are stored
// (PutRecipeBundles), from those recipes plus what it already holds of the
// rest of the group (the previous bundle, its recipe cache): it reads no
// recipe from S3 for it.

// KindRBundles is the namespace of recipe bundles.
const KindRBundles Kind = "rbundles"

const (
	// BundleBlocks is the blocks of an image map in one group. Readers and
	// writers must agree on it: it is part of the name's derivation (the
	// "PTRB1" tag), so a change takes a new tag.
	BundleBlocks = 64
	// maxBundleBytes bounds what a writer puts in a bundle: past it a
	// group's remaining recipes are left to their own objects.
	maxBundleBytes = 4 << 20
	// maxBundleEntries bounds a decoded bundle's index.
	maxBundleEntries = 4 * BundleBlocks
	// bundleHintMax bounds the blocks the store holds a group for (about
	// 250 bytes each); past it the hints are dropped and images hint again,
	// and an image hints no more than this many of its first blocks.
	bundleHintMax = 1 << 18
	// bundleCacheBytes bounds the decoded bundles a store keeps.
	bundleCacheBytes = 64 << 20
	// recentRecipeBytes bounds the recipes a store keeps from its own
	// writes, for the bundles of the commits that wrote them.
	recentRecipeBytes = 64 << 20
	// maxBundlesPerCommit bounds the bundles one commit writes.
	maxBundlesPerCommit = 1024
	bundlePutWidth      = 8
	// bundleAbsentTTL is how long a bundle that is not there is not asked
	// for again; bundleFailTTL is the same after a failed read.
	bundleAbsentTTL = 10 * time.Minute
	bundleFailTTL   = 30 * time.Second
	bundleAbsentMax = 1 << 16
	// bundleDistrustTTL is how long a recipe a failure or a rewrite has
	// outdated is read from its own object rather than from a bundle.
	bundleDistrustTTL = 10 * time.Minute
	// bundleFillMin is how many recipes of a group a store reads one by one
	// (or finds missing in the group's bundle) before it writes the group's
	// bundle from them, so volumes written before bundles, and bundles the
	// sweep dropped, are bundled by the first host that reads them; one
	// group is filled at most once per bundleFillEvery, and bundleFillSlots
	// fills run at once.
	bundleFillMin   = 16
	bundleFillSlots = 2
)

// bundleFillEvery and bundleFillDelay are variables for the tests. A fill
// waits bundleFillDelay after its threshold, so the readahead that is
// bringing the rest of the group in is mostly done.
var bundleFillEvery, bundleFillDelay atomic.Int64 // nanoseconds

func init() {
	bundleFillEvery.Store(int64(10 * time.Minute))
	bundleFillDelay.Store(int64(2 * time.Second))
}

var magicBundle = [4]byte{'P', 'T', 'R', 'B'}

// BundleKey names the bundle of a group: the sha256 of its block shas.
func BundleKey(members []SHA) SHA {
	h := sha256.New()
	h.Write([]byte("PTRB1\x00"))
	for i := range members {
		h.Write(members[i][:])
	}
	var k SHA
	h.Sum(k[:0])
	return k
}

// BundleEntry is one recipe of a bundle: the stored bytes of recipes/<Sha>.
type BundleEntry struct {
	Sha  SHA
	Blob []byte
}

// EncodeBundle serialises a bundle:
//
//	"PTRB" · u16 version=1 · u16 flags=0 · u32 n
//	n × { block sha · u32 off · u32 len }   (off from the end of this table)
//	the n recipes, back to back
//	sha256 of everything above
//
// The trailer catches a truncated or damaged object; each recipe is still
// validated as it is decoded.
func EncodeBundle(entries []BundleEntry) []byte {
	total := 12 + 40*len(entries) + 32
	for _, e := range entries {
		total += len(e.Blob)
	}
	le := binary.LittleEndian
	b := make([]byte, 0, total)
	b = append(b, magicBundle[:]...)
	b = le.AppendUint16(b, 1)
	b = le.AppendUint16(b, 0)
	b = le.AppendUint32(b, uint32(len(entries)))
	off := 0
	for _, e := range entries {
		b = append(b, e.Sha[:]...)
		b = le.AppendUint32(b, uint32(off))
		b = le.AppendUint32(b, uint32(len(e.Blob)))
		off += len(e.Blob)
	}
	for _, e := range entries {
		b = append(b, e.Blob...)
	}
	sum := sha256.Sum256(b)
	return append(b, sum[:]...)
}

// Bundle is a decoded bundle. The recipes it returns share its buffer.
type Bundle struct {
	raw []byte
	at  map[SHA][2]uint32 // block sha -> offset, length in raw
}

// DecodeBundle parses a bundle and checks its trailer and every bound.
func DecodeBundle(raw []byte) (*Bundle, error) {
	if len(raw) < 12+32 {
		return nil, errors.New("volimg: short recipe bundle")
	}
	body := raw[:len(raw)-32]
	if sum := sha256.Sum256(body); !bytes.Equal(sum[:], raw[len(raw)-32:]) {
		return nil, errors.New("volimg: recipe bundle fails its checksum")
	}
	le := binary.LittleEndian
	if !bytes.Equal(body[:4], magicBundle[:]) || le.Uint16(body[4:]) != 1 {
		return nil, errors.New("volimg: bad recipe bundle header")
	}
	n := int(le.Uint32(body[8:]))
	if n > maxBundleEntries || 12+40*n > len(body) {
		return nil, errors.New("volimg: bad recipe bundle entry count")
	}
	data := 12 + 40*n
	b := &Bundle{raw: raw, at: make(map[SHA][2]uint32, n)}
	for i := 0; i < n; i++ {
		e := body[12+40*i:]
		var s SHA
		copy(s[:], e[:32])
		off, ln := uint64(le.Uint32(e[32:])), uint64(le.Uint32(e[36:]))
		if ln == 0 || uint64(data)+off+ln > uint64(len(body)) {
			return nil, errors.New("volimg: recipe bundle entry out of range")
		}
		if _, dup := b.at[s]; !dup {
			b.at[s] = [2]uint32{uint32(uint64(data) + off), uint32(ln)}
		}
	}
	return b, nil
}

// Blob is the stored bytes of block sha's recipe, or false.
func (b *Bundle) Blob(sha SHA) ([]byte, bool) {
	p, ok := b.at[sha]
	if !ok {
		return nil, false
	}
	return b.raw[p[0] : p[0]+p[1] : p[0]+p[1]], true
}

// Len is how many recipes the bundle holds.
func (b *Bundle) Len() int { return len(b.at) }

// BundleStats is a store's recipe bundle traffic.
type BundleStats struct {
	Gets      int64 // bundle objects read from the store
	Recipes   int64 // recipes served from a bundle
	Misses    int64 // a bundle was read but lacked the recipe
	Absent    int64 // a bundle was not there (or was not asked for again)
	Corrupt   int64 // a bundle or a recipe in it failed to decode
	Puts      int64 // bundles written
	PutBytes  int64
	Fallbacks int64 // a recipe from a bundle that did not assemble its block
	Fills     int64 // bundles written by readers from recipes they read one by one
}

// bundleGroup is the group of a bundle a block was named in. prev is the
// group the block was named in before, so that a writer finds the bundle its
// commit's base had whichever of the two images was named last.
type bundleGroup struct {
	key     SHA
	members []SHA // the group's block shas, in map order
	prev    *bundleGroup
}

// fillState counts what a group's readers read without a bundle.
type fillState struct {
	n    int
	busy bool
	last time.Time
}

type bundleFlight struct {
	done      chan struct{}
	b         *Bundle
	cancelled bool // the leader's context ended: a follower reads for itself
}

// bundleState is the store's recipe bundle state: the groups images named
// (hints), the decoded bundles, and what keeps a bad one from being read
// again.
type bundleState struct {
	mu     sync.Mutex
	of     map[knownKey]*bundleGroup // org + block sha -> the group it was last seen in
	gen    uint64
	lru    *bundleLRU
	flight map[knownKey]*bundleFlight
	// absent: bundle -> when it may be asked for again.
	absent map[knownKey]time.Time
	// distrust: block -> when its recipe may be taken from a bundle again.
	distrust map[knownKey]time.Time
	// recent: the stored bytes of recipes this store wrote, oldest first.
	recent      map[knownKey][]byte
	recentOrder []knownKey
	recentBytes int64
	// fill: groups' reads without a bundle, and when each was last filled.
	fill  map[knownKey]*fillState
	fills atomic.Int64

	gets, recipes, misses, absentN, corrupt, puts, putBytes, fallbacks atomic.Int64
	fillsDone, fillErrs                                                atomic.Int64
}

// BundleStats reports the store's bundle traffic.
func (s *S3Store) BundleStats() BundleStats {
	b := &s.bundles
	return BundleStats{Gets: b.gets.Load(), Recipes: b.recipes.Load(), Misses: b.misses.Load(), Absent: b.absentN.Load(),
		Corrupt: b.corrupt.Load(), Puts: b.puts.Load(), PutBytes: b.putBytes.Load(), Fallbacks: b.fallbacks.Load(), Fills: b.fillsDone.Load()}
}

// bundleLRU is a byte-bounded LRU of decoded bundles.
type bundleLRU struct {
	max, size int64
	ll        *list.List
	items     map[knownKey]*list.Element
}

type bundleLRUItem struct {
	k knownKey
	b *Bundle
}

func (l *bundleLRU) get(k knownKey) *Bundle {
	if l == nil {
		return nil
	}
	e, ok := l.items[k]
	if !ok {
		return nil
	}
	l.ll.MoveToFront(e)
	return e.Value.(bundleLRUItem).b
}

func (l *bundleLRU) put(k knownKey, b *Bundle) {
	if e, ok := l.items[k]; ok {
		l.size -= int64(len(e.Value.(bundleLRUItem).b.raw))
		l.ll.Remove(e)
	}
	l.items[k] = l.ll.PushFront(bundleLRUItem{k, b})
	l.size += int64(len(b.raw))
	for l.size > l.max && l.ll.Len() > 1 {
		e := l.ll.Back()
		it := e.Value.(bundleLRUItem)
		l.ll.Remove(e)
		delete(l.items, it.k)
		l.size -= int64(len(it.b.raw))
	}
}

// lruLocked returns the bundle cache, made on first use.
func (b *bundleState) lruLocked() *bundleLRU {
	if b.lru == nil {
		b.lru = &bundleLRU{max: bundleCacheBytes, ll: list.New(), items: map[knownKey]*list.Element{}}
	}
	return b.lru
}

// groupMembers returns group gi's block shas of an image of n blocks.
func groupMembers(n int, at func(int) [32]byte, gi int) []SHA {
	lo, hi := gi*BundleBlocks, min((gi+1)*BundleBlocks, n)
	m := make([]SHA, hi-lo)
	for i := range m {
		m[i] = SHA(at(lo + i))
	}
	return m
}

// HintImage tells the store the block shas of an image (n blocks, at(i) the
// i'th, holes zero), so that a read of one of them can take its recipe from
// the bundle of its group. It returns the store's hint generation: hints are
// dropped when there are too many, and an image hints again when the
// generation has moved (BundleGen). Cheap: one hash per group.
func (s *S3Store) HintImage(org string, n int, at func(int) [32]byte) uint64 {
	return s.HintImageSparse(org, n, at, nil)
}

// HintImageSparse is HintImage of an image that names, with next(i), the
// first block at or after i that may hold data (n: none past i): the groups
// between are holes and are not visited, so a hint costs the blocks the image
// holds and not its size (164M groups at 10,000 TiB, each a 2 KiB
// allocation). next nil visits every group.
func (s *S3Store) HintImageSparse(org string, n int, at func(int) [32]byte, next func(int) int) uint64 {
	type hint struct {
		k knownKey
		g *bundleGroup
	}
	hints := make([]hint, 0, min(n, 1<<16))
	for gi := 0; gi*BundleBlocks < n && len(hints) < bundleHintMax; gi++ {
		if next != nil {
			if j := next(gi * BundleBlocks); j >= (gi+1)*BundleBlocks {
				gi = j/BundleBlocks - 1
				continue
			}
		}
		members := groupMembers(n, at, gi)
		var g *bundleGroup
		for _, m := range members {
			if m.IsZero() {
				continue
			}
			if g == nil {
				g = &bundleGroup{key: BundleKey(members), members: members}
			}
			hints = append(hints, hint{knownKey{org, m}, g})
		}
	}
	b := &s.bundles
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.of == nil || len(b.of)+len(hints) > bundleHintMax {
		if b.of != nil {
			b.gen++
		}
		b.of = make(map[knownKey]*bundleGroup, len(hints))
	}
	for _, h := range hints {
		if old := b.of[h.k]; old != nil && old.key != h.g.key {
			// One link back is enough, and no chain is kept alive.
			prev := *old
			prev.prev = nil
			h.g = &bundleGroup{key: h.g.key, members: h.g.members, prev: &prev}
		} else if old != nil {
			continue
		}
		b.of[h.k] = h.g
	}
	return b.gen
}

// BundleGen is the store's hint generation (HintImage).
func (s *S3Store) BundleGen() uint64 {
	s.bundles.mu.Lock()
	defer s.bundles.mu.Unlock()
	return s.bundles.gen
}

// groupOf is the group a block was last hinted in, unless its recipe is not
// to be taken from a bundle now.
func (b *bundleState) groupOf(org string, sha SHA) *bundleGroup {
	k := knownKey{org, sha}
	b.mu.Lock()
	defer b.mu.Unlock()
	g := b.of[k]
	if g == nil {
		return nil
	}
	if t, ok := b.distrust[k]; ok {
		if time.Now().Before(t) {
			return nil
		}
		delete(b.distrust, k)
	}
	return g
}

// distrustRecipe makes reads of block sha's recipe skip the bundles for a
// while: it was rewritten, or the one a bundle gave did not assemble it.
func (b *bundleState) distrustRecipe(org string, sha SHA) {
	b.mu.Lock()
	if b.distrust == nil || len(b.distrust) >= bundleAbsentMax {
		b.distrust = map[knownKey]time.Time{}
	}
	b.distrust[knownKey{org, sha}] = time.Now().Add(bundleDistrustTTL)
	b.mu.Unlock()
}

func (b *bundleState) noteAbsent(k knownKey, ttl time.Duration) {
	b.mu.Lock()
	if b.absent == nil || len(b.absent) >= bundleAbsentMax {
		b.absent = map[knownKey]time.Time{}
	}
	b.absent[k] = time.Now().Add(ttl)
	b.mu.Unlock()
}

// noteRecent keeps the stored bytes of a recipe this store has just written.
func (b *bundleState) noteRecent(org string, sha SHA, blob []byte) {
	if len(blob) > maxBundleBytes/2 {
		return
	}
	k := knownKey{org, sha}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.recent == nil {
		b.recent = map[knownKey][]byte{}
	}
	if old, ok := b.recent[k]; ok {
		b.recentBytes -= int64(len(old))
	} else {
		b.recentOrder = append(b.recentOrder, k)
	}
	b.recent[k] = blob
	b.recentBytes += int64(len(blob))
	for b.recentBytes > recentRecipeBytes && len(b.recentOrder) > 0 {
		old := b.recentOrder[0]
		b.recentOrder = b.recentOrder[1:]
		if v, ok := b.recent[old]; ok {
			b.recentBytes -= int64(len(v))
			delete(b.recent, old)
		}
	}
	if len(b.recentOrder) > 4*len(b.recent)+1024 {
		// Compact the order after many overwrites.
		next := b.recentOrder[:0]
		seen := make(map[knownKey]bool, len(b.recent))
		for _, o := range b.recentOrder {
			if _, ok := b.recent[o]; ok && !seen[o] {
				seen[o] = true
				next = append(next, o)
			}
		}
		b.recentOrder = next
	}
}

func (b *bundleState) recentBlob(org string, sha SHA) []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.recent[knownKey{org, sha}]
}

// loadBundle returns the bundle of group key: from the cache, or one GET.
// nil when it is not there, cannot be read or is corrupt; a failure is not
// asked again for a while, so a missing bundle costs a group one request.
func (s *S3Store) loadBundle(ctx context.Context, org string, key SHA) *Bundle {
	b := &s.bundles
	k := knownKey{org, key}
	b.mu.Lock()
	if bd := b.lruLocked().get(k); bd != nil {
		b.mu.Unlock()
		return bd
	}
	if t, ok := b.absent[k]; ok {
		if time.Now().Before(t) {
			b.mu.Unlock()
			b.absentN.Add(1)
			return nil
		}
		delete(b.absent, k)
	}
	if f := b.flight[k]; f != nil {
		b.mu.Unlock()
		select {
		case <-f.done:
			if f.b != nil || !f.cancelled || ctx.Err() != nil {
				return f.b
			}
			// The leader's context ended, not the bundle: read for ourselves.
			return s.fetchBundle(ctx, org, key)
		case <-ctx.Done():
			return nil
		}
	}
	f := &bundleFlight{done: make(chan struct{}), cancelled: true}
	if b.flight == nil {
		b.flight = map[knownKey]*bundleFlight{}
	}
	b.flight[k] = f
	b.mu.Unlock()
	defer func() {
		b.mu.Lock()
		if b.flight[k] == f {
			delete(b.flight, k)
		}
		b.mu.Unlock()
		close(f.done)
	}()
	f.b = s.fetchBundle(ctx, org, key)
	f.cancelled = f.b == nil && ctx.Err() != nil
	return f.b
}

func (s *S3Store) fetchBundle(ctx context.Context, org string, key SHA) *Bundle {
	b := &s.bundles
	k := knownKey{org, key}
	raw, err := s.getUnverified(ctx, s.key(ObjectKey(org, KindRBundles, key.String())))
	b.gets.Add(1)
	if err != nil {
		switch {
		case errors.Is(err, ErrNotFound):
			b.absentN.Add(1)
			b.noteAbsent(k, bundleAbsentTTL)
		case ctx.Err() == nil:
			b.noteAbsent(k, bundleFailTTL)
		}
		return nil
	}
	bd, err := DecodeBundle(raw)
	if err != nil {
		b.corrupt.Add(1)
		b.noteAbsent(k, bundleAbsentTTL)
		return nil
	}
	b.mu.Lock()
	b.lruLocked().put(k, bd)
	b.mu.Unlock()
	return bd
}

// recipeFromBundle reads block sha's recipe out of the bundle of the group an
// image last named it in: nil when it has no group, the bundle is not there
// or lacks it, or the recipe does not decode. blob is its stored bytes.
func (s *S3Store) recipeFromBundle(ctx context.Context, org, sha string, want SHA) (rec *Recipe, blob []byte) {
	b := &s.bundles
	g := b.groupOf(org, want)
	if g == nil {
		return nil, nil
	}
	bd := s.loadBundle(ctx, org, g.key)
	if bd == nil {
		return nil, nil
	}
	blob, ok := bd.Blob(want)
	if !ok {
		b.misses.Add(1)
		return nil, nil
	}
	rec, err := decodeRecipeBlob(sha, blob)
	if err != nil {
		b.corrupt.Add(1)
		b.distrustRecipe(org, want)
		return nil, nil
	}
	rec.fromBundle = true
	b.recipes.Add(1)
	return rec, blob
}

// DistrustRecipe says the recipe of block sha that a cache or a bundle gave
// did not assemble it: for a while its recipe is read from recipes/<sha> only.
func (s *S3Store) DistrustRecipe(org, sha string) {
	want, err := ParseSHA(sha)
	if err != nil {
		return
	}
	if s.bundles.groupOf(org, want) != nil {
		s.bundles.fallbacks.Add(1)
	}
	s.bundles.distrustRecipe(org, want)
}

// ForgetBundles drops the store's decoded bundles and what it remembers of
// bundles that were missing or bad: the next read of a group asks again.
func (s *S3Store) ForgetBundles() {
	b := &s.bundles
	b.mu.Lock()
	b.lru = nil
	b.absent = nil
	b.distrust = nil
	b.mu.Unlock()
}

// recipePrimer is a store that can take a recipe from a bundle ahead of the
// read that needs it (S3Store.PrimeRecipe).
type recipePrimer interface {
	PrimeRecipe(ctx context.Context, org, sha string)
}

// PrimeRecipe makes block sha's recipe local, from its bundle, when it is not
// already and its image's group has one. A recipe it finds counts as cached
// (HasRecipe), which is what it is: a hint, read without restoring packs.
func (s *S3Store) PrimeRecipe(ctx context.Context, org, sha string) {
	k := recipeKey(org, sha)
	if _, ok := recipeCache.get(k); ok {
		return
	}
	if rd := s.recipeDisk.Load(); rd != nil && rd.has(k) {
		return
	}
	want, err := ParseSHA(sha)
	if err != nil {
		return
	}
	rec, _ := s.recipeFromBundle(ctx, org, sha, want)
	if rec == nil {
		return
	}
	// Kept unless a write or another read has put one meanwhile.
	mu := s.stripe(k)
	mu.Lock()
	if _, held := recipeCache.get(k); !held {
		recipeCache.put(k, rec)
	}
	mu.Unlock()
}

// warmFromBundles puts the recipes of the shas of org that a bundle holds on
// the disk cache, one bundle read per group, parallel at a time, until bytes
// reaches budget. The ones it does not find are the caller's to read.
func (s *S3Store) warmFromBundles(ctx context.Context, org string, rd *recipeDisk, shas []string, parallel int, budget int64, bytes, fetched *atomic.Int64) {
	type pending struct {
		sha SHA
		str string
	}
	byKey := map[SHA][]pending{}
	var order []SHA
	for _, h := range shas {
		k := recipeKey(org, h)
		if rd.has(k) || s.recipeAbsent(k) {
			continue
		}
		want, err := ParseSHA(h)
		if err != nil {
			continue
		}
		g := s.bundles.groupOf(org, want)
		if g == nil {
			continue
		}
		if _, ok := byKey[g.key]; !ok {
			order = append(order, g.key)
		}
		byKey[g.key] = append(byKey[g.key], pending{want, h})
	}
	var next atomic.Int64
	var wg sync.WaitGroup
	for w := 0; w < min(max(parallel, 1), len(order)); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = Safely(func() error {
				for ctx.Err() == nil && bytes.Load() < budget {
					i := int(next.Add(1) - 1)
					if i >= len(order) {
						return nil
					}
					bd := s.loadBundle(ctx, org, order[i])
					if bd == nil {
						continue
					}
					for _, p := range byKey[order[i]] {
						blob, ok := bd.Blob(p.sha)
						if !ok {
							continue
						}
						k := recipeKey(org, p.str)
						rd.put(k, blob)
						if rd.has(k) {
							fetched.Add(1)
							bytes.Add(int64(len(blob)))
							s.bundles.recipes.Add(1)
						}
					}
				}
				return nil
			})
		}()
	}
	wg.Wait()
}

// PutRecipeBundles writes the bundle of every group of the image (n blocks,
// at(i) the i'th) that holds one of the changed blocks, once the recipes of
// those blocks are stored. A bundle holds the recipes this store wrote, then,
// for the rest of its group, what it already has: the bundles the image's
// blocks were last seen in, and its recipe disk cache. It reads no recipe
// from the object store; a block it has no recipe for is left to its own
// object. It reports how many bundles it wrote; the first failure is returned
// after the others were tried.
func (s *S3Store) PutRecipeBundles(ctx context.Context, org string, n int, at func(int) [32]byte, changed []int64) (int, error) {
	seen := map[int]bool{}
	var groups []int
	for _, blk := range changed {
		if blk < 0 || int(blk) >= n {
			continue
		}
		if gi := int(blk) / BundleBlocks; !seen[gi] {
			seen[gi] = true
			groups = append(groups, gi)
		}
	}
	sort.Ints(groups)
	if len(groups) > maxBundlesPerCommit {
		groups = groups[:maxBundlesPerCommit]
	}
	var wrote atomic.Int64
	var mu sync.Mutex
	var first error
	g, gctx := newGroup(ctx, bundlePutWidth)
	for _, gi := range groups {
		g.Go(func() error {
			ok, err := s.putBundle(gctx, org, groupMembers(n, at, gi), false)
			if ok {
				wrote.Add(1)
			}
			if err != nil {
				mu.Lock()
				if first == nil {
					first = err
				}
				mu.Unlock()
			}
			return nil
		})
	}
	_ = g.Wait()
	return int(wrote.Load()), first
}

// putBundle builds and stores the bundle of one group.
//
// With fill the bundle is written even when one is cached, and the entries of
// that one are carried: a fill adds to a bundle that lacks recipes (or whose
// recipes are outdated), never drops what it holds.
func (s *S3Store) putBundle(ctx context.Context, org string, members []SHA, fill bool) (bool, error) {
	b := &s.bundles
	key := BundleKey(members)
	k := knownKey{org, key}
	b.mu.Lock()
	have := b.lruLocked().get(k) != nil
	b.mu.Unlock()
	if have && !fill {
		return false, nil
	}
	var entries []BundleEntry
	var fresh []SHA
	seen := map[SHA]bool{}
	total := 0
	for _, m := range members {
		if m.IsZero() || seen[m] {
			continue
		}
		seen[m] = true
		blob, isFresh := s.bundleBlob(ctx, org, m, key, fill)
		if blob == nil || total+len(blob) > maxBundleBytes {
			continue
		}
		total += len(blob)
		entries = append(entries, BundleEntry{m, blob})
		if isFresh {
			fresh = append(fresh, m)
		}
	}
	if len(entries) == 0 {
		return false, nil
	}
	body := EncodeBundle(entries)
	bd, err := DecodeBundle(body)
	if err != nil {
		return false, err
	}
	if err := s.put(ctx, s.key(ObjectKey(org, KindRBundles, key.String())), body); err != nil {
		return false, err
	}
	b.mu.Lock()
	b.lruLocked().put(k, bd)
	delete(b.absent, k)
	// What this bundle holds fresh is no longer the outdated recipe a
	// rewrite left in the bundles before it.
	for _, m := range fresh {
		delete(b.distrust, knownKey{org, m})
	}
	b.mu.Unlock()
	b.puts.Add(1)
	b.putBytes.Add(int64(len(body)))
	return true, nil
}

// bundleBlob is the stored bytes of block sha's recipe that a bundle for the
// group self may carry, without a request for the recipe: what this store
// wrote itself (fresh), else what its disk cache or the bundles the block was
// named in hold, when that decodes and the recipe has not been rewritten
// since.
func (s *S3Store) bundleBlob(ctx context.Context, org string, sha SHA, self SHA, useSelf bool) (blob []byte, fresh bool) {
	b := &s.bundles
	if blob = b.recentBlob(org, sha); blob != nil {
		return blob, true
	}
	b.mu.Lock()
	g := b.of[knownKey{org, sha}]
	_, rewritten := b.distrust[knownKey{org, sha}]
	b.mu.Unlock()
	if rewritten {
		return nil, false
	}
	if rd := s.recipeDisk.Load(); rd != nil {
		if blob, ok := rd.get(recipeKey(org, sha.String())); ok {
			if _, err := decodeRecipeBlob(sha.String(), blob); err == nil {
				return blob, false
			}
		}
	}
	for ; g != nil; g = g.prev {
		if g.key == self && !useSelf {
			continue
		}
		if bd := s.loadBundle(ctx, org, g.key); bd != nil {
			if blob, ok := bd.Blob(sha); ok {
				if _, err := decodeRecipeBlob(sha.String(), blob); err == nil {
					return blob, false
				}
			}
		}
	}
	return nil, false
}

// noteFetched keeps a recipe this store has just read from its own object,
// for the bundle of its group, and counts it toward filling that bundle.
func (s *S3Store) noteFetched(org string, sha SHA, blob []byte) {
	b := &s.bundles
	b.mu.Lock()
	g := b.of[knownKey{org, sha}]
	b.mu.Unlock()
	if g == nil {
		return // no image named it: nothing will bundle it
	}
	b.noteRecent(org, sha, blob)
	s.noteFill(org, g)
}

// noteFill counts a read of one of group g's recipes from its own object
// (none was in a bundle, or the one a bundle gave was outdated), and once
// there are bundleFillMin of them writes the group's bundle in the
// background from what the store holds. It is a repair, never on a read's
// path, skipped when the host is busy with others (bundleFillSlots).
func (s *S3Store) noteFill(org string, g *bundleGroup) {
	if len(g.members) == 0 {
		return
	}
	b := &s.bundles
	k := knownKey{org, g.key}
	b.mu.Lock()
	if b.fill == nil || len(b.fill) >= bundleAbsentMax {
		b.fill = map[knownKey]*fillState{}
	}
	f := b.fill[k]
	if f == nil {
		f = &fillState{}
		b.fill[k] = f
	}
	f.n++
	run := f.n >= bundleFillMin && !f.busy && time.Since(f.last) > time.Duration(bundleFillEvery.Load())
	if run {
		f.busy = true
		f.n = 0
	}
	b.mu.Unlock()
	if !run {
		return
	}
	if b.fills.Add(1) > bundleFillSlots {
		b.fills.Add(-1)
		b.mu.Lock()
		f.busy = false
		b.mu.Unlock()
		return
	}
	go func() {
		defer b.fills.Add(-1)
		defer func() {
			b.mu.Lock()
			f.busy = false
			f.last = time.Now()
			b.mu.Unlock()
		}()
		time.Sleep(time.Duration(bundleFillDelay.Load()))
		_ = Safely(func() error {
			ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
			defer cancel()
			if ok, err := s.putBundle(ctx, org, g.members, true); ok {
				b.fillsDone.Add(1)
			} else if err != nil {
				b.fillErrs.Add(1)
			}
			return nil
		})
	}()
}
