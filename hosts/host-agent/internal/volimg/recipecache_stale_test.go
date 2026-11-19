package volimg

import (
	"bytes"
	"context"
	"testing"
)

// cachingStore serves recipes through recipeCache as S3Store.GetRecipe does.
type cachingStore struct {
	*MemStore
	recipeGets int
}

func (c *cachingStore) GetRecipe(ctx context.Context, org, sha string) (*Recipe, error) {
	if r, ok := recipeCache.get(recipeKey(org, sha)); ok {
		return r, nil
	}
	c.recipeGets++
	r, err := c.MemStore.GetRecipe(ctx, org, sha)
	if err == nil {
		recipeCache.put(recipeKey(org, sha), r)
	}
	return r, err
}

// A cached recipe naming a pack that compaction replaced is read again once.
func TestAssembleBlockRetriesStaleCachedRecipe(t *testing.T) {
	ctx := context.Background()
	org := "org-stale-recipe"
	st := &cachingStore{MemStore: NewMemStore()}
	raw := cdcData(77, BlockSize)
	sha := Sum(raw)

	// storePack stores raw (and filler, to give the pack a name of its own)
	// in a pack and returns raw's ref.
	storePack := func(filler byte) ChunkRef {
		pb := NewPackBuilder()
		pb.Add(sha, raw)
		pb.Add(Sum([]byte{filler}), []byte{filler})
		body, psha, refs := pb.Finish()
		if err := st.PutPack(ctx, org, psha, body); err != nil {
			t.Fatal(err)
		}
		return refs[0]
	}
	r1, r2 := storePack(1), storePack(2)
	if r1.Pack == r2.Pack {
		t.Fatal("packs should differ")
	}
	rec := func(r ChunkRef) *Recipe {
		return &Recipe{Chunks: []ChunkRef{r}, Spans: []RecipeSpan{{Off: 0, Len: BlockSize, Chunk: 0}}}
	}
	if err := st.PutRecipe(ctx, org, sha.String(), rec(r1)); err != nil {
		t.Fatal(err)
	}
	got, err := assembleBlock(ctx, st, org, sha.String())
	if err != nil || !bytes.Equal(got, raw) {
		t.Fatalf("first read: %v", err)
	}
	if _, ok := recipeCache.get(recipeKey(org, sha.String())); !ok {
		t.Fatal("recipe was not cached")
	}
	// Compaction moves the block: recipe now names P2, P1 is gone.
	if err := st.PutRecipe(ctx, org, sha.String(), rec(r2)); err != nil {
		t.Fatal(err)
	}
	st.Delete(ObjectKey(org, KindPacks, r1.Pack.String()))
	got, err = assembleBlock(ctx, st, org, sha.String())
	if err != nil || !bytes.Equal(got, raw) {
		t.Fatalf("read through a stale cached recipe: %v", err)
	}
	// A genuinely missing block still fails (one retry, then the error).
	st.Delete(ObjectKey(org, KindPacks, r2.Pack.String()))
	if _, err := assembleBlock(ctx, st, org, sha.String()); err == nil {
		t.Fatal("expected an error with every pack gone")
	}
}
