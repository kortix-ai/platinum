package monoclock

import (
	"testing"
	"time"
)

func TestStampsIgnoreWallSteps(t *testing.T) {
	s := Now() - int64(time.Minute)
	undo := StepWall(-3 * time.Hour)
	defer undo()
	if d := Since(s); d < time.Minute || d > time.Minute+time.Second {
		t.Fatalf("Since after a step back: %s, want 1m", d)
	}
	if got := Time(s).UnixNano(); got != s {
		t.Fatalf("Time(s).UnixNano() = %d, want %d", got, s)
	}
	if d := time.Since(Time(s)); d < time.Minute || d > time.Minute+time.Second {
		t.Fatalf("time.Since(Time(s)) = %s, want 1m", d)
	}
	if d := Since(FromTime(time.Now().Add(-time.Minute))); d < time.Minute || d > time.Minute+time.Second {
		t.Fatalf("FromTime of this process's time: %s ago, want 1m", d)
	}
	// A wall-clock time read from a record, an hour before the step: the
	// step is on the wall clock, so it counts.
	rec := time.Unix(0, time.Now().Add(-time.Hour).UnixNano())
	if d := Since(FromTime(rec)); d > -2*time.Hour+time.Second || d < -2*time.Hour-time.Second {
		t.Fatalf("FromTime of a record after a 3 h step back: %s ago, want -2h", d)
	}
}
