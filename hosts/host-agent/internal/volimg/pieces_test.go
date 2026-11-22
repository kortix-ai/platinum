package volimg

import (
	"bytes"
	"context"
	"math/rand"
	"testing"
)

// A file whose extents cross image blocks stored as recipes maps to the
// pieces holding its bytes: assembled from them, it is the file.
func TestLoadFilePieces(t *testing.T) {
	ctx := context.Background()
	st := NewMemStore()
	r := rand.New(rand.NewSource(3))
	// image blocks 2 and 3 hold the file's data from 300 KiB into block 2
	img := make([]byte, 4*BlockSize)
	r.Read(img[2*BlockSize:])
	m := NewEmptyMap(int64(len(img)), FSInfo{})
	dirty := map[int64]string{}
	for b := int64(2); b < 4; b++ {
		blk := img[b*BlockSize : (b+1)*BlockSize]
		pb := NewPackBuilder()
		cuts := NewChunker(FileCDC).Split(blk)
		off := 0
		for _, n := range cuts {
			pb.Add(Sum(blk[off:off+n]), blk[off:off+n])
			off += n
		}
		body, psha, refs := pb.Finish()
		if err := st.PutPack(ctx, "o", psha, body); err != nil {
			t.Fatal(err)
		}
		rec := &Recipe{}
		off = 0
		for i, n := range cuts {
			rec.Chunks = append(rec.Chunks, refs[i])
			rec.Spans = append(rec.Spans, RecipeSpan{Off: uint32(off), Len: uint32(n), Chunk: uint32(i)})
			off += n
		}
		sha := Sum(blk).String()
		if err := st.PutRecipe(ctx, "o", sha, rec); err != nil {
			t.Fatal(err)
		}
		dirty[b] = sha
	}
	m, _ = m.With(dirty)
	start := uint64(2*BlockSize + 300<<10)
	size := uint64(BlockSize + 500<<10)
	// two extents, the second after a hole of 64 KiB in the file
	e := &Entry{Path: "f", Type: TypeFile, Mode: 0o100644, Size: size + 64<<10, Ino: 12, Nlink: 1, Extents: []Extent{
		{FileOff: 0, ImageOff: start, Len: 400 << 10},
		{FileOff: 464 << 10, ImageOff: start + 400<<10, Len: size - 400<<10},
	}}
	x, err := WriteIndex(ctx, st, "o", EmptyIndex(st, "o"), []EntryOp{{Path: "f", Entry: e}})
	if err != nil {
		t.Fatal(err)
	}
	fp, err := LoadFilePieces(ctx, st, "o", m, x, nil, "f")
	if err != nil {
		t.Fatal(err)
	}
	want := make([]byte, e.Size)
	copy(want, img[start:start+400<<10])
	copy(want[464<<10:], img[start+400<<10:start+size])
	got := make([]byte, fp.Size)
	pieces, err := st.ReadChunks(ctx, "o", fp.Refs)
	if err != nil {
		t.Fatal(err)
	}
	var prev uint64
	for _, sp := range fp.Spans {
		if sp.Off < prev {
			t.Fatal("spans out of order")
		}
		prev = sp.Off + uint64(sp.Len)
		copy(got[sp.Off:], pieces[sp.Ref][sp.RefOff:sp.RefOff+sp.Len])
	}
	if !bytes.Equal(got, want) {
		t.Fatal("the pieces do not make the file")
	}
}
