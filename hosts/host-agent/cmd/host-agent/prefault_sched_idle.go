package main

import (
	"errors"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// A RESTORE'S BACKGROUND PREFAULT RUNS AT SCHED_IDLE (PT_PREFAULT_SCHED_IDLE=1 in
// /etc/platinum/host.env, by hand or by a row of infra/host-tuning.tsv; off by
// default).
//
// An on-demand restore (restoreClone, loadAndResume) returns while Cloud
// Hypervisor's uffd-prefault thread (patch 0007; uffd-prefault-<n> beside it
// under 0014, prefault_threads.go) still copies the snapshot's memory in: the
// rest of the template's wake-up list, then every data page. A page it has not
// reached yet is installed on the guest's first touch by the uffd-handler
// thread, and the head of the wake-up list went in before the guest ran (0010),
// so the prefault's pace decides only WHEN a page goes in, never whether. In a
// burst it competes with the vCPUs that decide a create's time to ready: a
// system-wide perf profile of a 100-sandbox burst on the Prod OVH host (16
// cores, 2026-12-26) put uffd-prefault at ~28% of the storm's CPU and the
// guests' vCPUs at ~33%.
//
// Prod A/B on the OVH host, 2026-12-26 17:48-17:59Z, four 100-sandbox bursts
// (~50 restores on each us-east host), alternating: a root loop switched each
// uffd-prefault thread to SCHED_IDLE as it appeared, or ran the same scan
// without switching. Time to ready on the OVH host, p50/p95 ms: 1159/1409 and
// 1182/1387 without, 934/1130 and 1053/1334 with; us-node1 in the same bursts,
// untouched: 1110/1363, 1087/1321, 1051/1254, 1030/1238. 400 of 400 created.
//
// With the flag, right after CH starts for an on-demand restore, the agent
// watches that one process's /proc/<pid>/task (no other process is read) and
// switches each thread named uffd-prefault or uffd-prefault-<n> to SCHED_IDLE as
// it appears. vcpu*, vmm, uffd-handler, uffd-hot-head and every other thread
// keep their policy. A SCHED_IDLE thread runs when nothing else in its VM's
// scope wants the CPU, so the VM's own vCPUs come first, and other VMs' vCPUs
// waking on its CPU take it from the prefault. The memory is the same either
// way; only the order of the host's work changes.
//
// Bounds and safety:
//   - The watch looks every prefaultIdleFindPoll for prefaultIdleFindMax from
//     CH's launch (the threads start during --restore), then every
//     prefaultIdleHoldPoll, and ends when every prefault thread has exited (the
//     prefault is over), CH exits, or CH logs "prefault done" before any
//     appeared (a mapped restore, restore_mmap.go, has none).
//   - Starvation: prefaultIdleMax after a prefault thread is first seen the
//     threads go back to SCHED_OTHER, whatever the guest is doing, and the
//     watch ends. Pages are never withheld (the handler serves every fault at
//     normal priority); the bound limits how long a busy guest keeps faulting
//     pages in one by one. A watch that cannot list the threads any more for
//     another reason than CH's exit puts them back as it ends.
//   - An idle prefault preempted inside UFFDIO_COPY (mfill_atomic yields per
//     page) holds its mm's mmap_lock for read; a writer queued behind it would
//     hold the vCPUs' and the handler's faults. That is self-limiting: once they
//     block, the idle thread is the only runnable task in its scope and runs on
//     the scope's share; and the bound above caps it.
//   - Every wait for the prefault first ends the watch and puts the threads back
//     to SCHED_OTHER (prefaultSchedNormalBeforeWait): pauseAndSave's snapshot
//     gate (waitForUFFDPrefault, which waits while the guest still runs: a guest
//     busy on every vCPU would starve an idle prefault until the gate's budget
//     ran out and the stop discarded the guest's RAM), the kill gate
//     (awaitUFFDPrefaultBeforeKill) and an orphan's deferred kill.
//   - An agent restarted inside a watch leaves its threads at SCHED_IDLE; the
//     next agent puts back every one it finds at start (sweepPrefaultSchedIdle,
//     over the hypervisors' threads, found by comm alone). A second restore
//     into the same jail puts back what an earlier session's watch left.
//   - Not for a restore that records its template's wake-up list or its misses
//     (template_hot.go): that list is the faults the guest took while the
//     prefault ran, and a slower prefault would put pages on it that every later
//     restore would then replay.
//
// A CH patch could set the policy where it names the thread (one sched_setattr
// in the new thread, allowed by the vmm seccomp filter) and skip this watch and
// its first few milliseconds at SCHED_OTHER; it could also keep the wake-up list
// replay at SCHED_OTHER and idle only the sweep. This is the agent-side version:
// no CH rebuild, the same switch the Prod A/B made.
const envPrefaultSchedIdle = "PT_PREFAULT_SCHED_IDLE"

// Scheduling policies (sched.h).
const (
	schedOther = 0
	schedIdle  = 5
	// schedResetOnFork is or-ed into what sched_getscheduler returns.
	schedResetOnFork = 0x40000000
)

// prefaultThreadComm is CH's prefault thread's name (0007); its helpers under
// 0014 are prefaultThreadComm + "-<n>".
const prefaultThreadComm = "uffd-prefault"

// prefaultSpawnerComm is the thread that starts uffd-prefault (0007). A new
// thread carries its creator's name until it names itself, so a thread read as
// this may be a prefault thread a moment old: it is read again next time.
const prefaultSpawnerComm = "uffd-handler"

// Seams for tests.
var (
	prefaultIdleFindMax  = 3 * time.Second
	prefaultIdleFindPoll = 5 * time.Millisecond
	prefaultIdleHoldPoll = 25 * time.Millisecond
	prefaultIdleMax      = 5 * time.Second
	// prefaultChLogEvery: polls between two looks at ch.log for "prefault done"
	// while no prefault thread has been seen.
	prefaultChLogEvery = 10
	prefaultProcRoot   = "/proc"
	// prefaultCHPid finds the CH on jailDir when no watch knows it.
	prefaultCHPid = func(jailDir string) int {
		pid, _ := chPidForSock(filepath.Join(jailDir, "api.sock"))
		return pid
	}
)

// threadSched sets and reads one thread's scheduling policy (priority 0).
type threadSched interface {
	setPolicy(tid, policy int) error
	policy(tid int) (int, error)
}

// prefaultSchedIdleOn reports PT_PREFAULT_SCHED_IDLE=1, read at each restore.
func prefaultSchedIdleOn() bool { return strings.TrimSpace(os.Getenv(envPrefaultSchedIdle)) == "1" }

// isPrefaultThread: comm is uffd-prefault or uffd-prefault-<digits>, and
// nothing else (uffd-prefault-threads is a file name, not a thread).
func isPrefaultThread(comm string) bool {
	if comm == prefaultThreadComm {
		return true
	}
	n, ok := strings.CutPrefix(comm, prefaultThreadComm+"-")
	if !ok || n == "" {
		return false
	}
	for _, c := range n {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

// readTids lists the thread ids in taskDir (/proc/<pid>/task).
func readTids(taskDir string) ([]int, error) {
	f, err := os.Open(taskDir)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	names, err := f.Readdirnames(-1)
	if err != nil {
		return nil, err
	}
	tids := make([]int, 0, len(names))
	for _, n := range names {
		if tid, err := strconv.Atoi(n); err == nil && tid > 0 {
			tids = append(tids, tid)
		}
	}
	return tids, nil
}

func readThreadComm(taskDir string, tid int) (string, error) {
	b, err := os.ReadFile(filepath.Join(taskDir, strconv.Itoa(tid), "comm"))
	return strings.TrimRight(string(b), "\n"), err
}

// prefaultIdleWatch is one restore's watch over its CH's threads.
type prefaultIdleWatch struct {
	sandboxID, jailDir string
	pid                int
	stop, done         chan struct{}
	stopOnce           sync.Once

	// Written by run before done closes.
	end      string // why it ended
	switched int    // threads switched to SCHED_IDLE
	putBack  int    // threads the bound put back
	err      error  // the first switch that failed for another reason than an exited thread
}

var (
	prefaultIdleMu      sync.Mutex
	prefaultIdleWatches = map[string]*prefaultIdleWatch{} // by jailDir: one CH per jail
)

// startPrefaultSchedIdle starts the watch over CH pid's threads for an
// on-demand restore into jailDir, when the host asks and the restore is not
// recording its template's list (recording). Called right after CH starts.
// Never fails the restore. Returns the watch, nil when none started.
func startPrefaultSchedIdle(sandboxID, jailDir string, pid int, recording bool) *prefaultIdleWatch {
	if !prefaultSchedIdleOn() || pid <= 0 {
		return nil
	}
	if recording {
		log.Printf("[perf] %s prefault-sched-idle off(recording the wake-up list)", sandboxID)
		return nil
	}
	w := &prefaultIdleWatch{sandboxID: sandboxID, jailDir: jailDir, pid: pid, stop: make(chan struct{}), done: make(chan struct{})}
	prefaultIdleMu.Lock()
	prev := prefaultIdleWatches[jailDir]
	prefaultIdleWatches[jailDir] = w
	prefaultIdleMu.Unlock()
	if prev != nil {
		prev.halt() // an earlier session's CH in this jail (a retry): gone or going
		if prev.pid != pid {
			prefaultThreadsNormal(prev.pid)
		}
	}
	go w.run(time.Now())
	return w
}

// halt ends the watch and returns once it has. It switches nothing back: the
// caller does (prefaultSchedNormalBeforeWait).
func (w *prefaultIdleWatch) halt() {
	w.stopOnce.Do(func() { close(w.stop) })
	<-w.done
}

func (w *prefaultIdleWatch) run(start time.Time) {
	defer close(w.done)
	defer func() {
		prefaultIdleMu.Lock()
		if prefaultIdleWatches[w.jailDir] == w {
			delete(prefaultIdleWatches, w.jailDir)
		}
		prefaultIdleMu.Unlock()
	}()
	taskDir := filepath.Join(prefaultProcRoot, strconv.Itoa(w.pid), "task")
	chLog := &prefaultWatch{path: filepath.Join(w.jailDir, "ch.log")}
	prefault := map[int]bool{} // tid -> a prefault thread (false: never one)
	var first time.Time        // when a prefault thread was first seen
	seen := false              // a prefault thread was seen
	for polls := 0; ; polls++ {
		tids, err := readTids(taskDir)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ESRCH) {
				w.end = "ch-exited"
			} else {
				// The put-back lists the same directory again: it helps when the
				// error passed (EMFILE), and the start sweep covers the rest.
				w.end, w.err = "proc-error", err
				w.putBack = prefaultThreadsNormal(w.pid)
			}
			break
		}
		live := 0
		for _, tid := range tids {
			if pf, known := prefault[tid]; known {
				if pf {
					live++
				}
				continue
			}
			comm, err := readThreadComm(taskDir, tid)
			if err != nil {
				continue // exited since the listing
			}
			if !isPrefaultThread(comm) {
				if comm != prefaultSpawnerComm {
					prefault[tid] = false
				}
				continue
			}
			prefault[tid], seen = true, true
			live++
			if first.IsZero() {
				first = time.Now()
			}
			if err := prefaultSched.setPolicy(tid, schedIdle); err != nil {
				if w.err == nil && !errors.Is(err, syscall.ESRCH) {
					w.err = err
				}
				continue
			}
			w.switched++
		}
		now := time.Now()
		switch {
		case seen && live == 0:
			w.end = "prefault-ended"
		case seen && now.Sub(first) >= prefaultIdleMax:
			w.end = "bound"
			w.putBack = prefaultThreadsNormal(w.pid)
		case !seen && polls%prefaultChLogEvery == 0 && chLog.done():
			w.end = "prefault-done"
		case !seen && now.Sub(start) >= prefaultIdleFindMax:
			w.end = "not-found"
		}
		if w.end != "" {
			break
		}
		poll := prefaultIdleFindPoll
		if seen {
			poll = prefaultIdleHoldPoll
		}
		t := time.NewTimer(poll)
		select {
		case <-w.stop:
			t.Stop()
			w.end = "stopped"
		case <-t.C:
		}
		if w.end != "" {
			break
		}
	}
	window := int64(0)
	if seen {
		window = time.Since(first).Milliseconds()
	}
	errNote := ""
	if w.err != nil {
		errNote = " err=" + w.err.Error()
	}
	log.Printf("[perf] %s prefault-sched-idle threads=%d window=%dms end=%s put_back=%d%s",
		w.sandboxID, w.switched, window, w.end, w.putBack, errNote)
}

// prefaultThreadsNormal puts each prefault thread of CH pid that runs at
// SCHED_IDLE back to SCHED_OTHER and says how many it put back. It reads the
// threads' own policy, so it needs no record of which were switched. A helper
// an idle uffd-prefault spawns between a listing and its parent's put-back
// starts at SCHED_IDLE too, so it passes again until a pass finds none (3 at
// most).
func prefaultThreadsNormal(pid int) int {
	n := 0
	for pass := 0; pass < 3; pass++ {
		k := prefaultThreadsNormalOnce(pid)
		n += k
		if k == 0 {
			break
		}
	}
	return n
}

func prefaultThreadsNormalOnce(pid int) int {
	if pid <= 0 {
		return 0
	}
	taskDir := filepath.Join(prefaultProcRoot, strconv.Itoa(pid), "task")
	tids, err := readTids(taskDir)
	if err != nil {
		return 0
	}
	n := 0
	for _, tid := range tids {
		comm, err := readThreadComm(taskDir, tid)
		if err != nil || !isPrefaultThread(comm) {
			continue
		}
		if p, err := prefaultSched.policy(tid); err != nil || p != schedIdle {
			continue
		}
		if err := prefaultSched.setPolicy(tid, schedOther); err != nil {
			if !errors.Is(err, syscall.ESRCH) {
				log.Printf("[host-agent] WARN prefault-sched-idle: pid %d thread %d %s back to SCHED_OTHER: %v", pid, tid, comm, err)
			}
			continue
		}
		n++
	}
	return n
}

// prefaultSchedNormalBeforeWait ends jailDir's watch and puts its CH's prefault
// threads back to SCHED_OTHER, for a caller about to wait for that prefault
// (why names the wait). pid is the CH when the caller knows it (0: the watch's,
// else looked up). A no-op with no watch on jailDir and the flag off: no
// thread of this agent's is idle then, and a previous agent's went back at
// start.
func prefaultSchedNormalBeforeWait(jailDir string, pid int, why string) {
	prefaultIdleMu.Lock()
	w := prefaultIdleWatches[jailDir]
	prefaultIdleMu.Unlock()
	if w == nil && !prefaultSchedIdleOn() {
		return
	}
	if w != nil {
		w.halt()
		if pid <= 0 {
			pid = w.pid
		}
	}
	if pid <= 0 {
		pid = prefaultCHPid(jailDir)
	}
	if n := prefaultThreadsNormal(pid); n > 0 {
		log.Printf("[perf] prefault-sched-idle %s: %d prefault thread(s) back to SCHED_OTHER before %s", filepath.Base(jailDir), n, why)
	}
}

// sweepPrefaultSchedIdle puts back, at agent start, every prefault thread a
// previous agent left at SCHED_IDLE (restarted inside a watch, or with the
// flag since turned off): no watch of this process knows them. Once per start,
// over the threads of each process whose comm is CH's: no cmdline is read (a
// hypervisor wedged in its own exit would hold that read, procread.go).
func sweepPrefaultSchedIdle() {
	names, err := readTids(prefaultProcRoot)
	if err != nil {
		log.Printf("[host-agent] WARN prefault-sched-idle: start sweep could not list %s: %v", prefaultProcRoot, err)
		return
	}
	n := 0
	for _, pid := range names {
		if comm, ok := procCommAt(prefaultProcRoot, strconv.Itoa(pid)); ok && commMayBeCH(comm) {
			n += prefaultThreadsNormal(pid)
		}
	}
	if n > 0 {
		log.Printf("[host-agent] prefault-sched-idle: %d prefault thread(s) a previous agent left at SCHED_IDLE put back to SCHED_OTHER", n)
	}
}
