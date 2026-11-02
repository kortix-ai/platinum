package volimg

import (
	"bytes"
	"context"
	"errors"
	"math/rand"
	"testing"
)

// A scratch image that may spill takes more copied-up bytes than its budget:
// the blocks copied up first are stored and referenced by sha, read back
// when written again, and the published image holds every byte written.
// Without SpillToStore the same writes fail with ErrScratchFull.
func TestLayeredSpillsPastItsBudget(t *testing.T) {
	ctx := context.Background()
	st := NewMemStore()
	const blocks = 24
	size := int64(blocks * BlockSize)
	rnd := rand.New(rand.NewSource(7))
	want := make([]byte, size)
	rnd.Read(want)
	for i := 0; i < blocks; i += 5 {
		clear(want[int64(i)*BlockSize : int64(i+1)*BlockSize]) // some holes
	}
	seed := NewLayered(ctx, st, "org", NewEmptyMap(size, FSInfo{Type: "ext4", BlockSize: 4096}), 1<<30)
	if _, err := seed.WriteAt(want, 0); err != nil {
		t.Fatal(err)
	}
	base, _, _, err := seed.Publish(ctx, "org/vol/base", 4)
	if err != nil {
		t.Fatal(err)
	}

	// The writes: small ones into stored blocks (kept pending), whole
	// blocks, partial rewrites of blocks written (and spilled) before, and
	// zeroed ranges.
	type write struct {
		off int64
		n   int
	}
	var ws []write
	for i := int64(0); i < blocks; i++ {
		ws = append(ws, write{i*BlockSize + 4096*(i%7), 3000})
	}
	for i := int64(1); i < blocks; i += 3 {
		ws = append(ws, write{i * BlockSize, BlockSize})
	}
	for i := int64(0); i < blocks; i += 2 {
		ws = append(ws, write{i*BlockSize + 100_000, 200_000})
	}
	apply := func(l *Layered, model []byte) error {
		r := rand.New(rand.NewSource(11))
		for k, w := range ws {
			p := make([]byte, w.n)
			r.Read(p)
			if k%9 == 4 {
				if err := l.Zero(w.off, int64(w.n)); err != nil {
					return err
				}
				clear(model[w.off : w.off+int64(w.n)])
				continue
			}
			if _, err := l.WriteAt(p, w.off); err != nil {
				return err
			}
			copy(model[w.off:], p)
		}
		return nil
	}

	held := NewLayered(ctx, st, "org", base, 4*BlockSize)
	if err := apply(held, append([]byte(nil), want...)); !errors.Is(err, ErrScratchFull) {
		t.Fatalf("over budget without spilling: %v, want ErrScratchFull", err)
	}

	l := NewLayered(ctx, st, "org", base, 4*BlockSize)
	l.SpillToStore()
	model := append([]byte(nil), want...)
	if err := apply(l, model); err != nil {
		t.Fatalf("over budget with spilling: %v", err)
	}
	if l.Spilled.Load() == 0 {
		t.Fatal("nothing was spilled")
	}
	l.mu.Lock()
	used := l.used
	l.mu.Unlock()
	if used > 4*BlockSize {
		t.Fatalf("holds %d bytes, budget %d", used, 4*BlockSize)
	}
	got := make([]byte, size)
	if _, err := l.ReadAt(got, 0); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, model) {
		t.Fatal("the spilled image reads other bytes than were written")
	}
	pub, _, _, err := l.Publish(ctx, "org/vol/next", 4)
	if err != nil {
		t.Fatal(err)
	}
	back := NewLayered(ctx, st, "org", pub, 1)
	if _, err := back.ReadAt(got, 0); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, model) {
		t.Fatal("the published image differs from what was written")
	}
}

// A spilling image stores the blocks written least recently, not the ones
// copied up first: a merge copies up the superblock, bitmaps and the
// directories it keeps writing before anything else, and storing those had
// every next write read them back (and store them again).
func TestLayeredSpillKeepsTheBlocksItKeepsWriting(t *testing.T) {
	ctx := context.Background()
	st := NewMemStore()
	const blocks = 40
	size := int64(blocks * BlockSize)
	l := NewLayered(ctx, st, "org", NewEmptyMap(size, FSInfo{Type: "ext4", BlockSize: 4096}), 4*BlockSize)
	l.SpillToStore()
	hot := []int64{0, 1}
	p := make([]byte, 4096)
	for i := int64(2); i < blocks; i++ {
		rand.New(rand.NewSource(i)).Read(p)
		if _, err := l.WriteAt(p, i*BlockSize); err != nil {
			t.Fatal(err)
		}
		for _, h := range hot {
			if _, err := l.WriteAt(p[:512], h*BlockSize+(i%8)*512); err != nil {
				t.Fatal(err)
			}
		}
	}
	if l.Spilled.Load() == 0 {
		t.Fatal("nothing was spilled")
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, h := range hot {
		if _, ok := l.dirty[h]; !ok {
			t.Fatalf("block %d, written after every other block, was stored and dropped (%d spilled)", h, l.Spilled.Load())
		}
	}
}
