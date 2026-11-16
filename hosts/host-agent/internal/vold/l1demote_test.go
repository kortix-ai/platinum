//go:build linux

package vold

import (
	"context"
	"math/rand"
	"os"
	"testing"
	"time"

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
		if !m.d.l1.Has("org", blockAt(t, base, int64(blk)).String()) {
			t.Errorf("live block %d left L1", blk)
		}
	}
	before := st.gets.Load()
	readBack(t, m, model)
	if n := st.gets.Load() - before; n != 0 {
		t.Fatalf("reading the committed disk back made %d store reads, want 0", n)
	}
}

// A demotion outlives a restart: the LRU rebuilt from file times keeps the
// demoted block at the eviction end, not in front of older live blocks.
func TestDemoteSurvivesRestart(t *testing.T) {
	dir := t.TempDir()
	open := func() *L1 {
		l, err := NewL1(dir, 0)
		if err != nil {
			t.Fatal(err)
		}
		for !l.scanned.Load() {
			time.Sleep(time.Millisecond)
		}
		return l
	}
	l := open()
	a, b, c := sum([]byte{1}), sum([]byte{2}), sum([]byte{3})
	t0 := time.Now().Add(-time.Hour)
	for i, s := range []Sha{a, b, c} {
		if err := l.Insert("org", s.String(), []byte{byte(i)}); err != nil {
			t.Fatal(err)
		}
		at := t0.Add(time.Duration(i) * time.Minute)
		if err := os.Chtimes(l.path(l1Key("org", s.String())), at, at); err != nil {
			t.Fatal(err)
		}
	}
	if n := l.Demote("org", []Sha{c}); n != 1 {
		t.Fatalf("demoted %d, want 1", n)
	}
	cp := l.path(l1Key("org", c.String()))
	for deadline := time.Now().Add(5 * time.Second); ; {
		if info, err := os.Stat(cp); err == nil && info.ModTime().Equal(demotedMtime) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("demoted block's mtime never set")
		}
		time.Sleep(time.Millisecond)
	}
	l2 := open()
	if k := l2.lru.Back().Value.(*l1Entry).key; k != l1Key("org", c.String()) {
		t.Fatalf("eviction end after restart is %s, want the demoted block", k)
	}
	if k := l2.lru.Front().Value.(*l1Entry).key; k != l1Key("org", b.String()) {
		t.Fatalf("front after restart is %s, want the newest live block", k)
	}
}
