package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestClockDecisionStepsABehindGuestForward(t *testing.T) {
	// A resumed guest froze at the stop: it is behind by the stop's length.
	if step, why := clockDecision(1_000, 1_000+int64(90*time.Minute), 0); !step {
		t.Fatalf("a guest 90 min behind must step, got no (%s)", why)
	}
	// Even a few ms behind steps on a resume (min drift 0): precision is the point.
	if step, _ := clockDecision(1_000, 1_000+int64(3*time.Millisecond), 0); !step {
		t.Fatal("a guest 3 ms behind must step when min_drift is 0")
	}
}

func TestClockDecisionLeavesASlightlyAheadGuestAlone(t *testing.T) {
	if step, why := clockDecision(1_000+int64(400*time.Millisecond), 1_000, 0); step || !strings.Contains(why, "ahead") {
		t.Fatalf("a guest 400 ms ahead must not be knocked back: step=%v why=%q", step, why)
	}
	// ...but a guest a second or more ahead is simply wrong and is corrected.
	if step, _ := clockDecision(1_000+int64(3*time.Second), 1_000, 0); !step {
		t.Fatal("a guest 3 s ahead must be stepped back")
	}
}

func TestClockDecisionHonoursMinDrift(t *testing.T) {
	// The periodic pass sends 2 s: an in-sync guest is left untouched.
	if step, why := clockDecision(1_000, 1_000+int64(1500*time.Millisecond), int64(2*time.Second)); step || why != "within min_drift" {
		t.Fatalf("1.5 s off with a 2 s min drift must not step: step=%v why=%q", step, why)
	}
	if step, _ := clockDecision(1_000, 1_000+int64(5*time.Second), int64(2*time.Second)); !step {
		t.Fatal("5 s behind with a 2 s min drift must step")
	}
}

func TestDoClockSetSetsTheTargetPlusItsOwnElapsedTime(t *testing.T) {
	var got int64
	orig := settime
	settime = func(ns int64) error { got = ns; return nil }
	defer func() { settime = orig }()
	target := time.Now().Add(time.Hour).UnixNano()
	out := doClockSet(req{Op: "clock_set", UnixNs: target})
	if !out.OK || out.ClockStepped == nil || !*out.ClockStepped {
		t.Fatalf("expected a step, got %+v", out)
	}
	if got < target || got > target+int64(50*time.Millisecond) {
		t.Fatalf("set %d, want target %d plus only the handler's own elapsed time", got, target)
	}
	if out.ClockBeforeNs == 0 || out.ClockAfterNs == 0 {
		t.Fatalf("before/after readings missing: %+v", out)
	}
}

func TestDoClockSetRefusesAMissingTarget(t *testing.T) {
	called := false
	orig := settime
	settime = func(int64) error { called = true; return nil }
	defer func() { settime = orig }()
	if out := doClockSet(req{Op: "clock_set"}); out.OK || called {
		t.Fatalf("no unix_ns must be refused without touching the clock: %+v called=%v", out, called)
	}
}

func TestDoClockSetReportsANoStepOutLoud(t *testing.T) {
	orig := settime
	settime = func(int64) error { t.Fatal("must not set"); return nil }
	defer func() { settime = orig }()
	out := doClockSet(req{Op: "clock_set", UnixNs: time.Now().UnixNano(), MinDriftNs: int64(2 * time.Second)})
	b, _ := json.Marshal(out)
	if !out.OK || !strings.Contains(string(b), `"clock_stepped":false`) {
		t.Fatalf("a no-step reply must say clock_stepped:false explicitly, got %s", b)
	}
}

func TestAgentInfoAdvertisesClockSet(t *testing.T) {
	for _, c := range doAgentInfo().Caps {
		if c == "clock_set" {
			return
		}
	}
	t.Fatal("agent_info must advertise clock_set")
}
