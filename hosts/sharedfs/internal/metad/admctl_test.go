package metad

import (
	"testing"
	"time"
)

// admRun feeds samples to a fresh controller driving one limit (lo 8, hi
// 32, starting at start) and returns the limit after each tick.
func admRun(start int64, samples []admSample) []int64 {
	var c admCtl
	var a aimd
	a.init(start, 8, 32)
	out := make([]int64, 0, len(samples))
	for _, s := range samples {
		switch c.step(s) {
		case admGrow:
			a.inc()
		case admShrink:
			a.dec()
		}
		out = append(out, a.limit())
	}
	return out
}

func steady(lat time.Duration, n int) []admSample {
	s := make([]admSample, n)
	for i := range s {
		s[i] = admSample{lat: lat}
	}
	return s
}

func ms(n int) time.Duration { return time.Duration(n) * time.Millisecond }

// The commit-latency rule: shrink above commitTarget, grow below half of
// it, hold between.
func TestAdmissionCommitLatencyRule(t *testing.T) {
	if got := admRun(16, steady(ms(100), 50)); got[len(got)-1] != 32 {
		t.Errorf("steady 100 ms: limit %v, want 32 (top)", got)
	}
	if got := admRun(32, steady(ms(400), 20)); got[len(got)-1] != 8 {
		t.Errorf("steady 400 ms: limit %v, want 8 (floor)", got)
	}
	got := admRun(16, steady(ms(250), 50))
	for _, v := range got {
		if v != 16 {
			t.Fatalf("steady 250 ms: limit moved %v, want 16 throughout", got)
		}
	}
}

// A renew past renewBound/2 or a lease group that ran out of time shrinks
// the limits even while the commit latency is low.
func TestAdmissionShrinksOnRenewStress(t *testing.T) {
	got := admRun(32, append(steady(ms(200), 5), admSample{lat: ms(200), renewMax: renewBound/2 + time.Millisecond}))
	if got[len(got)-1] != 24 {
		t.Errorf("slow renew: limit %v, want 24", got)
	}
	got = admRun(32, append(steady(ms(200), 5), admSample{lat: ms(200), timeouts: 1}))
	if got[len(got)-1] != 24 {
		t.Errorf("group out of time: limit %v, want 24", got)
	}
}

// A store that saturates: each group transaction in flight adds 100 ms to
// the commit (32 in flight: 3.2 s), and a renew waits about one commit
// behind them. The offered load ramps up by one transaction per tick to
// twice the top limit; the controller, starting at the top, keeps every
// renew (answered or in flight) under renewBound and settles near the floor.
func TestAdmissionSaturatedStoreKeepsRenewsInBound(t *testing.T) {
	for _, ramp := range []int{1, 4} { // transactions added per tick
		var c admCtl
		var a aimd
		a.init(32, 8, 32)
		ewma := time.Duration(0)
		var worst time.Duration
		for tick := 0; tick < 300; tick++ { // 60 s
			inflight := min(a.limit(), int64(min(64, ramp*tick)))
			inst := 20*time.Millisecond + time.Duration(inflight)*100*time.Millisecond
			// the commit EWMA follows with a lag
			if ewma == 0 {
				ewma = inst
			} else {
				ewma += (inst - ewma) / 4
			}
			renew := inst // one commit behind the group in progress
			worst = max(worst, renew)
			switch c.step(admSample{lat: ewma, renewMax: renew}) {
			case admGrow:
				a.inc()
			case admShrink:
				a.dec()
			}
		}
		if worst >= renewBound {
			t.Errorf("ramp %d/tick: a renew took %v, bound %v", ramp, worst, renewBound)
		}
		if a.limit() > 12 {
			t.Errorf("ramp %d/tick: limit %d, want near the floor (8)", ramp, a.limit())
		}
		t.Logf("ramp %d/tick: worst renew %v, limit %d", ramp, worst, a.limit())
	}
}

// Renews getting slower tick after tick past renewBound/4 shrink the limits
// before any renew crosses renewBound/2.
func TestAdmissionShrinksOnRisingRenews(t *testing.T) {
	s := steady(ms(200), 5)
	for _, r := range []int{600, 700} {
		s = append(s, admSample{lat: ms(200), renewMax: ms(r)})
	}
	got := admRun(32, s)
	if got[len(got)-1] != 24 {
		t.Errorf("rising renews: limit %v, want 24", got)
	}
	// slow but steady renews below renewBound/2 do not shrink by themselves
	s = steady(ms(200), 5)
	for i := 0; i < 10; i++ {
		s = append(s, admSample{lat: ms(200), renewMax: ms(600)})
	}
	got = admRun(32, s)
	if got[len(got)-1] != 32 {
		t.Errorf("steady 600 ms renews: limit %v, want 32", got)
	}
}
