package volimg

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"math/rand/v2"
	"strings"
	"sync"
	"testing"
	"time"
)

// bundleImage is an image of n blocks (every seventh a hole) whose blocks are
// stored in format 2 by st.
type bundleImage struct {
	org    string
	shas   []SHA
	blocks [][]byte
}

func (im *bundleImage) at(i int) [32]byte { return im.shas[i] }

func (im *bundleImage) all() []int64 {
	var out []int64
	for i, s := range im.shas {
		if !s.IsZero() {
			out = append(out, int64(i))
		}
	}
	return out
}

func resetRecipeCache() {
	recipeCache = newWeightedLRU(8192, func(r *Recipe) int { return len(r.Spans) / 128 })
}

func writeBundleImage(t *testing.T, ctx context.Context, st *S3Store, org string, n int, seed uint64) *bundleImage {
	t.Helper()
	r := rand.New(rand.NewPCG(seed, seed+1))
	im := &bundleImage{org: org, shas: make([]SHA, n), blocks: make([][]byte, n)}
	for i := 0; i < n; i++ {
		if i%7 == 3 {
			continue // a hole
		}
		sha, block, _ := putRandomBlock(t, ctx, st, org, r)
		im.shas[i], _ = ParseSHA(sha)
		im.blocks[i] = block
	}
	return im
}

// readAll reads every non-hole block of im through st and checks its bytes.
func readAll(t *testing.T, ctx context.Context, st *S3Store, im *bundleImage) {
	t.Helper()
	for i, s := range im.shas {
		if s.IsZero() {
			continue
		}
		got, err := st.Get(WithFormat(ctx, FormatChunked), im.org, s.String())
		if err != nil {
			t.Fatalf("block %d: %v", i, err)
		}
		if !bytes.Equal(got, im.blocks[i]) {
			t.Fatalf("block %d: wrong bytes", i)
		}
	}
}

// newReader is a store over the writer's bucket with no caches of its own.
func newReader(t *testing.T, w *S3Store) *S3Store {
	t.Helper()
	resetRecipeCache()
	return NewS3Store(S3Config{Client: w.mc, Bucket: "bkt", Root: "vol", Parallelism: 8, BlockCache: -1})
}

func wholeRecipe(t *testing.T, block []byte, piece int) (*Recipe, []byte) {
	t.Helper()
	pb := NewPackBuilder()
	rec := &Recipe{}
	var shas []SHA
	for off := 0; off < BlockSize; off += piece {
		raw := bytes.Clone(block[off:min(off+piece, BlockSize)])
		s := Sum(raw)
		pb.Add(s, raw)
		shas = append(shas, s)
		rec.Chunks = append(rec.Chunks, ChunkRef{Sha: s, Raw: uint32(len(raw))})
		rec.Spans = append(rec.Spans, RecipeSpan{Off: uint32(off), Len: uint32(len(raw)), Chunk: uint32(len(rec.Chunks) - 1)})
	}
	body, _, refs := pb.Finish()
	by := map[SHA]ChunkRef{}
	for _, r := range refs {
		by[r.Sha] = r
	}
	for i := range rec.Chunks {
		rec.Chunks[i] = by[shas[i]]
	}
	if err := rec.Validate(); err != nil {
		t.Fatal(err)
	}
	return rec, body
}

func (f *fakeS3) keysWith(sub string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for k := range f.objs {
		if strings.Contains(k, sub) {
			out = append(out, k)
		}
	}
	return out
}

func TestBundleCodecRoundTrip(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 2))
	var es []BundleEntry
	for i := 0; i < 40; i++ {
		blob := make([]byte, 1+r.IntN(3000))
		for j := range blob {
			blob[j] = byte(r.Uint32())
		}
		es = append(es, BundleEntry{Sha: Sum(blob), Blob: blob})
	}
	raw := EncodeBundle(es)
	b, err := DecodeBundle(raw)
	if err != nil {
		t.Fatal(err)
	}
	if b.Len() != len(es) {
		t.Fatalf("len %d", b.Len())
	}
	for _, e := range es {
		got, ok := b.Blob(e.Sha)
		if !ok || !bytes.Equal(got, e.Blob) {
			t.Fatalf("entry %s", e.Sha)
		}
	}
	if _, ok := b.Blob(SHA{1}); ok {
		t.Fatal("found an entry that is not there")
	}
	// An empty bundle is valid.
	if b, err := DecodeBundle(EncodeBundle(nil)); err != nil || b.Len() != 0 {
		t.Fatalf("empty: %v", err)
	}
}

// Damage never decodes: every truncation, a flipped byte anywhere, and
// bounds that are wrong under a valid checksum.
func TestBundleCodecRejectsDamage(t *testing.T) {
	r := rand.New(rand.NewPCG(3, 4))
	var es []BundleEntry
	for i := 0; i < 5; i++ {
		blob := make([]byte, 50+r.IntN(300))
		for j := range blob {
			blob[j] = byte(r.Uint32())
		}
		es = append(es, BundleEntry{Sha: Sum(blob), Blob: blob})
	}
	raw := EncodeBundle(es)
	for n := 0; n < len(raw); n++ {
		if _, err := DecodeBundle(raw[:n]); err == nil {
			t.Fatalf("decoded a bundle cut at %d of %d", n, len(raw))
		}
	}
	for i := range raw {
		bad := bytes.Clone(raw)
		bad[i] ^= 0x40
		if _, err := DecodeBundle(bad); err == nil {
			t.Fatalf("decoded a bundle with byte %d flipped", i)
		}
	}
	reseal := func(body []byte) []byte {
		sum := sha256.Sum256(body)
		return append(bytes.Clone(body), sum[:]...)
	}
	body := raw[:len(raw)-32]
	le := binary.LittleEndian
	cases := map[string]func(b []byte){
		"count past the buffer": func(b []byte) { le.PutUint32(b[8:], 1<<30) },
		"count over the bound":  func(b []byte) { le.PutUint32(b[8:], maxBundleEntries+1) },
		"entry past the end":    func(b []byte) { le.PutUint32(b[12+32+4:], 1<<20) },
		"offset past the end":   func(b []byte) { le.PutUint32(b[12+32:], 1<<20) },
		"empty entry":           func(b []byte) { le.PutUint32(b[12+32+4:], 0) },
		"bad magic":             func(b []byte) { b[0] = 'X' },
		"bad version":           func(b []byte) { le.PutUint16(b[4:], 9) },
	}
	for name, mut := range cases {
		b := bytes.Clone(body)
		mut(b)
		if _, err := DecodeBundle(reseal(b)); err == nil {
			t.Errorf("%s: decoded", name)
		}
	}
}

func TestBundleKeyIsContentDerived(t *testing.T) {
	a := []SHA{{1}, {2}, {}}
	b := []SHA{{1}, {2}, {}}
	if BundleKey(a) != BundleKey(b) {
		t.Fatal("same group, different key")
	}
	b[2] = SHA{3}
	if BundleKey(a) == BundleKey(b) {
		t.Fatal("different group, same key")
	}
	if BundleKey([]SHA{{1}, {2}}) == BundleKey([]SHA{{2}, {1}}) {
		t.Fatal("key ignores order")
	}
	// Bundles live beside the recipes, never under a namespace GC lists.
	k := ObjectKey("o", KindRBundles, BundleKey(a).String())
	for _, kind := range []Kind{KindBlocks, KindMaps, KindIdx, KindRecipes, KindPacks} {
		if strings.HasPrefix(k, "o/"+string(kind)+"/") {
			t.Fatalf("a bundle is under %s", kind)
		}
	}
}

// A cold read of a whole image reads its recipes a group at a time, and every
// block is still verified against its sha.
func TestBundlesServeColdReads(t *testing.T) {
	ctx := context.Background()
	w, fake := newFakeStore(t)
	org := uniqueOrg(t)
	im := writeBundleImage(t, ctx, w, org, 150, 11)
	n, err := w.PutRecipeBundles(ctx, org, len(im.shas), im.at, im.all())
	if err != nil || n != 3 {
		t.Fatalf("bundles written: %d, %v", n, err)
	}
	if got := len(fake.keysWith("/rbundles/")); got != 3 {
		t.Fatalf("%d bundle objects", got)
	}

	// A reader that knows no bundles reads as before.
	plain := newReader(t, w)
	before := fake.recipeGets.Load()
	readAll(t, ctx, plain, im)
	if g := fake.bundleGets.Load(); g != 0 {
		t.Fatalf("a reader with no hints read %d bundles", g)
	}
	if got := fake.recipeGets.Load() - before; got != 129 {
		t.Fatalf("plain reader: %d recipe GETs, want 129", got)
	}

	rd := newReader(t, w)
	rd.HintImage(org, len(im.shas), im.at)
	fake.recipeGets.Store(0)
	fake.bundleGets.Store(0)
	readAll(t, ctx, rd, im)
	if got := fake.recipeGets.Load(); got != 0 {
		t.Fatalf("%d recipe GETs with bundles, want 0", got)
	}
	if got := fake.bundleGets.Load(); got != 3 {
		t.Fatalf("%d bundle GETs, want 3", got)
	}
	if st := rd.BundleStats(); st.Recipes != 129 || st.Corrupt != 0 {
		t.Fatalf("stats %+v", st)
	}
}

// No bundle at all: one failed GET per group, then the per-block reads of old.
func TestBundleMissingFallsBackToRecipes(t *testing.T) {
	ctx := context.Background()
	w, fake := newFakeStore(t)
	org := uniqueOrg(t)
	im := writeBundleImage(t, ctx, w, org, 64, 12)
	rd := newReader(t, w)
	rd.HintImage(org, len(im.shas), im.at)
	fake.recipeGets.Store(0)
	readAll(t, ctx, rd, im)
	if got := fake.bundleGets.Load(); got != 1 {
		t.Fatalf("%d bundle GETs for one group with none stored, want 1", got)
	}
	if got := fake.recipeGets.Load(); got != 55 {
		t.Fatalf("%d recipe GETs, want one per block (55)", got)
	}
}

// A damaged bundle is never trusted and is not read again.
func TestBundleCorruptFallsBack(t *testing.T) {
	ctx := context.Background()
	w, fake := newFakeStore(t)
	org := uniqueOrg(t)
	im := writeBundleImage(t, ctx, w, org, 128, 13)
	if n, err := w.PutRecipeBundles(ctx, org, len(im.shas), im.at, im.all()); err != nil || n != 2 {
		t.Fatalf("%d, %v", n, err)
	}
	keys := fake.keysWith("/rbundles/")
	fake.mu.Lock()
	fake.objs[keys[0]] = []byte("not a bundle at all")
	good := bytes.Clone(fake.objs[keys[1]])
	good[len(good)/2] ^= 0xff // one flipped byte under an intact header
	fake.objs[keys[1]] = good
	fake.mu.Unlock()

	rd := newReader(t, w)
	rd.HintImage(org, len(im.shas), im.at)
	fake.recipeGets.Store(0)
	readAll(t, ctx, rd, im)
	if got := fake.bundleGets.Load(); got != 2 {
		t.Fatalf("%d bundle GETs, want 2", got)
	}
	if got := fake.recipeGets.Load(); got != 110 {
		t.Fatalf("%d recipe GETs, want 110 (every block, from its own object)", got)
	}
	if st := rd.BundleStats(); st.Corrupt != 2 || st.Recipes != 0 {
		t.Fatalf("stats %+v", st)
	}
}

// A bundle that lacks some of its group's recipes serves the rest.
func TestBundlePartialServesWhatItHolds(t *testing.T) {
	ctx := context.Background()
	w, fake := newFakeStore(t)
	org := uniqueOrg(t)
	im := writeBundleImage(t, ctx, w, org, 64, 14)
	// A bundle of the even blocks only.
	var es []BundleEntry
	for i, s := range im.shas {
		if s.IsZero() || i%2 == 1 {
			continue
		}
		blob, _ := w.getRecipeBlob(ctx, org, s)
		es = append(es, BundleEntry{s, blob})
	}
	key := BundleKey(im.shas[:BundleBlocks])
	if err := w.put(ctx, w.key(ObjectKey(org, KindRBundles, key.String())), EncodeBundle(es)); err != nil {
		t.Fatal(err)
	}
	rd := newReader(t, w)
	rd.HintImage(org, len(im.shas), im.at)
	fake.recipeGets.Store(0)
	readAll(t, ctx, rd, im)
	odd := 0
	for i, s := range im.shas {
		if !s.IsZero() && i%2 == 1 {
			odd++
		}
	}
	if got := fake.recipeGets.Load(); got != int64(odd) {
		t.Fatalf("%d recipe GETs, want the %d blocks the bundle lacks", got, odd)
	}
}

// A bundle's recipe that does not assemble its block (a stale one, or another
// block's) costs one read of the block's own recipe, and is then not used.
func TestBundleStaleRecipeIsVerifiedAndReplaced(t *testing.T) {
	ctx := context.Background()
	w, fake := newFakeStore(t)
	org := uniqueOrg(t)
	im := writeBundleImage(t, ctx, w, org, 16, 15)
	var es []BundleEntry
	for i, s := range im.shas {
		if s.IsZero() {
			continue
		}
		from := s
		if i == 5 {
			from = im.shas[8] // block 5's slot holds block 8's recipe
		}
		blob, _ := w.getRecipeBlob(ctx, org, from)
		es = append(es, BundleEntry{s, blob})
	}
	key := BundleKey(im.shas)
	if err := w.put(ctx, w.key(ObjectKey(org, KindRBundles, key.String())), EncodeBundle(es)); err != nil {
		t.Fatal(err)
	}
	rd := newReader(t, w)
	rd.HintImage(org, len(im.shas), im.at)
	fake.recipeGets.Store(0)
	readAll(t, ctx, rd, im)
	if got := fake.recipeGets.Load(); got != 1 {
		t.Fatalf("%d recipe GETs, want 1 (block 5's own)", got)
	}
	if st := rd.BundleStats(); st.Fallbacks != 1 {
		t.Fatalf("stats %+v", st)
	}
	// Block 5 is read from its own recipe from now on, whatever drops.
	resetRecipeCache()
	fake.recipeGets.Store(0)
	if _, err := rd.Get(WithFormat(ctx, FormatChunked), org, im.shas[5].String()); err != nil {
		t.Fatal(err)
	}
	if got := fake.recipeGets.Load(); got != 1 {
		t.Fatalf("%d recipe GETs, want block 5 from its own object", got)
	}
}

// A recipe from a bundle names packs the sweep has since quarantined: the read
// of it must not copy them back (only a recipe read afresh proves a pack is
// wanted), and the block still reads, from its current recipe.
func TestBundleRecipeNeverRestoresPacks(t *testing.T) {
	ctx := context.Background()
	w, fake := newFakeStore(t)
	org := uniqueOrg(t)
	im := writeBundleImage(t, ctx, w, org, 8, 16)
	if n, err := w.PutRecipeBundles(ctx, org, len(im.shas), im.at, im.all()); err != nil || n != 1 {
		t.Fatalf("%d, %v", n, err)
	}
	// Block 1's recipe is replaced by one over other packs, and the packs of
	// the old recipe go to trash, as a compaction and a sweep do.
	old, err := w.GetRecipeFresh(ctx, org, im.shas[1].String())
	if err != nil {
		t.Fatal(err)
	}
	fresh, body := wholeRecipe(t, im.blocks[1], 96<<10)
	if err := w.PutPack(ctx, org, Sum(body), body); err != nil {
		t.Fatal(err)
	}
	if err := w.PutRecipe(ctx, org, im.shas[1].String(), fresh); err != nil {
		t.Fatal(err)
	}
	fake.mu.Lock()
	for _, p := range old.Packs() {
		k := w.key(ObjectKey(org, KindPacks, p.String()))
		fake.objs[w.key(TrashKey(org, KindPacks, p.String()))] = fake.objs[k]
		delete(fake.objs, k)
	}
	fake.mu.Unlock()
	copies := fake.copies.Load()

	rd := newReader(t, w)
	rd.HintImage(org, len(im.shas), im.at)
	got, err := rd.Get(WithFormat(ctx, FormatChunked), org, im.shas[1].String())
	if err != nil || !bytes.Equal(got, im.blocks[1]) {
		t.Fatalf("read: %v", err)
	}
	if fake.copies.Load() != copies {
		t.Fatal("a recipe from a bundle restored a quarantined pack")
	}
	for _, p := range old.Packs() {
		if len(fake.keysWith("/packs/"+p.String()[:2]+"/"+p.String())) != 0 {
			t.Fatalf("pack %s is back in the org", p)
		}
	}
}

// Bundles are derived: deleting every one of them (a sweep of them, a
// lifecycle rule) changes nothing a reader sees but its request count, and a
// recipe's own object is untouched by writing them.
func TestBundlesAreDerived(t *testing.T) {
	ctx := context.Background()
	w, fake := newFakeStore(t)
	org := uniqueOrg(t)
	im := writeBundleImage(t, ctx, w, org, 70, 17)
	recipes := fake.keysWith("/recipes/")
	packs := fake.keysWith("/packs/")
	if _, err := w.PutRecipeBundles(ctx, org, len(im.shas), im.at, im.all()); err != nil {
		t.Fatal(err)
	}
	if len(fake.keysWith("/recipes/")) != len(recipes) || len(fake.keysWith("/packs/")) != len(packs) {
		t.Fatal("writing bundles changed the recipes or packs")
	}
	for _, k := range fake.keysWith("/rbundles/") {
		fake.mu.Lock()
		delete(fake.objs, k)
		fake.mu.Unlock()
	}
	rd := newReader(t, w)
	rd.HintImage(org, len(im.shas), im.at)
	readAll(t, ctx, rd, im)
	// And the recipe objects alone rebuild them: a host with the recipes in
	// its disk cache (here, the writer's) writes the same bundle again.
	w2 := NewS3Store(S3Config{Client: w.mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
	if err := w2.SetRecipeCache(t.TempDir(), 64<<20); err != nil {
		t.Fatal(err)
	}
	for _, s := range im.shas {
		if s.IsZero() {
			continue
		}
		blob, err := w.getRecipeBlob(ctx, org, s)
		if err != nil {
			t.Fatal(err)
		}
		w2.recipeDisk.Load().put(recipeKey(org, s.String()), blob)
	}
	if n, err := w2.PutRecipeBundles(ctx, org, len(im.shas), im.at, im.all()); err != nil || n != 2 {
		t.Fatalf("rebuilt %d, %v", n, err)
	}
	rd2 := newReader(t, w)
	rd2.HintImage(org, len(im.shas), im.at)
	fake.recipeGets.Store(0)
	readAll(t, ctx, rd2, im)
	if got := fake.recipeGets.Load(); got != 0 {
		t.Fatalf("%d recipe GETs after the bundles were rebuilt from the cache", got)
	}
}

// A commit that changes a block of a group writes the group's new bundle with
// the rest of the group carried over from the bundle before it, without a
// recipe read; a writer that never read the old bundle reads it once.
func TestBundleCarriesTheRestOfItsGroup(t *testing.T) {
	ctx := context.Background()
	w, fake := newFakeStore(t)
	org := uniqueOrg(t)
	a := writeBundleImage(t, ctx, w, org, 128, 18)
	if _, err := w.PutRecipeBundles(ctx, org, len(a.shas), a.at, a.all()); err != nil {
		t.Fatal(err)
	}

	// Image b: block 70 is new content.
	r := rand.New(rand.NewPCG(99, 100))
	sha, block, _ := putRandomBlock(t, ctx, w, org, r)
	b := &bundleImage{org: org, shas: append([]SHA(nil), a.shas...), blocks: append([][]byte(nil), a.blocks...)}
	b.shas[70], _ = ParseSHA(sha)
	b.blocks[70] = block

	// A writer that has the old image's blocks named, and nothing cached.
	w2 := newReader(t, w)
	w2.HintImage(org, len(a.shas), a.at)
	// Its own write of the new recipe is in its hands (as a commit's is): it
	// has to be the one that stored it for the bundle to carry it.
	rec, err := w.GetRecipeFresh(ctx, org, sha)
	if err != nil {
		t.Fatal(err)
	}
	if err := w2.PutRecipe(ctx, org, sha, rec); err != nil {
		t.Fatal(err)
	}
	fake.recipeGets.Store(0)
	fake.bundleGets.Store(0)
	n, err := w2.PutRecipeBundles(ctx, org, len(b.shas), b.at, []int64{70})
	if err != nil || n != 1 {
		t.Fatalf("%d, %v", n, err)
	}
	if got := fake.recipeGets.Load(); got != 0 {
		t.Fatalf("writing the bundle read %d recipes", got)
	}
	if got := fake.bundleGets.Load(); got != 1 {
		t.Fatalf("%d bundle GETs, want the old bundle once", got)
	}
	// The new bundle serves its whole group.
	rd := newReader(t, w)
	rd.HintImage(org, len(b.shas), b.at)
	fake.recipeGets.Store(0)
	readAll(t, ctx, rd, b)
	if got := fake.recipeGets.Load(); got != 0 {
		t.Fatalf("%d recipe GETs reading the new image", got)
	}
	// The old image still reads from its own bundles.
	rd2 := newReader(t, w)
	rd2.HintImage(org, len(a.shas), a.at)
	fake.recipeGets.Store(0)
	readAll(t, ctx, rd2, a)
	if got := fake.recipeGets.Load(); got != 0 {
		t.Fatalf("%d recipe GETs reading the old image", got)
	}
}

// WarmRecipes fills the disk cache a group at a time.
func TestWarmRecipesFromBundles(t *testing.T) {
	ctx := context.Background()
	w, fake := newFakeStore(t)
	org := uniqueOrg(t)
	im := writeBundleImage(t, ctx, w, org, 150, 19)
	if _, err := w.PutRecipeBundles(ctx, org, len(im.shas), im.at, im.all()); err != nil {
		t.Fatal(err)
	}
	rd := newReader(t, w)
	if err := rd.SetRecipeCache(t.TempDir(), 256<<20); err != nil {
		t.Fatal(err)
	}
	rd.HintImage(org, len(im.shas), im.at)
	var shas []string
	for _, s := range im.shas {
		if !s.IsZero() {
			shas = append(shas, s.String())
		}
	}
	fake.recipeGets.Store(0)
	fake.bundleGets.Store(0)
	if got := rd.WarmRecipes(ctx, org, shas, 8); got != len(shas) {
		t.Fatalf("warmed %d of %d", got, len(shas))
	}
	if fake.recipeGets.Load() != 0 || fake.bundleGets.Load() != 3 {
		t.Fatalf("recipe GETs %d, bundle GETs %d", fake.recipeGets.Load(), fake.bundleGets.Load())
	}
	resetRecipeCache()
	readAll(t, ctx, rd, im)
	if fake.recipeGets.Load() != 0 || fake.bundleGets.Load() != 3 {
		t.Fatalf("a read after the warm made requests: recipes %d, bundles %d", fake.recipeGets.Load(), fake.bundleGets.Load())
	}
}

// A recipe rewritten by this store is not taken from an older bundle until a
// bundle with the new one is written.
func TestBundleDistrustsRewrittenRecipe(t *testing.T) {
	ctx := context.Background()
	w, fake := newFakeStore(t)
	org := uniqueOrg(t)
	im := writeBundleImage(t, ctx, w, org, 8, 20)
	if _, err := w.PutRecipeBundles(ctx, org, len(im.shas), im.at, im.all()); err != nil {
		t.Fatal(err)
	}
	rd := newReader(t, w)
	rd.HintImage(org, len(im.shas), im.at)
	fresh, body := wholeRecipe(t, im.blocks[1], 128<<10)
	if err := rd.PutPack(ctx, org, Sum(body), body); err != nil {
		t.Fatal(err)
	}
	if err := rd.PutRecipe(ctx, org, im.shas[1].String(), fresh); err != nil {
		t.Fatal(err)
	}
	resetRecipeCache()
	fake.recipeGets.Store(0)
	readAll(t, ctx, rd, im)
	if got := fake.recipeGets.Load(); got != 1 {
		t.Fatalf("%d recipe GETs, want the rewritten block's (1)", got)
	}
}

// Readers, a rewrite and a bundle write at once: every block reads right.
func TestBundlesConcurrentRace(t *testing.T) {
	ctx := context.Background()
	w, _ := newFakeStore(t)
	org := uniqueOrg(t)
	im := writeBundleImage(t, ctx, w, org, 140, 21)
	if _, err := w.PutRecipeBundles(ctx, org, len(im.shas), im.at, im.all()); err != nil {
		t.Fatal(err)
	}
	rd := newReader(t, w)
	if err := rd.SetRecipeCache(t.TempDir(), 128<<20); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for g := 0; g < 6; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			rd.HintImage(org, len(im.shas), im.at)
			readAll(t, ctx, rd, im)
		}()
	}
	wg.Add(2)
	go func() {
		defer wg.Done()
		var shas []string
		for _, s := range im.shas {
			if !s.IsZero() {
				shas = append(shas, s.String())
			}
		}
		rd.WarmRecipes(ctx, org, shas, 4)
	}()
	go func() {
		defer wg.Done()
		fresh, body := wholeRecipe(t, im.blocks[2], 200<<10)
		_ = rd.PutPack(ctx, org, Sum(body), body)
		_ = rd.PutRecipe(ctx, org, im.shas[2].String(), fresh)
		_, _ = rd.PutRecipeBundles(ctx, org, len(im.shas), im.at, []int64{2})
	}()
	wg.Wait()
}

// A host asked to bundle with nothing it can carry writes no bundle.
func TestPutRecipeBundlesWritesNothingWithoutRecipes(t *testing.T) {
	ctx := context.Background()
	w, fake := newFakeStore(t)
	org := uniqueOrg(t)
	im := writeBundleImage(t, ctx, w, org, 10, 22)
	rd := newReader(t, w)
	n, err := rd.PutRecipeBundles(ctx, org, len(im.shas), im.at, im.all())
	if err != nil || n != 0 {
		t.Fatalf("%d, %v", n, err)
	}
	if len(fake.keysWith("/rbundles/")) != 0 {
		t.Fatal("a bundle was written")
	}
}

func TestBundleSizeCap(t *testing.T) {
	ctx := context.Background()
	w, fake := newFakeStore(t)
	org := uniqueOrg(t)
	var shas []SHA
	// 20 recipes of 400 KiB each would be 8 MiB; the bundle stops at its cap.
	for i := 0; i < 20; i++ {
		blob := bytes.Repeat([]byte{byte(i + 1)}, 400<<10)
		s := Sum(blob)
		shas = append(shas, s)
		w.bundles.noteRecent(org, s, blob)
	}
	at := func(i int) [32]byte { return shas[i] }
	if n, err := w.PutRecipeBundles(ctx, org, len(shas), at, []int64{0}); err != nil || n != 1 {
		t.Fatalf("%d, %v", n, err)
	}
	k := fake.keysWith("/rbundles/")
	fake.mu.Lock()
	size := len(fake.objs[k[0]])
	fake.mu.Unlock()
	if size > maxBundleBytes+64<<10 {
		t.Fatalf("bundle of %d bytes past its cap", size)
	}
}

func waitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for i := 0; i < 400; i++ {
		if ok() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// A volume written before bundles (or whose bundles were dropped) is bundled
// by the first reader that reads a group's recipes one by one, and extended
// by the readers that find recipes missing from it.
func TestBundlesFilledByReaders(t *testing.T) {
	oldEvery, oldDelay := bundleFillEvery.Load(), bundleFillDelay.Load()
	bundleFillEvery.Store(0)
	bundleFillDelay.Store(int64(20 * time.Millisecond))
	t.Cleanup(func() { bundleFillEvery.Store(oldEvery); bundleFillDelay.Store(oldDelay) })
	ctx := context.Background()
	w, fake := newFakeStore(t)
	org := uniqueOrg(t)
	im := writeBundleImage(t, ctx, w, org, 64, 31)

	rd := newReader(t, w)
	rd.HintImage(org, len(im.shas), im.at)
	var first, rest []int
	for i, s := range im.shas {
		if s.IsZero() {
			continue
		}
		if len(first) < 20 {
			first = append(first, i)
		} else {
			rest = append(rest, i)
		}
	}
	read := func(idx []int) {
		for _, i := range idx {
			got, err := rd.Get(WithFormat(ctx, FormatChunked), org, im.shas[i].String())
			if err != nil || !bytes.Equal(got, im.blocks[i]) {
				t.Fatalf("block %d: %v", i, err)
			}
		}
	}
	read(first)
	waitFor(t, "the first fill", func() bool { return rd.BundleStats().Fills >= 1 })
	read(rest) // misses in the bundle the first fill wrote
	waitFor(t, "the second fill", func() bool { return rd.BundleStats().Fills >= 2 })

	// The bundle holds what was read before its last fill: all but the tail of
	// the last reads, and that tail has no fixed size. Measured over 15 runs: a
	// fresh reader made 0-3 recipe GETs in 13 and 15 and 17 in the others, and a
	// bound of 12 failed three Dev host rolls on 2026-11-05. What holds is the
	// rule: a reader that misses at least bundleFillMin recipes fills them
	// itself, so the readers converge (after the run of 17, the next made 0).
	var got int64
	for round := 0; round < 4; round++ {
		fresh := newReader(t, w)
		fresh.HintImage(org, len(im.shas), im.at)
		fake.recipeGets.Store(0)
		readAll(t, ctx, fresh, im)
		got = fake.recipeGets.Load()
		// The first fill ran after 20 reads, so it holds at least bundleFillMin
		// of the 55: more GETs than that leaves means the fills bundled nothing.
		if round == 0 && got > 55-bundleFillMin {
			t.Fatalf("%d recipe GETs of 55 blocks: the readers' fills bundled nothing", got)
		}
		if got < bundleFillMin {
			return
		}
		waitFor(t, "a later reader's fill", func() bool { return fresh.BundleStats().Fills >= 1 })
	}
	t.Fatalf("%d recipe GETs of 55 blocks after the readers filled the bundle: they did not converge", got)
}

// A hint that skips the holes names the same groups as one that visits every
// group of the image, and visits only the groups that hold blocks.
func TestHintImageSparseNamesWhatTheWholeWalkNames(t *testing.T) {
	const n = 1 << 20 // 1 TiB of 1 MiB blocks
	shas := make([]SHA, n)
	r := rand.New(rand.NewPCG(9, 10))
	for k := 0; k < 300; k++ {
		i := r.IntN(n)
		shas[i][0], shas[i][1], shas[i][2] = byte(k), byte(k>>8), 1
	}
	at := func(i int) [32]byte { return shas[i] }
	next := func(i int) int {
		for ; i < n; i++ {
			if !shas[i].IsZero() {
				return i
			}
		}
		return n
	}
	whole, sparse := newFakeStoreOnly(t), newFakeStoreOnly(t)
	whole.HintImage("org", n, at)
	var visits int
	sparse.HintImageSparse("org", n, func(i int) [32]byte { visits++; return at(i) }, next)
	if len(whole.bundles.of) != len(sparse.bundles.of) || len(whole.bundles.of) == 0 {
		t.Fatalf("whole walk hinted %d blocks, sparse %d", len(whole.bundles.of), len(sparse.bundles.of))
	}
	for k, g := range whole.bundles.of {
		if h := sparse.bundles.of[k]; h == nil || h.key != g.key {
			t.Fatalf("block %x: sparse hint differs", k.sha[:4])
		}
	}
	if visits > 300*BundleBlocks {
		t.Fatalf("sparse walk read %d blocks", visits)
	}
}

func newFakeStoreOnly(t *testing.T) *S3Store {
	st, _ := newFakeStore(t)
	return st
}
