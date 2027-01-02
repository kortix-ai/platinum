package main

import (
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// The kill-path half of the 2026-10-19 uffd wedge (chkill_prefault.go): a CH
// whose ondemand restore is still prefaulting is paused and waited for before
// it is signalled, bounded, and killed anyway on timeout.

// ondemandJail makes a jail that looks like a live ondemand restore whose
// prefault has not finished: the provenance marker, and a ch.log without the
// done line.
func ondemandJail(t *testing.T, marker func(string) string) string {
	t.Helper()
	jail := t.TempDir()
	startPrefault(t, jail, marker)
	return jail
}

func startPrefault(t *testing.T, jail string, marker func(string) string) {
	t.Helper()
	if err := os.WriteFile(marker(jail), nil, 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(jail, "ch.log"), []byte("cloud-hypervisor: restoring\n"), 0644); err != nil {
		t.Fatal(err)
	}
}

func finishPrefault(t *testing.T, jail string) {
	t.Helper()
	f, err := os.OpenFile(filepath.Join(jail, "ch.log"), os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Error(err)
		return
	}
	defer f.Close()
	_, _ = f.WriteString("cloud-hypervisor: 1.2s: <uffd-handler> INFO:vmm/src/memory_manager.rs: UFFD handler: prefault done in 1.2s\n")
}

// withPrefaultSeams counts vCPU pauses, declares the CH binary capable, and
// sets the wait budget in whole seconds.
func withPrefaultSeams(t *testing.T, waitS string) *atomic.Int32 {
	t.Helper()
	var pauses atomic.Int32
	prevPause, prevCap, prevPoll := chKillPauseVM, chKillPrefaultCapable, chKillPrefaultPoll
	chKillPauseVM = func(string) error { pauses.Add(1); return nil }
	chKillPrefaultCapable = func() bool { return true }
	chKillPrefaultPoll = 20 * time.Millisecond
	t.Setenv("PT_CH_KILL_PREFAULT_WAIT_S", waitS)
	t.Cleanup(func() { chKillPauseVM, chKillPrefaultCapable, chKillPrefaultPoll = prevPause, prevCap, prevPoll })
	return &pauses
}

func alwaysAlive() bool { return true }

func TestKillGateDoesNothingForAColdBootedVM(t *testing.T) {
	pauses := withPrefaultSeams(t, "30")
	start := time.Now()
	if got := awaitUFFDPrefaultBeforeKill(t.TempDir(), alwaysAlive); got != prefaultNotOndemand {
		t.Fatalf("outcome %q, want %q", got, prefaultNotOndemand)
	}
	if pauses.Load() != 0 || time.Since(start) > 100*time.Millisecond {
		t.Fatalf("a VM with no ondemand provenance was paused (%d) or waited on (%s)", pauses.Load(), time.Since(start))
	}
}

func TestKillGateIsImmediateOnceThePrefaultIsDone(t *testing.T) {
	pauses := withPrefaultSeams(t, "30")
	jail := ondemandJail(t, ondemandMarkerPath)
	finishPrefault(t, jail)
	if got := awaitUFFDPrefaultBeforeKill(jail, alwaysAlive); got != prefaultAlreadyDone {
		t.Fatalf("outcome %q, want %q", got, prefaultAlreadyDone)
	}
	if pauses.Load() != 0 {
		t.Fatal("paused a VM whose prefault had already finished")
	}
}

// Both provenance markers count: loadAndResume's resumed-ondemand and
// restoreClone's uffd-session.
func TestKillGatePausesThenWaitsForTheprefault(t *testing.T) {
	for name, marker := range map[string]func(string) string{"resume": ondemandMarkerPath, "clone": uffdSessionMarkerPath} {
		t.Run(name, func(t *testing.T) {
			pauses := withPrefaultSeams(t, "30")
			jail := ondemandJail(t, marker)
			go func() { time.Sleep(300 * time.Millisecond); finishPrefault(t, jail) }()
			start := time.Now()
			got := awaitUFFDPrefaultBeforeKill(jail, alwaysAlive)
			took := time.Since(start)
			if got != prefaultConfirmed {
				t.Fatalf("outcome %q, want %q", got, prefaultConfirmed)
			}
			if took < 250*time.Millisecond || took > 5*time.Second {
				t.Fatalf("returned after %s; it must wait for the done line (~300ms) and no longer", took)
			}
			if pauses.Load() != 1 {
				t.Fatalf("vCPU pauses = %d, want 1 (before the wait, so no new fault starts)", pauses.Load())
			}
		})
	}
}

func TestKillGateGivesUpAtItsBudget(t *testing.T) {
	withPrefaultSeams(t, "1")
	jail := ondemandJail(t, ondemandMarkerPath)
	start := time.Now()
	if got := awaitUFFDPrefaultBeforeKill(jail, alwaysAlive); got != prefaultTimedOut {
		t.Fatalf("outcome %q, want %q", got, prefaultTimedOut)
	}
	if took := time.Since(start); took < time.Second || took > 3*time.Second {
		t.Fatalf("gave up after %s, want ~1s (the budget)", took)
	}
}

func TestKillGateBudgetIsClamped(t *testing.T) {
	t.Setenv("PT_CH_KILL_PREFAULT_WAIT_S", "100000")
	if got := chKillPrefaultWait(); got != chKillPrefaultWaitMax {
		t.Fatalf("wait %s, want the %s cap: sandbox.delete's 120s deadline must hold", got, chKillPrefaultWaitMax)
	}
	t.Setenv("PT_CH_KILL_PREFAULT_WAIT_S", "")
	if got := chKillPrefaultWait(); got != 30*time.Second {
		t.Fatalf("default wait %s, want 30s", got)
	}
}

func TestKillGateStopsWaitingWhenTheHypervisorExits(t *testing.T) {
	withPrefaultSeams(t, "30")
	jail := ondemandJail(t, ondemandMarkerPath)
	var dead atomic.Bool
	go func() { time.Sleep(200 * time.Millisecond); dead.Store(true) }()
	start := time.Now()
	if got := awaitUFFDPrefaultBeforeKill(jail, func() bool { return !dead.Load() }); got != prefaultNotRunning {
		t.Fatalf("outcome %q, want %q", got, prefaultNotRunning)
	}
	if took := time.Since(start); took > 3*time.Second {
		t.Fatalf("kept waiting %s for a hypervisor that had exited", took)
	}
}

// pauseAndSave's snapshot gate already waited for up to 15 minutes; the
// disk-only stop's kill must not add another budget on top.
func TestKillGateDoesNotWaitTwiceAfterTheSnapshotGate(t *testing.T) {
	pauses := withPrefaultSeams(t, "30")
	jail := ondemandJail(t, ondemandMarkerPath)
	notePrefaultWaitSpent(jail)
	start := time.Now()
	if got := awaitUFFDPrefaultBeforeKill(jail, alwaysAlive); got != prefaultBudgetSpent {
		t.Fatalf("outcome %q, want %q", got, prefaultBudgetSpent)
	}
	if time.Since(start) > time.Second || pauses.Load() != 1 {
		t.Fatalf("took %s with %d pauses; want an immediate kill after one pause", time.Since(start), pauses.Load())
	}
}

func TestKillGateDoesNotWaitOnACHThatCannotLogThePrefault(t *testing.T) {
	withPrefaultSeams(t, "30")
	chKillPrefaultCapable = func() bool { return false }
	jail := ondemandJail(t, ondemandMarkerPath)
	start := time.Now()
	if got := awaitUFFDPrefaultBeforeKill(jail, alwaysAlive); got != prefaultUnconfirmable {
		t.Fatalf("outcome %q, want %q", got, prefaultUnconfirmable)
	}
	if time.Since(start) > time.Second {
		t.Fatal("waited for a marker this binary can never write")
	}
}

// End to end: the hypervisor must still be running while its prefault is, whoever ends
// it, and be gone after.
func TestTheEndOfAVMWaitsForItsPrefault(t *testing.T) {
	const id = "sbx_prefaulting"
	for name, tracked := range map[string]bool{"tracked": true, "found by the sweep": false} {
		t.Run(name, func(t *testing.T) {
			withPrefaultSeams(t, "30")
			cmd, jail := trackedVM(t, id, withVCPU)
			startPrefault(t, jail, uffdSessionMarkerPath)
			end := func() error { return stopVMKeepDisk(id) }
			if !tracked {
				vmsMu.Lock()
				delete(vms, id)
				vmsMu.Unlock()
				onlyThese(t, map[int]string{cmd.Process.Pid: inScopeOf(id)})
				end = func() error { sweepOrphanCH(); return nil }
			}
			var goneAtDone atomic.Bool
			go func() {
				time.Sleep(400 * time.Millisecond)
				goneAtDone.Store(processGone(cmd.Process.Pid))
				finishPrefault(t, jail)
			}()
			if err := end(); err != nil {
				t.Fatal(err)
			}
			if goneAtDone.Load() {
				t.Fatal("the hypervisor was signalled before its prefault finished")
			}
			if !processGone(cmd.Process.Pid) || !vmGone(id) {
				t.Fatal("not ended once it had")
			}
			if isThere(uffdSessionMarkerPath(jail)) {
				t.Fatal("uffd-session marker still present after the session ended")
			}
		})
	}
}

func TestTheEndOfAVMDoesNotWaitForItsPrefaultForever(t *testing.T) {
	const id = "sbx_prefaultlong"
	withPrefaultSeams(t, "1")
	cmd, jail := trackedVM(t, id, withVCPU)
	startPrefault(t, jail, ondemandMarkerPath)
	start := time.Now()
	if err := stopVMKeepDisk(id); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(start); took < time.Second {
		t.Fatalf("killed after %s, before the 1s prefault budget", took)
	}
	if !processGone(cmd.Process.Pid) {
		t.Fatal("still alive after the budget ran out: a prefault must never make a kill impossible")
	}
}

// The guest command line: no-kvmapf by default, PT_GUEST_KVMAPF=1 keeps async
// PF on.
func TestGuestCmdlineDisablesKVMAsyncPF(t *testing.T) {
	t.Setenv("PT_GUEST_KVMAPF", "")
	t.Setenv("PT_GUEST_CMDLINE_EXTRA", "")
	line := guestKernelCmdline("pt_ip=10.42.0.9 pt_gw=10.42.0.1 pt_mask=16", vmRateLimitsFromEnv())
	if !strings.Contains(" "+line+" ", " no-kvmapf ") {
		t.Fatalf("cmdline lacks no-kvmapf: %q", line)
	}
	for _, want := range []string{"console=ttyS0 ", "root=/dev/vda rw ", "clocksource=kvm-clock", " init=/sbin/pt-init pt_ip=10.42.0.9 pt_gw=10.42.0.1 pt_mask=16"} {
		if !strings.Contains(line, want) {
			t.Fatalf("cmdline lost %q: %q", want, line)
		}
	}
	if strings.Contains(line, "  ") {
		t.Fatalf("double space in cmdline: %q", line)
	}
	// The two skipped initcalls (guestInitcallBlacklist), once.
	bl := strings.Index(line, " initcall_blacklist=jent_mod_init,hid_bpf_init ")
	if bl < 0 || bl > strings.Index(line, " init=") || strings.Count(line, "initcall_blacklist=") != 1 {
		t.Fatalf("cmdline must skip jent_mod_init and hid_bpf_init once, before init=: %q", line)
	}
	t.Setenv("PT_GUEST_KVMAPF", "1")
	if line := guestKernelCmdline("pt_ip=10.42.0.9", vmRateLimitsFromEnv()); strings.Contains(line, "no-kvmapf") {
		t.Fatalf("PT_GUEST_KVMAPF=1 must keep async PF on: %q", line)
	}
}
