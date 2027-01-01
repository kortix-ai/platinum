package main

// A cloud-hypervisor that never finishes exiting.
//
// Prod 51.158.248.126: CH pid 1860678 (sbx_01M64RYV0QDVE3BRDBB8D05EBA) was
// killed by a memory-snapshot stop on 2026-10-30 17:37 and is still there on
// 2026-11-04. Its main thread is gone, two virtio-blk threads sit in do_exit ->
// io_wq_put_and_exit, and the io_uring workers they wait for are in
// blkdev_fsync -> submit_bio_wait: a flush on a volume's ublk device that the
// device never completes (vold abandoned the device after a restart). SIGKILL
// is delivered and cannot be acted on: only that bio ending, or a reboot, ends
// the process.
//
// The other way in is a VM restored with on-demand paging: on 6.8.0-88 the release
// of its userfaultfd races KVM's async page-fault worker, and exit_mm never ends
// (procread.go has the 2026-09-24 incident).
//
// What clears either is the block device under it (vold's orphan-device reaper) or a
// reboot, both decisions made elsewhere. endVM (vm_end.go) goes on with such a VM,
// also after a restart of this agent. This file is what others hear of it:
//
//   - a hypervisor still there chStuckExitAfter after its end began is a stuck exit,
//     probed from /proc without ever touching its mm (stat, wchan and per-task stat
//     only; never cmdline, which blocks behind a task in D state), each probe bounded;
//   - it is on every heartbeat (chStuckExits) and alerted once per VM (ch.stuck_exit);
//   - its sandbox is on every heartbeat too (wedgedSandboxes), so that /start
//     relocates or refuses it.

import (
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// chStuckExitAfter is how long the end of a VM may take before its hypervisor is a
// stuck exit. Matches chReapTimeout: past it the teardown has already given up.
var chStuckExitAfter = 60 * time.Second

// chStuckExitRecheck paces the re-probe of a stuck exit: what it waits on changes.
var chStuckExitRecheck = 30 * time.Second

// chStuckProbeTimeout bounds one /proc probe of a stuck CH. stat and wchan are
// served from the task struct and should never block, but a wedged process is
// exactly where "should" has failed before (procread.go), so the probe runs on
// its own goroutine and is abandoned on timeout.
var chStuckProbeTimeout = 3 * time.Second

// chStuckReportCap bounds the heartbeat field.
const chStuckReportCap = 100

// chStuckAlert raises the one alert a stuck exit gets; a test counts calls.
var chStuckAlert = func(e chStuckExit) {
	captureErr(fmt.Errorf("cloud-hypervisor pid %d of %s has not finished exiting %s after it was killed (wchan %s, %d threads in uninterruptible sleep): "+
		"SIGKILL is pending and cannot act until the I/O it waits on ends; usually a volume's ublk device that no longer completes requests. "+
		"The box cannot start on this host until it is gone, and nothing but the end of that I/O or a reboot brings that about",
		e.PID, e.SandboxID, time.Since(e.since).Round(time.Second), e.Wchan, e.ThreadsInD),
		"ch.stuck_exit", map[string]string{"sandboxId": e.SandboxID, "pid": strconv.Itoa(e.PID), "wchan": e.Wchan, "threadsInD": strconv.Itoa(e.ThreadsInD)})
}

// chStuckExit is one heartbeat entry (field chStuckExits).
type chStuckExit struct {
	SandboxID  string `json:"sandboxId"`
	PID        int    `json:"pid"`
	Since      string `json:"since"` // RFC3339: when its end began here
	Wchan      string `json:"wchan"`
	ThreadsInD int    `json:"threadsInD"`

	since time.Time
}

// chProbe is what one bounded look at a process found.
type chProbe struct {
	present    bool
	wchan      string
	threadsInD int
}

// stuckWatch is the watchdog's settings, read ONCE in the caller's goroutine
// (currentStuckWatch) and carried by value into every goroutine it starts. A
// follower or a probe that outlives its deadline (a /proc read the kernel
// never answers, a follower that sleeps between probes) then never reads a
// package var a test is restoring, or a later setting it was not started with.
// Same rule as ublk.DeleteWithin.
type stuckWatch struct {
	root                                string
	every, after, recheck, probeTimeout time.Duration
	alert                               func(chStuckExit)
}

func currentStuckWatch() stuckWatch {
	return stuckWatch{root: chProcRoot, every: endingEvery, after: chStuckExitAfter, recheck: chStuckExitRecheck, probeTimeout: chStuckProbeTimeout, alert: chStuckAlert}
}

// watch looks at what the hypervisors of a VM whose end takes this long wait on. For the
// one with the turn.
func (e *endingVM) watch(w stuckWatch) {
	if time.Since(e.since) < w.after || time.Since(e.probed) < w.recheck {
		return
	}
	e.probed = time.Now()
	var stuck []chStuckExit
	for _, pid := range e.pids() {
		if p := w.probe(pid); p.present {
			stuck = append(stuck, chStuckExit{SandboxID: e.sandboxID, PID: pid, Since: e.since.UTC().Format(time.RFC3339),
				Wchan: p.wchan, ThreadsInD: p.threadsInD, since: e.since})
		}
	}
	vmsMu.Lock()
	e.stuck = stuck
	vmsMu.Unlock()
	if len(stuck) > 0 && !e.alerted {
		e.alerted = true
		w.alert(stuck[0])
	}
}

// probe looks at pid, bounded by chStuckProbeTimeout. One that does not come back in
// time reports it present: a process whose /proc does not answer is not gone.
func (w stuckWatch) probe(pid int) chProbe {
	root := w.root
	done := make(chan chProbe, 1)
	go func() { done <- probeCHAt(root, pid) }()
	t := time.NewTimer(w.probeTimeout)
	defer t.Stop()
	select {
	case p := <-done:
		return p
	case <-t.C:
		return chProbe{present: true, wchan: "probe_timeout"}
	}
}

func probeCHAt(root string, pid int) chProbe {
	dir := filepath.Join(root, strconv.Itoa(pid))
	if _, err := os.Stat(dir); err != nil {
		return chProbe{}
	}
	p := chProbe{present: true}
	tasks, _ := os.ReadDir(filepath.Join(dir, "task"))
	wchans := map[string]int{}
	for _, t := range tasks {
		b, err := os.ReadFile(filepath.Join(dir, "task", t.Name(), "stat"))
		if err != nil {
			continue
		}
		st, _, ok := parseProcStat(string(b))
		if !ok || st != 'D' {
			continue
		}
		p.threadsInD++
		if w, err := os.ReadFile(filepath.Join(dir, "task", t.Name(), "wchan")); err == nil {
			if s := strings.TrimSpace(string(w)); s != "" && s != "0" {
				wchans[s]++
			}
		}
	}
	// The wchan most D threads share names what the exit waits on; the
	// leader's (often gone or a zombie) says less.
	best := ""
	for w, n := range wchans {
		if best == "" || n > wchans[best] || (n == wchans[best] && w < best) {
			best = w
		}
	}
	if best == "" {
		if w, err := os.ReadFile(filepath.Join(dir, "wchan")); err == nil {
			best = strings.TrimSpace(string(w))
		}
	}
	p.wchan = best
	return p
}

// chStuckExitsReport is the heartbeat's chStuckExits: nil (omitted) when empty.
func chStuckExitsReport() (out []chStuckExit) {
	vmsMu.Lock()
	for _, e := range endingVMs {
		out = append(out, e.stuck...)
	}
	vmsMu.Unlock()
	sort.Slice(out, func(i, j int) bool { return out[i].PID < out[j].PID })
	return out[:min(len(out), chStuckReportCap)]
}

// wedgedReportCap bounds the heartbeat field; a host with more of them than this needs
// a reboot, not a longer list.
const wedgedReportCap = 200

// wedgedSandboxIDs is the heartbeat's wedgedSandboxes, sorted: the sandboxes whose VM
// runs no more and has not let go of what it had. Every beat carries it, empty
// included, so the CP clears a box the moment its VM is gone. The CP relocates such a
// box on its next /start, or answers host_wedged_for_sandbox, instead of sending it a
// start this host can never complete (prod 2026-10-16: 38 starts in 24 h hit the 5-min
// timeout, all on two such boxes). Not one that may still run: a start elsewhere would
// make it two.
func wedgedSandboxIDs() []string {
	ids := []string{}
	vmsMu.Lock()
	for id, e := range endingVMs {
		if e.followed && e.over {
			ids = append(ids, id)
		}
	}
	vmsMu.Unlock()
	sort.Strings(ids)
	return ids[:min(len(ids), wedgedReportCap)]
}

// ── never depend on the control plane's rollout order ─────────────────────
//
// The heartbeat parser is strict: a key it does not know rejects the whole
// beat with a 400, and a host whose beats are rejected ages to `lost`. A CP
// older than chStuckExits (one rolled back below it) would do that to every
// host that has a stuck exit to report. So a beat that carried chStuckExits
// and got a 400 is sent again at once without it, and the field is not sent
// again for the life of this process. wedgedSandboxes, which every CP knows,
// still lists the box, so /start still relocates or refuses it.

// chStuckExitsRefused: a CP refused a beat that carried chStuckExits.
var chStuckExitsRefused atomic.Bool

// heartbeatPost sends one beat; a test stands in a CP.
var heartbeatPost = postJSON

// postHeartbeat is heartbeatPost with the one-time fallback above. One resend
// at most: never a loop. A GPU host's capacity report (gpu.go) is dropped from
// the resend the same way: an older control plane keeps the registered count.
func postHeartbeat(path string, body map[string]any, out any) error {
	err := heartbeatPost(path, body, out)
	if err == nil || !isHTTPStatus(err, http.StatusBadRequest) {
		return err
	}
	_, stuck := body["chStuckExits"]
	_, gpus := body["gpus"]
	if !stuck && !gpus {
		return err
	}
	delete(body, "chStuckExits")
	delete(body, "gpuTotal")
	delete(body, "gpus")
	if stuck && !chStuckExitsRefused.Swap(true) {
		log.Printf("[ch-stuck] the control plane refused a heartbeat carrying chStuckExits (%v): resending without it, and not sending it again until this agent restarts; wedgedSandboxes still lists the boxes", err)
	}
	return heartbeatPost(path, body, out)
}
