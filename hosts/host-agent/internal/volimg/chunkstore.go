package volimg

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"time"
)

// ChunkStore is what format 2 needs of a store, beside BlockStore: recipes
// by block sha, packs by their own sha, and chunk reads out of packs.
type ChunkStore interface {
	// GetRecipe returns the recipe of block sha; ErrNotFound when the block
	// has none (a format 1 block, or no such block).
	GetRecipe(ctx context.Context, org, sha string) (*Recipe, error)
	// PutRecipe stores the recipe of block sha. It always writes, so it is
	// also the block's claim.
	PutRecipe(ctx context.Context, org, sha string, rec *Recipe) error
	// PutPack stores a pack body under its sha.
	PutPack(ctx context.Context, org string, sha SHA, body []byte) error
	// ClaimPack makes an existing pack count as referenced now (the same
	// claim-on-dedup rule as Claim), restoring it from trash when needed;
	// ErrNotFound when it is gone.
	ClaimPack(ctx context.Context, org string, sha SHA) error
	// ReadChunks returns the raw bytes of refs, in order, each verified.
	ReadChunks(ctx context.Context, org string, refs []ChunkRef) ([][]byte, error)
}

type formatCtxKey struct{}

// WithFormat says which volume format the reads under ctx are for: a format
// 2 volume's blocks are mostly recipes and are looked up as one first, a
// format 1 volume's as whole blocks first. Either finds both, so the hint
// only saves the round trips of a miss. Without it the store guesses from
// what the org's recent reads found (S3Store.orgChunked).
func WithFormat(ctx context.Context, format int) context.Context {
	if format <= 0 {
		return ctx
	}
	return context.WithValue(ctx, formatCtxKey{}, format)
}

type seedCtxKey struct{}

// orgRecipeOnlyKey: a recipe read under it looks in the org only, not in
// its trash (the seed lookup of a WithSeed read comes first).
type orgRecipeOnlyKey struct{}

// WithSeed says the reads under ctx are a root disk's, whose image is a
// template seed's (stored whole under _platform) plus what its guest wrote
// since. A format 2 or 3 read that finds no recipe in the org looks at the
// seed's block next, then everywhere else in the usual order. Without it a
// cold read of a seed block missed the recipe and its trash copy first.
func WithSeed(ctx context.Context) context.Context {
	return context.WithValue(ctx, seedCtxKey{}, true)
}

func seedFirst(ctx context.Context) bool {
	v, _ := ctx.Value(seedCtxKey{}).(bool)
	return v
}

// formatOf is the format WithFormat named, or 0.
func formatOf(ctx context.Context) int {
	v, _ := ctx.Value(formatCtxKey{}).(int)
	return v
}

// chunkedOrgTTL: how long a recipe found by a read without a format keeps
// the org's next such reads looking for recipes first.
const chunkedOrgTTL = 10 * time.Minute

var (
	// A recipe counts a unit per 128 spans: a block of git pack data has a
	// few thousand (packentry.go), and the cache is bounded by what it holds.
	recipeCache = newWeightedLRU(8192, func(r *Recipe) int { return len(r.Spans) / 128 })
)

func recipeKey(org, sha string) string { return org + "/" + sha }

type noRestoreKey struct{}

// withoutRestore says the chunk reads under ctx must not copy a quarantined
// pack back from trash: they follow a recipe that came from a cache, which is
// a hint, and a hint is no proof that the pack is still wanted (the sweep
// quarantines a pack the current recipe no longer names).
func withoutRestore(ctx context.Context) context.Context {
	return context.WithValue(ctx, noRestoreKey{}, true)
}

func restoreAllowed(ctx context.Context) bool {
	v, _ := ctx.Value(noRestoreKey{}).(bool)
	return !v
}

// assembleBlock reads block sha of org from its recipe and verifies it. A
// recipe from a cache (memory or disk) or a bundle is a hint: it is read
// through without restoring quarantined packs, and if that does not give the
// block the recipe is dropped and read afresh from the store, and only a
// fresh recipe may restore.
func assembleBlock(ctx context.Context, cs ChunkStore, org, sha string) ([]byte, error) {
	want, err := ParseSHA(sha)
	if err != nil {
		return nil, err
	}
	f, _ := cs.(recipeForgetter)
	if p, ok := cs.(recipePrimer); ok {
		// A recipe out of a bundle is a hint like one out of a cache. Primed
		// into the cache it is handled below; should the cache drop it before
		// the lookup, the read of it is guarded all the same (a recipe that
		// came from a bundle says so).
		p.PrimeRecipe(ctx, org, sha)
	}
	_, cached := recipeCache.get(recipeKey(org, sha))
	cached = cached || (f != nil && f.HasRecipe(org, sha))
	if !cached {
		rec, err := cs.GetRecipe(ctx, org, sha)
		if err != nil {
			return nil, err
		}
		if !rec.fromBundle {
			return assembleRecipe(ctx, cs, org, rec, sha, want)
		}
		buf, err := assembleRecipe(withoutRestore(ctx), cs, org, rec, sha, want)
		if err != nil && ctx.Err() == nil {
			dropRecipeHint(cs, org, sha)
			return assembleOnce(ctx, cs, org, sha, want)
		}
		return buf, err
	}
	buf, err := assembleOnce(withoutRestore(ctx), cs, org, sha, want)
	if err != nil && ctx.Err() == nil {
		// The cached recipe may be one a later write replaced (a pack
		// compaction moved the block), or name a pack the sweep took.
		dropRecipeHint(cs, org, sha)
		buf, err = assembleOnce(ctx, cs, org, sha, want)
	}
	return buf, err
}

// dropRecipeHint forgets block sha's recipe wherever it is cached, and has
// the store read it from recipes/<sha> next (not from a bundle).
func dropRecipeHint(cs ChunkStore, org, sha string) {
	recipeCache.del(recipeKey(org, sha))
	if f, ok := cs.(recipeForgetter); ok {
		f.ForgetRecipe(org, sha)
	}
	if d, ok := cs.(recipeDistruster); ok {
		// ...or one a bundle gave: the next read is of recipes/<sha>.
		d.DistrustRecipe(org, sha)
	}
}

func assembleOnce(ctx context.Context, cs ChunkStore, org, sha string, want SHA) ([]byte, error) {
	rec, err := cs.GetRecipe(ctx, org, sha)
	if err != nil {
		return nil, err
	}
	return assembleRecipe(ctx, cs, org, rec, sha, want)
}

func assembleRecipe(ctx context.Context, cs ChunkStore, org string, rec *Recipe, sha string, want SHA) ([]byte, error) {
	buf := make([]byte, BlockSize)
	if err := rec.Assemble(ctx, buf, func(ctx context.Context, refs []ChunkRef) ([][]byte, error) {
		return cs.ReadChunks(ctx, org, refs)
	}); err != nil {
		return nil, err
	}
	if Sum(buf) != want {
		return nil, fmt.Errorf("volimg: block %s assembled from its recipe failed verification", sha)
	}
	return buf, nil
}

// ---- S3Store ----

// recipeFirst decides where a read of org's block looks first.
func (s *S3Store) recipeFirst(ctx context.Context, org string) bool {
	switch formatOf(ctx) {
	case FormatChunked, FormatPacked:
		return true
	case 0:
		if t, ok := s.chunkedOrgs.Load(org); ok {
			return time.Since(t.(time.Time)) < chunkedOrgTTL
		}
	}
	return false
}

func (s *S3Store) noteChunked(ctx context.Context, org string) {
	if formatOf(ctx) == 0 {
		s.chunkedOrgs.Store(org, time.Now())
	}
}

func (s *S3Store) GetRecipe(ctx context.Context, org, sha string) (*Recipe, error) {
	k := recipeKey(org, sha)
	if r, ok := recipeCache.get(k); ok {
		return r, nil
	}
	want, err := ParseSHA(sha)
	if err != nil {
		return nil, err
	}
	if rd := s.recipeDisk.Load(); rd != nil {
		if blob, ok := rd.get(k); ok {
			if rec, err := decodeRecipeBlob(sha, blob); err == nil {
				// Kept in memory unless a write or another read has
				// replaced it since the blob was read.
				mu := s.stripe(k)
				mu.Lock()
				if _, held := recipeCache.get(k); !held && rd.has(k) {
					recipeCache.put(k, rec)
				}
				mu.Unlock()
				return rec, nil
			}
			rd.del(k)
		}
	}
	if rec, _ := s.recipeFromBundle(ctx, org, sha, want); rec != nil {
		mu := s.stripe(k)
		mu.Lock()
		if _, held := recipeCache.get(k); !held {
			recipeCache.put(k, rec)
		}
		mu.Unlock()
		return rec, nil
	}
	rec, err := s.loadRecipe(ctx, org, sha, want, true)
	if err != nil {
		return nil, err
	}
	return rec, nil
}

// GetRecipeFresh reads the recipe of block sha from the object store itself,
// through neither the memory nor the disk recipe cache, and keeps nothing.
// A commit that inherits chunk references from a base recipe takes them from
// here: a cached recipe is a hint that another host's rewrite of the block
// may have outdated, and a reference to a pack the sweep has since taken
// would be written into the new recipe unclaimed.
func (s *S3Store) GetRecipeFresh(ctx context.Context, org, sha string) (*Recipe, error) {
	want, err := ParseSHA(sha)
	if err != nil {
		return nil, err
	}
	return s.fetchRecipe(ctx, org, sha, want, nil, false)
}

// FreshRecipeStore is a store that can read a recipe past its caches.
type FreshRecipeStore interface {
	GetRecipeFresh(ctx context.Context, org, sha string) (*Recipe, error)
}

// getRecipeBlob reads recipes/<sha> from the org, else from trash (and puts
// it back). A recipe is named by its block's sha, not its own, so it is not
// verified here: the block it assembles is.
func (s *S3Store) getRecipeBlob(ctx context.Context, org string, sha SHA) ([]byte, error) {
	key := s.key(ObjectKey(org, KindRecipes, sha.String()))
	b, err := s.getUnverified(ctx, key)
	if err == nil || !errors.Is(err, ErrNotFound) {
		return b, err
	}
	if only, _ := ctx.Value(orgRecipeOnlyKey{}).(bool); only {
		return nil, err
	}
	tk := s.key(TrashKey(org, KindRecipes, sha.String()))
	b, err = s.getUnverified(ctx, tk)
	if err != nil {
		return nil, err
	}
	if cerr := s.copyObj(ctx, tk, key); cerr != nil {
		_ = s.put(ctx, key, b)
	}
	return b, nil
}

// getUnverified is a GET of an object no sha names, retried like getVerified.
func (s *S3Store) getUnverified(ctx context.Context, key string) ([]byte, error) {
	var err error
	for attempt := 0; attempt < 3; attempt++ {
		var b []byte
		if b, err = s.getHedged(ctx, key, getTimeout<<(2*attempt), maxObject+64, attempt < 2); err == nil {
			return b, nil
		}
		if errors.Is(err, ErrNotFound) || ctx.Err() != nil {
			return nil, err
		}
		if errors.Is(err, errGetStalled) {
			continue
		}
		time.Sleep(time.Duration(attempt+1) * 200 * time.Millisecond)
	}
	return nil, err
}

func (s *S3Store) PutRecipe(ctx context.Context, org, sha string, rec *Recipe) error {
	if _, err := ParseSHA(sha); err != nil {
		return err
	}
	if err := rec.Validate(); err != nil {
		return err
	}
	blob := Encode(EncodeRecipe(rec))
	k := recipeKey(org, sha)
	// The recipe is replaced, not kept beside an older one a cache holds, and
	// a read of the old one in flight is not kept.
	s.staleRecipeFlight(k)
	recipeCache.del(k)
	if rd := s.recipeDisk.Load(); rd != nil {
		rd.del(k)
	}
	if err := s.put(ctx, s.key(ObjectKey(org, KindRecipes, sha)), blob); err != nil {
		return err
	}
	if want, err := ParseSHA(sha); err == nil {
		// The bundles that hold an older recipe of this block are outdated
		// until a bundle with this one is written (PutRecipeBundles).
		s.bundles.distrustRecipe(org, want)
		s.bundles.noteRecent(org, want, blob)
	}
	mu := s.stripe(k)
	mu.Lock()
	s.staleRecipeFlight(k) // a read that began before the write landed
	recipeCache.put(k, rec)
	if rd := s.recipeDisk.Load(); rd != nil {
		rd.put(k, blob)
	}
	mu.Unlock()
	return nil
}

func (s *S3Store) PutPack(ctx context.Context, org string, sha SHA, body []byte) error {
	if Sum(body) != sha {
		return errors.New("volimg: pack body does not hash to its name")
	}
	if err := s.put(ctx, s.key(ObjectKey(org, KindPacks, sha.String())), body); err != nil {
		return err
	}
	s.markKnown(org, sha)
	return nil
}

func (s *S3Store) ClaimPack(ctx context.Context, org string, sha SHA) error {
	if s.isKnown(org, sha) {
		return nil
	}
	key := s.key(ObjectKey(org, KindPacks, sha.String()))
	oi, ok, err := s.stat(ctx, key)
	if err != nil {
		return err
	}
	if ok {
		if time.Since(oi.LastModified) > dedupRefreshAge {
			if rerr := s.refresh(ctx, key); rerr != nil {
				if !isNoSuchKey(rerr) {
					return rerr
				}
				ok = false // swept between the HEAD and the copy
			}
		}
		if ok {
			s.markKnown(org, sha)
			return nil
		}
	}
	if err := s.restorePack(ctx, org, sha); err != nil {
		return err
	}
	s.markKnown(org, sha)
	return nil
}

// restorePack copies a quarantined pack back from trash.
func (s *S3Store) restorePack(ctx context.Context, org string, sha SHA) error {
	tk := s.key(TrashKey(org, KindPacks, sha.String()))
	_, ok, err := s.stat(ctx, tk)
	if err != nil {
		return err
	}
	if !ok {
		return ErrNotFound
	}
	return s.copyObj(ctx, tk, s.key(ObjectKey(org, KindPacks, sha.String())))
}

// frameCacheKey names a decoded frame in the store's block cache.
func frameCacheKey(org string, f frameKey) knownKey {
	return knownKey{org: org + "/frame/" + strconv.FormatUint(f.off, 10), sha: f.pack}
}

func (s *S3Store) ReadChunks(ctx context.Context, org string, refs []ChunkRef) ([][]byte, error) {
	frames := map[frameKey][]byte{}
	var miss []ChunkRef
	seen := map[frameKey]bool{}
	for _, r := range refs {
		if err := r.validate(); err != nil {
			return nil, err
		}
		f := r.frame()
		if seen[f] {
			continue
		}
		seen[f] = true
		if b, ok := s.frames.get(frameCacheKey(org, f)); ok && len(b) == int(r.FrameRaw) {
			frames[f] = b
			continue
		}
		miss = append(miss, r)
	}
	if len(miss) > 0 {
		ranges := planReads(miss)
		got := make([]map[frameKey][]byte, len(ranges))
		g, gctx := newGroup(ctx, readWidth)
		for i, pr := range ranges {
			g.Go(func() error {
				m, err := s.readPackRangeOpt(gctx, org, pr, miss, restoreAllowed(gctx))
				got[i] = m
				return err
			})
		}
		err := g.Wait()
		for _, m := range got {
			for f, b := range m {
				frames[f] = b
				s.frames.put(frameCacheKey(org, f), b)
			}
		}
		if err != nil {
			// The ranges that did arrive stay cached for the retry.
			return nil, err
		}
	}
	out := make([][]byte, len(refs))
	for i, r := range refs {
		c, err := ChunkOf(r, frames[r.frame()])
		if err != nil {
			return nil, err
		}
		out[i] = c
	}
	return out, nil
}

// readPackRange reads one coalesced range of a pack and decodes its frames.
func (s *S3Store) readPackRange(ctx context.Context, org string, pr packRange, refs []ChunkRef) (map[frameKey][]byte, error) {
	return s.readPackRangeOpt(ctx, org, pr, refs, true)
}

// readPackRangeOpt is readPackRange; restore puts a quarantined pack back
// from the trash (a recipe's read), else a missing pack is ErrNotFound (a
// locator's read: only a recipe proves the pack is still wanted).
func (s *S3Store) readPackRangeOpt(ctx context.Context, org string, pr packRange, refs []ChunkRef, restore bool) (map[frameKey][]byte, error) {
	key := s.key(ObjectKey(org, KindPacks, pr.pack.String()))
	n := int64(pr.end - pr.off)
	var body []byte
	var err error
	for attempt := 0; attempt < 3; attempt++ {
		body, err = s.getHedgedRange(ctx, key, getTimeout<<(2*attempt), n+64, attempt < 2, int64(pr.off), n)
		if errors.Is(err, ErrNotFound) && !restore {
			return nil, err
		}
		if errors.Is(err, ErrNotFound) && attempt == 0 {
			// Quarantined by the sweep: a read puts it back, as for blocks.
			if rerr := s.restorePack(ctx, org, pr.pack); rerr == nil {
				continue
			}
			return nil, err
		}
		if err == nil && int64(len(body)) == n {
			break
		}
		if err == nil {
			err = fmt.Errorf("volimg: pack %s range %d+%d: short read %d", pr.pack, pr.off, n, len(body))
		}
		if ctx.Err() != nil {
			return nil, err
		}
		if !errors.Is(err, errGetStalled) {
			time.Sleep(time.Duration(attempt+1) * 200 * time.Millisecond)
		}
	}
	if err != nil {
		return nil, err
	}
	out := map[frameKey][]byte{}
	for _, i := range pr.refs {
		r := refs[i]
		f := r.frame()
		if _, ok := out[f]; ok {
			continue
		}
		lo := r.Off - pr.off
		raw, derr := DecodeFrame(r, body[lo:lo+uint64(r.Stored)])
		if derr != nil {
			return nil, derr
		}
		out[f] = raw
	}
	return out, nil
}

// ---- MemStore ----

func (m *MemStore) GetRecipe(_ context.Context, org, sha string) (*Recipe, error) {
	b, err := m.getObj(KindRecipes, org, sha)
	if err != nil {
		return nil, err
	}
	raw, err := Decode(b)
	if err != nil {
		return nil, err
	}
	return DecodeRecipe(raw)
}

func (m *MemStore) PutRecipe(_ context.Context, org, sha string, rec *Recipe) error {
	if err := rec.Validate(); err != nil {
		return err
	}
	m.set(ObjectKey(org, KindRecipes, sha), Encode(EncodeRecipe(rec)))
	return nil
}

func (m *MemStore) PutPack(_ context.Context, org string, sha SHA, body []byte) error {
	if Sum(body) != sha {
		return errors.New("volimg: pack body does not hash to its name")
	}
	m.set(ObjectKey(org, KindPacks, sha.String()), body)
	return nil
}

func (m *MemStore) ClaimPack(_ context.Context, org string, sha SHA) error {
	b, err := m.getObj(KindPacks, org, sha.String())
	if err != nil {
		return err
	}
	if _, ok := m.get(ObjectKey(org, KindPacks, sha.String())); !ok {
		m.set(ObjectKey(org, KindPacks, sha.String()), b)
	}
	return nil
}

func (m *MemStore) ReadChunks(_ context.Context, org string, refs []ChunkRef) ([][]byte, error) {
	out := make([][]byte, len(refs))
	for i, r := range refs {
		body, err := m.getObj(KindPacks, org, r.Pack.String())
		if err != nil {
			return nil, err
		}
		if r.Off+uint64(r.Stored) > uint64(len(body)) {
			return nil, fmt.Errorf("volimg: frame past pack %s", r.Pack)
		}
		frame, err := DecodeFrame(r, body[r.Off:r.Off+uint64(r.Stored)])
		if err != nil {
			return nil, err
		}
		if out[i], err = ChunkOf(r, frame); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// Delete removes an object (tests: a pack or recipe the sweep took).
func (m *MemStore) Delete(key string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.objs, key)
}
