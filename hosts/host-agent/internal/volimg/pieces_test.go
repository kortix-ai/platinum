package volimg

import (
	"bytes"
	"context"
	"errors"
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
	// No chunk of this file is a whole image block (it starts 300 KiB into one).
	if len(fp.Blocks) != 2 || !fp.Blocks[0].IsZero() || !fp.Blocks[1].IsZero() {
		t.Fatalf("blocks %v: no chunk is a whole image block", fp.Blocks)
	}
}

// A chunk that one extent maps onto one whole image block is named by that
// block's sha; a partial or shifted one, and the file's short tail, are not.
// A whole block can be reused only if it covers exactly one chunk.
func TestLoadFilePiecesNamesWholeBlocks(t *testing.T) {
	ctx := context.Background()
	st := NewMemStore()
	r := rand.New(rand.NewSource(5))
	img := make([]byte, 5*BlockSize)
	r.Read(img)
	m := NewEmptyMap(int64(len(img)), FSInfo{})
	dirty := map[int64]string{}
	for b := int64(0); b < 4; b++ {
		dirty[b] = putRecipeBlock(t, st, img[b*BlockSize:(b+1)*BlockSize])
	}
	whole, _, err := st.Put(ctx, "o", img[4*BlockSize:]) // block 4: format 1
	if err != nil {
		t.Fatal(err)
	}
	dirty[4] = whole
	m, _ = m.With(dirty)
	// chunk 0 = block 1, chunk 1 = block 2, chunk 2 = first 4 KiB of block 3 (tail)
	size := uint64(2*BlockSize + 4096)
	e := &Entry{Path: "f", Type: TypeFile, Mode: 0o100644, Size: size, Ino: 12, Nlink: 1, Extents: []Extent{
		{FileOff: 0, ImageOff: BlockSize, Len: 2*BlockSize + 4096},
	}}
	// g: shifted by 4 KiB, no chunk lines up with a block
	g := &Entry{Path: "g", Type: TypeFile, Mode: 0o100644, Size: BlockSize, Ino: 13, Nlink: 1, Extents: []Extent{
		{FileOff: 0, ImageOff: 4096, Len: BlockSize},
	}}
	h := &Entry{Path: "h", Type: TypeFile, Mode: 0o100644, Size: BlockSize, Ino: 14, Nlink: 1, Extents: []Extent{
		{FileOff: 0, ImageOff: 4 * BlockSize, Len: BlockSize},
	}}
	x, err := WriteIndex(ctx, st, "o", EmptyIndex(st, "o"), []EntryOp{{Path: "f", Entry: e}, {Path: "g", Entry: g}, {Path: "h", Entry: h}})
	if err != nil {
		t.Fatal(err)
	}
	fp, err := LoadFilePieces(ctx, st, "o", m, x, nil, "f")
	if err != nil {
		t.Fatal(err)
	}
	if len(fp.Blocks) != 3 || fp.Blocks[0].String() != dirty[1] || fp.Blocks[1].String() != dirty[2] || !fp.Blocks[2].IsZero() {
		t.Fatalf("blocks %v, want [%s %s 0]", fp.Blocks, dirty[1], dirty[2])
	}
	if got := assemblePieces(t, st, fp); !bytes.Equal(got, img[BlockSize:BlockSize+size]) {
		t.Fatal("the pieces do not make the file")
	}
	fg, err := LoadFilePieces(ctx, st, "o", m, x, nil, "g")
	if err != nil {
		t.Fatal(err)
	}
	if len(fg.Blocks) != 1 || !fg.Blocks[0].IsZero() {
		t.Fatalf("a shifted chunk named block %v", fg.Blocks)
	}
	if got := assemblePieces(t, st, fg); !bytes.Equal(got, img[4096:4096+BlockSize]) {
		t.Fatal("the pieces do not make the shifted file")
	}
	fh, err := LoadFilePieces(ctx, st, "o", m, x, nil, "h")
	if err != nil || len(fh.Spans) != 1 || fh.Spans[0].Ref != -1 || fh.Blocks[0].String() != whole {
		t.Fatalf("whole block mapping: %+v, %v", fh, err)
	}
	dirty[0] = whole
	m, _ = m.With(dirty)
	if _, err := LoadFilePieces(ctx, st, "o", m, x, nil, "g"); !errors.Is(err, ErrWholeBlock) {
		t.Fatalf("unaligned whole block: %v, want ErrWholeBlock", err)
	}
}

func putRecipeBlock(t *testing.T, st *MemStore, blk []byte) string {
	t.Helper()
	ctx := context.Background()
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
	return sha
}

func assemblePieces(t *testing.T, st *MemStore, fp *FilePieces) []byte {
	t.Helper()
	pieces, err := st.ReadChunks(context.Background(), "o", fp.Refs)
	if err != nil {
		t.Fatal(err)
	}
	got := make([]byte, fp.Size)
	for _, sp := range fp.Spans {
		copy(got[sp.Off:], pieces[sp.Ref][sp.RefOff:sp.RefOff+sp.Len])
	}
	return got
}
