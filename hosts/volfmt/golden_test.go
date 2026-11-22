package volfmt

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"math/rand"
	"os"
	"testing"
)

// The golden vectors were written by hosts/host-agent/internal/volimg (the
// block volumes' format 2 writer) from the same input this test builds: a
// FastCDC split, one pack of every chunk, and the recipe of the middle 1 MiB
// block. volfmt must cut the same chunks, build the same pack byte for byte
// (its sha is in names.json), read that recipe and assemble the block.
func goldenInput() []byte {
	r := rand.New(rand.NewSource(7))
	data := make([]byte, 3<<20)
	r.Read(data[:3<<19])
	for i := 3 << 19; i < len(data); i++ {
		data[i] = "the quick brown fox jumps over the lazy dog\n"[i%44]
	}
	return data
}

func TestGoldenAgainstBlockWriter(t *testing.T) {
	data := goldenInput()
	var names struct{ Pack, Block string }
	nb, err := os.ReadFile("testdata/names.json")
	if err != nil {
		t.Fatal(err)
	}
	json.Unmarshal(nb, &names)
	cb, _ := os.ReadFile("testdata/cuts.bin")
	cuts := NewChunker(FileCDC).Split(data)
	if len(cuts)*4 != len(cb) {
		t.Fatalf("FastCDC: %d cuts, golden %d", len(cuts), len(cb)/4)
	}
	for i, n := range cuts {
		if g := int(binary.LittleEndian.Uint32(cb[4*i:])); g != n {
			t.Fatalf("FastCDC cut %d: %d, golden %d", i, n, g)
		}
	}
	pb := NewPackBuilder()
	off := 0
	for _, n := range cuts {
		pb.Add(Sum(data[off:off+n]), data[off:off+n])
		off += n
	}
	body, psha, _ := pb.Finish()
	if psha.String() != names.Pack {
		t.Fatalf("pack sha %s, golden %s", psha, names.Pack)
	}
	blob, _ := os.ReadFile("testdata/recipe.bin")
	raw, err := Decode(blob)
	if err != nil {
		t.Fatal(err)
	}
	rec, err := DecodeRecipe(raw)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(EncodeRecipe(rec), raw) {
		t.Fatal("recipe does not re-encode to the golden bytes")
	}
	buf := make([]byte, BlockSize)
	err = rec.Assemble(context.Background(), buf, func(_ context.Context, refs []ChunkRef) ([][]byte, error) {
		out := make([][]byte, len(refs))
		for i, r := range refs {
			fr, err := DecodeFrame(r, body[r.Off:r.Off+uint64(r.Stored)])
			if err != nil {
				return nil, err
			}
			if out[i], err = ChunkOf(r, fr); err != nil {
				return nil, err
			}
		}
		return out, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if Sum(buf).String() != names.Block || !bytes.Equal(buf, data[1<<20:2<<20]) {
		t.Fatal("assembled block differs")
	}
	if foot, err := DecodePackFooter(body); err != nil || len(foot) != len(cuts) {
		t.Fatalf("footer: %d entries, %v", len(foot), err)
	}
}
