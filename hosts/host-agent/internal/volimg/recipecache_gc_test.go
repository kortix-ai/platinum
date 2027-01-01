package volimg

import (
	"bytes"
	"context"
	"math/rand/v2"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// repack builds a recipe for block over fixed 64 KiB chunks packed per to a
// pack: the same block as another packing of it, in other packs.
func repack(t *testing.T, block []byte, per int) (*Recipe, [][]byte) {
	t.Helper()
	const cs = 64 << 10
	rec := &Recipe{}
	var bodies [][]byte
	pb := newPackBuilder(1 << 20)
	var pending []int
	for at := 0; at < len(block); at += cs {
		raw := block[at : at+cs]
		sha := Sum(raw)
		pb.Add(sha, raw)
		rec.Chunks = append(rec.Chunks, ChunkRef{Sha: sha, Raw: uint32(len(raw))})
		pending = append(pending, len(rec.Chunks)-1)
		rec.Spans = append(rec.Spans, RecipeSpan{Off: uint32(at), Len: cs, Chunk: uint32(len(rec.Chunks) - 1)})
		if len(pending) == per {
			bodies = append(bodies, finishInto(rec, pb, pending))
			pb, pending = newPackBuilder(1<<20), nil
		}
	}
	if len(pending) > 0 {
		bodies = append(bodies, finishInto(rec, pb, pending))
	}
	if err := rec.Validate(); err != nil {
		t.Fatal(err)
	}
	return rec, bodies
}

func (f *fakeS3) toTrash(org string, kind Kind, name string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	from, to := "vol/"+ObjectKey(org, kind, name), "vol/"+TrashKey(org, kind, name)
	f.objs[to] = f.objs[from]
	f.mod[to] = f.mod[from]
	delete(f.objs, from)
}

func (f *fakeS3) has(key string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.objs[key]
	return ok
}

// A recipe a cache holds is a hint: the pack it names may have been
// quarantined because the current recipe no longer wants it, and a read
// through the hint must not put it back. The read gets the block from the
// current recipe's packs instead.
func TestCachedRecipeDoesNotRestoreQuarantinedPack(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	org := uniqueOrg(t)
	r := rand.New(rand.NewPCG(71, 72))
	block := make([]byte, BlockSize)
	for i := range block {
		block[i] = byte(r.Uint32())
	}
	sha := Sum(block).String()

	oldRec, oldBodies := repack(t, block, 4)
	for _, b := range oldBodies {
		if err := st.PutPack(ctx, org, Sum(b), b); err != nil {
			t.Fatal(err)
		}
	}
	if err := st.PutRecipe(ctx, org, sha, oldRec); err != nil {
		t.Fatal(err)
	}
	oldBlob := Encode(EncodeRecipe(oldRec))

	// A compaction repacks the block and the sweep quarantines the old packs.
	newRec, newBodies := repack(t, block, 5)
	for _, b := range newBodies {
		if err := st.PutPack(ctx, org, Sum(b), b); err != nil {
			t.Fatal(err)
		}
	}
	if err := st.PutRecipe(ctx, org, sha, newRec); err != nil {
		t.Fatal(err)
	}
	for _, b := range oldBodies {
		fake.toTrash(org, KindPacks, Sum(b).String())
	}

	// A host that cached the old recipe on disk before all that.
	st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
	if err := st2.SetRecipeCache(t.TempDir(), 64<<20); err != nil {
		t.Fatal(err)
	}
	recipeCache = newCountLRU[*Recipe](8192)
	st2.recipeDisk.Load().put(recipeKey(org, sha), oldBlob)

	got, err := st2.Get(WithFormat(ctx, FormatChunked), org, sha)
	if err != nil || !bytes.Equal(got, block) {
		t.Fatalf("read through a stale cached recipe: %v", err)
	}
	for _, b := range oldBodies {
		if fake.has("vol/" + ObjectKey(org, KindPacks, Sum(b).String())) {
			t.Fatal("a read through a cached recipe restored a quarantined pack")
		}
	}
	// And the batch path, which reads cached recipes too.
	st2.recipeDisk.Load().put(recipeKey(org, sha), oldBlob)
	recipeCache = newCountLRU[*Recipe](8192)
	var mu sync.Mutex
	var gotB []byte
	var errB error
	st2.GetBlocks(WithFormat(ctx, FormatChunked), org, []string{sha, sha}, func(i int, raw []byte, err error) {
		mu.Lock()
		defer mu.Unlock()
		gotB, errB = raw, err
	})
	if errB != nil || !bytes.Equal(gotB, block) {
		t.Fatalf("batch through a stale cached recipe: %v", errB)
	}
	for _, b := range oldBodies {
		if fake.has("vol/" + ObjectKey(org, KindPacks, Sum(b).String())) {
			t.Fatal("a batch read through a cached recipe restored a quarantined pack")
		}
	}
}

// A pack the current recipe still names is put back when a read finds it
// quarantined, though the recipe came from the disk cache: only the extra
// recipe read of the fresh copy separates it from a stale hint.
func TestCachedRecipeStillRestoresWantedPack(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	org := uniqueOrg(t)
	r := rand.New(rand.NewPCG(73, 74))
	sha, block, rec := putRandomBlock(t, ctx, st, org, r)

	st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
	if err := st2.SetRecipeCache(t.TempDir(), 64<<20); err != nil {
		t.Fatal(err)
	}
	recipeCache = newCountLRU[*Recipe](8192)
	if _, err := st2.GetRecipe(ctx, org, sha); err != nil { // cached
		t.Fatal(err)
	}
	for _, p := range rec.Packs() {
		fake.toTrash(org, KindPacks, p.String())
	}
	got, err := st2.Get(WithFormat(ctx, FormatChunked), org, sha)
	if err != nil || !bytes.Equal(got, block) {
		t.Fatalf("read of a wanted, quarantined pack: %v", err)
	}
	for _, p := range rec.Packs() {
		if !fake.has("vol/" + ObjectKey(org, KindPacks, p.String())) {
			t.Fatal("a pack the current recipe names was not restored")
		}
	}
}

// One block with a missing pack in a batch does not take its neighbours with
// it, and the ranges of the others are not read twice.
func TestGetBlocksSalvagesTheRest(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	org := uniqueOrg(t)
	r := rand.New(rand.NewPCG(75, 76))
	var shas []string
	blocks := map[string][]byte{}
	var recs []*Recipe
	for i := 0; i < 5; i++ {
		sha, b, rec := putRandomBlock(t, ctx, st, org, r)
		shas = append(shas, sha)
		blocks[sha] = b
		recs = append(recs, rec)
	}
	// Block 2's packs are gone for good.
	for _, p := range recs[2].Packs() {
		fake.mu.Lock()
		delete(fake.objs, "vol/"+ObjectKey(org, KindPacks, p.String()))
		fake.mu.Unlock()
	}
	st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 8, BlockCache: -1})
	recipeCache = newCountLRU[*Recipe](8192)
	var mu sync.Mutex
	errs := map[int]error{}
	got := map[int][]byte{}
	st2.GetBlocks(WithFormat(ctx, FormatChunked), org, shas, func(i int, raw []byte, err error) {
		mu.Lock()
		defer mu.Unlock()
		errs[i], got[i] = err, raw
	})
	for i, sha := range shas {
		if i == 2 {
			if errs[i] == nil {
				t.Fatal("a block with no pack was assembled")
			}
			continue
		}
		if errs[i] != nil || !bytes.Equal(got[i], blocks[sha]) {
			t.Fatalf("block %d: %v", i, errs[i])
		}
	}
}

// A recipe the disk cache holds that no read used for a day is not kept past
// a restart.
func TestRecipeDiskExpiresUnusedEntries(t *testing.T) {
	dir := t.TempDir()
	d, err := openRecipeDisk(dir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	d.put("org/old", []byte("old"))
	d.put("org/new", []byte("new"))
	old := time.Now().Add(-recipeDiskTTL - time.Hour)
	if err := os.Chtimes(filepath.Join(dir, "org", "old"), old, old); err != nil {
		t.Fatal(err)
	}
	d2, err := openRecipeDisk(dir, 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := d2.get("org/old"); ok {
		t.Fatal("an entry unused for longer than the TTL survived the restart")
	}
	if _, ok := d2.get("org/new"); !ok {
		t.Fatal("a fresh entry was dropped")
	}
	if _, err := os.Stat(filepath.Join(dir, "org", "old")); err == nil {
		t.Fatal("the expired file was kept on disk")
	}
}

// has() is a use: an entry a prefetch skips as already held outlives the ones
// it inserts, and a use is what orders the entries after a restart.
func TestRecipeDiskHasTouches(t *testing.T) {
	dir := t.TempDir()
	d, err := openRecipeDisk(dir, 1000)
	if err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"org/a", "org/b", "org/c", "org/d", "org/e"} {
		d.put(k, bytes.Repeat([]byte{1}, 200))
	}
	// org/a is the oldest; a prefetch sees it held.
	if !d.has("org/a") {
		t.Fatal("missing")
	}
	d.put("org/f", bytes.Repeat([]byte{1}, 200)) // evicts the least recently used
	if !d.has("org/a") {
		t.Fatal("an entry the prefetch touched was evicted first")
	}
	if d.has("org/b") {
		t.Fatal("the least recently used entry survived")
	}

	// Across a restart the order is the use order, not the write order.
	d3, _ := openRecipeDisk(t.TempDir(), 1000)
	d3.put("org/x", bytes.Repeat([]byte{1}, 200))
	d3.put("org/y", bytes.Repeat([]byte{1}, 200))
	time.Sleep(10 * time.Millisecond)
	d3.mu.Lock()
	it := d3.items["org/x"].Value.(recipeDiskItem)
	it.touched = time.Time{} // as if the last write-back were long ago
	d3.items["org/x"].Value = it
	d3.mu.Unlock()
	d3.get("org/x")
	d4, err := openRecipeDisk(d3.dir, 250)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := d4.items["org/x"]; !ok || len(d4.items) != 1 {
		t.Fatalf("after a restart the least recently used entry should go: %v", d4.items)
	}
}

// A warm stops at its share of the cache and does not ask again for blocks
// that have no recipe.
func TestWarmRecipesBoundedAndRemembersAbsent(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	org := uniqueOrg(t)
	r := rand.New(rand.NewPCG(77, 78))
	var shas []string
	for i := 0; i < 40; i++ {
		sha, _, _ := putRandomBlock(t, ctx, st, org, r)
		shas = append(shas, sha)
	}
	st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 8, BlockCache: -1})
	// A cache whose eighth is about two recipes.
	if err := st2.SetRecipeCache(t.TempDir(), 16*int64(len(Encode(EncodeRecipe(mustRecipe(t, ctx, st, org, shas[0])))))); err != nil {
		t.Fatal(err)
	}
	recipeCache = newCountLRU[*Recipe](8192)
	before := fake.recipeGets.Load()
	n := st2.WarmRecipes(ctx, org, shas, 1)
	if n == 0 || n > 4 {
		t.Fatalf("a warm with a small share fetched %d of 40 recipes", n)
	}
	if got := fake.recipeGets.Load() - before; got > 4 {
		t.Fatalf("%d recipe GETs", got)
	}

	// Absent blocks: asked once.
	st3 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 8, BlockCache: -1})
	if err := st3.SetRecipeCache(t.TempDir(), 64<<20); err != nil {
		t.Fatal(err)
	}
	none := []string{Sum([]byte("a")).String(), Sum([]byte("b")).String()}
	before = fake.recipeGets.Load()
	st3.WarmRecipes(ctx, org, none, 2)
	first := fake.recipeGets.Load() - before
	st3.WarmRecipes(ctx, org, none, 2)
	if again := fake.recipeGets.Load() - before - first; again != 0 {
		t.Fatalf("a warm asked %d more times for blocks with no recipe", again)
	}
}

func mustRecipe(t *testing.T, ctx context.Context, st *S3Store, org, sha string) *Recipe {
	t.Helper()
	rec, err := st.GetRecipe(ctx, org, sha)
	if err != nil {
		t.Fatal(err)
	}
	return rec
}

// A recipe read that was in flight when the recipe was written is not kept:
// it may hold the old one.
func TestStaleRecipeFlightNotKept(t *testing.T) {
	ctx := context.Background()
	st, _ := newFakeStore(t)
	org := uniqueOrg(t)
	r := rand.New(rand.NewPCG(79, 80))
	sha, _, _ := putRandomBlock(t, ctx, st, org, r)
	st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
	if err := st2.SetRecipeCache(t.TempDir(), 64<<20); err != nil {
		t.Fatal(err)
	}
	recipeCache = newCountLRU[*Recipe](8192)
	want, _ := ParseSHA(sha)
	k := recipeKey(org, sha)

	f := &recipeFlight{done: make(chan struct{})}
	st2.recipeMu.Lock()
	st2.recipeFlight = map[string]*recipeFlight{k: f}
	st2.recipeMu.Unlock()
	st2.ForgetRecipe(org, sha) // the write (or a forget) lands mid-read
	if _, err := st2.fetchRecipe(ctx, org, sha, want, f, true); err != nil {
		t.Fatal(err)
	}
	if st2.HasRecipe(org, sha) {
		t.Fatal("a read that went stale was kept")
	}
	st2.recipeMu.Lock()
	n := len(st2.recipeFlight)
	st2.recipeMu.Unlock()
	if n != 0 {
		t.Fatal("a stale flight stayed where the next read would join it")
	}
	// A current one is.
	f2 := &recipeFlight{done: make(chan struct{})}
	if _, err := st2.fetchRecipe(ctx, org, sha, want, f2, true); err != nil {
		t.Fatal(err)
	}
	if !st2.HasRecipe(org, sha) {
		t.Fatal("a current read was not kept")
	}
}

func TestMemBudget(t *testing.T) {
	b := newMemBudget(100)
	ctx := context.Background()
	rel1, err := b.acquire(ctx, 60)
	if err != nil {
		t.Fatal(err)
	}
	got := make(chan func())
	go func() {
		rel, _ := b.acquire(ctx, 60)
		got <- rel
	}()
	select {
	case <-got:
		t.Fatal("acquired past the budget")
	case <-time.After(50 * time.Millisecond):
	}
	rel1()
	select {
	case rel := <-got:
		rel()
	case <-time.After(2 * time.Second):
		t.Fatal("waiter not woken by a release")
	}
	// More than the whole budget is clamped, not stuck.
	rel, err := b.acquire(ctx, 1000)
	if err != nil {
		t.Fatal(err)
	}
	cctx, cancel := context.WithTimeout(ctx, 30*time.Millisecond)
	defer cancel()
	if _, err := b.acquire(cctx, 1); err == nil {
		t.Fatal("acquired while the budget is held")
	}
	rel()
	rel() // idempotent
	if b.used != 0 {
		t.Fatalf("used = %d", b.used)
	}
}

// A commit's base recipe is read from the store, never from a cache: a
// stale disk recipe (another host rewrote the block's layout) would put
// references to a pack nothing claims into the new recipe.
func TestGetRecipeFreshBypassesCaches(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	org := uniqueOrg(t)
	r := rand.New(rand.NewPCG(91, 92))
	sha, _, truth := putRandomBlock(t, ctx, st, org, r)
	_, _, other := putRandomBlock(t, ctx, st, org, r)

	st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
	if err := st2.SetRecipeCache(t.TempDir(), 64<<20); err != nil {
		t.Fatal(err)
	}
	recipeCache = newCountLRU[*Recipe](8192)
	// The disk holds a recipe the store no longer has under sha.
	st2.recipeDisk.Load().put(recipeKey(org, sha), Encode(EncodeRecipe(other)))
	stale, err := st2.GetRecipe(ctx, org, sha)
	if err != nil || len(stale.Chunks) != len(other.Chunks) || stale.Chunks[0] != other.Chunks[0] {
		t.Fatalf("setup: the cached read did not return the planted recipe (%v)", err)
	}
	recipeCache = newCountLRU[*Recipe](8192)
	before := fake.recipeGets.Load()
	var fs FreshRecipeStore = st2
	got, err := fs.GetRecipeFresh(ctx, org, sha)
	if err != nil {
		t.Fatal(err)
	}
	if fake.recipeGets.Load() != before+1 {
		t.Fatal("a fresh read did not go to the store")
	}
	if len(got.Chunks) != len(truth.Chunks) || got.Chunks[0] != truth.Chunks[0] {
		t.Fatal("a fresh read returned a cached recipe")
	}
	if _, ok := recipeCache.get(recipeKey(org, sha)); ok {
		t.Fatal("a fresh read was kept in the memory cache")
	}
}
