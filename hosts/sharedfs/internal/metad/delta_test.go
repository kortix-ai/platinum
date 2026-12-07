package metad

import (
	"bytes"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A delta's base is read only from the store the delta is PUT to: from the
// raw bytes of a recent PUT, or the local copy. A base held by another
// store (another org's) is refused even while it is in memory.
func TestDeltaBasePerStore(t *testing.T) {
	cs1, err := NewChunkStore(t.TempDir(), false, "")
	if err != nil {
		t.Fatal(err)
	}
	cs2, err := NewChunkStore(t.TempDir(), false, "")
	if err != nil {
		t.Fatal(err)
	}
	base := randChunk(100 << 10)
	bsha := shaHex(base)
	if err := cs1.putLocal(bsha, base); err != nil {
		t.Fatal(err)
	}
	next := append(append([]byte{}, base...), randChunk(4096)...)
	d := wire2.EncodeDelta(next, [][2]int64{{int64(len(base)), int64(len(next))}})
	// from the local copy
	got, err := cs1.applyDelta(bsha, d)
	if err != nil || !bytes.Equal(got, next) {
		t.Fatalf("local base: %v", err)
	}
	// from memory
	cs1.noteRaw(bsha, base)
	if got, err := cs1.applyDelta(bsha, d); err != nil || !bytes.Equal(got, next) || cs1.deltaHits.Load() != 1 {
		t.Fatalf("recent base: %v hits %d", err, cs1.deltaHits.Load())
	}
	if _, err := cs2.applyDelta(bsha, d); err == nil {
		t.Fatal("a store applied a delta to another store's chunk")
	}
	if _, err := cs1.applyDelta("not-a-sha", d); err == nil {
		t.Fatal("bad base name accepted")
	}
}
