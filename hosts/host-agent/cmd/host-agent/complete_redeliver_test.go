package main

import (
	"errors"
	"testing"
	"time"
)

// A control plane restart outlasting the quick retries must not lose the
// completion: the row would stay in_progress and fence the sandbox's delete.
func TestRedeliverCompletionOutlastsCPRestart(t *testing.T) {
	down := errors.New("dial tcp: connect: connection refused")
	var slept time.Duration
	calls := 0
	post := func() error {
		calls++
		if slept < 90*time.Second { // the CP is back after 90 s
			return down
		}
		return nil
	}
	if err := redeliverCompletion(post, 30*time.Minute, func(d time.Duration) { slept += d }); err != nil {
		t.Fatalf("completion lost across a 90 s outage: %v", err)
	}
	if calls < 2 {
		t.Fatalf("calls=%d", calls)
	}

	// A refusal is an answer: resending it changes nothing.
	calls = 0
	refused := &httpStatusError{status: 404, body: `{"error":"command not found"}`}
	if err := redeliverCompletion(func() error { calls++; return refused }, time.Hour, func(time.Duration) {}); !errors.Is(err, error(refused)) || calls != 1 {
		t.Fatalf("refusal: err=%v calls=%d", err, calls)
	}

	// 503 / 429 / network errors keep going, but only for the window.
	slept, calls = 0, 0
	busy := &httpStatusError{status: 503}
	if err := redeliverCompletion(func() error { calls++; return busy }, 5*time.Minute, func(d time.Duration) { slept += d }); err == nil {
		t.Fatal("never-reachable CP reported delivered")
	}
	if slept < 5*time.Minute || slept > 6*time.Minute {
		t.Fatalf("window not honoured: slept %s over %d calls", slept, calls)
	}
}
