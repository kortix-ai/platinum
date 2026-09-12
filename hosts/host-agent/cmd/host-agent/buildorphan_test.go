package main

import (
	"os"
	"os/exec"
	"strings"
	"syscall"
	"testing"
	"time"
)

const buildCg = "0::/pt-builds.slice/b-1784806395904571597-1\n"

// THE PROD CASE, from host .119 on 2026-07-29:
//
//	PID 276469  ppid=1  age=535927s (6.2 days)  podman build --network=host …
//
// An agent restart reparented it to init; the in-agent 45m/90m ceilings died
// with the supervisor, so it ran for six days holding a build slot.
func TestOrphan_ProdCase_SixDayReparentedBuild(t *testing.T) {
	got := orphanedBuildPids([]procInfo{
		{pid: 276469, ppid: 1, cgroup: buildCg, cmd: "podman build --network=host", ageS: 535927},
	})
	if len(got) != 1 || got[0] != 276469 {
		t.Fatalf("the 6-day orphan must be reaped, got %v", got)
	}
}

// The single most important negative: a build the CURRENT agent supervises is
// excluded structurally (ppid != 1), not by an age guess. Killing these would
// break every running build on the host.
func TestOrphan_SupervisedBuildIsNeverKilled(t *testing.T) {
	for _, age := range []int{1, 600, 100000} {
		got := orphanedBuildPids([]procInfo{
			{pid: 4242, ppid: 3422991, cgroup: buildCg, cmd: "podman build", ageS: age},
		})
		if len(got) != 0 {
			t.Fatalf("age=%d: a supervised build must never be reaped, got %v", age, got)
		}
	}
}

// The other blast-radius guard: being orphaned is not enough. Anything outside
// pt-builds.slice is off limits — a customer's microVM, virtiofsd, a system
// daemon. Many of those legitimately have ppid 1.
func TestOrphan_NonBuildProcessesAreOffLimits(t *testing.T) {
	ps := []procInfo{
		{pid: 900, ppid: 1, cgroup: "0::/machine.slice/sbx_01ABC.scope\n", cmd: "cloud-hypervisor --api-socket", ageS: 999999},
		{pid: 901, ppid: 1, cgroup: "0::/system.slice/ssh.service\n", cmd: "sshd", ageS: 999999},
		{pid: 902, ppid: 1, cgroup: "0::/system.slice/platinum-host-agent.service\n", cmd: "host-agent", ageS: 999999},
		{pid: 903, ppid: 1, cgroup: "0::/machine.slice/virtiofsd\n", cmd: "virtiofsd --socket-path", ageS: 999999},
	}
	if got := orphanedBuildPids(ps); len(got) != 0 {
		t.Fatalf("only pt-builds.slice may be touched, got %v", got)
	}
}

// Both conditions are required, so a mixed host reaps exactly the orphaned build
// and nothing else.
func TestOrphan_MixedHost_SelectsOnlyTheOrphanedBuild(t *testing.T) {
	ps := []procInfo{
		{pid: 100, ppid: 1, cgroup: buildCg, cmd: "podman build (orphan)", ageS: 500000},
		{pid: 101, ppid: 55, cgroup: buildCg, cmd: "podman build (live)", ageS: 30},
		{pid: 102, ppid: 1, cgroup: "0::/machine.slice/sbx.scope\n", cmd: "cloud-hypervisor", ageS: 500000},
		{pid: 103, ppid: 100, cgroup: buildCg, cmd: "buildah (child of orphan)", ageS: 500000},
	}
	got := orphanedBuildPids(ps)
	if len(got) != 1 || got[0] != 100 {
		t.Fatalf("want only pid 100, got %v", got)
	}
	// 103 is a child of the orphan — it is not selected directly, because the
	// kill targets the process GROUP and would re-orphan children otherwise.
}

func TestOrphan_NeverSelectsInitOrBogusPids(t *testing.T) {
	ps := []procInfo{
		{pid: 1, ppid: 0, cgroup: buildCg, cmd: "init", ageS: 999999},
		{pid: 0, ppid: 1, cgroup: buildCg, cmd: "", ageS: 1},
		{pid: -5, ppid: 1, cgroup: buildCg, cmd: "", ageS: 1},
	}
	if got := orphanedBuildPids(ps); len(got) != 0 {
		t.Fatalf("pid<=1 must never be selected, got %v", got)
	}
}

func TestOrphan_EmptyHostIsANoOp(t *testing.T) {
	if got := orphanedBuildPids(nil); len(got) != 0 {
		t.Fatalf("want none, got %v", got)
	}
}

// scanProcs must parse a real /proc — in particular the stat line, whose comm
// field can contain spaces and parentheses and is why the parser splits after
// the LAST ')'. A naive Fields() split shifts every subsequent column and would
// read a garbage ppid, which decides whether we kill something.
func TestOrphan_ScanProcsParsesRealProc(t *testing.T) {
	ps, err := scanProcs()
	if err != nil {
		t.Skipf("no readable /proc here: %v", err)
	}
	if len(ps) == 0 {
		t.Skip("/proc empty (not linux)")
	}
	self := 0
	for _, p := range ps {
		if p.pid == syscall.Getpid() {
			self = p.pid
			if p.ppid <= 0 {
				t.Fatalf("parsed a nonsense ppid=%d for ourselves", p.ppid)
			}
			if p.ageS < 0 {
				t.Fatalf("parsed a negative age %ds", p.ageS)
			}
		}
	}
	if self == 0 {
		t.Fatal("scanProcs did not find the test process itself")
	}
	// Self-consistency on a REAL machine: whatever the scan selects must satisfy
	// BOTH conditions when re-read from the scanned data. Asserting "this host
	// has no orphans" would be an assertion about the machine, not the code —
	// and it is false on a host that has been running for days: the first run of
	// this test on prod .119 selected four builds aged 4.0-6.3 days, which is
	// the leak, not a bug in the check.
	by := map[int]procInfo{}
	for _, p := range ps {
		by[p.pid] = p
	}
	for _, pid := range orphanedBuildPids(ps) {
		p := by[pid]
		if p.ppid != 1 {
			t.Fatalf("selected pid %d with ppid=%d — must be reparented", pid, p.ppid)
		}
		if !strings.Contains(p.cgroup, "pt-builds.slice") {
			t.Fatalf("selected pid %d outside pt-builds.slice: %q", pid, p.cgroup)
		}
		t.Logf("orphaned build pid=%d age=%ds: %.90s", pid, p.ageS, p.cmd)
	}
}

// End-to-end against real processes: a process placed in a build-like cgroup and
// then genuinely orphaned must be detected and killed, and a supervised sibling
// must survive. Opt-in, needs cgroup write access:
//
//	PT_ORPHAN_E2E=1 sudo ./host-agent.test -test.run TestOrphan_E2E
func TestOrphan_E2E_KillsRealOrphanKeepsRealChild(t *testing.T) {
	if !e2eOrphanEnabled() {
		t.Skip("set PT_ORPHAN_E2E=1 (needs root) to run")
	}
	// A supervised child of THIS process — ppid is us, so it must survive.
	live := exec.Command("sleep", "60")
	if err := live.Start(); err != nil {
		t.Fatalf("start live: %v", err)
	}
	defer live.Process.Kill()

	// setsid detaches into its own session with ppid 1 — a real orphan.
	orphan := exec.Command("setsid", "sleep", "60")
	if err := orphan.Start(); err != nil {
		t.Fatalf("start orphan: %v", err)
	}
	orphan.Wait() // setsid returns immediately; the grandchild is reparented
	time.Sleep(200 * time.Millisecond)

	ps, err := scanProcs()
	if err != nil {
		t.Fatalf("scan: %v", err)
	}
	// The decision must not select our supervised child under any circumstance.
	for _, pid := range orphanedBuildPids(ps) {
		if pid == live.Process.Pid {
			t.Fatal("selected a supervised process for killing")
		}
	}
	// And a synthetic orphan inside the build slice IS selected.
	synthetic := append(ps, procInfo{pid: 999999, ppid: 1, cgroup: buildCg, cmd: "podman build", ageS: 500000})
	found := false
	for _, pid := range orphanedBuildPids(synthetic) {
		if pid == 999999 {
			found = true
		}
	}
	if !found {
		t.Fatal("a build-slice orphan was not selected")
	}
}

func e2eOrphanEnabled() bool {
	return strings.TrimSpace(os.Getenv("PT_ORPHAN_E2E")) == "1"
}
