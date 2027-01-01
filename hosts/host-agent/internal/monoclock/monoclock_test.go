package monoclock

import (
	"testing"
	"time"
)

func near(d, want time.Duration) bool { return d >= want-time.Second && d <= want+time.Second }

// A step moves no age; what crosses the process boundary is wall clock, and
// a stamp written out and read back after a restart keeps its age.
func TestStampsAcrossWallSteps(t *testing.T) {
	defer Advance(5 * time.Hour)() // stamps hours from time.Now()
	s := Now()
	defer Advance(time.Minute)()
	defer StepWall(-3 * time.Hour)()
	if d := Since(s); !near(d, time.Minute) {
		t.Fatalf("Since after a step back: %s, want 1m", d)
	}
	if d := time.Since(Time(s)); !near(d, time.Minute) {
		t.Fatalf("time.Since(Time(s)) = %s, want 1m", d)
	}
	wall := time.Now().Add(5*time.Hour + time.Minute - 3*time.Hour)
	if d := wall.Sub(Wall(s)); !near(d, time.Minute) {
		t.Fatalf("Wall(s) is %s before the stepped wall clock, want 1m", d)
	}
	if d := wall.Sub(WallOf(Time(s))); !near(d, time.Minute) {
		t.Fatalf("WallOf(Time(s)) is %s before the stepped wall clock, want 1m", d)
	}
	if d := Since(FromTime(time.Now().Add(-time.Minute))); !near(d, time.Minute) {
		t.Fatalf("FromTime of this process's time: %s ago, want 1m", d)
	}
	rec := Wall(s).UnixNano()
	defer Restart()()
	defer Advance(time.Minute)()
	if d := Since(FromTime(time.Unix(0, rec))); !near(d, 2*time.Minute) {
		t.Fatalf("a record read back after a restart: %s ago, want 2m", d)
	}
}
