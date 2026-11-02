package volimg

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io/fs"
	"reflect"
	"testing"
	"time"
)

func testSha(b byte) SHA {
	var s SHA
	for i := range s {
		s[i] = b
	}
	return s
}

func TestLocatorRoundTrip(t *testing.T) {
	p1, p2 := testSha(1), testSha(2)
	l := &Locator{Entries: []LocEntry{
		{Pack: p2, Off: 0, Stored: 100},
		{}, // none
		{Pack: p1, Off: 1 << 33, Stored: 1 << 20},
		{Pack: p2, Off: 4096, Stored: 7},
		{},
	}}
	got, err := DecodeLocator(EncodeLocator(l))
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, l) {
		t.Fatalf("round trip mismatch:\n got %+v\nwant %+v", got, l)
	}
	if got.Known() != 3 {
		t.Fatalf("Known = %d, want 3", got.Known())
	}
	if got.At(1).Known() || got.At(-1).Known() || got.At(99).Known() {
		t.Fatal("none / out of range entries must be unknown")
	}
	// Empty locator and all-none locator.
	for _, e := range []*Locator{{}, {Entries: make([]LocEntry, 10)}} {
		g, err := DecodeLocator(EncodeLocator(e))
		if err != nil || len(g.Entries) != len(e.Entries) || g.Known() != 0 {
			t.Fatalf("empty/none round trip: %v %+v", err, g)
		}
	}
	// Enveloped, LocatorPacks lists distinct packs.
	ps, err := LocatorPacks(Encode(EncodeLocator(l)))
	if err != nil || len(ps) != 2 {
		t.Fatalf("LocatorPacks = %v, %v", ps, err)
	}
}

func TestLocEntryRef(t *testing.T) {
	sha := testSha(9)
	e := LocEntry{Pack: testSha(3), Off: 64, Stored: 500}
	r := e.Ref(sha)
	back, ok := LocEntryOf(r)
	if !ok || back != e {
		t.Fatalf("LocEntryOf(Ref) = %+v %v", back, ok)
	}
	r.Raw = 10
	if _, ok := LocEntryOf(r); ok {
		t.Fatal("a partial chunk ref is not a whole-block entry")
	}
	r = e.Ref(sha)
	r.At = 4
	if _, ok := LocEntryOf(r); ok {
		t.Fatal("an offset chunk ref is not a whole-block entry")
	}
}

func TestDecodeLocatorRejects(t *testing.T) {
	good := EncodeLocator(&Locator{Entries: []LocEntry{
		{Pack: testSha(1), Off: 0, Stored: 10}, {}, {Pack: testSha(2), Off: 10, Stored: 10},
	}})
	le := binary.LittleEndian
	mut := func(f func(b []byte) []byte) []byte { return f(append([]byte(nil), good...)) }
	// Layout: 8 header, u32 nPacks at 8, 2*32 packs, u32 n at 76, entries from 80.
	const entries = 80
	cases := map[string][]byte{
		"empty":          nil,
		"short":          good[:3],
		"bad magic":      mut(func(b []byte) []byte { b[0] = 'X'; return b }),
		"bad version":    mut(func(b []byte) []byte { le.PutUint16(b[4:], 9); return b }),
		"truncated":      good[:len(good)-1],
		"trailing":       append(append([]byte(nil), good...), 0),
		"header only":    good[:8],
		"garbage":        []byte("this is definitely not a locator, no sir....."),
		"huge packs":     mut(func(b []byte) []byte { le.PutUint32(b[8:], 1<<30); return b }),
		"huge entries":   mut(func(b []byte) []byte { le.PutUint32(b[76:], SegmentBlocks+1); return b }),
		"pack index oob": mut(func(b []byte) []byte { le.PutUint32(b[entries:], 5); return b }),
		"zero stored":    mut(func(b []byte) []byte { le.PutUint32(b[entries+12:], 0); return b }),
		"stored > max":   mut(func(b []byte) []byte { le.PutUint32(b[entries+12:], uint32(maxObject)+1); return b }),
	}
	for name, raw := range cases {
		if l, err := DecodeLocator(raw); err == nil {
			t.Errorf("%s: accepted: %+v", name, l)
		}
	}
	if _, err := DecodeLocator(good); err != nil {
		t.Fatalf("control: %v", err)
	}
}

func TestMemStoreLocatorStore(t *testing.T) {
	ctx := context.Background()
	st := NewMemStore()
	seg := testSha(7)
	if _, err := st.GetLocator(ctx, "org", seg); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing locator: %v", err)
	}
	l := &Locator{Entries: []LocEntry{{Pack: testSha(1), Off: 5, Stored: 6}, {}}}
	if err := st.PutLocator(ctx, "org", seg, l); err != nil {
		t.Fatal(err)
	}
	got, err := st.GetLocator(ctx, "org", seg)
	if err != nil || !reflect.DeepEqual(got, l) {
		t.Fatalf("GetLocator = %+v, %v", got, err)
	}
	if _, err := st.GetLocator(ctx, "other", seg); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("other org: %v", err)
	}
}

func TestPlanPackedCoalescing(t *testing.T) {
	pa, pb := testSha(1), testSha(2)
	ref := func(p SHA, off uint64, stored uint32) ChunkRef {
		return LocEntry{Pack: p, Off: off, Stored: stored}.Ref(testSha(byte(off)))
	}
	t.Run("contiguous frames merge", func(t *testing.T) {
		refs := []ChunkRef{ref(pa, 2000, 1000), ref(pa, 0, 1000), ref(pa, 1000, 1000)}
		out := planPacked(refs)
		if len(out) != 1 || out[0].off != 0 || out[0].end != 3000 || len(out[0].refs) != 3 {
			t.Fatalf("got %+v", out)
		}
	})
	t.Run("different packs never merge", func(t *testing.T) {
		refs := []ChunkRef{ref(pa, 0, 1000), ref(pb, 1000, 1000), ref(pa, 1000, 1000), ref(pb, 0, 1000)}
		out := planPacked(refs)
		if len(out) != 2 {
			t.Fatalf("got %d ranges: %+v", len(out), out)
		}
		for _, r := range out {
			for _, i := range r.refs {
				if refs[i].Pack != r.pack {
					t.Fatalf("range of %s holds a ref of %s", r.pack, refs[i].Pack)
				}
			}
		}
	})
	t.Run("gap splits", func(t *testing.T) {
		refs := []ChunkRef{ref(pa, 0, 1000), ref(pa, 1000+packedGap+1, 1000)}
		if out := planPacked(refs); len(out) != 2 {
			t.Fatalf("got %+v", out)
		}
		refs = []ChunkRef{ref(pa, 0, 1000), ref(pa, 1000+packedGap, 1000)}
		if out := planPacked(refs); len(out) != 1 {
			t.Fatalf("gap == packedGap should merge: %+v", out)
		}
	})
	t.Run("max splits", func(t *testing.T) {
		// 18 contiguous 1 MiB frames exceed packedReadMax (17 MiB).
		var refs []ChunkRef
		for i := range 18 {
			refs = append(refs, ref(pa, uint64(i)<<20, 1<<20))
		}
		out := planPacked(refs)
		if len(out) != 2 {
			t.Fatalf("got %d ranges", len(out))
		}
		n := 0
		for _, r := range out {
			if r.end-r.off > packedReadMax {
				t.Fatalf("range %d..%d over the max", r.off, r.end)
			}
			n += len(r.refs)
		}
		if n != 18 {
			t.Fatalf("refs covered = %d", n)
		}
	})
}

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
	// as a whole-block pack and returns raw's ref.
	storePack := func(filler byte) ChunkRef {
		pb := NewWholePackBuilder()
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

// The store remembers a missing locator only for locatorNegTTL and keeps no
// found ones (the reader caches those): a locator another host writes is
// seen once the miss expires, and a deleted one is not served from memory.
func TestS3StoreLocatorMissExpires(t *testing.T) {
	ctx := context.Background()
	st, fake := newFakeStore(t)
	seg := testSha(41)
	org := "org-locmiss"
	if _, err := st.GetLocator(ctx, org, seg); !errors.Is(err, ErrNotFound) {
		t.Fatalf("missing locator: %v", err)
	}
	l := &Locator{Entries: []LocEntry{{Pack: testSha(2), Off: 9, Stored: 10}}}
	key := "vol/" + ObjectKey(org, KindLocs, seg.String())
	fake.mu.Lock()
	fake.objs[key] = Encode(EncodeLocator(l))
	fake.mu.Unlock()
	if _, err := st.GetLocator(ctx, org, seg); !errors.Is(err, ErrNotFound) {
		t.Fatalf("within the miss TTL: %v", err)
	}
	k := org + "/" + seg.String()
	locatorMiss.mu.Lock()
	locatorMiss.m[k] = time.Now().Add(-locatorNegTTL - time.Second)
	locatorMiss.mu.Unlock()
	got, err := st.GetLocator(ctx, org, seg)
	if err != nil || !reflect.DeepEqual(got, l) {
		t.Fatalf("after the miss expired: %+v, %v", got, err)
	}
	fake.mu.Lock()
	delete(fake.objs, key)
	fake.mu.Unlock()
	if _, err := st.GetLocator(ctx, org, seg); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a deleted locator served from memory: %v", err)
	}
	if err := st.PutLocator(ctx, org, seg, l); err != nil {
		t.Fatal(err)
	}
	if got, err := st.GetLocator(ctx, org, seg); err != nil || !reflect.DeepEqual(got, l) {
		t.Fatalf("after this host wrote it: %+v, %v", got, err)
	}
}
