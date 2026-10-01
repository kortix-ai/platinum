package main

import (
	"testing"
	"time"
)

// The orphan sweep's age window shrinks only under disk pressure (gc.go).
func TestCasGCSafetyWindowShrinksOnlyUnderDiskPressure(t *testing.T) {
	if got := casGCSafetyWindowFor(60, true); got != 24*time.Hour {
		t.Fatalf("a healthy disk keeps the day-long window, got %s", got)
	}
	if got := casGCSafetyWindowFor(74, true); got != 24*time.Hour {
		t.Fatalf("below early reclaim keeps the day-long window, got %s", got)
	}
	if got := casGCSafetyWindowFor(75, true); got != 2*time.Hour {
		t.Fatalf("early reclaim uses the two-hour window before emergency pressure, got %s", got)
	}
	if got := casGCSafetyWindowFor(96, true); got != 2*time.Hour {
		t.Fatalf("under pressure the window is two hours, got %s", got)
	}
	if got := casGCSafetyWindowFor(0, false); got != 24*time.Hour {
		t.Fatal("an unreadable disk usage must fail safe to the day-long window")
	}
	if got := casGCSafetyWindowFor(96, false); got != 24*time.Hour {
		t.Fatal("an invalid high reading must not shorten the safety window")
	}
	if casGCSafetyWindowUnderPressure < 4*30*time.Minute {
		t.Fatal("the pressured window must stay well above a push's 30-minute deadline")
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
