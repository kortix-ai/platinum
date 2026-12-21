package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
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

// killCHAndWait yields the dying hypervisor's scope just before the SIGTERM,
// while the process is still alive, and puts the weight back only when the exit
// outlasts chTermGrace (before the SIGKILL and the reap wait).
func TestKillCHAndWaitYieldsAndPutsBackASlowExit(t *testing.T) {
	for _, slow := range []bool{false, true} {
		cmd := exec.Command("sleep", "30")
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		var yielded []int
		putBacks := 0
		oldYield, oldGrace, oldWait := teardownYield, chTermGrace, chProcessWait
		teardownYield = func(pid int) func() {
			if syscall.Kill(pid, 0) != nil {
				t.Errorf("yielded after the hypervisor died (pid %d)", pid)
			}
			yielded = append(yielded, pid)
			return func() { putBacks++ }
		}
		chTermGrace = 50 * time.Millisecond
		chProcessWait = func(p *os.Process) {
			if slow {
				time.Sleep(150 * time.Millisecond)
			}
			_, _ = p.Wait()
		}
		killCHAndWait(cmd, t.TempDir())
		teardownYield, chTermGrace, chProcessWait = oldYield, oldGrace, oldWait
		if len(yielded) != 1 || yielded[0] != cmd.Process.Pid {
			t.Fatalf("slow=%v: yielded %v, want the hypervisor's pid %d once", slow, yielded, cmd.Process.Pid)
		}
		if want := map[bool]int{false: 0, true: 1}[slow]; putBacks != want {
			t.Fatalf("slow=%v: %d put-backs, want %d", slow, putBacks, want)
		}
	}
}

// The yield comes after killCHAndWait's prefault gate (whose wait runs in the
// same scope and must keep its weight) and before the SIGTERM.
func TestKillCHAndWaitYieldsAfterThePrefaultGate(t *testing.T) {
	body := funcBody(t, readSource(t, "reaper.go"), "func killCHAndWait(")
	gate, yield, term := strings.Index(body, "awaitUFFDPrefaultBeforeKill("), strings.Index(body, "teardownYield(pid)"), strings.Index(body, "syscall.SIGTERM")
	if gate < 0 || yield < 0 || term < 0 || !(gate < yield && yield < term) {
		t.Fatalf("want the prefault gate (%d), then teardownYield (%d), then the SIGTERM (%d)", gate, yield, term)
	}
}

// teardownVM ends a held exec-priority boost before the kill, only with the flag,
// so the boost's put-back cannot overwrite the yield.
func TestTeardownVMEndsTheBoostWithTheFlag(t *testing.T) {
	for _, on := range []bool{false, true} {
		scope := fakeExecPriorityHost(t, 4244, 100)
		if grantExecPriority("sbx_test", 4244, time.Minute) == nil {
			t.Fatal("no exec-priority window granted")
		}
		release := holdExecPriority("sbx_test")
		if on {
			t.Setenv(envTeardownIdleWeight, "1")
		} else {
			t.Setenv(envTeardownIdleWeight, "")
		}
		cmd := exec.Command("sleep", "30")
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		withVMs(t, map[string]*vmEntry{"sbx_test": {cmd: cmd, jailDir: t.TempDir()}}, func() {
			teardownVM("sbx_test", true)
		})
		got := cpuWeightOf(t, scope)
		release()
		endExecPriority("sbx_test", "test")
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
