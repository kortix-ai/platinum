package main

import (
	"errors"
	"testing"
	"time"
)

// A guest that answers only on its third try still gets reconfigured; one that
// never answers fails once the budget is spent, not before.
func TestGuestSendRetryOutlastsASlowGuest(t *testing.T) {
	orig := guestSendRawFn
	t.Cleanup(func() { guestSendRawFn = orig })

	var timeouts []time.Duration
	guestSendRawFn = func(_ string, _ map[string]any, timeout time.Duration) error {
		timeouts = append(timeouts, timeout)
		if len(timeouts) < 3 {
			return errors.New("i/o timeout")
		}
		return nil
	}
	if err := guestSendRetry("sbx_slow", map[string]any{"op": "reconfigure_net"}, 30*time.Second); err != nil {
		t.Fatalf("slow guest: %v", err)
	}
	if len(timeouts) != 3 || timeouts[0] != 2*time.Second || timeouts[1] != 4*time.Second || timeouts[2] != 8*time.Second {
		t.Fatalf("attempt timeouts %v, want 2s 4s 8s", timeouts)
	}

	calls := 0
	guestSendRawFn = func(_ string, _ map[string]any, timeout time.Duration) error {
		calls++
		time.Sleep(timeout / 100) // stand-in for a read that times out
		return errors.New("i/o timeout")
	}
	start := time.Now()
	if err := guestSendRetry("sbx_dead", map[string]any{"op": "reconfigure_net"}, 300*time.Millisecond); err == nil {
		t.Fatal("dead guest answered")
	}
	if calls < 2 || time.Since(start) > 2*time.Second {
		t.Fatalf("dead guest: %d calls in %s", calls, time.Since(start))
	}
}
