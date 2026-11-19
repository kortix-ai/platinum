package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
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
//     for at most volUnansweredMax, and while one of its threads waits in the
//     kernel (state D), for at most volStatsFailMax;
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

// volDaemonInKernel names the daemon's threads in uninterruptible sleep
// (state D) and where they wait (wchan), "" when none is. Such a thread waits
// on the kernel (the disk, writeback, reclaim), and a Go thread that faults
// on a page there holds up the whole process at its next stop-the-world, so
// even /v1/version goes unanswered while it moves no byte. A restart would
// not help that daemon: the new one waits on the same disk, and every mount
// on the host loses its device for the restart (2026-11-01, a rig host at 98%
// IO pressure: a daemon that answered nothing and moved no byte for 20 s was
// killed, and a sandbox create's open went with it). stat and wchan are
// served without the target's mmap_lock (procread.go). A var so tests can
// describe a process.
var volDaemonInKernel = func(pids []int) string {
	n := 0
	waits := map[string]int{}
	for _, pid := range pids {
		dir := filepath.Join("/proc", strconv.Itoa(pid), "task")
		tasks, _ := os.ReadDir(dir)
		for _, t := range tasks {
			b, err := os.ReadFile(filepath.Join(dir, t.Name(), "stat"))
			if err != nil {
				continue
			}
			if st, _, ok := parseProcStat(string(b)); !ok || st != 'D' {
				continue
			}
			n++
			w, _ := os.ReadFile(filepath.Join(dir, t.Name(), "wchan"))
			if s := strings.TrimSpace(string(w)); s != "" && s != "0" {
				waits[s]++
			} else {
				waits["?"]++
			}
		}
	}
	if n == 0 {
		return ""
	}
	names := make([]string, 0, len(waits))
	for w, c := range waits {
		names = append(names, fmt.Sprintf("%s x%d", w, c))
	}
	sort.Strings(names)
	return fmt.Sprintf("%d of its threads wait in the kernel (%s)", n, strings.Join(names, ", "))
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
// volUnansweredMax, or while inKernel names threads of it waiting in the
// kernel (volDaemonInKernel), for at most volStatsFailMax. A measurement gap
// keeps it too (bounded by volUnansweredMax): no restart is decided on a
// number that was not read.
func (l *volLiveness) keepUnanswered(now time.Time, before uint64, beforeOK bool, after uint64, afterOK bool, inKernel string) (bool, string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.unansweredSince.IsZero() {
		l.unansweredSince = now
	}
	silent := now.Sub(l.unansweredSince)
	if inKernel != "" {
		if silent >= volStatsFailMax {
			return false, fmt.Sprintf("no answer for %s, %s", silent.Round(time.Second), inKernel)
		}
		return true, fmt.Sprintf("%s (silent %s)", inKernel, silent.Round(time.Second))
	}
	if silent >= volUnansweredMax {
		return false, fmt.Sprintf("no answer for %s", silent.Round(time.Second))
	}
	if !beforeOK || !afterOK {
		return true, "its work could not be measured"
	}
	if after != before {
		return true, fmt.Sprintf("its process moves disk bytes (silent %s)", silent.Round(time.Second))
	}
	since := silent
	if !l.statsFailSince.IsZero() {
		since = max(since, now.Sub(l.statsFailSince))
	}
	return false, fmt.Sprintf("no answer, no disk work and no thread waiting in the kernel for %s", since.Round(time.Second))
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
	keep, why := volLive.keepUnanswered(now, base, baseOK, work, ok, volDaemonInKernel(pids))
	volLive.failing(now, work, ok) // the next judgement compares with now
	if keep {
		return false, fmt.Sprintf("/v1/version: %v, but %s", err, why)
	}
	return true, fmt.Sprintf("/v1/version: %v; %s", err, why)
}

// volWedgedMax: how long a mount's state lock may stay held, fenced, before
// the daemon is handed off for it (volMountLockedMax to the fence, then 10
// minutes fenced). A slow write that ends meanwhile lifts the fence.
const volWedgedMax = volMountLockedMax + 10*time.Minute

// volStuckMounts are the mounts whose state has stayed locked past
// volMountLockedMax and that are not fenced for it yet. A root disk is
// never among them: it is never fenced (volFenceStuckMounts).
func volStuckMounts(ms []vold.MountInfo) []vold.MountInfo {
	var out []vold.MountInfo
	for _, m := range ms {
		if m.Stale && !m.Wedged && !volIsRootMount(m) && time.Duration(m.StaleMs)*time.Millisecond >= volMountLockedMax {
			out = append(out, m)
		}
	}
	return out
}

func volStuckWhy(m vold.MountInfo) string {
	return fmt.Sprintf("mount %s/g%d (sandbox %s) has held its state lock for %s",
		m.MountID, m.Generation, m.SandboxID, (time.Duration(m.StaleMs) * time.Millisecond).Round(time.Second))
}

// volFenceStuckMounts fences every stuck mount (vold Mount.Wedge): its I/O
// fails, and the daemon goes on serving every other mount of the host. A
// daemon restart for it stalled every volume on the host for a recovery,
// failed the VMs of other sandboxes whose root disks did not come back, and
// came back every few minutes while the mount stayed stuck. It names the
// first mount that could not be fenced (a daemon too old to know the call),
// or that stayed stuck past volWedgedMax after it was fenced, which the
// caller may still hand the daemon off for, throttled: its commits need the
// lock too, so only a new daemon, reopening it from its files, saves what
// the guest was acknowledged.
//
// A root disk is never fenced: an EIO on it can abort the guest's ext4
// journal or SIGBUS its init, and lifting the fence repairs neither. One
// stuck past volMountLockedMax is named for the handoff straight away
// (throttled by the caller): its requests wait, and are reissued to the
// next daemon.
func volFenceStuckMounts(ctx context.Context, ms []vold.MountInfo, wedge func(ctx context.Context, id string, gen int, why string) error) (string, bool) {
	var unfenced string
	for _, m := range ms {
		if volIsRootMount(m) && m.Stale && time.Duration(m.StaleMs)*time.Millisecond >= volMountLockedMax {
			why := volStuckWhy(m) + ", a root disk (never fenced)"
			if unfenced == "" {
				unfenced = why
			}
			continue
		}
		if m.Wedged && m.Stale && time.Duration(m.StaleMs)*time.Millisecond >= volWedgedMax {
			why := volStuckWhy(m) + ", fenced and still stuck"
			if unfenced == "" {
				unfenced = why
			}
		}
	}
	for _, m := range volStuckMounts(ms) {
		why := volStuckWhy(m)
		wctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		err := wedge(wctx, m.MountID, m.Generation, why)
		cancel()
		if err == nil {
			log.Printf("[host-agent] volumes: %s; fenced it (its I/O fails), the daemon serves on", why)
			continue
		}
		if !volIsRouteMissing(err) {
			// Closed meanwhile (not found), or a call that failed: the next
			// stats tick finds it again and retries. Never a reason to
			// replace the daemon.
			if !errors.Is(err, vold.ErrNotFound) {
				log.Printf("[host-agent] volumes: %s; could not fence it yet: %v", why, err)
			}
			continue
		}
		log.Printf("[host-agent] volumes: %s; the daemon cannot fence it: %v", why, err)
		if unfenced == "" {
			unfenced = why
		}
	}
	return unfenced, unfenced != ""
}

// volIsRouteMissing: the daemon does not know the call at all (it predates
// it), as opposed to not knowing the mount.
func volIsRouteMissing(err error) bool {
	return err != nil && strings.Contains(err.Error(), "no such route")
}

// volFaultHandoffEvery bounds how often the supervisor replaces a daemon for
// one mount (faulted, or stuck and not fenceable): a fault that comes back on
// the next daemon must not turn into a recovery of every mount on the host
// each tick.
const volFaultHandoffEvery = 10 * time.Minute

// volFaultedMount names a mount the daemon fenced after a memory fault in
// its live overlay (vold MountStats.Faulted).
func volFaultedMount(ms []vold.MountInfo) (string, bool) {
	for _, m := range ms {
		if m.Faulted {
			return fmt.Sprintf("mount %s/g%d (sandbox %s) was fenced after a memory fault in its overlay", m.MountID, m.Generation, m.SandboxID), true
		}
	}
	return "", false
}

// volFaultedRoot names a faulted root mount (its key, and why): its guest's
// I/O is held until the daemon is handed off (vold Mount.handle).
func volFaultedRoot(ms []vold.MountInfo) (key, why string, ok bool) {
	for _, m := range ms {
		if m.Faulted && volIsRootMount(m) {
			return fmt.Sprintf("%s/g%d", m.MountID, m.Generation),
				fmt.Sprintf("root mount %s/g%d (sandbox %s) was fenced after a memory fault in its overlay; its I/O waits for the handoff", m.MountID, m.Generation, m.SandboxID), true
		}
	}
	return "", "", false
}
