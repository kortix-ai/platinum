package volimg

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"strings"
	"testing"
)

func TestReadBlocksVerifiesAndNeverRestores(t *testing.T) {
	ctx := context.Background()
	st := NewMemStore()
	raws := [][]byte{cdcData(1000, BlockSize), cdcData(1001, BlockSize), cdcData(1002, BlockSize)}
	pb := NewWholePackBuilder()
	for _, r := range raws {
		pb.Add(Sum(r), r)
	}
	body, psha, refs := pb.Finish()
	if err := st.PutPack(ctx, "org", psha, body); err != nil {
		t.Fatal(err)
	}
	ref := refs[2]
	rec := &Recipe{Chunks: []ChunkRef{ref}, Spans: []RecipeSpan{{Off: 0, Len: BlockSize, Chunk: 0}}}
	if err := st.PutRecipe(ctx, "org", ref.Sha.String(), rec); err != nil {
		t.Fatal(err)
	}

	bad := ref
	bad.Sha = refs[0].Sha // names another block's sha
	if _, err := st.ReadBlocks(ctx, "org", []ChunkRef{bad}); err == nil || !strings.Contains(err.Error(), "verification") {
		t.Fatalf("wrong sha must fail verification, got %v", err)
	}

	// The pack is gone from ObjectKey and only in the trash.
	key := ObjectKey("org", KindPacks, ref.Pack.String())
	pbody, _ := st.get(key)
	st.Delete(key)
	st.set(TrashKey("org", KindPacks, ref.Pack.String()), pbody)
	_, err := st.ReadBlocks(ctx, "org", []ChunkRef{ref})
	if !errors.Is(err, ErrNotFound) || !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("missing pack: want ErrNotFound/fs.ErrNotExist, got %v", err)
	}
	if _, ok := st.get(key); ok {
		t.Fatal("ReadBlocks restored the pack from the trash")
	}
	// The recipe path still finds it (and may restore: that is its job).
	if got, err := st.Get(ctx, "org", ref.Sha.String()); err != nil || !bytes.Equal(got, raws[2]) {
		t.Fatalf("recipe path: %v", err)
	}
}
