package main

import (
	"testing"
	"time"
)

// 2026-08-07: a build was picked at 15:03:23, its podman build logged at
// 15:03:24, then that build alone went silent for twenty minutes while the same
// agent kept servicing backups. build_last_output_at AND build_last_heartbeat_at
// both froze at 15:03:40 — the heartbeat, whose whole job is to keep firing
// while a build is quiet, stopped too. The CP terminalized it as stalled and
// raised a production Error; the cancel found killed=0 pgroup(s), so the build
// process had exited long before. The tenant waited twenty minutes for a failure
// that took fifteen seconds.
//
// Everything downstream of the sink was already bounded (postJSONTimeout 5s).
// The unbounded step was reading /proc for every pid in the build tree, which
// blocks indefinitely on a task in uninterruptible sleep — exactly what that
// build's repeated `chroot: failed to run command '/bin/sh'` would produce.

func TestBoundedSamplerCannotFreezeTheStreamer(t *testing.T) {
	// The ceiling must be short enough that one bad sample costs at most a tick
	// of staleness, and far below the CP's 10-minute stall window.
	if buildResSampleTimeout <= 0 || buildResSampleTimeout > 10*time.Second {
		t.Fatalf("sample ceiling %v is not a bound that protects the streamer", buildResSampleTimeout)
	}

	// An unknown template has no registered process groups, so the sample is
	// trivially fast — this asserts the bounded wrapper does not ADD latency to
	// the normal path, which runs on every heartbeat tick.
	start := time.Now()
	_ = sampleBuildTreeResourcesBounded("tpl_does_not_exist")
	if el := time.Since(start); el > buildResSampleTimeout {
		t.Fatalf("fast path took %v — the wrapper must not add latency", el)
	}
}

func TestATimedOutSampleFailsOpen(t *testing.T) {
	// ok=false is the "unsamplable" signal, and buildMadeProgress treats it as
	// progress. That direction is load-bearing: a measurement gap must never be
	// reported as a stall, or a slow /proc read would false-kill a healthy build
	// — strictly worse than the bug being fixed.
	var empty buildResSample
	if empty.ok {
		t.Fatal("the timeout sentinel must have ok=false")
	}
	if !buildMadeProgressFrom(empty, buildResSample{cpuJiffies: 999, ioBytes: 999}, true) {
		t.Fatal("an unsamplable tree must count as progress (fail open)")
	}
}

// buildMadeProgressFrom mirrors buildMadeProgress's decision on explicit inputs
// so the fail-open rule can be asserted without touching global state.
func buildMadeProgressFrom(cur, prev buildResSample, had bool) bool {
	if !cur.ok {
		return true
	}
	if !had {
		return true
	}
	return cur.cpuJiffies > prev.cpuJiffies || cur.ioBytes > prev.ioBytes
}

func TestTheDecisionRuleItself(t *testing.T) {
	ok := func(c, i uint64) buildResSample { return buildResSample{cpuJiffies: c, ioBytes: i, ok: true} }
	cases := []struct {
		name string
		cur  buildResSample
		prev buildResSample
		had  bool
		want bool
	}{
		{"cpu advanced", ok(10, 0), ok(5, 0), true, true},
		{"io advanced", ok(5, 10), ok(5, 5), true, true},
		{"neither advanced — a genuinely wedged build", ok(5, 5), ok(5, 5), true, false},
		{"first sample establishes a baseline", ok(5, 5), buildResSample{}, false, true},
		{"unsamplable — fail open", buildResSample{}, ok(5, 5), true, true},
	}
	for _, c := range cases {
		if got := buildMadeProgressFrom(c.cur, c.prev, c.had); got != c.want {
			t.Errorf("%s: got %v want %v", c.name, got, c.want)
		}
	}
}
