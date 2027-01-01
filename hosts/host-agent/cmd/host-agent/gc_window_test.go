package main

import (
	"testing"
	"time"
)

// The orphan window must outlast a push's 30-minute deadline, or a chunk primed
// before its manifest is published is swept and refetched (gc.go).
func TestCasGCSafetyWindowOutlastsAPush(t *testing.T) {
	if casGCSafetyWindow < 4*30*time.Minute {
		t.Fatalf("the orphan window must stay well above a push's 30-minute deadline, got %s", casGCSafetyWindow)
	}
}

// A manifest read that stalls must be retried quickly and often, never sat
// out for a minute three times (gc.go).
func TestCasGCManifestFetchRetriesAreShortAndMany(t *testing.T) {
	if casGCManifestFetchTimeout > 20*time.Second {
		t.Fatalf("one attempt must not sit out a stalled socket for long, got %s", casGCManifestFetchTimeout)
	}
	if casGCManifestFetchTries < 6 {
		t.Fatalf("a stalled socket is a retry, not an abort: want ≥ 6 attempts, got %d", casGCManifestFetchTries)
	}
}
