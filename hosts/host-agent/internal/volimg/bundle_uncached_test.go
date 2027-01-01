package volimg

import (
	"bytes"
	"context"
	"testing"
)

// evictingStore drops a recipe from the memory cache right after it is primed
// from a bundle, as another read's insert may between the prime and the
// lookup: the read then finds nothing cached and reads the recipe again.
type evictingStore struct{ *S3Store }

func (e evictingStore) PrimeRecipe(ctx context.Context, org, sha string) {
	e.S3Store.PrimeRecipe(ctx, org, sha)
	recipeCache.del(recipeKey(org, sha))
}

// A bundle's recipe read when the cache has let go of it is still a hint: its
// block reads without restoring quarantined packs.
func TestBundleRecipeUncachedNeverRestoresPacks(t *testing.T) {
	ctx := context.Background()
	w, fake := newFakeStore(t)
	org := uniqueOrg(t)
	im := writeBundleImage(t, ctx, w, org, 8, 26)
	if n, err := w.PutRecipeBundles(ctx, org, len(im.shas), im.at, im.all()); err != nil || n != 1 {
		t.Fatalf("%d, %v", n, err)
	}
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
	got, err := assembleBlock(WithFormat(ctx, FormatChunked), evictingStore{rd}, org, im.shas[1].String())
	if err != nil || !bytes.Equal(got, im.blocks[1]) {
		t.Fatalf("read: %v", err)
	}
	if fake.copies.Load() != copies {
		t.Fatal("an uncached recipe from a bundle restored a quarantined pack")
	}
	for _, p := range old.Packs() {
		if len(fake.keysWith("/packs/"+p.String()[:2]+"/"+p.String())) != 0 {
			t.Fatalf("pack %s is back in the org", p)
		}
	}
}

// A bundle's recipe that does not assemble its block, read when the cache has
// let go of it, is dropped and the block's own recipe is read: no error.
func TestBundleRecipeUncachedFallsBack(t *testing.T) {
	ctx := context.Background()
	w, fake := newFakeStore(t)
	org := uniqueOrg(t)
	im := writeBundleImage(t, ctx, w, org, 16, 27)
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
	got, err := assembleBlock(WithFormat(ctx, FormatChunked), evictingStore{rd}, org, im.shas[5].String())
	if err != nil || !bytes.Equal(got, im.blocks[5]) {
		t.Fatalf("read: %v", err)
	}
	if n := fake.recipeGets.Load(); n != 1 {
		t.Fatalf("%d recipe GETs, want 1 (block 5's own)", n)
	}
	if st := rd.BundleStats(); st.Fallbacks != 1 {
		t.Fatalf("stats %+v", st)
	}
}
