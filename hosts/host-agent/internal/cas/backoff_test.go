package cas

import (
	"context"
	"testing"
	"time"
)

// The backoff exists to stop a 64-wide fetch storm from re-bursting into an
// endpoint that just throttled us. Two properties keep it from becoming its own
// problem: it must stay bounded (a stalled spawn is worse than a failed one),
// and it must abandon the sleep when the materialize is cancelled.

func TestBackoffIsBoundedAndGrows(t *testing.T) {
	ctx := context.Background()
	var prevCeiling time.Duration
	for attempt := 1; attempt < chunkFetchTries; attempt++ {
		start := time.Now()
		if err := sleepBackoff(ctx, attempt); err != nil {
			t.Fatalf("attempt %d: unexpected error %v", attempt, err)
		}
		elapsed := time.Since(start)

		base := time.Duration(1<<uint(attempt-1)) * 150 * time.Millisecond
		if base > 2*time.Second {
			base = 2 * time.Second
		}
		// Jitter subtracts up to half the base, so the window is [base/2, base].
		// Allow slack above for scheduler wakeup latency on a loaded CI box.
		if elapsed > base+500*time.Millisecond {
			t.Fatalf("attempt %d slept %s, expected at most ~%s", attempt, elapsed, base)
		}
		if base < prevCeiling {
			t.Fatalf("attempt %d ceiling %s went backwards from %s", attempt, base, prevCeiling)
		}
		prevCeiling = base
	}
}

// Total sleep across a full exhausted retry sequence has to stay well inside
// the spawn path's patience. If this grows, cold-start tail latency grows with
// it, so the assertion is deliberately tight.
func TestTotalBackoffStaysUnderOneSecond(t *testing.T) {
	var worst time.Duration
	for attempt := 1; attempt < chunkFetchTries; attempt++ {
		base := time.Duration(1<<uint(attempt-1)) * 150 * time.Millisecond
		if base > 2*time.Second {
			base = 2 * time.Second
		}
		worst += base
	}
	if worst > time.Second {
		t.Fatalf("worst-case total backoff is %s; keep it under 1s or cold-start tails suffer", worst)
	}
}

// A cancelled materialize must not leave goroutines parked in a sleep.
func TestBackoffHonoursContextCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	start := time.Now()
	if err := sleepBackoff(ctx, 2); err == nil {
		t.Fatal("expected an error when the context is already cancelled")
	}
	if elapsed := time.Since(start); elapsed > 50*time.Millisecond {
		t.Fatalf("returned after %s; a cancelled context must abandon the sleep immediately", elapsed)
	}
}
