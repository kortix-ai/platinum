package vold

import (
	"testing"
	"time"
)

// The control plane can set a drive-log mount's flush-commit spacing; without
// it the host keeps its own (500 ms per waiting merge, at most 2 s).
func TestDriveLogFlushGapFollowsPolicy(t *testing.T) {
	jobs := func(n int) []pendingJob {
		out := make([]pendingJob, n)
		for i := range out {
			out[i] = pendingJob{JobID: "vmj"}
		}
		return out
	}
	cases := []struct {
		name    string
		policy  Policy
		pending int
		want    time.Duration
	}{
		{"host default, nothing waiting", Policy{}, 0, 500 * time.Millisecond},
		{"host default, three waiting", Policy{}, 3, 1500 * time.Millisecond},
		{"host default caps", Policy{}, 10, 2 * time.Second},
		{"policy min", Policy{DriveLogFlushGapMinMs: 100}, 3, 300 * time.Millisecond},
		{"policy min under the host cap", Policy{DriveLogFlushGapMinMs: 100}, 30, 2 * time.Second},
		{"policy cap", Policy{DriveLogFlushGapMinMs: 100, DriveLogFlushGapMaxMs: 400}, 30, 400 * time.Millisecond},
		// A cap below the step is lifted to one step, never to zero.
		{"cap below min", Policy{DriveLogFlushGapMinMs: 800, DriveLogFlushGapMaxMs: 300}, 2, 800 * time.Millisecond},
	}
	for _, c := range cases {
		m := &Mount{st: mountState{Policy: c.policy, PendingJobs: jobs(c.pending)}}
		if got := m.driveLogFlushGap(); got != c.want {
			t.Errorf("%s: driveLogFlushGap = %s, want %s", c.name, got, c.want)
		}
	}
}
