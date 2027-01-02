package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// With the flag a dying VM's scope drops to teardownIdleWeight, and putBack
// restores the weight it had.
func TestTeardownYieldDropsAndPutsBack(t *testing.T) {
	t.Setenv(envTeardownIdleWeight, "1")
	scope := fakeExecPriorityHost(t, 4242, 800)
	putBack := teardownYield(4242)
	if got := cpuWeightOf(t, scope); got != "20" {
		t.Fatalf("cpu.weight %s after the yield, want 20", got)
	}
	putBack()
	if got := cpuWeightOf(t, scope); got != "800" {
		t.Fatalf("cpu.weight %s after the put-back, want 800", got)
	}
}

// Without the flag, outside a pt-vms.slice scope, or at a weight already at or
// below the yield's, nothing is written.
func TestTeardownYieldLeavesWhatItShould(t *testing.T) {
	scope := fakeExecPriorityHost(t, 4243, 800)
	t.Setenv(envTeardownIdleWeight, "")
	teardownYield(4243)()
	if got := cpuWeightOf(t, scope); got != "800" {
		t.Fatalf("flag off: cpu.weight %s, want 800", got)
	}
	t.Setenv(envTeardownIdleWeight, "1")
	hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.weight"), []byte("10\n"), 0o644))
	teardownYield(4243)
	if got := cpuWeightOf(t, scope); got != "10" {
		t.Fatalf("weight 10: cpu.weight %s, want it left at 10", got)
	}
	hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.weight"), []byte("800\n"), 0o644))
	hrMust(t, os.WriteFile(filepath.Join(headroomProcRoot, "4243", "cgroup"), []byte("0::/system.slice/platinum-host-agent.service\n"), 0o644))
	teardownYield(4243)
	if got := cpuWeightOf(t, scope); got != "800" {
		t.Fatalf("unscoped: cpu.weight %s, want 800", got)
	}
}

// The end of a VM yields the dying hypervisor's scope just before the SIGTERM, while the
// process is still alive, and puts the weight back only when the exit outlasts
// chTermGrace (before the SIGKILL and the wait).
func TestTheEndOfAVMYieldsAndPutsBackASlowExit(t *testing.T) {
	const id = "sbx_yields"
	for name, slow := range map[string]bool{"quick": false, "slow": true} {
		t.Run(name, func(t *testing.T) {
			how, grace := withVCPU, 10*time.Second
			if slow {
				how, grace = how+","+slowToTERM, slowExit/3
			}
			cmd, _ := trackedVM(t, id, how)
			withReapTimings(t, grace, 10*time.Second)
			var yielded []int
			putBacks := 0
			old := teardownYield
			teardownYield = func(pid int) func() {
				if processGone(pid) {
					t.Errorf("yielded after the hypervisor died (pid %d)", pid)
				}
				yielded = append(yielded, pid)
				return func() { putBacks++ }
			}
			t.Cleanup(func() { teardownYield = old })
			if err := stopVMKeepDisk(id); err != nil {
				t.Fatal(err)
			}
			if len(yielded) != 1 || yielded[0] != cmd.Process.Pid {
				t.Fatalf("yielded %v, want the hypervisor's pid %d once", yielded, cmd.Process.Pid)
			}
			if want := map[bool]int{false: 0, true: 1}[slow]; putBacks != want {
				t.Fatalf("%d put-backs, want %d", putBacks, want)
			}
		})
	}
}

// The yield comes after the prefault gate (whose wait runs in the same scope and must
// keep its weight) and before the SIGTERM.
func TestTheEndOfAVMYieldsAfterThePrefaultGate(t *testing.T) {
	src := readSource(t, "vm_end.go")
	pass, ask := funcBody(t, src, "func (e *endingVM) pass("), funcBody(t, src, "func (e *endingVM) ask(")
	gate, asked := strings.Index(pass, "awaitUFFDPrefaultBeforeKill("), strings.Index(pass, "e.ask(")
	yield, term := strings.Index(ask, "teardownYield(p.pid)"), strings.Index(ask, "syscall.SIGTERM")
	if gate < 0 || asked < gate || yield < 0 || term < yield {
		t.Fatalf("want the prefault gate (%d) before ask (%d), and in it teardownYield (%d) before the SIGTERM (%d)", gate, asked, yield, term)
	}
}

// The end of a VM ends a held exec-priority boost before the kill, only with the flag,
// so the boost's put-back cannot overwrite the yield.
func TestTheEndOfAVMEndsTheBoostWithTheFlag(t *testing.T) {
	const id = "sbx_boosted"
	for _, on := range []bool{false, true} {
		scope := fakeExecPriorityHost(t, 4244, 100)
		if grantExecPriority(id, 4244, time.Minute) == nil {
			t.Fatal("no exec-priority window granted")
		}
		release := holdExecPriority(id)
		if on {
			t.Setenv(envTeardownIdleWeight, "1")
		} else {
			t.Setenv(envTeardownIdleWeight, "")
		}
		trackedVM(t, id, withVCPU)
		if err := stopVMKeepDisk(id); err != nil {
			t.Fatal(err)
		}
		got := cpuWeightOf(t, scope)
		release()
		endExecPriority(id, "test")
		if on && got != "100" {
			t.Fatalf("flag on: the boost was not ended before the kill (cpu.weight %s, want 100)", got)
		}
		if !on && got != "1000" {
			t.Fatalf("flag off: cpu.weight %s, want the held boost 1000 untouched", got)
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
