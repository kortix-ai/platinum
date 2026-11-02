package cas

import (
	"errors"
	"math"
	"testing"
)

// The cursor must call a range a hole only when SEEK_DATA proves no byte of it
// holds data, ask the filesystem once per run of holes rather than once per
// chunk, and fall back to "read it" for good on the first error.
func TestHoleCursorCoversOnlyProvenHoles(t *testing.T) {
	const M = int64(ChunkSize)
	// data at [1M, 2M) and [5M, 5.5M); size 6M.
	data := [][2]int64{{1 * M, 2 * M}, {5 * M, 5*M + M/2}}
	queries := 0
	h := &holeCursor{dataAt: -1, seekData: func(off int64) (int64, error) {
		queries++
		for _, d := range data {
			if off < d[1] {
				if off > d[0] {
					return off, nil
				}
				return d[0], nil
			}
		}
		return math.MaxInt64, nil
	}}
	cases := []struct {
		off, n int64
		want   bool
	}{
		{0, M, true},          // [0,1M): hole
		{1 * M, M, false},     // data
		{2 * M, M, true},      // hole up to 5M
		{3 * M, M, true},      // answered from the cursor
		{4 * M, M, true},      // answered from the cursor
		{5 * M, M / 2, false}, // the half-chunk of data
		{5*M + M/2, M / 2, true},
	}
	for _, c := range cases {
		if got := h.covers(c.off, c.n); got != c.want {
			t.Fatalf("covers(%d, %d) = %v, want %v", c.off/M, c.n, got, c.want)
		}
	}
	if queries != 5 {
		t.Fatalf("SEEK_DATA asked %d times for 7 chunks, want 5 (the 3M and 4M holes come from the cursor)", queries)
	}
}

func TestHoleCursorNeverGuessesAfterAnError(t *testing.T) {
	calls := 0
	h := &holeCursor{dataAt: -1, seekData: func(int64) (int64, error) {
		calls++
		return 0, errors.New("EINVAL")
	}}
	for off := int64(0); off < 4*ChunkSize; off += ChunkSize {
		if h.covers(off, ChunkSize) {
			t.Fatalf("covers(%d) = true after the filesystem could not answer", off)
		}
	}
	if calls != 1 {
		t.Fatalf("SEEK_DATA asked %d times after it failed, want 1", calls)
	}
	var none *holeCursor
	if none.covers(0, ChunkSize) {
		t.Fatal("a nil cursor (no SEEK_DATA on this OS) reported a hole")
	}
}
