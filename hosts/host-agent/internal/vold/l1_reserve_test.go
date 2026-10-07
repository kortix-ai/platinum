package vold

import (
	"bytes"
	"context"
	"sync"
	"testing"
)

// Inside the data-disk reserve the block cache stops storing, but a read must
// still return the block: the reserve keeps space for guests, it must never
// fail their reads. Concurrent readers that joined the one fetch get it too.
func TestL1RefusedAdmitStillServesReads(t *testing.T) {
	l, err := NewL1(t.TempDir(), 1<<30)
	if err != nil {
		t.Fatal(err)
	}
	l.admit = func() bool { return false }
	block := bytes.Repeat([]byte{0xab}, BlockSize)
	release := make(chan struct{})
	fetch := func(context.Context) ([]byte, error) { <-release; return block, nil }

	var wg sync.WaitGroup
	errs := make([]error, 4)
	bufs := make([][]byte, 4)
	for i := range errs {
		i := i
		bufs[i] = make([]byte, 4096)
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, errs[i] = l.ReadAt(context.Background(), "org", "aa11", bufs[i], 8192, fetch)
		}()
	}
	close(release)
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("reader %d: %v", i, err)
		}
		if !bytes.Equal(bufs[i], block[8192:8192+4096]) {
			t.Fatalf("reader %d got wrong bytes", i)
		}
	}
	if l.Has("org", "aa11") || l.Bytes() != 0 {
		t.Fatal("a refused block was stored")
	}
	if l.Refused.Load() == 0 {
		t.Fatal("refusal not counted")
	}
	if err := l.Insert("org", "bb22", block); err != nil {
		t.Fatalf("a refused commit insert must not be an error: %v", err)
	}
}
