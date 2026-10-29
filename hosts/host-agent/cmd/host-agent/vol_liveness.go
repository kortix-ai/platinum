package main

import (
	"context"
	"fmt"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// Liveness of the volume daemon. A slow /v1/stats is not a dead daemon: on a
// loaded disk a commit's state writes can take seconds, and killing the
// daemon then restarts every mount mid-commit. So:
//   - a daemon that answers /v1/version (which takes no lock) is alive, and
//     is kept while its stats calls fail, for at most volStatsFailMax;
//   - one that answers nothing is kept while its process moves disk bytes,
//     for at most volUnansweredMax;
//   - a mount whose state stays locked past volMountLockedMax is wedged
//     (stats reports it stale that long): the daemon is restarted, and
//     recovery reloads the mount.

const (
	// volUnansweredMax bounds how long a daemon that answers nothing, not
	// even /v1/version, is kept because its process still moves disk bytes.
	volUnansweredMax = 30 * time.Second
	// volStatsFailMax bounds how long a daemon that answers /v1/version but
	// fails every stats call is kept: past it, something other than a slow
	// disk is wrong with it.
	volStatsFailMax = 5 * time.Minute
	// volMountLockedMax: a mount whose state lock has kept its report stale
	// this long holds it for good (a lock-order deadlock, a write that never
	// returns), and its commits have stopped.
	volMountLockedMax = 5 * time.Minute
)

// volDaemonWork samples the disk bytes the daemon processes read and write
// (/proc/<pid>/io). Not CPU: a live Go process always burns some (GC, timers,
// the supervisor's own timed-out requests), so it tells nothing. ok is false
// when nothing could be read. A var so tests can describe a process.
var volDaemonWork = func(pids []int) (work uint64, ok bool) {
	for _, pid := range pids {
		if io, iok := readIOBytes(pid); iok {
			work, ok = work+io, true
		}
	}
	return work, ok
}

// volVersionProbe asks the daemon /v1/version. A var for tests.
var volVersionProbe = func(ctx context.Context, c *vold.Client) (vold.VersionReply, error) {
	return c.VersionInfo(ctx)
}

// volLiveness tracks the daemon the supervisor watches.
type volLiveness struct {
	mu sync.Mutex
	// unansweredSince: when the daemon stopped answering /v1/version (zero:
	// it answers).
	unansweredSince time.Time
	// statsFailSince: when its stats calls began to fail (zero: they answer).
	statsFailSince time.Time
	// base, baseOK: the work sample the next judgement compares with.
	base   uint64
	baseOK bool
}

var volLive volLiveness

// answered records a stats answer from the daemon.
func (l *volLiveness) answered() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.unansweredSince, l.statsFailSince = time.Time{}, time.Time{}
}

// heard records that the daemon answered /v1/version.
func (l *volLiveness) heard() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.unansweredSince = time.Time{}
}

// failing records a work sample while stats calls fail.
func (l *volLiveness) failing(now time.Time, work uint64, ok bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.base, l.baseOK = work, ok
	if l.statsFailSince.IsZero() {
		l.statsFailSince = now
	}
}

// keepSlow decides about a daemon that answers /v1/version but fails its
// stats calls: kept for at most volStatsFailMax.
func (l *volLiveness) keepSlow(now time.Time) (bool, string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.statsFailSince.IsZero() {
		l.statsFailSince = now
	}
	failing := now.Sub(l.statsFailSince)
	if failing >= volStatsFailMax {
		return false, fmt.Sprintf("it answers /v1/version, but its stats have failed for %s", failing.Round(time.Second))
	}
	return true, fmt.Sprintf("it answers /v1/version (stats failing for %s)", failing.Round(time.Second))
}

// keepUnanswered decides about a daemon that answered nothing: keep it while
// its process moves disk bytes (before to after), for at most
// volUnansweredMax. A measurement gap keeps it too (bounded the same way):
// no restart is decided on a number that was not read.
func (l *volLiveness) keepUnanswered(now time.Time, before uint64, beforeOK bool, after uint64, afterOK bool) (bool, string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.unansweredSince.IsZero() {
		l.unansweredSince = now
	}
	silent := now.Sub(l.unansweredSince)
	if silent >= volUnansweredMax {
		return false, fmt.Sprintf("no answer for %s", silent.Round(time.Second))
	}
	if !beforeOK || !afterOK {
		return true, "its work could not be measured"
	}
	if after != before {
		return true, fmt.Sprintf("its process moves disk bytes (silent %s)", silent.Round(time.Second))
	}
	return false, fmt.Sprintf("no answer and no disk work for %s", silent.Round(time.Second))
}

// volJudgeSlowStats decides, after the daemon failed its stats calls, whether
// to restart it.
func volJudgeSlowStats(ctx context.Context, c *vold.Client, pid int) (restart bool, why string) {
	vctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	_, err := volVersionProbe(vctx, c)
	cancel()
	if err == nil {
		volLive.heard()
		keep, why := volLive.keepSlow(time.Now())
		return !keep, why
	}
	volLive.mu.Lock()
	base, baseOK := volLive.base, volLive.baseOK
	volLive.mu.Unlock()
	var pids []int
	if pid > 0 {
		pids = []int{pid}
	}
	work, ok := volDaemonWork(pids)
	now := time.Now()
	keep, why := volLive.keepUnanswered(now, base, baseOK, work, ok)
	volLive.failing(now, work, ok) // the next judgement compares with now
	if keep {
		return false, fmt.Sprintf("/v1/version: %v, but %s", err, why)
	}
	return true, fmt.Sprintf("/v1/version: %v; %s", err, why)
}

// volStuckMount names the mount whose state has stayed locked longest, when
// that is past volMountLockedMax.
func volStuckMount(ms []vold.MountInfo) (string, bool) {
	var worst *vold.MountInfo
	for i := range ms {
		if ms[i].Stale && (worst == nil || ms[i].StaleMs > worst.StaleMs) {
			worst = &ms[i]
		}
	}
	if worst == nil || time.Duration(worst.StaleMs)*time.Millisecond < volMountLockedMax {
		return "", false
	}
	return fmt.Sprintf("mount %s/g%d (sandbox %s) has held its state lock for %s",
		worst.MountID, worst.Generation, worst.SandboxID, (time.Duration(worst.StaleMs) * time.Millisecond).Round(time.Second)), true
}
