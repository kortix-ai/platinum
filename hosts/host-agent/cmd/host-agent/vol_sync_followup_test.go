package main

import (
	"sync"
	"testing"
	"time"
)

// A sync that leaves a SQLite database behind is followed by another, ever
// later while it still does, up to the cap; one that ends otherwise stops
// the follow-ups.
func TestVolSyncFollowUpBacksOffAndStops(t *testing.T) {
	const sbx, mount = "sbx_followup", "vm_followup"
	prevRun, prevMin, prevMax := volSyncRetryRun, volSyncRetryMin, volSyncRetryMax
	t.Cleanup(func() { volSyncRetryRun, volSyncRetryMin, volSyncRetryMax = prevRun, prevMin, prevMax })
	volSyncRetryMin, volSyncRetryMax = 20*time.Millisecond, 80*time.Millisecond

	var mu sync.Mutex
	var gaps []time.Duration
	last := time.Now()
	stillBehind := 5
	done := make(chan struct{})
	volSyncRetryRun = func(s, m string) {
		mu.Lock()
		gaps = append(gaps, time.Since(last))
		last = time.Now()
		stillBehind--
		behind := stillBehind > 0
		mu.Unlock()
		volSyncFollowUp(s, m, behind)
		if !behind {
			close(done)
		}
	}
	volSyncFollowUp(sbx, mount, true)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the follow-ups stopped before the database caught up")
	}
	time.Sleep(200 * time.Millisecond) // no run after the one at head
	mu.Lock()
	defer mu.Unlock()
	want := []time.Duration{20, 40, 80, 80, 80}
	if len(gaps) != len(want) {
		t.Fatalf("%d follow-ups, want %d: %v", len(gaps), len(want), gaps)
	}
	for i, g := range gaps {
		if w := want[i] * time.Millisecond; g < w || g > w+60*time.Millisecond {
			t.Fatalf("follow-up %d after %v, want %v (all %v)", i, g, w, gaps)
		}
	}
	volSyncRetryMu.Lock()
	_, left := volSyncRetries[mount]
	volSyncRetryMu.Unlock()
	if left {
		t.Fatal("a mount at head keeps a follow-up scheduled")
	}
}
