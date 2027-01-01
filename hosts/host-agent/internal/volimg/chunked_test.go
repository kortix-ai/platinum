package volimg

import (
	"bytes"
	"context"
	"math/rand/v2"
	"reflect"
	"testing"
)

// randomRecipe builds a valid recipe over freshly packed chunks, and the
// block it describes.
func randomRecipe(t *testing.T, r *rand.Rand, packs int) (*Recipe, [][]byte, []byte) {
	t.Helper()
	block := make([]byte, BlockSize)
	rec := &Recipe{}
	var bodies [][]byte
	pb := newPackBuilder(1 + r.IntN(300<<10))
	var pending []int
	at := uint32(r.IntN(8192))
	for at < BlockSize {
		n := uint32(1 + r.IntN(96<<10))
		if at+n > BlockSize {
			n = BlockSize - at
		}
		var raw []byte
		if r.IntN(3) == 0 {
			raw = textData(r.Uint64(), int(n)+int(r.IntN(4096)))
		} else {
			raw = cdcData(r.Uint64(), int(n)+int(r.IntN(4096)))
		}
		off := uint32(r.IntN(len(raw) - int(n) + 1))
		copy(block[at:at+n], raw[off:off+n])
		sha := Sum(raw)
		pb.Add(sha, raw)
		rec.Chunks = append(rec.Chunks, ChunkRef{Sha: sha, Raw: uint32(len(raw))})
		pending = append(pending, len(rec.Chunks)-1)
		rec.Spans = append(rec.Spans, RecipeSpan{Off: at, Len: n, Chunk: uint32(len(rec.Chunks) - 1), ChunkOff: off})
		at += n + uint32(r.IntN(3))*FSBlockSize // gaps read as zero
		if pb.Count() >= 1+r.IntN(6) && len(bodies) < packs-1 {
			bodies = append(bodies, finishInto(rec, pb, pending))
			pb, pending = newPackBuilder(1+r.IntN(300<<10)), nil
		}
	}
	bodies = append(bodies, finishInto(rec, pb, pending))
	if err := rec.Validate(); err != nil {
		t.Fatal(err)
	}
	return rec, bodies, block
}

func finishInto(rec *Recipe, pb *PackBuilder, idx []int) []byte {
	body, _, refs := pb.Finish()
	by := map[SHA]ChunkRef{}
	for _, r := range refs {
		by[r.Sha] = r
	}
	for _, i := range idx {
		rec.Chunks[i] = by[rec.Chunks[i].Sha]
	}
	return body
}

func TestRecipeRoundTrip(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 2))
	for i := 0; i < 20; i++ {
		rec, _, _ := randomRecipe(t, r, 1+r.IntN(4))
		enc := EncodeRecipe(rec)
		if !IsRecipe(enc) {
			t.Fatal("encoded recipe not recognised")
		}
		got, err := DecodeRecipe(enc)
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(got, rec) {
			t.Fatal("recipe changed in a round trip")
		}
		packs, err := RecipePacks(Encode(enc))
		if err != nil || !reflect.DeepEqual(packs, rec.Packs()) {
			t.Fatalf("RecipePacks: %v %v", packs, err)
		}
		// Every truncation fails cleanly.
		for _, n := range []int{0, 3, 8, len(enc) / 2, len(enc) - 1} {
			if _, err := DecodeRecipe(enc[:n]); err == nil {
				t.Fatalf("a recipe cut to %d bytes decoded", n)
			}
		}
		if _, err := DecodeRecipe(append(enc, 0)); err == nil {
			t.Fatal("trailing bytes decoded")
		}
	}
}

func TestRecipeValidate(t *testing.T) {
	ref := ChunkRef{Sha: Sum([]byte("x")), Stored: 10, FrameRaw: 100, At: 0, Raw: 100}
	ok := Recipe{Chunks: []ChunkRef{ref}, Spans: []RecipeSpan{{Off: 0, Len: 50, Chunk: 0}, {Off: 50, Len: 50, Chunk: 0, ChunkOff: 50}}}
	if err := ok.Validate(); err != nil {
		t.Fatal(err)
	}
	bad := []Recipe{
		{Chunks: []ChunkRef{ref}, Spans: []RecipeSpan{{Off: 0, Len: 60, Chunk: 0}, {Off: 50, Len: 10, Chunk: 0}}},               // overlap
		{Chunks: []ChunkRef{ref}, Spans: []RecipeSpan{{Off: 50, Len: 10, Chunk: 0}, {Off: 0, Len: 10, Chunk: 0}}},               // unsorted
		{Chunks: []ChunkRef{ref}, Spans: []RecipeSpan{{Off: 0, Len: 10, Chunk: 1}}},                                             // no chunk
		{Chunks: []ChunkRef{ref}, Spans: []RecipeSpan{{Off: 0, Len: 10, Chunk: 0, ChunkOff: 95}}},                               // past the chunk
		{Chunks: []ChunkRef{ref}, Spans: []RecipeSpan{{Off: BlockSize - 5, Len: 10, Chunk: 0}}},                                 // past the block
		{Chunks: []ChunkRef{ref}, Spans: []RecipeSpan{{Off: 0, Len: 0, Chunk: 0}}},                                              // empty span
		{Chunks: []ChunkRef{{Sha: ref.Sha, Stored: 10, FrameRaw: 50, At: 10, Raw: 100}}, Spans: []RecipeSpan{{Off: 0, Len: 1}}}, // past its frame
		{Chunks: []ChunkRef{{Sha: ref.Sha, Stored: 0, FrameRaw: 100, Raw: 100}}, Spans: []RecipeSpan{{Off: 0, Len: 1}}},         // no stored bytes
		{Chunks: []ChunkRef{{Sha: ref.Sha, Stored: 1, FrameRaw: MaxChunkRaw + 1, Raw: MaxChunkRaw + 1}}, Spans: []RecipeSpan{}}, // too large
	}
	for i, b := range bad {
		if err := b.Validate(); err == nil {
			t.Fatalf("bad recipe %d validated", i)
		}
		if _, err := DecodeRecipe(EncodeRecipe(&b)); err == nil {
			t.Fatalf("bad recipe %d decoded", i)
		}
	}
}

func TestPackFooterAndFrames(t *testing.T) {
	r := rand.New(rand.NewPCG(5, 6))
	for _, frame := range []int{1, 64 << 10, FrameTarget, 4 << 20} {
		pb := newPackBuilder(frame)
		var raws [][]byte
		for i := 0; i < 40; i++ {
			var raw []byte
			if i%2 == 0 {
				raw = textData(r.Uint64(), 1+r.IntN(40<<10))
			} else {
				raw = cdcData(r.Uint64(), 1+r.IntN(40<<10))
			}
			raws = append(raws, raw)
			pb.Add(Sum(raw), raw)
			pb.Add(Sum(raw), raw) // a duplicate is stored once
		}
		body, sha, refs := pb.Finish()
		if sha != Sum(body) || len(refs) != len(raws) {
			t.Fatalf("frame %d: %d refs for %d chunks", frame, len(refs), len(raws))
		}
		foot, err := DecodePackFooter(body)
		if err != nil {
			t.Fatal(err)
		}
		for i, f := range foot {
			f.Pack = sha
			if f != refs[i] {
				t.Fatalf("frame %d: footer entry %d differs", frame, i)
			}
			got, err := DecodeFrame(f, body[f.Off:f.Off+uint64(f.Stored)])
			if err != nil {
				t.Fatal(err)
			}
			c, err := ChunkOf(f, got)
			if err != nil || !bytes.Equal(c, raws[i]) {
				t.Fatalf("frame %d: chunk %d: %v", frame, i, err)
			}
		}
		if frame == 1 {
			for _, f := range foot {
				if f.At != 0 || f.FrameRaw != f.Raw {
					t.Fatal("a one-byte frame target still shared frames")
				}
			}
		}
		// A flipped byte in a frame fails the chunk's verification.
		f := foot[3]
		bad := append([]byte(nil), body...)
		bad[f.Off+uint64(f.Stored)/2] ^= 0xff
		if got, err := DecodeFrame(f, bad[f.Off:f.Off+uint64(f.Stored)]); err == nil {
			if _, err := ChunkOf(f, got); err == nil {
				// The flip may land in a chunk sharing the frame.
				ok := 0
				for _, g := range foot {
					if g.Off == f.Off {
						if _, err := ChunkOf(g, got); err == nil {
							ok++
						}
					}
				}
				shared := 0
				for _, g := range foot {
					if g.Off == f.Off {
						shared++
					}
				}
				if ok == shared {
					t.Fatalf("frame %d: a corrupted frame verified", frame)
				}
			}
		}
	}
	if _, err := DecodePackFooter([]byte("PTPK")); err == nil {
		t.Fatal("a bare trailer decoded")
	}
}

func TestPlanReadsCoalesces(t *testing.T) {
	p1, p2 := Sum([]byte("p1")), Sum([]byte("p2"))
	refs := []ChunkRef{
		{Pack: p1, Off: 0, Stored: 100},
		{Pack: p2, Off: 0, Stored: 100},
		{Pack: p1, Off: 100, Stored: 100},
		{Pack: p1, Off: 100, Stored: 100}, // the same frame
		{Pack: p1, Off: 10 << 20, Stored: 100},
		{Pack: p1, Off: 201 + coalesceGap, Stored: 50},
	}
	got := planReads(refs)
	if len(got) != 4 {
		t.Fatalf("%d reads, want 4: %+v", len(got), got)
	}
	covered := map[int]bool{}
	for _, pr := range got {
		for _, i := range pr.refs {
			r := refs[i]
			if r.Pack != pr.pack || r.Off < pr.off || r.Off+uint64(r.Stored) > pr.end {
				t.Fatalf("ref %d outside its read", i)
			}
			covered[i] = true
		}
		if pr.end-pr.off > coalesceMax {
			t.Fatal("a read past coalesceMax")
		}
	}
	if len(covered) != len(refs) {
		t.Fatal("a ref was not read")
	}
}

func TestAssembleFromMemStore(t *testing.T) {
	ctx := context.Background()
	st := NewMemStore()
	r := rand.New(rand.NewPCG(11, 12))
	for i := 0; i < 10; i++ {
		rec, bodies, block := randomRecipe(t, r, 1+r.IntN(3))
		for _, b := range bodies {
			if err := st.PutPack(ctx, "org", Sum(b), b); err != nil {
				t.Fatal(err)
			}
		}
		sha := Sum(block).String()
		if err := st.PutRecipe(ctx, "org", sha, rec); err != nil {
			t.Fatal(err)
		}
		got, err := st.Get(ctx, "org", sha)
		if err != nil || !bytes.Equal(got, block) {
			t.Fatalf("assembled block differs: %v", err)
		}
		// Another org sees nothing.
		if _, err := st.Get(ctx, "other", sha); err == nil {
			t.Fatal("another org read the block")
		}
	}
	// A recipe whose block is not what it names fails verification.
	rec, bodies, block := randomRecipe(t, r, 1)
	for _, b := range bodies {
		_ = st.PutPack(ctx, "org", Sum(b), b)
	}
	block[0] ^= 1
	sha := Sum(block).String()
	_ = st.PutRecipe(ctx, "org", sha, rec)
	if _, err := st.Get(ctx, "org", sha); err == nil {
		t.Fatal("a recipe assembled into a block of another sha")
	}
}
