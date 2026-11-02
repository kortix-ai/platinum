package main

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

func withVolLiveness(t *testing.T, probe func() (vold.VersionReply, error), work func() (uint64, bool)) {
	t.Helper()
	prevProbe, prevWork, prevKernel := volVersionProbe, volDaemonWork, volDaemonInKernel
	volVersionProbe = func(context.Context, *vold.Client) (vold.VersionReply, error) { return probe() }
	volDaemonWork = func([]int) (uint64, bool) { return work() }
	volDaemonInKernel = func([]int) string { return "" }
	volLive.mu.Lock()
	volLive.unansweredSince, volLive.statsFailSince, volLive.base, volLive.baseOK = time.Time{}, time.Time{}, 0, false
	volLive.mu.Unlock()
	t.Cleanup(func() { volVersionProbe, volDaemonWork, volDaemonInKernel = prevProbe, prevWork, prevKernel })
}

// A daemon whose stats calls time out but that answers /v1/version (no lock)
// is slow, not wedged: it is kept, for at most volStatsFailMax.
func TestVolSlowStatsKeepsADaemonThatAnswersVersion(t *testing.T) {
	withVolLiveness(t, func() (vold.VersionReply, error) { return vold.VersionReply{}, nil },
		func() (uint64, bool) { return 0, true })
	volLive.failing(time.Now(), 0, true)
	for i := 0; i < 3; i++ {
		if restart, why := volJudgeSlowStats(context.Background(), nil, 42); restart {
			t.Fatalf("round %d: restarted a daemon that answers version (%s)", i, why)
		}
	}
	// Stats failing far longer than a disk stalls is not a slow disk.
	volLive.mu.Lock()
	volLive.statsFailSince = time.Now().Add(-volStatsFailMax)
	volLive.mu.Unlock()
	if restart, why := volJudgeSlowStats(context.Background(), nil, 42); !restart {
		t.Fatalf("kept a daemon whose stats failed for volStatsFailMax (%s)", why)
	}
	// A stats answer resets it.
	volLive.answered()
	volLive.failing(time.Now(), 0, true)
	if restart, why := volJudgeSlowStats(context.Background(), nil, 42); restart {
		t.Fatalf("restarted after stats answered again (%s)", why)
	}
}

// One that answers nothing is kept while its process moves disk bytes (a
// commit stuck in a loaded disk's writeback), and restarted once it does
// nothing.
func TestVolSlowStatsRestartsOnlyAnIdleSilentDaemon(t *testing.T) {
	work := uint64(100)
	withVolLiveness(t, func() (vold.VersionReply, error) { return vold.VersionReply{}, errors.New("context deadline exceeded") },
		func() (uint64, bool) { return work, true })
	volLive.failing(time.Now(), 90, true) // the sample when stats began to fail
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

// A daemon that answers nothing and moves no byte, but whose threads wait in
// the kernel (a disk at 98% IO pressure stalls the whole process), is slow,
// not wedged: it is kept, for at most volStatsFailMax, and restarted once it
// neither answers nor waits on anything.
func TestVolSilentDaemonWaitingInTheKernelIsKept(t *testing.T) {
	inKernel := "2 of its threads wait in the kernel (jbd2_log_wait_commit x2)"
	withVolLiveness(t, func() (vold.VersionReply, error) { return vold.VersionReply{}, errors.New("context deadline exceeded") },
		func() (uint64, bool) { return 100, true })
	volDaemonInKernel = func([]int) string { return inKernel }
	volLive.failing(time.Now(), 100, true) // no byte moved since stats began to fail
	for i := 0; i < 3; i++ {
		if restart, why := volJudgeSlowStats(context.Background(), nil, 42); restart {
			t.Fatalf("round %d: restarted a daemon waiting on the disk (%s)", i, why)
		}
	}
	volLive.mu.Lock()
	volLive.unansweredSince = time.Now().Add(-2 * volUnansweredMax)
	volLive.mu.Unlock()
	if restart, why := volJudgeSlowStats(context.Background(), nil, 42); restart {
		t.Fatalf("restarted a daemon waiting on the disk past volUnansweredMax (%s)", why)
	}
	volLive.mu.Lock()
	volLive.unansweredSince = time.Now().Add(-volStatsFailMax)
	volLive.mu.Unlock()
	if restart, why := volJudgeSlowStats(context.Background(), nil, 42); !restart {
		t.Fatalf("kept a daemon silent for volStatsFailMax (%s)", why)
	}
	volLive.heard()
	inKernel = ""
	volLive.failing(time.Now(), 100, true)
	if restart, why := volJudgeSlowStats(context.Background(), nil, 42); !restart || !strings.Contains(why, "no thread waiting in the kernel") {
		t.Fatalf("restart=%v (%s); want a restart of a daemon that answers, moves and waits on nothing", restart, why)
	}
}

// A daemon that moves bytes but never answers again is restarted after
// volUnansweredMax: its I/O serving is not its control path.
func TestVolUnansweredWorkingDaemonIsBounded(t *testing.T) {
	withVolLiveness(t, nil, nil)
	now := time.Now()
	if keep, why := volLive.keepUnanswered(now, 1, true, 2, true, ""); !keep {
		t.Fatalf("not kept at first: %s", why)
	}
	if keep, _ := volLive.keepUnanswered(now.Add(volUnansweredMax/2), 2, false, 3, true, ""); !keep {
		t.Fatal("a measurement gap restarted the daemon")
	}
	if keep, why := volLive.keepUnanswered(now.Add(volUnansweredMax), 3, true, 4, true, ""); keep {
		t.Fatalf("kept past volUnansweredMax: %s", why)
	}
	// An answer resets the clock.
	volLive.heard()
	if keep, why := volLive.keepUnanswered(now.Add(2*volUnansweredMax), 4, true, 5, true, ""); !keep {
		t.Fatalf("not kept after an answer: %s", why)
	}
}

// A mount whose state lock is held past volMountLockedMax wedges its commits
// while stats keeps answering (stale): the supervisor sees it.
func TestVolStuckMountIsSeenThroughStaleStats(t *testing.T) {
	slow := vold.MountInfo{Stale: true, StaleMs: (20 * time.Second).Milliseconds()}
	slow.MountID, slow.Generation = "vm_slow", 1
	if why, stuck := volStuckMount([]vold.MountInfo{slow, {}}); stuck {
		t.Fatalf("a slow state write counted as stuck: %s", why)
	}
	held := vold.MountInfo{Stale: true, StaleMs: volMountLockedMax.Milliseconds()}
	held.MountID, held.Generation = "vm_held", 2
	why, stuck := volStuckMount([]vold.MountInfo{slow, held})
	if !stuck || !strings.Contains(why, "vm_held/g2") {
		t.Fatalf("volStuckMount = %q, %v; want vm_held named", why, stuck)
	}
}

// A mount the daemon fenced after a memory fault is named, so the supervisor
// hands the daemon off and the next one reopens it; a healthy list is not.
func TestVolFaultedMount(t *testing.T) {
	ms := []vold.MountInfo{{MountStats: vold.MountStats{MountID: "vm_a", Generation: 1}}}
	if why, ok := volFaultedMount(ms); ok {
		t.Fatalf("healthy mounts read as faulted: %s", why)
	}
	ms = append(ms, vold.MountInfo{MountStats: vold.MountStats{MountID: "vm_b", Generation: 3, SandboxID: "sbx_1", Faulted: true}})
	why, ok := volFaultedMount(ms)
	if !ok || !strings.Contains(why, "vm_b/g3") {
		t.Fatalf("faulted mount not named: %q %v", why, ok)
	}
}
