package main

import (
	"errors"
	"testing"
	"time"
)

func TestPostCompleteWithRetryFirstRetryIsQuick(t *testing.T) {
	var slept []time.Duration
	calls := 0
	err := postCompleteWithRetry(func() error {
		calls++
		if calls == 1 {
			return errors.New("503 transient DB connection drop")
		}
		return nil
	}, func(d time.Duration) { slept = append(slept, d) })
	if err != nil || calls != 2 {
		t.Fatalf("err=%v calls=%d, want nil after 2", err, calls)
	}
	if len(slept) != 1 || slept[0] != 100*time.Millisecond {
		t.Fatalf("slept %v, want one 100ms wait before the retry", slept)
	}
}

func TestPostCompleteWithRetryGivesUpAfterTheWindow(t *testing.T) {
	var total time.Duration
	calls := 0
	boom := errors.New("down")
	err := postCompleteWithRetry(func() error { calls++; return boom }, func(d time.Duration) { total += d })
	if !errors.Is(err, boom) || calls != 5 {
		t.Fatalf("err=%v calls=%d, want the last error after 5 attempts", err, calls)
	}
	if total != 5400*time.Millisecond {
		t.Fatalf("waited %v in all, want 5.4s: 3.4s between attempts, 2s before the background resends (the old loop: 7.5s)", total)
	}
}

func TestPostCompleteWithRetryNoWaitWhenTheFirstSucceeds(t *testing.T) {
	waits := 0
	if err := postCompleteWithRetry(func() error { return nil }, func(time.Duration) { waits++ }); err != nil || waits != 0 {
		t.Fatalf("err=%v waits=%d", err, waits)
	}
}
