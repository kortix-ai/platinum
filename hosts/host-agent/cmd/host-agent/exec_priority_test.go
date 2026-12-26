package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// fakeExecPriorityHost is fakeHeadroomHost's VM with a cpu.weight of weight
// (a 1 vCPU VM's is 100, vmScopeArgs). Every window a test left is ended
// before the real roots come back.
func fakeExecPriorityHost(t *testing.T, pid, weight int) (scope string) {
	t.Helper()
	_, scope = fakeHeadroomHost(t, pid, "100000 100000")
	t.Cleanup(func() {
		execPrioMu.Lock()
		left := make([]*execPriority, 0, len(execPrioActive))
		for _, p := range execPrioActive {
			left = append(left, p)
		}
		execPrioMu.Unlock()
		for _, p := range left {
			p.end("test")
		}
	})
	hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.weight"), []byte(strconv.Itoa(weight)+"\n"), 0o644))
	return scope
}

func cpuWeightOf(t *testing.T, scope string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(scope, "cpu.weight"))
	hrMust(t, err)
	return strings.TrimSpace(string(b))
}

func execPriorityRecordGone() bool {
	_, err := os.Stat(filepath.Join(execPriorityDir(), "sbx_test"))
	return os.IsNotExist(err)
}

func TestBoostedCPUWeight(t *testing.T) {
	for in, want := range map[int]int{100: 1000, 200: 2000, 800: 8000, 1500: 10000, 10000: 10000} {
		if got := boostedCPUWeight(in); got != want {
			t.Errorf("boostedCPUWeight(%d) = %d, want %d", in, got, want)
		}
	}
}

// The relayed RPCs of a guest restored with exec priority raise its scope's
// weight while they run, the first hold to the last, and only then: the burst
// window where a sandbox's first command waited 400-900 ms behind the host's
// restores (us-node1 and OVH, 2026-12-14 19:04Z).
func TestExecPriorityBoostsWhileAnRPCRuns(t *testing.T) {
	pid := os.Getpid()
	scope := fakeExecPriorityHost(t, pid, 100)
	if grantExecPriority("sbx_test", pid, time.Minute) == nil {
		t.Fatal("no window for a VM in its scope")
	}
	if got := cpuWeightOf(t, scope); got != "100" {
		t.Fatalf("the grant alone changed cpu.weight to %s; only an RPC may", got)
	}
	r1 := holdExecPriority("sbx_test")
	if got := cpuWeightOf(t, scope); got != "1000" {
		t.Fatalf("cpu.weight while an RPC runs = %s, want 1000", got)
	}
	rec, err := os.ReadFile(filepath.Join(execPriorityDir(), "sbx_test"))
	if err != nil || string(rec) != strconv.Itoa(pid)+"\n/pt.slice/pt-vms.slice/pt-vm-sbx_test-1.scope\n100\n1000\n" {
		t.Fatalf("record = %q, %v", rec, err)
	}
	if st, err := os.Stat(execPriorityDir()); err != nil || st.Mode().Perm() != 0o700 {
		t.Fatalf("the record dir must be root's alone (0700): %v %v", st, err)
	}
	r2 := holdExecPriority("sbx_test")
	r1()
	r1() // a release is idempotent
	if got := cpuWeightOf(t, scope); got != "1000" {
		t.Fatalf("one of two RPCs answered and the boost went: cpu.weight %s", got)
	}
	r2()
	if got := cpuWeightOf(t, scope); got != "100" {
		t.Fatalf("cpu.weight after the last RPC answered = %s, want 100", got)
	}
	if !execPriorityRecordGone() {
		t.Fatal("the record outlived the boost")
	}
	// The window stays open: the next RPC is boosted again.
	r3 := holdExecPriority("sbx_test")
	if got := cpuWeightOf(t, scope); got != "1000" {
		t.Fatalf("second RPC in the window: cpu.weight %s, want 1000", got)
	}
	r3()
}

// Without the grant (the flag off, the default) or past the window, an RPC
// leaves the weight as launched.
func TestExecPriorityOnlyInsideAGrantedWindow(t *testing.T) {
	pid := os.Getpid()
	scope := fakeExecPriorityHost(t, pid, 100)
	holdExecPriority("sbx_test")()
	if got := cpuWeightOf(t, scope); got != "100" || !execPriorityRecordGone() {
		t.Fatalf("an RPC to a VM with no window boosted it: cpu.weight %s", got)
	}
	grantExecPriority("sbx_test", pid, 30*time.Millisecond)
	time.Sleep(80 * time.Millisecond)
	r := holdExecPriority("sbx_test")
	if got := cpuWeightOf(t, scope); got != "100" {
		t.Fatalf("an RPC after the window boosted it: cpu.weight %s", got)
	}
	r()
	// A VM launched outside a pt-vms.slice scope gets no window.
	hrMust(t, os.WriteFile(filepath.Join(headroomProcRoot, strconv.Itoa(pid), "cgroup"), []byte("0::/system.slice/platinum-host-agent.service\n"), 0o644))
	if grantExecPriority("sbx_test", pid, time.Minute) != nil {
		t.Fatal("a VM outside a VM scope got a window")
	}
}

// An RPC still running when the window closes gives the weight back then: a
// 300 s command started in the window is not boosted for 300 s.
func TestExecPriorityWindowEndPutsBackAHeldBoost(t *testing.T) {
	pid := os.Getpid()
	scope := fakeExecPriorityHost(t, pid, 200)
	grantExecPriority("sbx_test", pid, 60*time.Millisecond)
	r := holdExecPriority("sbx_test")
	if got := cpuWeightOf(t, scope); got != "2000" {
		t.Fatalf("cpu.weight = %s, want 2000 for a 2 vCPU scope", got)
	}
	headroomWaitFor(t, "the weight back at the window's end", func() bool { return cpuWeightOf(t, scope) == "200" })
	hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.weight"), []byte("400\n"), 0o644))
	r()
	if got := cpuWeightOf(t, scope); got != "400" {
		t.Fatalf("a release after the window wrote cpu.weight %s", got)
	}
	if !execPriorityRecordGone() {
		t.Fatal("the record outlived the window")
	}
}

// A weight someone else set meanwhile (a systemd re-apply, a resize) is theirs.
func TestExecPriorityKeepsAWeightChangedMeanwhile(t *testing.T) {
	pid := os.Getpid()
	scope := fakeExecPriorityHost(t, pid, 100)
	grantExecPriority("sbx_test", pid, time.Minute)
	r := holdExecPriority("sbx_test")
	hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.weight"), []byte("300\n"), 0o644))
	r()
	if got := cpuWeightOf(t, scope); got != "300" {
		t.Fatalf("the put-back overwrote another weight: cpu.weight %s", got)
	}
	if !execPriorityRecordGone() {
		t.Fatal("the record was kept")
	}
}

// A live resize closes the window first, its weight put back, so the resize's
// own weight is never undone and no later RPC boosts over it.
func TestExecPriorityEndsBeforeALiveResize(t *testing.T) {
	pid := os.Getpid()
	scope := fakeExecPriorityHost(t, pid, 100)
	grantExecPriority("sbx_test", pid, time.Minute)
	r := holdExecPriority("sbx_test")
	endExecPriority("sbx_test", "resize")
	if got := cpuWeightOf(t, scope); got != "100" {
		t.Fatalf("the resize found cpu.weight %s, want the scope's own back first", got)
	}
	hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.weight"), []byte("1000\n"), 0o644)) // the resize's, the boosted value by coincidence
	r()
	holdExecPriority("sbx_test")()
	if got := cpuWeightOf(t, scope); got != "1000" {
		t.Fatalf("an RPC after the resize changed its weight to %s", got)
	}
}

func execPriorityRecordFor(pid int, scope string, orig, boosted int) []byte {
	return []byte(execPriorityRecord(pid, scope, orig, boosted))
}

// A boost a previous agent left on (restarted while an RPC ran) is put back by
// the sweep; only a well-formed record for a CH still in the scope it names is acted on.
func TestSweepExecPriorityPutsBackALeftBoost(t *testing.T) {
	pid := os.Getpid()
	scope := fakeExecPriorityHost(t, pid, 1000)
	hrMust(t, os.MkdirAll(execPriorityDir(), 0o700))
	rec := filepath.Join(execPriorityDir(), "sbx_test")
	const own = "/pt.slice/pt-vms.slice/pt-vm-sbx_test-1.scope"
	hrMust(t, os.WriteFile(rec, execPriorityRecordFor(pid, own, 100, 1000), 0o600))
	sweepExecPriority()
	if got := cpuWeightOf(t, scope); got != "100" || !execPriorityRecordGone() {
		t.Fatalf("after the sweep cpu.weight %s (record gone %v), want 100 and the record gone", got, execPriorityRecordGone())
	}
	// A record that does not describe a boost is dropped, never written.
	for _, bad := range [][2]int{{100, 500}, {0, 0}, {10000, 10000}} {
		hrMust(t, os.WriteFile(rec, execPriorityRecordFor(pid, own, bad[0], bad[1]), 0o600))
		hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.weight"), []byte("777\n"), 0o644))
		sweepExecPriority()
		if got := cpuWeightOf(t, scope); got != "777" || !execPriorityRecordGone() {
			t.Fatalf("record %v: cpu.weight %s, record gone %v", bad, got, execPriorityRecordGone())
		}
	}
	// Its pid now runs in another scope (reused by another VM's CH): that scope is never touched.
	hrMust(t, os.WriteFile(rec, execPriorityRecordFor(pid, "/pt.slice/pt-vms.slice/pt-vm-sbx_other-1.scope", 100, 1000), 0o600))
	hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.weight"), []byte("1000\n"), 0o644))
	sweepExecPriority()
	if got := cpuWeightOf(t, scope); got != "1000" || !execPriorityRecordGone() {
		t.Fatalf("a record naming another scope: cpu.weight %s, record gone %v", got, execPriorityRecordGone())
	}
	// A dead CH's record is dropped.
	c := exec.Command("true")
	hrMust(t, c.Run())
	hrMust(t, os.WriteFile(rec, execPriorityRecordFor(c.Process.Pid, own, 100, 1000), 0o600))
	sweepExecPriority()
	if got := cpuWeightOf(t, scope); got != "1000" || !execPriorityRecordGone() {
		t.Fatalf("a dead CH's record: cpu.weight %s, record gone %v", got, execPriorityRecordGone())
	}
	// A boost this process holds right now is not the sweep's.
	hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.weight"), []byte("100\n"), 0o644))
	grantExecPriority("sbx_test", pid, time.Minute)
	r := holdExecPriority("sbx_test")
	sweepExecPriority()
	if got := cpuWeightOf(t, scope); got != "1000" {
		t.Fatalf("the sweep ended a held boost: cpu.weight %s", got)
	}
	r()
}

// A put-back that failed leaves the boosted weight and its record: no later
// hold may take that weight for the scope's own and boost on top of it; the
// sweep settles it, and holds boost again after.
func TestExecPriorityNoBoostOverAnUnsettledOne(t *testing.T) {
	pid := os.Getpid()
	scope := fakeExecPriorityHost(t, pid, 1000)
	own := "/pt.slice/pt-vms.slice/pt-vm-sbx_test-1.scope"
	rec := execPriorityRecordFor(pid, own, 100, 1000)
	hrMust(t, os.MkdirAll(execPriorityDir(), 0o700))
	hrMust(t, os.WriteFile(filepath.Join(execPriorityDir(), "sbx_test"), rec, 0o600))
	grantExecPriority("sbx_test", pid, time.Minute)
	again := holdExecPriority("sbx_test")
	if got := cpuWeightOf(t, scope); got != "1000" {
		t.Fatalf("a hold boosted over an unsettled boost: cpu.weight %s, want 1000 left for the sweep", got)
	}
	if b, _ := os.ReadFile(filepath.Join(execPriorityDir(), "sbx_test")); string(b) != string(rec) {
		t.Fatalf("the unsettled boost's record was overwritten: %q", b)
	}
	again()
	sweepExecPriority()
	if got := cpuWeightOf(t, scope); got != "100" || !execPriorityRecordGone() {
		t.Fatalf("after the sweep cpu.weight %s (record gone %v), want 100", got, execPriorityRecordGone())
	}
	r := holdExecPriority("sbx_test")
	if got := cpuWeightOf(t, scope); got != "1000" {
		t.Fatalf("after the sweep a hold did not boost: cpu.weight %s", got)
	}
	r()
}

// A resize of a VM whose boost only its record knows (a previous agent's)
// puts that boost back too, so the resize's weight is not overwritten later.
func TestExecPriorityResizeEndsARecordOnlyBoost(t *testing.T) {
	pid := os.Getpid()
	scope := fakeExecPriorityHost(t, pid, 1000)
	hrMust(t, os.MkdirAll(execPriorityDir(), 0o700))
	hrMust(t, os.WriteFile(filepath.Join(execPriorityDir(), "sbx_test"), execPriorityRecordFor(pid, "/pt.slice/pt-vms.slice/pt-vm-sbx_test-1.scope", 100, 1000), 0o600))
	endExecPriority("sbx_test", "resize")
	if got := cpuWeightOf(t, scope); got != "100" || !execPriorityRecordGone() {
		t.Fatalf("the resize found cpu.weight %s (record gone %v), want the weight put back and the record gone", got, execPriorityRecordGone())
	}
}

// The window opens at the end of restoreCloneFrom, once the restore is done,
// and only for a restore the control plane asked it for; the relay holds it around the dial
// and the reply; a live resize ends it before setting its own weight; the agent
// sweeps left boosts at start and every 60 s; the payload's field reaches the restore.
func TestExecPriorityWiring(t *testing.T) {
	clone := funcBody(t, readSource(t, "snapshot.go"), "func restoreCloneFrom(")
	ready := strings.Index(clone, "dialGuestForSandboxWithPause(")
	grant := strings.Index(clone, "if img.execPriority {\n\t\tgrantExecPriority(sandboxID, cmd.Process.Pid, execPriorityWindow)")
	total := strings.Index(clone, `log.Printf("[perf] %s restoreClone TOTAL=`)
	if ready < 0 || grant < 0 || total < 0 || !(ready < grant && grant < total) {
		t.Fatalf("restoreCloneFrom must open the window once the restore is done, after the guest-ready wait (ready=%d grant=%d total=%d)", ready, grant, total)
	}
	if !strings.Contains(readSource(t, "snapshot.go"), "execPriority: execPriority,") {
		t.Fatal("restoreCloneOpts must pass execPriority into the clone image")
	}
	src := readSource(t, "vsockrpc.go")
	h := strings.Index(src, `mux.HandleFunc("/v1/vsock-rpc/"`)
	next := strings.Index(src, `mux.HandleFunc("/v1/vsock-rpc-stream/"`)
	if h < 0 || next < h {
		t.Fatal("the /v1/vsock-rpc/ handler moved")
	}
	rpc := src[h:next]
	hold, dial := strings.Index(rpc, "defer holdExecPriority(sandboxID)()"), strings.Index(rpc, "dialGuestForSandbox(")
	if hold < 0 || dial < 0 || hold > dial {
		t.Fatalf("the relay must hold exec priority before it dials the guest (hold=%d dial=%d)", hold, dial)
	}
	resize := funcBody(t, readSource(t, "live_resize.go"), "func resizeSandboxLive(")
	end, set := strings.Index(resize, `endExecPriority(sandboxID, "resize")`), strings.Index(resize, "liveResizeSetProps(")
	if end < 0 || set < 0 || end > set {
		t.Fatalf("resizeSandboxLive must end exec priority before it sets the scope's weight (end=%d set=%d)", end, set)
	}
	main := readSource(t, "main.go")
	if n := strings.Count(main, "sweepExecPriority()"); n != 2 {
		t.Fatalf("main must sweep exec priority at start and on its ticker (found %d calls)", n)
	}
	if !strings.Contains(main, "ExecPriority bool `json:\"execPriority,omitempty\"`") ||
		!strings.Contains(main, "p.FastNet, p.CpuHeadroom, p.ExecPriority, p.CpuMax, p.HolesNative, p.DeferChores, p.HotRefine, p.OrgID, p.OneTrip)") {
		t.Fatal("the restore_clone payload's execPriority must reach restoreCloneOpts")
	}
}
