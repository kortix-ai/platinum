package main

import (
	"testing"
	"time"
)

// A stop waits out a pull between its guest unmount and remount, and gives
// up (no memory image of that mount) when the pull outlasts the wait.
func TestVolPullGateWithin(t *testing.T) {
	const id = "vm_pullgate_test"
	pg := volPullGate(id)
	pg.Lock() // a pull under way
	go func() { time.Sleep(100 * time.Millisecond); pg.Unlock() }()
	release, ok := volPullGateWithin(id, time.Second)
	if !ok {
		t.Fatal("the stop did not get the gate once the pull ended")
	}
	start := time.Now()
	_, ok = volPullGateWithin(id, 150*time.Millisecond) // a second stop while the first holds it
	if ok || time.Since(start) < 150*time.Millisecond {
		t.Fatalf("got a held gate (ok=%v after %s)", ok, time.Since(start))
	}
	release()
	if r, ok := volPullGateWithin(id, 10*time.Millisecond); !ok {
		t.Fatal("the gate stayed held after release")
	} else {
		r()
	}
}
