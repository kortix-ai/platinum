package volimg

import (
	"bytes"
	"context"
	"errors"
	"math/rand/v2"
	"strings"
	"testing"
	"time"
)

// putRandomBlock stores one random block in format 2 and returns its sha
// and bytes.
func putRandomBlock(t *testing.T, ctx context.Context, st ChunkStore, org string, r *rand.Rand) (string, []byte, *Recipe) {
	t.Helper()
	rec, bodies, block := randomRecipe(t, r, 1+r.IntN(3))
	for _, b := range bodies {
		if err := st.PutPack(ctx, org, Sum(b), b); err != nil {
			t.Fatal(err)
		}
	}
	sha := Sum(block).String()
	if err := st.PutRecipe(ctx, org, sha, rec); err != nil {
		t.Fatal(err)
	}
	return sha, block, rec
}

func uniqueOrg(t *testing.T) string {
	return "org_" + strings.NewReplacer("/", "_").Replace(t.Name()) + "_" + time.Now().Format("150405.000000000")
}

// A reader of either format reads a format 2 block: one told the volume is
// chunked looks for the recipe first, any other only after the format 1
// key misses. Both verify what they assemble.
func TestS3StoreReadsChunkedBlocks(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	org := uniqueOrg(t)
	r := rand.New(rand.NewPCG(21, 22))
	sha, block, _ := putRandomBlock(t, ctx, st, org, r)

	// A fresh store (no caches but the process-wide recipe cache, cleared
	// by the unique org) reads it both ways.
	st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4})
	got, err := st2.Get(ctx, org, sha)
	if err != nil || !bytes.Equal(got, block) {
		t.Fatalf("format 1 reader: %v", err)
	}
	st3 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
	got, err = st3.Get(WithFormat(ctx, FormatChunked), org, sha)
	if err != nil || !bytes.Equal(got, block) {
		t.Fatalf("format 2 reader: %v", err)
	}

	// A format 1 block still reads with the hint.
	raw := cdcData(77, BlockSize)
	s1, _, err := st.Put(ctx, org, raw)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := st3.Get(WithFormat(ctx, FormatChunked), org, s1); err != nil || !bytes.Equal(got, raw) {
		t.Fatalf("format 1 block with the hint: %v", err)
	}

	// A block nobody stored is still not found (after the fallback).
	missing := Sum([]byte("nothing")).String()
	if _, err := st3.Get(WithFormat(ctx, FormatChunked), org, missing); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing block: %v", err)
	}
	_ = fake
}

func TestS3StoreChunkedCorruptionFails(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	org := uniqueOrg(t)
	r := rand.New(rand.NewPCG(31, 32))
	sha, _, rec := putRandomBlock(t, ctx, st, org, r)
	fake.mu.Lock()
	k := "vol/" + ObjectKey(org, KindPacks, rec.Chunks[0].Pack.String())
	b := append([]byte(nil), fake.objs[k]...)
	b[rec.Chunks[0].Off] ^= 0x55
	fake.objs[k] = b
	fake.mu.Unlock()
	st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
	if got, err := st2.Get(WithFormat(ctx, FormatChunked), org, sha); err == nil {
		t.Fatalf("a corrupted pack assembled %d bytes", len(got))
	}
}

// The sweep quarantines objects in trash; a read puts a pack or a recipe
// back, as it does a block.
func TestS3StoreChunkedFromTrash(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	org := uniqueOrg(t)
	r := rand.New(rand.NewPCG(41, 42))
	sha, block, rec := putRandomBlock(t, ctx, st, org, r)
	move := func(kind Kind, s string) {
		fake.mu.Lock()
		defer fake.mu.Unlock()
		from, to := "vol/"+ObjectKey(org, kind, s), "vol/"+TrashKey(org, kind, s)
		fake.objs[to] = fake.objs[from]
		fake.mod[to] = fake.mod[from]
		delete(fake.objs, from)
	}
	move(KindRecipes, sha)
	for _, p := range rec.Packs() {
		move(KindPacks, p.String())
	}
	recipeCache = newCountLRU[*Recipe](8192)
	st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
	got, err := st2.Get(WithFormat(ctx, FormatChunked), org, sha)
	if err != nil || !bytes.Equal(got, block) {
		t.Fatalf("read from trash: %v", err)
	}
	fake.mu.Lock()
	_, okR := fake.objs["vol/"+ObjectKey(org, KindRecipes, sha)]
	_, okP := fake.objs["vol/"+ObjectKey(org, KindPacks, rec.Packs()[0].String())]
	fake.mu.Unlock()
	if !okR || !okP {
		t.Fatalf("not restored: recipe %v pack %v", okR, okP)
	}
}

func TestS3StoreClaimPack(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	org := uniqueOrg(t)
	pb := NewPackBuilder()
	pb.Add(Sum([]byte("a")), []byte("a"))
	body, sha, _ := pb.Finish()
	if err := st.PutPack(ctx, org, sha, body); err != nil {
		t.Fatal(err)
	}
	k := "vol/" + ObjectKey(org, KindPacks, sha.String())
	// An old pack is refreshed (a self-copy moves its mtime).
	fake.mu.Lock()
	fake.mod[k] = time.Now().Add(-30 * time.Hour)
	fake.mu.Unlock()
	st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4})
	before := fake.copies.Load()
	if err := st2.ClaimPack(ctx, org, sha); err != nil {
		t.Fatal(err)
	}
	if fake.copies.Load() != before+1 {
		t.Fatal("an old pack was not refreshed")
	}
	// A pack in trash comes back; one that is gone is ErrNotFound.
	fake.mu.Lock()
	fake.objs["vol/"+TrashKey(org, KindPacks, sha.String())] = fake.objs[k]
	delete(fake.objs, k)
	fake.mu.Unlock()
	st3 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4})
	if err := st3.ClaimPack(ctx, org, sha); err != nil {
		t.Fatalf("claim from trash: %v", err)
	}
	fake.mu.Lock()
	_, ok := fake.objs[k]
	fake.mu.Unlock()
	if !ok {
		t.Fatal("a claimed pack was not restored")
	}
	gone := Sum([]byte("gone"))
	if err := st3.ClaimPack(ctx, org, gone); !errors.Is(err, ErrNotFound) {
		t.Fatalf("claim of a gone pack: %v", err)
	}
	if err := st3.PutPack(ctx, org, gone, body); err == nil {
		t.Fatal("a pack stored under another sha")
	}
}

// Claim of a block that only exists as a recipe stores a format 1 copy: a
// format 1 volume that dedups against it never depends on packs.
func TestS3StoreClaimOfChunkedBlock(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	org := uniqueOrg(t)
	r := rand.New(rand.NewPCG(51, 52))
	sha, block, _ := putRandomBlock(t, ctx, st, org, r)
	if err := st.Claim(ctx, org, sha); err != nil {
		t.Fatal(err)
	}
	fake.mu.Lock()
	stored := fake.objs["vol/"+ObjectKey(org, KindBlocks, sha)]
	fake.mu.Unlock()
	raw, err := Decode(stored)
	if err != nil || !bytes.Equal(raw, block) {
		t.Fatalf("claim stored no format 1 copy: %v", err)
	}
}

// A block a format 2 commit acknowledged before its chunk write is on the
// writer and the L2, then lands as a recipe: a reader waiting on it through
// the fallback picks up the recipe when it appears, not only a whole block.
func TestS3StoreWaitsForARecipeToLand(t *testing.T) {
	ctx := context.Background()
	st, _ := newFakeStore(t)
	org := uniqueOrg(t)
	r := rand.New(rand.NewPCG(41, 42))
	rec, bodies, block := randomRecipe(t, r, 2)
	sha := Sum(block).String()
	go func() {
		time.Sleep(700 * time.Millisecond)
		for _, b := range bodies {
			_ = st.PutPack(ctx, org, Sum(b), b)
		}
		_ = st.PutRecipe(ctx, org, sha, rec)
	}()
	reader := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
	reader.SetBlockFallback(func(context.Context, string, string) ([]byte, error) { return nil, ErrNotFound })
	got, err := reader.Get(WithFormat(ctx, FormatChunked), org, sha)
	if err != nil || !bytes.Equal(got, block) {
		t.Fatalf("a block whose recipe landed while the reader waited: %v", err)
	}
}

// A chunked root disk's read (WithSeed) of a template seed block costs the
// org's recipe and then the seed's whole block: not the recipe's trash copy
// and the org's whole block and its trash copy first. Every other block reads
// as it does without the hint, a quarantined recipe included.
func TestS3StoreSeedFirst(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	org := uniqueOrg(t)
	r := rand.New(rand.NewPCG(51, 52))
	seed := cdcData(91, BlockSize)
	seedSha, _, err := st.Put(ctx, PlatformOrg, seed)
	if err != nil {
		t.Fatal(err)
	}
	written, block, _ := putRandomBlock(t, ctx, st, org, r)
	quarantined, qblock, _ := putRandomBlock(t, ctx, st, org, r)
	fake.mu.Lock()
	from, to := "vol/"+ObjectKey(org, KindRecipes, quarantined), "vol/"+TrashKey(org, KindRecipes, quarantined)
	fake.objs[to], fake.mod[to] = fake.objs[from], fake.mod[from]
	delete(fake.objs, from)
	fake.mu.Unlock()
	recipeCache = newCountLRU[*Recipe](8192)

	read := func(c context.Context, sha string) ([]byte, []string, error) {
		st2 := NewS3Store(S3Config{Client: st.mc, Bucket: "bkt", Root: "vol", Parallelism: 4, BlockCache: -1})
		fake.mu.Lock()
		fake.gets = nil
		fake.mu.Unlock()
		b, err := st2.Get(c, org, sha)
		fake.mu.Lock()
		defer fake.mu.Unlock()
		return b, append([]string(nil), fake.gets...), err
	}
	rootCtx := WithSeed(WithFormat(ctx, FormatChunked))
	got, gets, err := read(rootCtx, seedSha)
	if err != nil || !bytes.Equal(got, seed) {
		t.Fatalf("seed block: %v", err)
	}
	want := []string{"vol/" + ObjectKey(org, KindRecipes, seedSha), "vol/" + ObjectKey(PlatformOrg, KindBlocks, seedSha)}
	if strings.Join(gets, " ") != strings.Join(want, " ") {
		t.Fatalf("seed block GETs = %v, want %v", gets, want)
	}
	// Without the hint the same read looks in four places before the seed.
	if _, gets, err = read(WithFormat(ctx, FormatChunked), seedSha); err != nil || len(gets) != 5 {
		t.Fatalf("format 2 read of a seed block without the hint: %d GETs (%v), %v", len(gets), gets, err)
	}
	if got, gets, err = read(rootCtx, written); err != nil || !bytes.Equal(got, block) || gets[0] != "vol/"+ObjectKey(org, KindRecipes, written) {
		t.Fatalf("a block the guest wrote: %v (GETs %v)", err, gets)
	}
	if got, _, err = read(rootCtx, quarantined); err != nil || !bytes.Equal(got, qblock) {
		t.Fatalf("a block whose recipe is in trash: %v", err)
	}
	fake.mu.Lock()
	_, restored := fake.objs["vol/"+ObjectKey(org, KindRecipes, quarantined)]
	fake.mu.Unlock()
	if !restored {
		t.Fatal("the quarantined recipe was not put back")
	}
	if _, _, err = read(rootCtx, Sum([]byte("nothing")).String()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing block: %v", err)
	}
}
