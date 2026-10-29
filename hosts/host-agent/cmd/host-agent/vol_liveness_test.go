package main

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

func withVolLiveness(t *testing.T, probe func() (vold.VersionReply, error), work func() (uint64, bool)) {
	t.Helper()
	prevProbe, prevWork := volVersionProbe, volDaemonWork
	volVersionProbe = func(context.Context, *vold.Client) (vold.VersionReply, error) { return probe() }
	volDaemonWork = func([]int) (uint64, bool) { return work() }
	volLive.mu.Lock()
	volLive.unansweredSince, volLive.base, volLive.baseOK, volLive.progress = time.Time{}, 0, false, 0
	volLive.mu.Unlock()
	t.Cleanup(func() { volVersionProbe, volDaemonWork = prevProbe, prevWork })
}

// A daemon whose stats calls time out but that answers /v1/version (no lock)
// is slow, not wedged: it is kept, whatever its progress.
func TestVolSlowStatsKeepsADaemonThatAnswersVersion(t *testing.T) {
	withVolLiveness(t, func() (vold.VersionReply, error) { return vold.VersionReply{Progress: 7}, nil },
		func() (uint64, bool) { return 0, true })
	for i := 0; i < 3; i++ {
		if restart, why := volJudgeSlowStats(context.Background(), nil, 42); restart {
			t.Fatalf("round %d: restarted a daemon that answers version (%s)", i, why)
		}
	}
}

// One that answers nothing is kept while its process works (a commit stuck
// in a loaded disk's writeback still burns CPU and moves bytes), and
// restarted once it does nothing.
func TestVolSlowStatsRestartsOnlyAnIdleSilentDaemon(t *testing.T) {
	work := uint64(100)
	withVolLiveness(t, func() (vold.VersionReply, error) { return vold.VersionReply{}, errors.New("context deadline exceeded") },
		func() (uint64, bool) { return work, true })
	volLive.failing(90, true) // the sample when stats began to fail
	if restart, why := volJudgeSlowStats(context.Background(), nil, 42); restart {
		t.Fatalf("restarted a silent daemon that is working (%s)", why)
	}
	work = 150
	if restart, why := volJudgeSlowStats(context.Background(), nil, 42); restart {
		t.Fatalf("restarted a silent daemon that is still working (%s)", why)
	}
	if restart, why := volJudgeSlowStats(context.Background(), nil, 42); !restart {
		t.Fatalf("kept a daemon that answers nothing and does nothing (%s)", why)
	}
}

// A daemon that works but never answers again is restarted after
// volUnansweredMax: a spin is not progress forever.
func TestVolUnansweredWorkingDaemonIsBounded(t *testing.T) {
	withVolLiveness(t, nil, nil)
	now := time.Now()
	if keep, why := volLive.keepUnanswered(now, 1, true, 2, true); !keep {
		t.Fatalf("not kept at first: %s", why)
	}
	if keep, _ := volLive.keepUnanswered(now.Add(volUnansweredMax/2), 2, false, 3, true); !keep {
		t.Fatal("a measurement gap restarted the daemon")
	}
	if keep, why := volLive.keepUnanswered(now.Add(volUnansweredMax), 3, true, 4, true); keep {
		t.Fatalf("kept past volUnansweredMax: %s", why)
	}
	// An answer resets the clock.
	volLive.heard()
	if keep, why := volLive.keepUnanswered(now.Add(2*volUnansweredMax), 4, true, 5, true); !keep {
		t.Fatalf("not kept after an answer: %s", why)
	}
}
