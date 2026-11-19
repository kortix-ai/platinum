package main

import (
	"testing"
	"time"
)

// The command poll switched from a 25ms busy-loop to a long-poll: the agent asks the
// CP to hold the request open (wait_ms) instead of asking 25 times a second. On prod
// that endpoint was 55.6% of all database table-scan load and ~50 of 57 tx/s.
//
// idleBackoff is the safety valve. The agent cannot know whether the CP understands
// wait_ms, so it infers support from how long the call took. Getting this wrong in the
// "CP is old" direction turns a 25ms poll into an unthrottled hot loop, which is worse
// than the problem being fixed — so the boundary is pinned here.
func TestIdleBackoff(t *testing.T) {
	tests := []struct {
		name    string
		elapsed time.Duration
		want    time.Duration
	}{
		// OLD CP: ignores wait_ms and answers immediately. Must fall back to the
		// previous cadence, never to zero.
		{"instant reply — old CP", 2 * time.Millisecond, 25 * time.Millisecond},
		{"fast reply — old CP over a WAN", 200 * time.Millisecond, 25 * time.Millisecond},
		// A slow WAN reply from an OLD CP is still well under half the wait window.
		{"slow reply — old CP, still not a wait", 2 * time.Second, 25 * time.Millisecond},
		{"just under the threshold", pollWaitMs*time.Millisecond/2 - time.Millisecond, 25 * time.Millisecond},

		// NEW CP: actually waited. Sleeping again would add pure latency.
		{"exactly at the threshold", pollWaitMs * time.Millisecond / 2, 0},
		{"woken mid-wait, past the threshold", pollWaitMs * time.Millisecond * 3 / 4, 0},
		{"full wait elapsed", pollWaitMs * time.Millisecond, 0},
		{"longer than the wait (slow CP)", pollWaitMs*time.Millisecond + 2*time.Second, 0},

		// Degenerate: a clock that goes backwards must not produce a negative sleep.
		{"zero elapsed", 0, 25 * time.Millisecond},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := idleBackoff(tc.elapsed); got != tc.want {
				t.Fatalf("idleBackoff(%v) = %v, want %v", tc.elapsed, got, tc.want)
			}
		})
	}
}

// The timeout must exceed the wait, or every long-poll reads as a failure and the agent
// falls into its 500ms error backoff — silently reverting to a slow poll while logging
// an error per cycle. This is the kind of mismatch that only shows up in production.
func TestPollTimeoutExceedsWait(t *testing.T) {
	wait := pollWaitMs * time.Millisecond
	if pollTimeout <= wait {
		t.Fatalf("pollTimeout (%v) must exceed pollWaitMs (%v)", pollTimeout, wait)
	}
	if margin := pollTimeout - wait; margin < time.Second {
		t.Fatalf("margin %v is too tight for CP scheduling + round trip", margin)
	}
}

// The CP caps any wait at MAX_POLL_WAIT_MS (apps/api/src/api/hosts.ts = 8000). Asking
// for more would mean the server returns before we expect it, and idleBackoff would
// then misread a real ~8s wait as an old CP and re-introduce the 25ms busy-loop sleep
// (the 2026-10-14 MAX_POLL_WAIT_MS 25s->8s regression: pollWaitMs=20000 > cap=8000).
func TestPollWaitWithinServerCap(t *testing.T) {
	const serverCapMs = 8000 // MAX_POLL_WAIT_MS in apps/api/src/api/hosts.ts
	if pollWaitMs > serverCapMs {
		t.Fatalf("pollWaitMs %d exceeds the CP cap %d", pollWaitMs, serverCapMs)
	}
}
