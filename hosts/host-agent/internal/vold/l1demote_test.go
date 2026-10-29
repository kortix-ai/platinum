//go:build linux

package vold

import (
	"context"
	"math/rand"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A disk filled through a series of commits on a full L1 keeps the blocks it
// wrote first and never wrote again: the versions later commits replaced go
// first, where plain LRU took the oldest blocks, which are the live ones.
func TestCommitDemotesReplacedBlocks(t *testing.T) {
	const size = 12 * BlockSize
	ms := volimg.NewMemStore()
	m, st := budgetMount(t, size, 16, false, nil, ms)
	m.d.raSem = nil
	ctx := context.Background()
	rng := rand.New(rand.NewSource(7))
	model := make([]byte, size)
	write := func(blks ...int64) {
		for _, blk := range blks {
			b := make([]byte, BlockSize)
			rng.Read(b)
			if err := m.writeAt(ctx, b, blk*BlockSize); err != nil {
				t.Fatal(err)
			}
			copy(model[blk*BlockSize:], b)
		}
		if _, err := m.commitEpoch(ctx, takeEpoch(t, m)); err != nil {
			t.Fatal(err)
		}
	}
	// Blocks 0-3 are written once; 4-7 four more times. The fifth commit
	// takes L1 past its 16 blocks and evicts six.
	write(0, 1, 2, 3)
	for range 4 {
		write(4, 5, 6, 7)
	}
	if m.d.l1.Evictions.Load() == 0 {
		t.Fatal("L1 never filled: the test proves nothing")
	}
	base := m.ls.Load().base
	for blk := range 8 {
		if !m.d.l1.Has("org", base.Blocks[blk].String()) {
			t.Errorf("live block %d left L1", blk)
		}
	}
	before := st.gets.Load()
	readBack(t, m, model)
	if n := st.gets.Load() - before; n != 0 {
		t.Fatalf("reading the committed disk back made %d store reads, want 0", n)
	}
}
