package volimg

import (
	"os"
	"strings"
	"testing"
)

// recipeCost sums the recipes in st: how many, their stored (enveloped) bytes
// and their spans.
func recipeCost(t testing.TB, st *MemStore) (n, stored, spans int) {
	t.Helper()
	st.mu.Lock()
	defer st.mu.Unlock()
	for _, b := range st.objs {
		raw, err := Decode(b)
		if err != nil || !IsRecipe(raw) {
			continue
		}
		rec, err := DecodeRecipe(raw)
		if err != nil {
			t.Fatalf("a stored recipe does not decode: %v", err)
		}
		n++
		stored += len(b)
		spans += len(rec.Spans)
	}
	return
}

// commitPack writes one image holding file data (in a few fragments, as a
// file system lays it out) to the catalog and returns the result.
func commitPack(t *testing.T, st *MemStore, cat ChunkCatalog, seed uint64, data []byte, splitSpans ...int64) ChunkedResult {
	s := newSynth(max(8, len(data)>>20*2+4), seed)
	dirty := map[int64]bool{}
	f := s.newFile(data, dirty)
	c := &synthCommit{t: t, st: st, cat: cat, org: "org", shas: map[int64]SHA{}}
	if len(splitSpans) > 0 {
		c.splitSpans = splitSpans[0]
	}
	c.commit(s, dirty, []*synthFile{f})
	return c.lastRes
}

// The spans a plan may add for packs are bounded: with none left, a pack is
// cut with its distances in, and the commit still reads back.
func TestChunkedGitPackSplitBudget(t *testing.T) {
	pack, _, _ := gpkPack(gpkObjects(41, 4000))
	spans := func(budget int64) int {
		st, cat := NewMemStore(), newMemCatalog()
		if res := commitPack(t, st, cat, 1, pack, budget); res.RawBlocks != 0 {
			t.Fatalf("%d blocks failed their check", res.RawBlocks)
		}
		_, _, n := recipeCost(t, st)
		return n
	}
	none, some, all := spans(-1), spans(500), spans(0)
	t.Logf("spans: none %d, 500 %d, default %d", none, some, all)
	if !(none < some && some < all) || some > none+600 {
		t.Fatalf("spans for a budget of none, 500 and the default: %d, %d, %d", none, some, all)
	}
}

// Two packs of the same entries, with others between them so that the
// distances differ, commit as one org does: every block reads back as the
// image has it (the commit checks each against the image), and the second
// stores far less than the first, which it does not when the distances stay
// in the chunks.
func TestChunkedGitPacksShareChunksAcrossDistances(t *testing.T) {
	shared := gpkObjects(21, 5000)
	packA, startsA, _ := gpkPack(shared)
	c := NewChunker(FileCDC)
	ca := gpkCut(t, c, packA, nil)
	insert := map[int64]bool{}
	for i, ch := range ca {
		if i%3 == 2 {
			insert[ch.from[0].Off] = true
		}
	}
	var b []gpkEntry
	for i, e := range shared {
		if insert[startsA[i]] {
			b = append(b, gpkEntry{typ: 3, data: gpkRandBytes(uint64(i), 40<<10), level: 1})
		}
		b = append(b, e)
	}
	packB, _, _ := gpkPack(b)

	run := func(minSplit int) (first, second ChunkedResult, spans int) {
		old := gitPackMinSplit
		gitPackMinSplit = minSplit
		defer func() { gitPackMinSplit = old }()
		st, cat := NewMemStore(), newMemCatalog()
		first = commitPack(t, st, cat, 1, packA)
		second = commitPack(t, st, cat, 2, packB)
		if first.RawBlocks != 0 || second.RawBlocks != 0 {
			t.Fatalf("blocks failed their check: %d, %d", first.RawBlocks, second.RawBlocks)
		}
		_, _, spans = recipeCost(t, st)
		return
	}
	f1, s1, spans1 := run(gitPackMinSplit)
	f0, s0, spans0 := run(1 << 30)
	t.Logf("distances out: image 1 stored %d chunks / %d bytes, image 2 %d chunks / %d bytes, %d spans", f1.NewChunks, f1.NewBytes, s1.NewChunks, s1.NewBytes, spans1)
	t.Logf("distances in:  image 1 stored %d chunks / %d bytes, image 2 %d chunks / %d bytes, %d spans", f0.NewChunks, f0.NewBytes, s0.NewChunks, s0.NewBytes, spans0)
	if spans1 < 10*spans0 {
		t.Fatalf("splitting the distances out made %d spans, %d without: it did not run", spans1, spans0)
	}
	if s1.NewBytes > int64(len(packB)-len(packA))+int64(len(packA))/20 {
		t.Fatalf("image 2 stored %d bytes of its %d, %d of them A's", s1.NewBytes, len(packB), len(packA))
	}
	if s1.NewBytes >= s0.NewBytes {
		t.Fatalf("image 2 stored %d bytes with the distances out and %d with them in", s1.NewBytes, s0.NewBytes)
	}
}

// A pack among other files, a pack a commit changes in part (the planner
// reads only the changed units: the stream stops being a pack), and a pack
// whose file system blocks are scattered all read back.
func TestChunkedGitPackShapes(t *testing.T) {
	packA, _, _ := gpkPack(gpkObjects(31, 3000))
	st, cat := NewMemStore(), newMemCatalog()
	s := newSynth(16, 5)
	dirty := map[int64]bool{}
	other := s.newFile(s.content(300<<10), dirty)
	f := s.newFile(packA, dirty)
	small := s.newFile(packA[:5000], dirty) // a truncated pack
	twin := s.newFile(packA, dirty)         // the same pack again: its chunks are used twice
	c := &synthCommit{t: t, st: st, cat: cat, org: "org", shas: map[int64]SHA{}}
	c.commit(s, dirty, []*synthFile{other, f, small, twin})
	if c.lastRes.RawBlocks != 0 {
		t.Fatalf("%d blocks failed their check", c.lastRes.RawBlocks)
	}
	// Change the pack in the middle: only the units the commit wrote are read.
	dirty = map[int64]bool{}
	edit := append([]byte(nil), packA...)
	for i := 100000; i < 100000+3*UnitSize; i++ {
		edit[i] ^= 0x5a
	}
	s.writeFile(f, edit, dirty)
	c.commit(s, dirty, []*synthFile{f})
	if c.lastRes.RawBlocks != 0 {
		t.Fatalf("%d blocks failed their check", c.lastRes.RawBlocks)
	}
}

// TestPackRecipeCost measures what a real pair of packs costs to commit as one
// org does: PT_PACK_E2E="a.pack:b.pack" (the second may be left out). It
// reports the stored chunk bytes, the recipes' stored bytes and their spans
// with the distances taken out and left in.
func TestPackRecipeCost(t *testing.T) {
	v := os.Getenv("PT_PACK_E2E")
	if v == "" {
		t.Skip("PT_PACK_E2E is not set")
	}
	var packs [][]byte
	for _, p := range strings.Split(v, ":") {
		b, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		packs = append(packs, b)
	}
	for _, minSplit := range []int{1 << 30, gitPackMinSplit} {
		old := gitPackMinSplit
		gitPackMinSplit = minSplit
		st, cat := NewMemStore(), newMemCatalog()
		var newBytes, logical int64
		for i, p := range packs {
			res := commitPack(t, st, cat, uint64(i+1), p)
			newBytes += res.NewBytes
			logical += int64(len(p))
			t.Logf("  minSplit=%d image %d: %d bytes, %d new chunks / %d bytes, %d deduplicated, %d packs uploaded %d bytes", minSplit, i+1, len(p), res.NewChunks, res.NewBytes, res.DedupChunks, res.Packs, res.UploadedBytes)
		}
		n, stored, spans := recipeCost(t, st)
		t.Logf("minSplit=%d: %d bytes in, %d bytes of new chunks; %d recipes, %d bytes stored, %d spans (%.1f%% of the bytes in)", minSplit, logical, newBytes, n, stored, spans, 100*float64(stored)/float64(logical))
		gitPackMinSplit = old
	}
}
