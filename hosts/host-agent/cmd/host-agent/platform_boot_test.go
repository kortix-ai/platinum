package main

import (
	"testing"
	"time"
)

// An upgrade must wait for open requests, hold new ones while it swaps, and
// give up waiting at its deadline rather than hang behind a terminal.
func TestGuestGatePause(t *testing.T) {
	g := guestGateFor("sbx_gate_test")
	defer forgetPlatformAgentState("sbx_gate_test")

	g.enter() // an open request
	done := make(chan bool)
	go func() { done <- g.pause(time.Second) }()
	time.Sleep(50 * time.Millisecond)

	entered := make(chan struct{})
	go func() { g.enter(); close(entered); g.leave() }()
	select {
	case <-entered:
		t.Fatal("a new request got through a pausing gate")
	case <-time.After(50 * time.Millisecond):
	}

	g.leave() // the open request ends
	if idle := <-done; !idle {
		t.Fatal("pause did not see the guest go idle")
	}
	select {
	case <-entered:
		t.Fatal("a held request got through before resume")
	case <-time.After(50 * time.Millisecond):
	}
	g.resume()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("resume did not release the held request")
	}

	g.enter() // one that outlives the wait
	t0 := time.Now()
	if g.pause(100 * time.Millisecond) {
		t.Fatal("pause reported idle with a request open")
	}
	if d := time.Since(t0); d > 500*time.Millisecond {
		t.Fatalf("pause waited %s past its 100ms deadline", d)
	}
	g.resume()
	g.leave()
}
