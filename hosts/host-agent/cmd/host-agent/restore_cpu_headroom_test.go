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

// fakeHeadroomHost is a cgroup v2 tree, a /proc and a data root with one VM:
// pid runs in pt.slice/pt-vms.slice/pt-vm-sbx_test-1.scope, whose cpu.max is
// capMax, and its jail (under the data root) has a ch.log from before its
// prefault is done.
func fakeHeadroomHost(t *testing.T, pid int, capMax string) (jail, scope string) {
	t.Helper()
	root := t.TempDir()
	useTempDataRoot(t)
	oldCg, oldProc := cgroupFSRoot, headroomProcRoot
	cgroupFSRoot, headroomProcRoot = filepath.Join(root, "cgroup"), filepath.Join(root, "proc")
	// Registered after useTempDataRoot's, so it runs first: every boost a test
	// left is ended (its settle then stops) before the real roots come back.
	t.Cleanup(func() {
		headroomMu.Lock()
		left := make([]*restoreHeadroom, 0, len(headroomActive))
		for _, h := range headroomActive {
			left = append(left, h)
		}
		headroomMu.Unlock()
		for _, h := range left {
			h.end("test")
		}
		time.Sleep(2 * restoreHeadroomPoll)
		cgroupFSRoot, headroomProcRoot = oldCg, oldProc
	})
	rel := "/pt.slice/pt-vms.slice/pt-vm-sbx_test-1.scope"
	scope = filepath.Join(cgroupFSRoot, rel)
	jail = jailDirFor("sbx_test")
	for _, d := range []string{scope, filepath.Join(headroomProcRoot, strconv.Itoa(pid)), jail} {
		hrMust(t, os.MkdirAll(d, 0o755))
	}
	hrMust(t, os.WriteFile(filepath.Join(headroomProcRoot, strconv.Itoa(pid), "cgroup"), []byte("0::"+rel+"\n"), 0o644))
	hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.max"), []byte(capMax+"\n"), 0o644))
	hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.stat"), []byte("usage_usec 10\nnr_periods 1\nnr_throttled 0\nthrottled_usec 0\n"), 0o644))
	hrMust(t, os.WriteFile(filepath.Join(jail, "ch.log"), []byte("cloud-hypervisor: 0.06s: <vmm> INFO: Event: source = vm event = resumed\n"), 0o644))
	return jail, scope
}

func hrMust(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func cpuMaxOf(t *testing.T, scope string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(scope, "cpu.max"))
	hrMust(t, err)
	return strings.TrimSpace(string(b))
}

func headroomWaitFor(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(3 * time.Second); time.Now().Before(end); time.Sleep(5 * time.Millisecond) {
		if ok() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}

func headroomRecordGone() bool {
	_, err := os.Stat(filepath.Join(restoreHeadroomDir(), "sbx_test"))
	return os.IsNotExist(err)
}

func prefaultDone(t *testing.T, jail string) {
	t.Helper()
	f, err := os.OpenFile(filepath.Join(jail, "ch.log"), os.O_APPEND|os.O_WRONLY, 0)
	hrMust(t, err)
	// Written in two pieces: the watch must find a line split across two reads.
	_, err = f.WriteString("cloud-hypervisor: 1.29s: <uffd-handler> INFO: UFFD handler: pref")
	hrMust(t, err)
	time.Sleep(2 * restoreHeadroomPoll)
	_, err = f.WriteString("ault done in 1.283s - prefaulted=1 served=1 skipped=1 total=3\n")
	hrMust(t, err)
	hrMust(t, f.Close())
}

func TestBoostedCPUMax(t *testing.T) {
	for _, c := range []struct {
		in   string
		cpus int
		want string
		err  bool
	}{
		{"200000 100000", 2, "400000 100000", false},
		{"400000 100000", 1, "500000 100000", false},
		{"150000 50000", 2, "250000 50000", false},
		{"max 100000", 2, "", false},
		{"200000 100000", 0, "", false},
		{"200000", 2, "", true},
		{"x 100000", 2, "", true},
		{"200000 0", 2, "", true},
	} {
		got, err := boostedCPUMax(c.in, c.cpus)
		if (err != nil) != c.err || got != c.want {
			t.Errorf("boostedCPUMax(%q, %d) = %q, %v; want %q, err %v", c.in, c.cpus, got, err, c.want, c.err)
		}
	}
	if clampRestoreHeadroom(-1) != 0 || clampRestoreHeadroom(9) != restoreHeadroomMaxCPUs || clampRestoreHeadroom(2) != 2 {
		t.Fatal("clampRestoreHeadroom must keep a command's ask within 0..restoreHeadroomMaxCPUs")
	}
}

func TestVMScopeCgroupPathIsTheVMScope(t *testing.T) {
	fakeHeadroomHost(t, 4242, "200000 100000")
	if got := vmScopeCgroupPath(headroomProcRoot, 4242); got != "/pt.slice/pt-vms.slice/pt-vm-sbx_test-1.scope" {
		t.Fatalf("vmScopeCgroupPath = %q", got)
	}
	if got := vmScopeUnitForPid(headroomProcRoot, 4242); got != "pt-vm-sbx_test-1.scope" {
		t.Fatalf("vmScopeUnitForPid = %q", got)
	}
	for _, line := range []string{"0::/system.slice/platinum-host-agent.service\n", "0::/pt.slice/pt-vms.slice/../pt-vm-x-1.scope\n", ""} {
		hrMust(t, os.WriteFile(filepath.Join(headroomProcRoot, "4242", "cgroup"), []byte(line), 0o644))
		if got := vmScopeCgroupPath(headroomProcRoot, 4242); got != "" {
			t.Fatalf("a process outside a VM scope (%q) gave %q", line, got)
		}
	}
}

// The boost is on before the guest resumes and the scope's own cap is back once
// this session's prefault is done: the window a 2 vCPU browser's restore was
// throttled in (13 of 14 CFS periods on Prod us-node1, 2026-12-14).
func TestRestoreCPUHeadroomBoostsUntilPrefaultDone(t *testing.T) {
	pid := os.Getpid()
	jail, scope := fakeHeadroomHost(t, pid, "200000 100000")
	h := startRestoreCPUHeadroom("sbx_test", jail, pid, 2)
	if h == nil {
		t.Fatal("no boost with cpuHeadroom 2 on a capped scope")
	}
	if got := cpuMaxOf(t, scope); got != "400000 100000" {
		t.Fatalf("cpu.max during the restore = %q, want 400000 100000", got)
	}
	rec, err := os.ReadFile(filepath.Join(restoreHeadroomDir(), "sbx_test"))
	if err != nil || string(rec) != strconv.Itoa(pid)+"\n/pt.slice/pt-vms.slice/pt-vm-sbx_test-1.scope\n200000 100000\n400000 100000\n" {
		t.Fatalf("record = %q, %v", rec, err)
	}
	if st, err := os.Stat(restoreHeadroomDir()); err != nil || st.Mode().Perm() != 0o700 {
		t.Fatalf("the record dir must be root's alone (0700): %v %v", st.Mode(), err)
	}
	if _, err := os.Stat(filepath.Join(jail, "cpu-headroom")); !os.IsNotExist(err) {
		t.Fatal("nothing of the boost may live in the jail, which is the CH user's")
	}
	// Still on while the prefault runs.
	time.Sleep(3 * restoreHeadroomPoll)
	if got := cpuMaxOf(t, scope); got != "400000 100000" {
		t.Fatalf("cpu.max put back before the prefault was done: %q", got)
	}
	prefaultDone(t, jail)
	headroomWaitFor(t, "the scope's own cap back", func() bool { return cpuMaxOf(t, scope) == "200000 100000" })
	headroomWaitFor(t, "the record gone", headroomRecordGone)
}

func TestRestoreCPUHeadroomOffLeavesTheScope(t *testing.T) {
	pid := os.Getpid()
	jail, scope := fakeHeadroomHost(t, pid, "200000 100000")
	if h := startRestoreCPUHeadroom("sbx_test", jail, pid, 0); h != nil {
		t.Fatal("cpuHeadroom 0 (the default) boosted the scope")
	}
	if got := cpuMaxOf(t, scope); got != "200000 100000" {
		t.Fatalf("cpu.max = %q with the headroom off", got)
	}
	// An uncapped scope has nothing to raise.
	hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.max"), []byte("max 100000\n"), 0o644))
	if h := startRestoreCPUHeadroom("sbx_test", jail, pid, 2); h != nil {
		t.Fatal("an uncapped scope was 'boosted'")
	}
	if !headroomRecordGone() {
		t.Fatal("a record was left for a boost that never went on")
	}
}

// A cap someone else set meanwhile (a systemd re-apply) is theirs: the end of the window does not overwrite it.
func TestRestoreCPUHeadroomKeepsACapChangedMeanwhile(t *testing.T) {
	pid := os.Getpid()
	jail, scope := fakeHeadroomHost(t, pid, "200000 100000")
	if startRestoreCPUHeadroom("sbx_test", jail, pid, 2) == nil {
		t.Fatal("no boost")
	}
	hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.max"), []byte("800000 100000\n"), 0o644))
	prefaultDone(t, jail)
	headroomWaitFor(t, "the record gone", headroomRecordGone)
	if got := cpuMaxOf(t, scope); got != "800000 100000" {
		t.Fatalf("the window's end overwrote another cap: cpu.max %q", got)
	}
}

// A live resize ends the boost first, so a resize to exactly the boosted size
// (2 -> 4 vCPU with 2 of headroom) is not put back to 2 CPUs at the window's end.
func TestRestoreCPUHeadroomEndsBeforeALiveResize(t *testing.T) {
	pid := os.Getpid()
	jail, scope := fakeHeadroomHost(t, pid, "200000 100000")
	if startRestoreCPUHeadroom("sbx_test", jail, pid, 2) == nil {
		t.Fatal("no boost")
	}
	endRestoreCPUHeadroom("sbx_test", "resize")
	if got := cpuMaxOf(t, scope); got != "200000 100000" {
		t.Fatalf("the resize found cpu.max %q, want the scope's own cap back first", got)
	}
	// The resize's own cap (systemctl set-property), the boosted value by coincidence.
	hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.max"), []byte("400000 100000\n"), 0o644))
	prefaultDone(t, jail)
	time.Sleep(4 * restoreHeadroomPoll)
	if got := cpuMaxOf(t, scope); got != "400000 100000" {
		t.Fatalf("the window's end undid the resize: cpu.max %q", got)
	}
	if !headroomRecordGone() {
		t.Fatal("the record outlived the boost")
	}
}

// A CH that dies in the window ends it: nothing waits out restoreHeadroomMaxWindow.
func TestRestoreCPUHeadroomEndsWhenCHExits(t *testing.T) {
	c := exec.Command("true")
	hrMust(t, c.Run())
	dead := c.Process.Pid
	jail, scope := fakeHeadroomHost(t, dead, "200000 100000")
	h, err := applyRestoreCPUHeadroom("sbx_test", jail, dead, 2)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { h.settle(time.Minute); close(done) }()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("a dead CH's boost waited for its window's maximum")
	}
	if got := cpuMaxOf(t, scope); got != "200000 100000" {
		t.Fatalf("cpu.max = %q after CH exited", got)
	}
}

// headroomRecord is a record as applyRestoreCPUHeadroom writes it, for the fake host's scope.
func headroomRecord(pid int, orig, boosted string) []byte {
	return []byte(strconv.Itoa(pid) + "\n/pt.slice/pt-vms.slice/pt-vm-sbx_test-1.scope\n" + orig + "\n" + boosted + "\n")
}

// A boost this process does not watch (an agent restarted inside the window, a
// put-back that failed) is settled by the sweep once its window is over, and
// only a well-formed record of 1-4 CPUs, for a CH still in the scope it names, is acted on.
func TestSweepRestoreCPUHeadroomSettlesALeftBoost(t *testing.T) {
	pid := os.Getpid()
	_, scope := fakeHeadroomHost(t, pid, "400000 100000")
	hrMust(t, headroomDirReady())
	rec := filepath.Join(restoreHeadroomDir(), "sbx_test")
	hrMust(t, os.WriteFile(rec, headroomRecord(pid, "200000 100000", "400000 100000"), 0o600))
	// Young, prefault not done: its window may still run.
	sweepRestoreCPUHeadroom(time.Now())
	if got := cpuMaxOf(t, scope); got != "400000 100000" {
		t.Fatalf("the sweep ended a boost whose window may still run: %q", got)
	}
	sweepRestoreCPUHeadroom(time.Now().Add(restoreHeadroomMaxWindow + time.Second))
	if got := cpuMaxOf(t, scope); got != "200000 100000" {
		t.Fatalf("cpu.max = %q after the sweep, want the scope's own cap", got)
	}
	if !headroomRecordGone() {
		t.Fatal("the sweep left the record")
	}
	// A record that does not describe a headroom is dropped, never written.
	for _, bad := range [][2]string{{"max 100000", "200000 100000"}, {"200000 100000", "2200000 100000"}, {"200000 100000", "250000 100000"}} {
		hrMust(t, os.WriteFile(rec, headroomRecord(pid, bad[0], bad[1]), 0o600))
		hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.max"), []byte(bad[1]+"\n"), 0o644))
		sweepRestoreCPUHeadroom(time.Now().Add(time.Hour))
		if got := cpuMaxOf(t, scope); got != bad[1] {
			t.Fatalf("record %q changed cpu.max to %q", bad, got)
		}
		if !headroomRecordGone() {
			t.Fatalf("record %q was kept", bad)
		}
	}
	// Its pid now runs in another scope (reused by another VM's CH): that scope is never touched.
	hrMust(t, os.WriteFile(rec, []byte(strconv.Itoa(pid)+"\n/pt.slice/pt-vms.slice/pt-vm-sbx_other-1.scope\n200000 100000\n400000 100000\n"), 0o600))
	hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.max"), []byte("400000 100000\n"), 0o644))
	sweepRestoreCPUHeadroom(time.Now().Add(time.Hour))
	if got := cpuMaxOf(t, scope); got != "400000 100000" {
		t.Fatalf("a record naming another scope changed this one's cpu.max to %q", got)
	}
	if !headroomRecordGone() {
		t.Fatal("a record whose CH is no longer in its scope was kept")
	}
}

// A resize of a VM whose boost only its record knows (no settle of this process
// watches it) ends that boost too: the sweep after it must not undo the resize.
func TestRestoreCPUHeadroomResizeEndsARecordOnlyBoost(t *testing.T) {
	pid := os.Getpid()
	_, scope := fakeHeadroomHost(t, pid, "400000 100000")
	hrMust(t, headroomDirReady())
	hrMust(t, os.WriteFile(filepath.Join(restoreHeadroomDir(), "sbx_test"), headroomRecord(pid, "200000 100000", "400000 100000"), 0o600))
	endRestoreCPUHeadroom("sbx_test", "resize")
	if got := cpuMaxOf(t, scope); got != "200000 100000" || !headroomRecordGone() {
		t.Fatalf("the resize found cpu.max %q (record gone: %v), want the cap put back and the record gone", got, headroomRecordGone())
	}
	// The resize's own cap, the boosted value by coincidence; the sweep later leaves it.
	hrMust(t, os.WriteFile(filepath.Join(scope, "cpu.max"), []byte("400000 100000\n"), 0o644))
	sweepRestoreCPUHeadroom(time.Now().Add(time.Hour))
	if got := cpuMaxOf(t, scope); got != "400000 100000" {
		t.Fatalf("the sweep undid the resize: cpu.max %q", got)
	}
}

// The boost goes on before the guest runs (in restoreCloneFrom, after CH
// answers and before the resume), a live resize ends it before setting its own
// cap, and the agent sweeps boosts it does not watch at start and every 60 s.
func TestRestoreCPUHeadroomWiring(t *testing.T) {
	clone := funcBody(t, readSource(t, "snapshot.go"), "func restoreCloneFrom(")
	boost := strings.Index(clone, "startRestoreCPUHeadroom(sandboxID, jailDir, cmd.Process.Pid, img.cpuHeadroom)")
	resume := strings.Index(clone, `chRemoteCtx(apiSock, 30*time.Second, "resume")`)
	ready := strings.Index(clone, "waitCHAPIReady(")
	if boost < 0 || resume < 0 || ready < 0 || !(ready < boost && boost < resume) {
		t.Fatalf("restoreCloneFrom must boost after CH answers and before the resume (ready=%d boost=%d resume=%d)", ready, boost, resume)
	}
	resize := funcBody(t, readSource(t, "live_resize.go"), "func resizeSandboxLive(")
	end, set := strings.Index(resize, `endRestoreCPUHeadroom(sandboxID, "resize")`), strings.Index(resize, "liveResizeSetProps(")
	if end < 0 || set < 0 || end > set {
		t.Fatalf("resizeSandboxLive must end a restore's headroom before it sets the scope's cap (end=%d set=%d)", end, set)
	}
	if n := strings.Count(readSource(t, "main.go"), "sweepRestoreCPUHeadroom(time.Now())"); n != 2 {
		t.Fatalf("main must sweep restore headroom at start and on its ticker (found %d calls)", n)
	}
}
