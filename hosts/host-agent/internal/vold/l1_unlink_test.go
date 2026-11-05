package vold

import (
	"bytes"
	"os"
	"strings"
	"sync"
	"testing"
)

// A block chosen for eviction and then pinned and re-stored by a fast ack must
// keep its fresh file: the pending unlink is skipped.
func TestL1EvictionSkipsABlockPinnedAfterItWasChosen(t *testing.T) {
	l, err := NewL1(t.TempDir(), 1<<30)
	if err != nil {
		t.Fatal(err)
	}
	sha := strings.Repeat("ab", 32)
	raw := bytes.Repeat([]byte{7}, 4096)
	if err := l.InsertDurable("org", sha, raw); err != nil {
		t.Fatal(err)
	}
	l.mu.Lock()
	victim := l.removeLocked(l1Key("org", sha)) // chosen by EvictTo, not yet unlinked
	l.mu.Unlock()

	l.Pin("org", sha)
	if err := l.InsertDurable("org", sha, raw); err != nil { // fast ack re-stores it
		t.Fatal(err)
	}
	l.unlinkVictims([]*l1Entry{victim})

	if _, err := os.Stat(l.path(l1Key("org", sha))); err != nil {
		t.Fatalf("pinned block's file was unlinked: %v", err)
	}
	if !l.Has("org", sha) {
		t.Fatal("pinned block is not in the index")
	}

	// Pinned but not yet indexed (file written, adopt pending): kept and re-indexed.
	sha2 := strings.Repeat("cd", 32)
	if err := l.InsertDurable("org", sha2, raw); err != nil {
		t.Fatal(err)
	}
	l.mu.Lock()
	v2 := l.removeLocked(l1Key("org", sha2))
	l.mu.Unlock()
	l.Pin("org", sha2)
	l.unlinkVictims([]*l1Entry{v2})
	if _, err := os.Stat(l.path(l1Key("org", sha2))); err != nil || !l.Has("org", sha2) {
		t.Fatalf("pinned victim not kept and re-indexed: stat=%v has=%v", err, l.Has("org", sha2))
	}
}

// Pin + InsertDurable racing EvictTo never loses a pinned block's file.
func TestL1PinnedInsertDurableRacesEvictTo(t *testing.T) {
	l, err := NewL1(t.TempDir(), 0)
	if err != nil {
		t.Fatal(err)
	}
	raw := bytes.Repeat([]byte{9}, 4096)
	shaOf := func(i int) string {
		return strings.Repeat(string("0123456789abcdef"[i%16]), 62) + string("0123456789abcdef"[(i/16)%16]) + string("0123456789abcdef"[(i/256)%16])
	}
	const n = 300
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
				l.EvictTo(0)
			}
		}
	}()
	for i := 0; i < n; i++ {
		sha := shaOf(i)
		l.Pin("org", sha)
		if err := l.InsertDurable("org", sha, raw); err != nil {
			t.Fatal(err)
		}
		// Evict the way the cache does, behind the insert.
		l.EvictTo(0)
	}
	close(stop)
	wg.Wait()
	for i := 0; i < n; i++ {
		if _, err := os.Stat(l.path(l1Key("org", shaOf(i)))); err != nil {
			t.Fatalf("block %d pinned but its file is gone: %v", i, err)
		}
	}
}
