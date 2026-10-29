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
// daemon then restarts every mount mid-commit. So the supervisor restarts it
// only when it answers nothing, not even /v1/version (which takes no lock),
// and its process does no work either.

// volUnansweredMax bounds how long a daemon that answers nothing is kept
// because its process still uses CPU or disk: one that spins without ever
// answering again is restarted after this.
const volUnansweredMax = 5 * time.Minute

// volDaemonWork samples what the daemon processes are doing that a wedged one
// cannot fake: CPU time plus disk bytes, summed (/proc). ok is false when
// nothing could be read. A var so tests can describe a process.
var volDaemonWork = func(pids []int) (work uint64, ok bool) {
	for _, pid := range pids {
		if cpu, cok := readCPUJiffies(pid); cok {
			work, ok = work+cpu, true
		}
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
	// unansweredSince: when the daemon last stopped answering /v1/version
	// (zero: it answers).
	unansweredSince time.Time
	// base, baseOK: the work sample taken when its stats calls began to fail.
	base   uint64
	baseOK bool
	// progress: the daemon's own counter at its last answer.
	progress int64
}

var volLive volLiveness

// answered records an answer from the daemon.
func (l *volLiveness) answered(progress int64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.unansweredSince, l.progress = time.Time{}, progress
}

// heard records that the daemon answered /v1/version.
func (l *volLiveness) heard() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.unansweredSince = time.Time{}
}

// failing records the work sample when stats calls begin to fail.
func (l *volLiveness) failing(work uint64, ok bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.base, l.baseOK = work, ok
}

// keepUnanswered decides about a daemon that answered nothing: keep it while
// its process works (before to after moved), for at most volUnansweredMax.
// A measurement gap keeps it too (bounded the same way): no restart is
// decided on a number that was not read.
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
		return true, fmt.Sprintf("its process is working (silent %s)", silent.Round(time.Second))
	}
	return false, fmt.Sprintf("no answer and no CPU or disk work for %s", silent.Round(time.Second))
}

// volJudgeSlowStats decides, after the daemon failed its stats calls, whether
// to restart it. A daemon that answers /v1/version is slow, not wedged.
func volJudgeSlowStats(ctx context.Context, c *vold.Client, pid int) (restart bool, why string) {
	vctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	v, err := volVersionProbe(vctx, c)
	cancel()
	if err == nil {
		volLive.mu.Lock()
		moved := v.Progress != volLive.progress
		volLive.mu.Unlock()
		volLive.answered(v.Progress)
		if moved {
			return false, fmt.Sprintf("it answers /v1/version and is making progress (%d)", v.Progress)
		}
		return false, "it answers /v1/version"
	}
	volLive.mu.Lock()
	base, baseOK := volLive.base, volLive.baseOK
	volLive.mu.Unlock()
	var pids []int
	if pid > 0 {
		pids = []int{pid}
	}
	work, ok := volDaemonWork(pids)
	keep, why := volLive.keepUnanswered(time.Now(), base, baseOK, work, ok)
	volLive.failing(work, ok) // the next judgement compares with now
	if keep {
		return false, fmt.Sprintf("/v1/version: %v, but %s", err, why)
	}
	return true, fmt.Sprintf("/v1/version: %v; %s", err, why)
}
