package main

import (
	"context"
	"errors"
	"fmt"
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

// A root disk stuck on its state lock is never fenced (an EIO there can
// abort the guest's filesystem for good): past volMountLockedMax it is named
// for the handoff straight away, and stays in the heartbeat's report.
func TestVolStuckRootMountIsHandedOffNotFenced(t *testing.T) {
	root := vold.MountInfo{MountPath: "/", Stale: true, StaleMs: volMountLockedMax.Milliseconds()}
	root.MountID, root.Generation, root.SandboxID = "vm_root", 1, "sbx_r"
	if s := volStuckMounts([]vold.MountInfo{root}); len(s) != 0 {
		t.Fatalf("a root disk counted for a fence: %+v", s)
	}
	never := func(context.Context, string, int, string) error {
		t.Fatal("a root disk was sent a fence")
		return nil
	}
	why, replace := volFenceStuckMounts(context.Background(), []vold.MountInfo{root}, never)
	if !replace || !strings.Contains(why, "vm_root/g1") {
		t.Fatalf("a stuck root disk: %q %v; want it named for a handoff", why, replace)
	}
	if !volReportUnflushed(root) {
		t.Fatal("a stuck root disk was left out of the report")
	}
	slow := root
	slow.StaleMs = (volMountLockedMax - time.Second).Milliseconds()
	if why, replace := volFenceStuckMounts(context.Background(), []vold.MountInfo{slow}, never); replace {
		t.Fatalf("a root disk asked for a handoff before volMountLockedMax: %s", why)
	}
}

// A mount whose state lock is held past volMountLockedMax wedges its commits
// while stats keeps answering (stale): the supervisor sees it, and fences
// only that mount. The daemon is replaced only for one it cannot fence.
func TestVolStuckMountIsFencedAlone(t *testing.T) {
	slow := vold.MountInfo{Stale: true, StaleMs: (20 * time.Second).Milliseconds()}
	slow.MountID, slow.Generation = "vm_slow", 1
	held := vold.MountInfo{Stale: true, StaleMs: volMountLockedMax.Milliseconds()}
	held.MountID, held.Generation, held.SandboxID = "vm_held", 2, "sbx_a"
	fenced := held
	fenced.MountID, fenced.Wedged = "vm_fenced", true
	gone := held
	gone.MountID = "vm_gone"

	if s := volStuckMounts([]vold.MountInfo{slow, {}, fenced}); len(s) != 0 {
		t.Fatalf("a slow state write or a fenced mount counted as stuck: %+v", s)
	}

	var calls []string
	wedge := func(_ context.Context, id string, gen int, why string) error {
		calls = append(calls, id)
		if id == "vm_gone" {
			return fmt.Errorf("%w: closed", vold.ErrNotFound)
		}
		if !strings.Contains(why, id) {
			t.Errorf("wedge %s: reason %q does not name it", id, why)
		}
		return nil
	}
	if why, replace := volFenceStuckMounts(context.Background(), []vold.MountInfo{slow, held, fenced, gone}, wedge); replace {
		t.Fatalf("fenced mounts asked for a daemon replacement: %s", why)
	}
	if strings.Join(calls, ",") != "vm_held,vm_gone" {
		t.Fatalf("wedge calls = %v; want the stuck, unfenced mounts only", calls)
	}

	// A daemon that predates the call: the mount is named for a (throttled)
	// handoff.
	old := func(context.Context, string, int, string) error {
		return fmt.Errorf("%w: no such route", vold.ErrNotFound)
	}
	why, replace := volFenceStuckMounts(context.Background(), []vold.MountInfo{held}, old)
	if !replace || !strings.Contains(why, "vm_held/g2") {
		t.Fatalf("an unfenceable stuck mount: %q %v; want vm_held named", why, replace)
	}
	if _, replace := volFenceStuckMounts(context.Background(), []vold.MountInfo{held}, func(context.Context, string, int, string) error {
		return errors.New("connection reset")
	}); replace {
		t.Fatal("a fence call that failed in transit asked for a daemon replacement; it is retried next tick")
	}

	// Fenced and still stuck long after: its commits need the lock too, so
	// the daemon is handed off for it (throttled by the caller).
	never := func(context.Context, string, int, string) error {
		t.Fatal("a fenced mount was fenced again")
		return nil
	}
	fenced.StaleMs = (volWedgedMax - time.Second).Milliseconds()
	if why, replace := volFenceStuckMounts(context.Background(), []vold.MountInfo{fenced}, never); replace {
		t.Fatalf("a fenced mount asked for a handoff before volWedgedMax: %s", why)
	}
	fenced.StaleMs = volWedgedMax.Milliseconds()
	why, replace = volFenceStuckMounts(context.Background(), []vold.MountInfo{fenced}, never)
	if !replace || !strings.Contains(why, "vm_fenced") {
		t.Fatalf("a mount still stuck past volWedgedMax: %q %v; want a handoff for it", why, replace)
	}
}

// A fenced mount is in the heartbeat's unflushed list whatever it holds, so
// its sandbox is never read as healthy with a dead disk.
func TestVolFencedMountIsReported(t *testing.T) {
	clean := vold.MountInfo{MountStats: vold.MountStats{MountID: "vm_a", Clean: true}}
	if volReportUnflushed(clean) {
		t.Fatal("a clean live mount was reported unflushed")
	}
	clean.Wedged = true
	if !volReportUnflushed(clean) {
		t.Fatal("a fenced mount was left out of the report")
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
	// Only a faulted root disk skips the handoff throttle (its I/O is held).
	if _, _, ok := volFaultedRoot(ms); ok {
		t.Fatal("a faulted data volume read as a faulted root disk")
	}
	root := vold.MountInfo{MountPath: "/", MountStats: vold.MountStats{MountID: "vm_r", Generation: 2, Faulted: true}}
	if key, why, ok := volFaultedRoot(append(ms, root)); !ok || key != "vm_r/g2" || !strings.Contains(why, "vm_r/g2") {
		t.Fatalf("faulted root not named: %q %q %v", key, why, ok)
	}
}
