package vold

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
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

// Waiting counts a read only while it waits on its fetch: it is back to zero
// after a fetch that failed and after one that panicked.
func TestL1WaitingCountsAReadOnlyWhileItWaits(t *testing.T) {
	l1, err := NewL1(t.TempDir(), 0)
	if err != nil {
		t.Fatal(err)
	}
	p := make([]byte, 16)
	release := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, err := l1.ReadAt(context.Background(), "org", strings.Repeat("a1", 32), p, 0, func(context.Context) ([]byte, error) {
			<-release
			return make([]byte, BlockSize), nil
		})
		done <- err
	}()
	for deadline := time.Now().Add(5 * time.Second); l1.Waiting.Load() != 1; time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("a read waiting on its fetch: Waiting %d, want 1", l1.Waiting.Load())
		}
	}
	close(release)
	if err := <-done; err != nil || l1.Waiting.Load() != 0 {
		t.Fatalf("after the fetch: %v, Waiting %d", err, l1.Waiting.Load())
	}
	if _, err := l1.ReadAt(context.Background(), "org", strings.Repeat("b2", 32), p, 0, func(context.Context) ([]byte, error) {
		return nil, errors.New("boom")
	}); err == nil || l1.Waiting.Load() != 0 {
		t.Fatalf("after a failed fetch: %v, Waiting %d", err, l1.Waiting.Load())
	}
	func() {
		defer func() { _ = recover() }()
		_, _ = l1.ReadAt(context.Background(), "org", strings.Repeat("c3", 32), p, 0, func(context.Context) ([]byte, error) {
			panic("fault")
		})
	}()
	if n := l1.Waiting.Load(); n != 0 {
		t.Fatalf("after a fetch that panicked: Waiting %d, want 0", n)
	}
}
