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
// The agent restarted 90 s after the kill, so killCHAndWait's own 60 s survivor
// report (wedged_vmm.go) died with it, and nothing on or off the host knew the
// process was there. This file is the watchdog for that class:
//
//   - every CH the agent kills is checked chStuckExitAfter later; one still
//     present is a stuck exit, probed from /proc without ever touching its mm
//     (stat, wchan and per-task stat only; never cmdline, which blocks behind
//     a task in D state), each probe bounded;
//   - at agent start, every CH on the host that belongs to no VM the agent runs
//     and is exiting (zombie / PF_EXITING main thread, or no fds left) is
//     registered too, so a stuck exit survives an agent restart;
//   - each stuck exit is reported on every heartbeat (chStuckExits, and the
//     sandbox id in wedgedSandboxes so /start relocates or refuses it) and
//     alerted once per pid (ch.stuck_exit).
//
// The watchdog never signals or kills anything it finds: a CH stuck like this
// already has SIGKILL pending. What clears it is the block device under it
// (vold's orphan-device reaper) or a reboot, both decisions made elsewhere.

import (
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// chStuckExitAfter is how long a killed CH may take to exit before it is a
// stuck exit. Matches chReapTimeout: past it the teardown has already given up.
var chStuckExitAfter = 60 * time.Second

// chStuckExitRecheck paces the re-probe of a registered stuck exit (its wchan
// and D count are refreshed; it leaves the registry when the pid goes).
var chStuckExitRecheck = 30 * time.Second

// chStuckProbeTimeout bounds one /proc probe of a stuck CH. stat and wchan are
// served from the task struct and should never block, but a wedged process is
// exactly where "should" has failed before (procread.go), so the probe runs on
// its own goroutine and is abandoned on timeout.
var chStuckProbeTimeout = 3 * time.Second

// chStuckReportCap bounds the heartbeat field.
const chStuckReportCap = 100

// stuckProcRoot is /proc; a test points it at a fake tree.
var stuckProcRoot = "/proc"

// chStuckAlert raises the one alert a stuck exit gets; a test counts calls.
var chStuckAlert = func(e chStuckExit) {
	captureErr(fmt.Errorf("cloud-hypervisor pid %d of %s has not finished exiting %s after it was killed (wchan %s, %d threads in uninterruptible sleep): "+
		"SIGKILL is pending and cannot act until the I/O it waits on ends; usually a volume's ublk device that no longer completes requests. "+
		"The box cannot start on this host until it is gone; the agent will not touch it",
		e.PID, e.SandboxID, time.Since(e.since).Round(time.Second), e.Wchan, e.ThreadsInD),
		"ch.stuck_exit", map[string]string{"sandboxId": e.SandboxID, "pid": strconv.Itoa(e.PID), "wchan": e.Wchan, "threadsInD": strconv.Itoa(e.ThreadsInD)})
}

// chStuckExit is one heartbeat entry (field chStuckExits).
type chStuckExit struct {
	SandboxID  string `json:"sandboxId"`
	PID        int    `json:"pid"`
	Since      string `json:"since"` // RFC3339: when it was killed (or first seen exiting)
	Wchan      string `json:"wchan"`
	ThreadsInD int    `json:"threadsInD"`

	since   time.Time
	alerted bool
}

var (
	chStuckMu   sync.Mutex
	chStuckPids = map[int]*chStuckExit{}
	// chWatching holds the pids a watcher goroutine already follows.
	chWatching sync.Map
)

// chProbe is what one bounded look at a process found.
type chProbe struct {
	present    bool
	state      byte
	exiting    bool
	wchan      string
	threadsInD int
	fds        int // -1 when unknown
	timedOut   bool
}

// probeCH looks at pid under stuckProcRoot, bounded by chStuckProbeTimeout. A probe
// that does not come back in time reports present (a process whose /proc
// does not answer is not gone) with timedOut set.
func probeCH(pid int) chProbe { return currentStuckWatch().probe(pid) }

// stuckWatch is the watchdog's settings, read ONCE in the caller's goroutine
// (currentStuckWatch) and carried by value into every goroutine it starts. A
// follower or a probe that outlives its deadline (a /proc read the kernel
// never answers, a follower that sleeps between probes) then never reads a
// package var a test is restoring, or a later setting it was not started with.
// Same rule as ublk.DeleteWithin.
type stuckWatch struct {
	root                         string
	after, recheck, probeTimeout time.Duration
	alert                        func(chStuckExit)
}

func currentStuckWatch() stuckWatch {
	return stuckWatch{root: stuckProcRoot, after: chStuckExitAfter, recheck: chStuckExitRecheck, probeTimeout: chStuckProbeTimeout, alert: chStuckAlert}
}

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
		return chProbe{present: true, wchan: "probe_timeout", fds: -1, timedOut: true}
	}
}

func probeCHAt(root string, pid int) chProbe {
	dir := filepath.Join(root, strconv.Itoa(pid))
	if _, err := os.Stat(dir); err != nil {
		return chProbe{}
	}
	p := chProbe{present: true, fds: -1}
	if b, err := os.ReadFile(filepath.Join(dir, "stat")); err == nil {
		if st, fl, ok := parseProcStat(string(b)); ok {
			p.state = st
			p.exiting = st == 'Z' || st == 'X' || st == 'x' || fl&pfExiting != 0
		}
	}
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
	if ents, err := os.ReadDir(filepath.Join(dir, "fd")); err == nil {
		p.fds = len(ents)
	}
	return p
}

// noteCHStuckExit registers (or refreshes) a stuck exit and alerts once per pid.
func noteCHStuckExit(sandboxID string, pid int, since time.Time, p chProbe) {
	currentStuckWatch().note(sandboxID, pid, since, p)
}

func (w stuckWatch) note(sandboxID string, pid int, since time.Time, p chProbe) {
	chStuckMu.Lock()
	e, ok := chStuckPids[pid]
	if !ok {
		e = &chStuckExit{SandboxID: sandboxID, PID: pid, since: since, Since: since.UTC().Format(time.RFC3339)}
		chStuckPids[pid] = e
	}
	if p.wchan != "" {
		e.Wchan = p.wchan
	}
	e.ThreadsInD = p.threadsInD
	alert := !e.alerted
	e.alerted = true
	snap := *e
	chStuckMu.Unlock()
	if !ok && sandboxID != "" {
		// /start relocates or refuses a box listed here (wedgedSandbox.ts).
		noteWedgedVMM(sandboxID, []int{pid}, "stuck exit")
	}
	if alert {
		w.alert(snap)
	}
}

func dropCHStuckExit(pid int) {
	chStuckMu.Lock()
	delete(chStuckPids, pid)
	chStuckMu.Unlock()
}

// watchKilledCHExit follows a CH that was just sent SIGKILL. Never blocks its caller.
func watchKilledCHExit(sandboxID string, pid int) {
	if pid <= 0 {
		return
	}
	if _, dup := chWatching.LoadOrStore(pid, true); dup {
		return
	}
	killedAt := time.Now()
	w := currentStuckWatch()
	go func() {
		defer chWatching.Delete(pid)
		time.Sleep(w.after)
		w.follow(sandboxID, pid, killedAt)
	}()
}

// follow probes pid until it is gone, keeping its registry entry fresh.
func (w stuckWatch) follow(sandboxID string, pid int, since time.Time) {
	for {
		p := w.probe(pid)
		if !p.present {
			dropCHStuckExit(pid)
			return
		}
		w.note(sandboxID, pid, since, p)
		time.Sleep(w.recheck)
	}
}

// chStuckExitsReport is the heartbeat's chStuckExits: nil (omitted) when empty.
func chStuckExitsReport() []chStuckExit {
	chStuckMu.Lock()
	defer chStuckMu.Unlock()
	if len(chStuckPids) == 0 {
		return nil
	}
	out := make([]chStuckExit, 0, len(chStuckPids))
	for _, e := range chStuckPids {
		out = append(out, chStuckExit{SandboxID: e.SandboxID, PID: e.PID, Since: e.Since, Wchan: e.Wchan, ThreadsInD: e.ThreadsInD})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].PID < out[j].PID })
	if len(out) > chStuckReportCap {
		out = out[:chStuckReportCap]
	}
	return out
}

var sbxInCgroup = regexp.MustCompile(`sbx_[0-9A-Za-z]{26}`)

// scanStuckCHAtStart registers every CH on the host that no VM of this agent
// owns and that is exiting (zombie or PF_EXITING leader, or no fds left: a
// running CH always holds its KVM, tap and disk fds). owned reports whether a
// sandbox is a VM the agent runs. Report only: nothing is signalled. The scan
// is bounded per process (probeCH), and the whole pass by maxDur.
func scanStuckCHAtStart(owned func(sandboxID string) bool, maxDur time.Duration) int {
	w := currentStuckWatch()
	ents, err := os.ReadDir(w.root)
	if err != nil {
		return 0
	}
	deadline := time.Now().Add(maxDur)
	n := 0
	for _, de := range ents {
		if time.Now().After(deadline) {
			break
		}
		pid, err := strconv.Atoi(de.Name())
		if err != nil || pid <= 0 {
			continue
		}
		comm, ok := procCommAt(w.root, de.Name())
		if !ok || !commMayBeCH(comm) {
			continue
		}
		cg, _ := os.ReadFile(filepath.Join(w.root, de.Name(), "cgroup"))
		sbx := sbxInCgroup.FindString(string(cg))
		if sbx != "" && owned(sbx) {
			continue
		}
		p := w.probe(pid)
		if !p.present || !(p.exiting || p.fds == 0 || p.timedOut) {
			continue
		}
		if _, dup := chWatching.LoadOrStore(pid, true); dup {
			continue
		}
		n++
		since := time.Now()
		w.note(sbx, pid, since, p)
		go func(sbx string, pid int) {
			defer chWatching.Delete(pid)
			time.Sleep(w.recheck)
			w.follow(sbx, pid, since)
		}(sbx, pid)
	}
	return n
}

// agentOwnsSandbox reports whether sandboxID is a VM this agent runs or is
// still adopting.
func agentOwnsSandbox(sandboxID string) bool {
	vmsMu.Lock()
	_, ok := vms[sandboxID]
	vmsMu.Unlock()
	return ok || isPendingRecovery(sandboxID)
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
