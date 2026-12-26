package main

import (
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"sync"
	"syscall"
	"testing"
	"time"
)

// prefault_sched_idle.go: a restore's uffd-prefault threads at SCHED_IDLE, found
// by name in their own CH's /proc/<pid>/task, put back before every wait for
// the prefault, the watch bounded.

// fakeSched records policies by thread id; a thread never set reads SCHED_OTHER.
type fakeSched struct {
	mu    sync.Mutex
	pol   map[int]int
	sets  [][2]int // {tid, policy} in order
	onSet func(tid, policy int)
	gone  map[int]bool // threads that answer ESRCH
	fail  error        // every switch fails with this (EPERM: a CH the agent may not change)
}

func (f *fakeSched) setPolicy(tid, policy int) error {
	f.mu.Lock()
	if f.gone[tid] {
		f.mu.Unlock()
		return syscall.ESRCH
	}
	if f.fail != nil {
		f.mu.Unlock()
		return f.fail
	}
	f.pol[tid] = policy
	f.sets = append(f.sets, [2]int{tid, policy})
	hook := f.onSet
	f.mu.Unlock()
	if hook != nil {
		hook(tid, policy)
	}
	return nil
}

func (f *fakeSched) policy(tid int) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.pol[tid], nil
}

func (f *fakeSched) get(tid int) int { p, _ := f.policy(tid); return p }

// calls: the threads the fake ever switched, and to what, in order.
func (f *fakeSched) calls() [][2]int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.sets)
}

// procThread makes (or renames) thread tid of pid in the fake /proc.
func procThread(t *testing.T, pid, tid int, comm string) {
	t.Helper()
	d := filepath.Join(prefaultProcRoot, strconv.Itoa(pid), "task", strconv.Itoa(tid))
	if err := os.MkdirAll(d, 0o755); err != nil {
		t.Fatal(err)
	}
	// Written whole and renamed in, as the kernel's comm reads whole.
	tmp := filepath.Join(d, ".comm")
	if err := os.WriteFile(tmp, []byte(comm+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, filepath.Join(d, "comm")); err != nil {
		t.Fatal(err)
	}
}

func procThreadExit(t *testing.T, pid, tid int) {
	t.Helper()
	if err := os.RemoveAll(filepath.Join(prefaultProcRoot, strconv.Itoa(pid), "task", strconv.Itoa(tid))); err != nil {
		t.Fatal(err)
	}
}

// chThreads gives pid the threads a restored CH runs beside its prefault.
func chThreads(t *testing.T, pid int) {
	for i, comm := range []string{"cloud-hyperviso", "vmm", "vcpu0", "vcpu1", "uffd-handler", "uffd-hot-head", "http-server", "_disk0_q0", "signal_handler"} {
		procThread(t, pid, pid+i, comm)
	}
}

// withPrefaultIdle: the flag on, a fake /proc and policy setter, fast polls.
// Every watch still running is halted before the seams are put back.
func withPrefaultIdle(t *testing.T) *fakeSched {
	t.Helper()
	f := &fakeSched{pol: map[int]int{}, gone: map[int]bool{}}
	prevRoot, prevSched, prevCHPid := prefaultProcRoot, prefaultSched, prefaultCHPid
	prevFindMax, prevFind, prevHold, prevMax := prefaultIdleFindMax, prefaultIdleFindPoll, prefaultIdleHoldPoll, prefaultIdleMax
	prefaultProcRoot, prefaultSched = t.TempDir(), f
	prefaultCHPid = func(string) int { t.Error("looked up a CH no watch knew"); return 0 }
	prefaultIdleFindMax, prefaultIdleFindPoll, prefaultIdleHoldPoll, prefaultIdleMax = 2*time.Second, time.Millisecond, 2*time.Millisecond, 10*time.Second
	t.Setenv(envPrefaultSchedIdle, "1")
	t.Cleanup(func() {
		prefaultProcRoot, prefaultSched, prefaultCHPid = prevRoot, prevSched, prevCHPid
		prefaultIdleFindMax, prefaultIdleFindPoll, prefaultIdleHoldPoll, prefaultIdleMax = prevFindMax, prevFind, prevHold, prevMax
	})
	t.Cleanup(func() { // runs first
		prefaultIdleMu.Lock()
		ws := make([]*prefaultIdleWatch, 0, len(prefaultIdleWatches))
		for _, w := range prefaultIdleWatches {
			ws = append(ws, w)
		}
		prefaultIdleMu.Unlock()
		for _, w := range ws {
			w.halt()
		}
	})
	return f
}

// restoringJail is an on-demand restore's jail whose prefault is not done.
func restoringJail(t *testing.T) string {
	t.Helper()
	return ondemandJail(t, uffdSessionMarkerPath)
}

func waitUntil(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for deadline := time.Now().Add(3 * time.Second); !cond(); time.Sleep(time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("not within 3s: %s", what)
		}
	}
}

func waitDone(t *testing.T, w *prefaultIdleWatch, within time.Duration) {
	t.Helper()
	select {
	case <-w.done:
	case <-time.After(within):
		t.Fatalf("the watch over pid %d did not end within %s", w.pid, within)
	}
}

func TestIsPrefaultThread(t *testing.T) {
	for comm, want := range map[string]bool{
		"uffd-prefault": true, "uffd-prefault-1": true, "uffd-prefault-7": true, "uffd-prefault-12": true,
		"uffd-handler": false, "uffd-hot-head": false, "vcpu0": false, "vmm": false, "cloud-hyperviso": false,
		"uffd-prefault-": false, "uffd-prefault-t": false, "uffd-prefaultx": false, "xuffd-prefault": false, "": false,
	} {
		if got := isPrefaultThread(comm); got != want {
			t.Errorf("isPrefaultThread(%q) = %v, want %v", comm, got, want)
		}
	}
}

// Only the prefault threads, only of the CH the restore launched: never a vCPU,
// vmm, uffd-handler, uffd-hot-head or another VM's prefault.
func TestPrefaultSchedIdleSwitchesOnlyItsCHsPrefaultThreads(t *testing.T) {
	f := withPrefaultIdle(t)
	chThreads(t, 100)
	procThread(t, 100, 120, "uffd-prefault")
	procThread(t, 100, 121, "uffd-prefault-1")
	chThreads(t, 200)
	procThread(t, 200, 220, "uffd-prefault") // another VM restoring at the same time
	jail := restoringJail(t)

	w := startPrefaultSchedIdle("sbx_a", jail, 100, false)
	if w == nil {
		t.Fatal("no watch with the flag on")
	}
	waitUntil(t, "both prefault threads at SCHED_IDLE", func() bool { return f.get(120) == schedIdle && f.get(121) == schedIdle })
	time.Sleep(20 * time.Millisecond) // more polls: still nothing else
	want := [][2]int{{120, schedIdle}, {121, schedIdle}}
	got := f.calls()
	slices.SortFunc(got, func(a, b [2]int) int { return a[0] - b[0] })
	if !slices.Equal(got, want) {
		t.Fatalf("policy changes %v, want exactly %v (each prefault thread once, nothing else)", got, want)
	}

	procThreadExit(t, 100, 121)
	procThreadExit(t, 100, 120)
	waitDone(t, w, 2*time.Second)
	if w.end != "prefault-ended" || w.switched != 2 {
		t.Fatalf("end=%q switched=%d, want prefault-ended after 2", w.end, w.switched)
	}
	prefaultIdleMu.Lock()
	left := prefaultIdleWatches[jail]
	prefaultIdleMu.Unlock()
	if left != nil {
		t.Fatal("an ended watch is still registered")
	}
}

// A thread uffd-handler has just created reads "uffd-handler" until it names
// itself; it must be read again, not written off.
func TestPrefaultSchedIdleCatchesAThreadBeforeItNamesItself(t *testing.T) {
	f := withPrefaultIdle(t)
	chThreads(t, 100)
	procThread(t, 100, 130, "uffd-handler") // the prefault thread, a moment old
	w := startPrefaultSchedIdle("sbx_a", restoringJail(t), 100, false)
	time.Sleep(15 * time.Millisecond)
	if f.get(130) != schedOther {
		t.Fatal("switched a thread while it still read uffd-handler")
	}
	procThread(t, 100, 130, "uffd-prefault")
	waitUntil(t, "the renamed thread at SCHED_IDLE", func() bool { return f.get(130) == schedIdle })
	if f.get(104) != schedOther { // the real uffd-handler (chThreads: 100+4)
		t.Fatal("uffd-handler was switched")
	}
	w.halt()
}

// The watch always ends: no prefault thread by its find window, CH gone,
// "prefault done" with no thread (a mapped restore), or the starvation bound,
// which puts the threads back. Off, recording or no pid: no watch at all.
func TestPrefaultSchedIdleWatchIsBounded(t *testing.T) {
	t.Run("not-found", func(t *testing.T) {
		f := withPrefaultIdle(t)
		prefaultIdleFindMax = 100 * time.Millisecond
		chThreads(t, 100)
		start := time.Now()
		w := startPrefaultSchedIdle("sbx_a", restoringJail(t), 100, false)
		waitDone(t, w, 2*time.Second)
		if w.end != "not-found" || len(f.calls()) != 0 || time.Since(start) < 100*time.Millisecond {
			t.Fatalf("end=%q calls=%v after %s", w.end, f.calls(), time.Since(start))
		}
	})
	t.Run("ch-exited", func(t *testing.T) {
		withPrefaultIdle(t)
		chThreads(t, 100)
		procThread(t, 100, 120, "uffd-prefault")
		w := startPrefaultSchedIdle("sbx_a", restoringJail(t), 100, false)
		time.Sleep(10 * time.Millisecond)
		if err := os.RemoveAll(filepath.Join(prefaultProcRoot, "100")); err != nil {
			t.Fatal(err)
		}
		waitDone(t, w, 2*time.Second)
		if w.end != "ch-exited" {
			t.Fatalf("end=%q", w.end)
		}
	})
	t.Run("prefault-done-with-no-thread", func(t *testing.T) {
		withPrefaultIdle(t)
		prefaultIdleFindMax = time.Minute
		chThreads(t, 100)
		jail := restoringJail(t)
		finishPrefault(t, jail)
		w := startPrefaultSchedIdle("sbx_a", jail, 100, false)
		waitDone(t, w, 2*time.Second)
		if w.end != "prefault-done" {
			t.Fatalf("end=%q", w.end)
		}
	})
	t.Run("starvation-bound", func(t *testing.T) {
		f := withPrefaultIdle(t)
		prefaultIdleMax = 100 * time.Millisecond
		chThreads(t, 100)
		procThread(t, 100, 120, "uffd-prefault")
		procThread(t, 100, 121, "uffd-prefault-1")
		w := startPrefaultSchedIdle("sbx_a", restoringJail(t), 100, false)
		waitDone(t, w, 2*time.Second)
		if w.end != "bound" || w.putBack != 2 || f.get(120) != schedOther || f.get(121) != schedOther {
			t.Fatalf("end=%q put_back=%d policies %d,%d: want both back at SCHED_OTHER", w.end, w.putBack, f.get(120), f.get(121))
		}
	})
	t.Run("off", func(t *testing.T) {
		f := withPrefaultIdle(t)
		t.Setenv(envPrefaultSchedIdle, "")
		chThreads(t, 100)
		procThread(t, 100, 120, "uffd-prefault")
		if w := startPrefaultSchedIdle("sbx_a", restoringJail(t), 100, false); w != nil {
			t.Fatal("a watch with the flag off")
		}
		if w := startPrefaultSchedIdle("sbx_a", restoringJail(t), 100, true); w != nil {
			t.Fatal("a watch for a restore recording its template's list")
		}
		t.Setenv(envPrefaultSchedIdle, "1")
		if w := startPrefaultSchedIdle("sbx_a", restoringJail(t), 100, true); w != nil {
			t.Fatal("a watch for a restore recording its template's list")
		}
		if w := startPrefaultSchedIdle("sbx_a", restoringJail(t), 0, false); w != nil {
			t.Fatal("a watch with no pid")
		}
		time.Sleep(10 * time.Millisecond)
		if len(f.calls()) != 0 {
			t.Fatalf("policy changed: %v", f.calls())
		}
	})
}

// idlePrefault is a restore whose prefault thread 120 the watch has switched to
// SCHED_IDLE and that can finish only once it is back at SCHED_OTHER: the
// starved prefault of a guest busy on every vCPU.
func idlePrefault(t *testing.T) (*fakeSched, *prefaultIdleWatch, string) {
	t.Helper()
	f := withPrefaultIdle(t)
	chThreads(t, 100)
	procThread(t, 100, 120, "uffd-prefault")
	jail := restoringJail(t)
	f.onSet = func(tid, policy int) {
		if tid == 120 && policy == schedOther {
			finishPrefault(t, jail)
		}
	}
	w := startPrefaultSchedIdle("sbx_a", jail, 100, false)
	waitUntil(t, "the prefault thread at SCHED_IDLE", func() bool { return f.get(120) == schedIdle })
	return f, w, jail
}

func TestKillGatePutsAnIdlePrefaultBackBeforeItWaits(t *testing.T) {
	pauses := withPrefaultSeams(t, "2")
	f, w, jail := idlePrefault(t)
	start := time.Now()
	if got := awaitUFFDPrefaultBeforeKill(jail, alwaysAlive); got != prefaultConfirmed {
		t.Fatalf("outcome %q after %s, want %q: the gate waited on a prefault still at SCHED_IDLE", got, time.Since(start), prefaultConfirmed)
	}
	if f.get(120) != schedOther || pauses.Load() != 1 {
		t.Fatalf("policy %d (want SCHED_OTHER), pauses %d", f.get(120), pauses.Load())
	}
	waitDone(t, w, time.Second)
	if w.end != "stopped" {
		t.Fatalf("the watch ended %q, want stopped by the gate", w.end)
	}
}

func TestSnapshotGatePutsAnIdlePrefaultBackBeforeItWaits(t *testing.T) {
	f, w, jail := idlePrefault(t)
	start := time.Now()
	if !waitForUFFDPrefault(jail, 2*time.Second) {
		t.Fatalf("not confirmed after %s: the snapshot gate waited on a prefault still at SCHED_IDLE (the stop would discard the guest's RAM)", time.Since(start))
	}
	if f.get(120) != schedOther {
		t.Fatalf("policy %d, want SCHED_OTHER", f.get(120))
	}
	waitDone(t, w, time.Second)
}

// With no watch (an agent restarted inside one), the flag on: the CH is looked
// up and its idle prefault threads put back. Flag off and no watch: nothing is
// read at all (a previous agent's threads went back at start).
func TestPrefaultSchedNormalWithoutAWatch(t *testing.T) {
	f := withPrefaultIdle(t)
	chThreads(t, 100)
	procThread(t, 100, 120, "uffd-prefault")
	_ = f.setPolicy(120, schedIdle)
	jail := restoringJail(t)

	t.Setenv(envPrefaultSchedIdle, "")
	prefaultSchedNormalBeforeWait(jail, 0, "a test") // prefaultCHPid fails the test if called
	if f.get(120) != schedIdle {
		t.Fatal("flag off, no watch: a thread was changed")
	}

	t.Setenv(envPrefaultSchedIdle, "1")
	looked := 0
	prefaultCHPid = func(j string) int {
		if j != jail {
			t.Errorf("looked up %s, want %s", j, jail)
		}
		looked++
		return 100
	}
	prefaultSchedNormalBeforeWait(jail, 0, "a test")
	if f.get(120) != schedOther || looked != 1 {
		t.Fatalf("policy %d after the look-up (%d), want SCHED_OTHER", f.get(120), looked)
	}
}

// The put-back reads each thread's own policy: only prefault threads at
// SCHED_IDLE change; a thread that exited meanwhile is passed over.
func TestPrefaultThreadsNormalPutsBackOnlyIdlePrefaultThreads(t *testing.T) {
	f := withPrefaultIdle(t)
	chThreads(t, 100)
	procThread(t, 100, 120, "uffd-prefault")
	procThread(t, 100, 121, "uffd-prefault-1")
	procThread(t, 100, 122, "uffd-prefault-2")
	_ = f.setPolicy(120, schedIdle)
	_ = f.setPolicy(121, schedIdle)
	_ = f.setPolicy(102, schedIdle) // vcpu0 at SCHED_IDLE by someone else: not ours to change
	f.gone[121] = true              // exits between the listing and the switch
	before := len(f.calls())
	if n := prefaultThreadsNormal(100); n != 1 {
		t.Fatalf("put back %d, want 1", n)
	}
	if got := f.calls()[before:]; !slices.Equal(got, [][2]int{{120, schedOther}}) {
		t.Fatalf("policy changes %v, want only 120 back to SCHED_OTHER", got)
	}
	if prefaultThreadsNormal(0) != 0 || prefaultThreadsNormal(999) != 0 {
		t.Fatal("a missing pid put something back")
	}
}

// The orphan sweep's deferral pauses the vCPUs and leaves the prefault to
// finish: at SCHED_OTHER.
func TestOrphanDeferralPutsAnIdlePrefaultBack(t *testing.T) {
	withPrefaultSeams(t, "30")
	f, w, jail := idlePrefault(t)
	t.Cleanup(func() { orphanPrefaultSeen.Delete(100) })
	if !deferOrphanKill(100, jail, time.Now()) {
		t.Fatal("first sighting mid prefault was killed")
	}
	if f.get(120) != schedOther {
		t.Fatalf("policy %d after the deferral, want SCHED_OTHER", f.get(120))
	}
	waitDone(t, w, time.Second)
}

// At agent start every CH's idle prefault threads go back, found by comm
// alone; a process that is not CH is not touched, whatever its threads' names.
func TestSweepPrefaultSchedIdlePutsBackWhatAPreviousAgentLeft(t *testing.T) {
	f := withPrefaultIdle(t)
	chThreads(t, 100)
	procThread(t, 100, 120, "uffd-prefault")
	procThread(t, 300, 300, "bash")
	procThread(t, 300, 320, "uffd-prefault")
	for pid, comm := range map[int]string{100: "cloud-hyperviso", 300: "bash"} {
		if err := os.WriteFile(filepath.Join(prefaultProcRoot, strconv.Itoa(pid), "comm"), []byte(comm+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	_ = f.setPolicy(120, schedIdle)
	_ = f.setPolicy(320, schedIdle)
	t.Setenv(envPrefaultSchedIdle, "") // whatever the flag says now
	sweepPrefaultSchedIdle()
	if f.get(120) != schedOther || f.get(320) != schedIdle {
		t.Fatalf("policies CH %d, not-CH %d: want the CH's prefault thread back and the other process untouched", f.get(120), f.get(320))
	}
}

// A watch whose switches all fail still ends at the bound: it never polls for
// as long as the prefault lasts.
func TestPrefaultSchedIdleWatchEndsWhenEverySwitchFails(t *testing.T) {
	f := withPrefaultIdle(t)
	prefaultIdleMax = 100 * time.Millisecond
	f.fail = syscall.EPERM
	chThreads(t, 100)
	procThread(t, 100, 120, "uffd-prefault")
	w := startPrefaultSchedIdle("sbx_a", restoringJail(t), 100, false)
	waitDone(t, w, 2*time.Second)
	if w.end != "bound" || w.switched != 0 || w.err == nil {
		t.Fatalf("end=%q switched=%d err=%v", w.end, w.switched, w.err)
	}
}

// A task list that cannot be read for another reason than CH's exit ends the
// watch (and tries the put-back; here the directory stays unreadable, so only
// the end is checked).
func TestPrefaultSchedIdleWatchPutsBackOnAProcError(t *testing.T) {
	f := withPrefaultIdle(t)
	chThreads(t, 100)
	procThread(t, 100, 120, "uffd-prefault")
	w := startPrefaultSchedIdle("sbx_a", restoringJail(t), 100, false)
	waitUntil(t, "the prefault thread at SCHED_IDLE", func() bool { return f.get(120) == schedIdle })
	task := filepath.Join(prefaultProcRoot, "100", "task")
	if err := os.Rename(task, task+".gone"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(task, nil, 0o644); err != nil { // listing it now fails with ENOTDIR
		t.Fatal(err)
	}
	waitDone(t, w, 2*time.Second)
	if w.end != "proc-error" {
		t.Fatalf("end=%q, want proc-error", w.end)
	}
}

// A second restore into the same jail (a retry, a new CH) ends the first
// watch and puts back what it switched.
func TestPrefaultSchedIdleSecondRestoreInTheJailPutsTheFirstBack(t *testing.T) {
	f := withPrefaultIdle(t)
	chThreads(t, 100)
	procThread(t, 100, 120, "uffd-prefault")
	chThreads(t, 200)
	jail := restoringJail(t)
	first := startPrefaultSchedIdle("sbx_a", jail, 100, false)
	waitUntil(t, "the first CH's prefault thread at SCHED_IDLE", func() bool { return f.get(120) == schedIdle })
	second := startPrefaultSchedIdle("sbx_a", jail, 200, false)
	waitDone(t, first, time.Second)
	if f.get(120) != schedOther {
		t.Fatal("the first session's prefault thread stayed at SCHED_IDLE")
	}
	prefaultIdleMu.Lock()
	cur := prefaultIdleWatches[jail]
	prefaultIdleMu.Unlock()
	if cur != second {
		t.Fatal("the jail's watch is not the second restore's")
	}
	second.halt()
}
