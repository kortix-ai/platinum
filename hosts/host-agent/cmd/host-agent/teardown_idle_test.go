package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// A dying VM's scope drops to cpu.weight 1, so its teardown yields to live VMs.
func TestLowerScopeForTeardownDropsTheWeight(t *testing.T) {
	scope := fakeExecPriorityHost(t, 4242, 800)
	lowerScopeForTeardown("sbx_test", 4242)
	if got := cpuWeightOf(t, scope); got != "1" {
		t.Fatalf("cpu.weight %s after the teardown drop, want 1", got)
	}
}

// A VM still holding an exec-priority boost has it ended first: the boost's
// put-back must not raise the weight again after the drop.
func TestLowerScopeForTeardownEndsAHeldBoostFirst(t *testing.T) {
	scope := fakeExecPriorityHost(t, 4243, 100)
	if grantExecPriority("sbx_test", 4243, time.Minute) == nil {
		t.Fatal("no exec-priority window granted")
	}
	release := holdExecPriority("sbx_test")
	if got := cpuWeightOf(t, scope); got != "1000" {
		t.Fatalf("cpu.weight %s while an RPC holds the boost, want 1000", got)
	}
	lowerScopeForTeardown("sbx_test", 4243)
	release()
	if got := cpuWeightOf(t, scope); got != "1" {
		t.Fatalf("cpu.weight %s after the drop and the RPC's release, want 1", got)
	}
	if !execPriorityRecordGone() {
		t.Fatal("the exec-priority record survived the teardown")
	}
}

// Outside a pt-vms.slice scope (a VM launched uncapped) nothing is written.
func TestLowerScopeForTeardownLeavesAnUnscopedVM(t *testing.T) {
	scope := fakeExecPriorityHost(t, 4244, 800)
	hrMust(t, os.WriteFile(filepath.Join(headroomProcRoot, "4244", "cgroup"), []byte("0::/system.slice/platinum-host-agent.service\n"), 0o644))
	lowerScopeForTeardown("sbx_test", 4244)
	if got := cpuWeightOf(t, scope); got != "800" {
		t.Fatalf("cpu.weight %s on an unscoped VM, want it left at 800", got)
	}
}

// teardownVM lowers the scope before the kill only with PT_TEARDOWN_IDLE_WEIGHT=1.
func TestTeardownVMLowersTheScopeOnlyWithTheFlag(t *testing.T) {
	for _, on := range []bool{false, true} {
		cmd := exec.Command("sleep", "30")
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		if on {
			t.Setenv(envTeardownIdleWeight, "1")
		} else {
			t.Setenv(envTeardownIdleWeight, "")
		}
		var lowered []int
		old := lowerScopeForTeardown
		lowerScopeForTeardown = func(sandboxID string, pid int) {
			if p, err := os.FindProcess(pid); err != nil || p.Signal(syscall.Signal(0)) != nil {
				t.Errorf("the scope was lowered after the VM died (pid %d)", pid)
			}
			lowered = append(lowered, pid)
		}
		withVMs(t, map[string]*vmEntry{"sbx_idle": {cmd: cmd, jailDir: t.TempDir()}}, func() {
			teardownVM("sbx_idle", true)
		})
		lowerScopeForTeardown = old
		if on && (len(lowered) != 1 || lowered[0] != cmd.Process.Pid) {
			t.Fatalf("flag on: lowered %v, want the VM's pid %d once, before the kill", lowered, cmd.Process.Pid)
		}
		if !on && len(lowered) != 0 {
			t.Fatalf("flag off: lowered %v, want nothing", lowered)
		}
	}
}

// PT_BRIDGE_NEIGH_RETRANS_MS sets the bridge's ARP retry; the solicits keep the
// ~3 s windows; anything outside 10-1000 keeps the 100 ms default.
func TestBridgeNeighRetryFromTheEnv(t *testing.T) {
	for _, c := range []struct {
		env              string
		retrans, solicit int
	}{
		{"", 100, 30}, {"20", 20, 150}, {"1000", 1000, 3}, {"9", 100, 30}, {"abc", 100, 30}, {"250", 250, 12},
	} {
		t.Setenv("PT_BRIDGE_NEIGH_RETRANS_MS", c.env)
		r, s := bridgeNeighRetry()
		if r != c.retrans || s != c.solicit {
			t.Errorf("PT_BRIDGE_NEIGH_RETRANS_MS=%q: %d ms x %d, want %d ms x %d", c.env, r, s, c.retrans, c.solicit)
		}
	}
	t.Setenv("PT_BRIDGE_NEIGH_RETRANS_MS", "20")
	want := map[string]int{"retrans_time_ms": 20, "mcast_solicit": 150, "ucast_solicit": 150}
	for _, w := range bridgeNeighWant() {
		if want[w.key] != w.val {
			t.Errorf("bridgeNeighWant %s=%d, want %d", w.key, w.val, want[w.key])
		}
	}
}
