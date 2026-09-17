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
	if got := casGCSafetyWindowFor(diskPressureHighWaterPct-1, true); got != 24*time.Hour {
		t.Fatalf("just under the high-water mark keeps the day-long window, got %s", got)
	}
	if got := casGCSafetyWindowFor(diskPressureHighWaterPct, true); got != 2*time.Hour {
		t.Fatalf("at the high-water mark the window is two hours, got %s", got)
	}
	if got := casGCSafetyWindowFor(96, true); got != 2*time.Hour {
		t.Fatalf("under pressure the window is two hours, got %s", got)
	}
	if got := casGCSafetyWindowFor(0, false); got != 24*time.Hour {
		t.Fatal("an unreadable disk usage must fail safe to the day-long window")
	}
	if casGCSafetyWindowUnderPressure < 4*30*time.Minute {
		t.Fatal("the pressured window must stay well above a push's 30-minute deadline")
	}
}
