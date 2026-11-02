//go:build linux

package vold

import (
	"testing"
	"time"
)

// A stream step's hold (StreamHolderPrefix) waits for the commit in flight
// to switch epochs, never for its upload; any other holder still waits for
// the whole commit; and the step is then one the next commit's freeze waits
// for (awaitCopySteps).
func TestAStreamHoldWaitsForTheSwitchNotTheUpload(t *testing.T) {
	m := &Mount{}
	returned := func(holder string) chan struct{} {
		done := make(chan struct{})
		go func() { m.HoldFor(holder, time.Second); close(done) }()
		return done
	}
	within := func(ch chan struct{}, d time.Duration) bool {
		select {
		case <-ch:
			return true
		case <-time.After(d):
			return false
		}
	}

	// A commit uploading: past its switch.
	m.commitMu.Lock()
	if !within(returned(StreamHolderPrefix+"1"), time.Second) {
		t.Fatal("a stream hold waited for a commit's upload")
	}
	other := returned(StepHolderPrefix + "sync1")
	if within(other, 50*time.Millisecond) {
		t.Fatal("a sync step's hold did not wait for the commit in flight")
	}
	m.commitMu.Unlock()
	if !within(other, time.Second) {
		t.Fatal("the sync step's hold never returned")
	}

	// A commit before its switch (it may still freeze): the stream hold waits.
	m.switchMu.Lock()
	s2 := returned(StreamHolderPrefix + "2")
	if within(s2, 50*time.Millisecond) {
		t.Fatal("a stream hold went ahead of a commit that may still freeze")
	}
	m.switchMu.Unlock()
	if !within(s2, time.Second) {
		t.Fatal("the stream hold never returned")
	}
	m.holdMu.Lock()
	stepping := m.stepping[StreamHolderPrefix+"2"]
	m.holdMu.Unlock()
	if !stepping {
		t.Fatal("the stream step is not one a commit's freeze waits for")
	}
}
