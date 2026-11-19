package volimg

import (
	"bytes"
	"context"
	"math/rand/v2"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

// A host that restarted, or a new store over the same directory, reads a
// block whose recipe it cached with no recipe GET.
func TestRecipeDiskCacheSurvivesRestart(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	org := uniqueOrg(t)
	dir := t.TempDir()
	r := rand.New(rand.NewPCG(51, 52))
	sha, block, _ := putRandomBlock(t, ctx, st, org, r)

	st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
	if err := st2.SetRecipeCache(dir, 64<<20); err != nil {
		t.Fatal(err)
	}
	recipeCache = newCountLRU[*Recipe](8192)
	if got, err := st2.Get(WithFormat(ctx, FormatChunked), org, sha); err != nil || !bytes.Equal(got, block) {
		t.Fatalf("first read: %v", err)
	}
	if n := fake.recipeGets.Load(); n != 1 {
		t.Fatalf("recipe GETs = %d, want 1", n)
	}

	// "Restart": no memory cache, a new store over the same directory.
	recipeCache = newCountLRU[*Recipe](8192)
	st3 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
	if err := st3.SetRecipeCache(dir, 64<<20); err != nil {
		t.Fatal(err)
	}
	if got, err := st3.Get(WithFormat(ctx, FormatChunked), org, sha); err != nil || !bytes.Equal(got, block) {
		t.Fatalf("read after restart: %v", err)
	}
	if n := fake.recipeGets.Load(); n != 1 {
		t.Fatalf("recipe GETs after restart = %d, want still 1", n)
	}
}

// A disk recipe that no longer assembles the block (a later write replaced
// it) is dropped and read again once.
func TestRecipeDiskCacheStaleEntryRefetched(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	org := uniqueOrg(t)
	dir := t.TempDir()
	r := rand.New(rand.NewPCG(53, 54))
	sha, block, _ := putRandomBlock(t, ctx, st, org, r)
	_, _, other := putRandomBlock(t, ctx, st, org, r)

	st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
	if err := st2.SetRecipeCache(dir, 64<<20); err != nil {
		t.Fatal(err)
	}
	recipeCache = newCountLRU[*Recipe](8192)
	// Plant another block's recipe under sha, as a replaced recipe would be.
	st2.recipeDisk.Load().put(recipeKey(org, sha), Encode(EncodeRecipe(other)))
	got, err := st2.Get(WithFormat(ctx, FormatChunked), org, sha)
	if err != nil || !bytes.Equal(got, block) {
		t.Fatalf("read through a stale disk recipe: %v", err)
	}
	if n := fake.recipeGets.Load(); n != 1 {
		t.Fatalf("recipe GETs = %d, want 1 (the refetch)", n)
	}
	// And the fresh recipe is what is cached now.
	recipeCache = newCountLRU[*Recipe](8192)
	if got, err := st2.Get(WithFormat(ctx, FormatChunked), org, sha); err != nil || !bytes.Equal(got, block) {
		t.Fatalf("read after refetch: %v", err)
	}
	if n := fake.recipeGets.Load(); n != 1 {
		t.Fatalf("recipe GETs = %d, want 1", n)
	}
}

func TestRecipeDiskCacheBoundAndReopen(t *testing.T) {
	dir := t.TempDir()
	d, err := openRecipeDisk(dir, 1000)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 10; i++ {
		d.put("org/"+string(rune('a'+i)), bytes.Repeat([]byte{byte(i)}, 200))
	}
	if d.size > 1000 || len(d.items) != 5 {
		t.Fatalf("size %d, %d items; want <= 1000 and 5", d.size, len(d.items))
	}
	if _, ok := d.get("org/a"); ok {
		t.Fatal("oldest entry should be evicted")
	}
	if b, ok := d.get("org/j"); !ok || len(b) != 200 {
		t.Fatal("newest entry missing")
	}
	_ = os.WriteFile(filepath.Join(dir, "org", "x.1.tmp"), []byte("junk"), 0o600)
	d2, err := openRecipeDisk(dir, 400)
	if err != nil {
		t.Fatal(err)
	}
	if d2.size > 400 || len(d2.items) != 2 {
		t.Fatalf("reopened: size %d, %d items; want <= 400 and 2", d2.size, len(d2.items))
	}
	if _, err := os.Stat(filepath.Join(dir, "org", "x.1.tmp")); err == nil {
		t.Fatal("tmp file kept")
	}
}

// WarmRecipes puts recipes on disk without filling the memory cache, and a
// block with no recipe is skipped.
func TestWarmRecipes(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	org := uniqueOrg(t)
	r := rand.New(rand.NewPCG(59, 60))
	var shas []string
	for i := 0; i < 5; i++ {
		sha, _, _ := putRandomBlock(t, ctx, st, org, r)
		shas = append(shas, sha)
	}
	shas = append(shas, Sum([]byte("none")).String())
	st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 8, BlockCache: -1})
	if err := st2.SetRecipeCache(t.TempDir(), 64<<20); err != nil {
		t.Fatal(err)
	}
	recipeCache = newCountLRU[*Recipe](8192)
	before := fake.recipeGets.Load()
	if n := st2.WarmRecipes(ctx, org, shas, 4); n != 5 {
		t.Fatalf("warmed %d, want 5", n)
	}
	if n := st2.WarmRecipes(ctx, org, shas[:5], 4); n != 0 {
		t.Fatalf("second warm fetched %d", n)
	}
	if _, ok := recipeCache.get(recipeKey(org, shas[0])); ok {
		t.Fatal("warm filled the memory cache")
	}
	mid := fake.recipeGets.Load()
	if _, err := st2.GetRecipe(ctx, org, shas[0]); err != nil {
		t.Fatal(err)
	}
	if fake.recipeGets.Load() != mid || mid <= before {
		t.Fatal("a warmed recipe was read from S3")
	}
}

// GetBlocks assembles several blocks with their chunks read together, and a
// block with no recipe fails alone.
func TestGetBlocksBatch(t *testing.T) {
	ctx := context.Background()
	st, _ := newFakeStore(t)
	org := uniqueOrg(t)
	r := rand.New(rand.NewPCG(55, 56))
	var shas []string
	blocks := map[string][]byte{}
	for i := 0; i < 6; i++ {
		sha, b, _ := putRandomBlock(t, ctx, st, org, r)
		shas = append(shas, sha)
		blocks[sha] = b
	}
	shas = append(shas, Sum([]byte("none")).String())
	recipeCache = newCountLRU[*Recipe](8192)
	st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 8, BlockCache: -1})
	var mu sync.Mutex
	got := map[int][]byte{}
	errs := map[int]error{}
	st2.GetBlocks(WithFormat(ctx, FormatChunked), org, shas, func(i int, raw []byte, err error) {
		mu.Lock()
		defer mu.Unlock()
		got[i], errs[i] = raw, err
	})
	for i, sha := range shas[:6] {
		if errs[i] != nil || !bytes.Equal(got[i], blocks[sha]) {
			t.Fatalf("block %d: %v", i, errs[i])
		}
	}
	if errs[6] == nil {
		t.Fatal("a block with no recipe was assembled")
	}
	if len(errs) != 7 {
		t.Fatalf("done called %d times, want 7", len(errs))
	}
}

func TestGetBlocksMem(t *testing.T) {
	ctx := context.Background()
	m := NewMemStore()
	org := "org-batch-mem"
	r := rand.New(rand.NewPCG(57, 58))
	var shas []string
	blocks := map[string][]byte{}
	for i := 0; i < 4; i++ {
		sha, b, _ := putRandomBlock(t, ctx, m, org, r)
		shas = append(shas, sha)
		blocks[sha] = b
	}
	var mu sync.Mutex
	n := 0
	m.GetBlocks(ctx, org, shas, func(i int, raw []byte, err error) {
		mu.Lock()
		defer mu.Unlock()
		n++
		if err != nil || !bytes.Equal(raw, blocks[shas[i]]) {
			t.Errorf("block %d: %v", i, err)
		}
	})
	if n != 4 {
		t.Fatalf("done %d times", n)
	}
}
