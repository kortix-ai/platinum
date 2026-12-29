package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// chscope.go: a hypervisor is found through its sandbox's own scope, and only
// while one full /proc walk has proven every hypervisor is in its scope.

type chFixture struct {
	t         *testing.T
	proc, cg  string
	scopeName map[string]string
}

func newCHFixture(t *testing.T) *chFixture {
	t.Helper()
	root := t.TempDir()
	old := dataRoot
	dataRoot = filepath.Join(root, "data")
	t.Cleanup(func() { dataRoot = old })
	f := &chFixture{t: t, proc: filepath.Join(root, "proc"), cg: filepath.Join(root, "cg", "pt-vms.slice"), scopeName: map[string]string{}}
	for _, d := range []string{f.proc, f.cg} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return f
}

func (f *chFixture) sock(sbx string) string { return filepath.Join(dataRoot, "vms", sbx, "api.sock") }

// proc writes /proc/<pid> with the given comm, argv and cgroup line.
func (f *chFixture) proc_(pid, comm string, argv []string, cgroup string) {
	d := filepath.Join(f.proc, pid)
	must := func(err error) {
		if err != nil {
			f.t.Fatal(err)
		}
	}
	must(os.MkdirAll(d, 0o755))
	must(os.WriteFile(filepath.Join(d, "comm"), []byte(comm+"\n"), 0o644))
	must(os.WriteFile(filepath.Join(d, "cmdline"), []byte(strings.Join(argv, "\x00")+"\x00"), 0o644))
	must(os.WriteFile(filepath.Join(d, "cgroup"), []byte(cgroup+"\n"), 0o644))
}

// ch starts a hypervisor for sbx; inScope puts it in its pt-vm-<sbx>-<ns> scope.
func (f *chFixture) ch(pid, sbx string, inScope bool) {
	scope := "pt-vm-" + sbx + "-1793406122394100000.scope"
	cg := "0::/system.slice/platinum-host-agent.service"
	if inScope {
		cg = "0::/pt.slice/pt-vms.slice/" + scope
		if err := os.MkdirAll(filepath.Join(f.cg, scope), 0o755); err != nil {
			f.t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(f.cg, scope, "cgroup.procs"), []byte(pid+"\n"), 0o644); err != nil {
			f.t.Fatal(err)
		}
	}
	f.proc_(pid, "cloud-hyperviso", []string{"/var/lib/platinum/ch-privdrop/cloud-hypervisor", "--api-socket", f.sock(sbx), "--seccomp", "true"}, cg)
}

func TestScopeLookupFindsTheHypervisorAndProvesAbsence(t *testing.T) {
	f := newCHFixture(t)
	f.ch("100", "sbx_A", true)
	f.proc_("200", "bash", []string{"bash"}, "0::/user.slice")
	if pid, ok := chPidForSockInScope(f.proc, f.cg, f.sock("sbx_A"), os.ReadFile); !ok || pid != 100 {
		t.Fatalf("sbx_A: got pid=%d ok=%v, want 100 true", pid, ok)
	}
	if pid, ok := chPidForSockInScope(f.proc, f.cg, f.sock("sbx_B"), os.ReadFile); !ok || pid != 0 {
		t.Fatalf("sbx_B has no scope: got pid=%d ok=%v, want 0 true", pid, ok)
	}
}

func TestScopeLookupIgnoresANonHypervisorAndAnotherSandboxesSocket(t *testing.T) {
	f := newCHFixture(t)
	f.ch("100", "sbx_A", true)
	// A helper in sbx_A's scope, and a hypervisor whose argv names another jail.
	scope := "pt-vm-sbx_A-1793406122394100000.scope"
	if err := os.WriteFile(filepath.Join(f.cg, scope, "cgroup.procs"), []byte("101\n102\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	f.proc_("101", "virtiofsd", []string{"/usr/libexec/virtiofsd", "--api-socket", f.sock("sbx_A")}, "")
	f.proc_("102", "cloud-hyperviso", []string{"/usr/local/bin/cloud-hypervisor", "--api-socket", f.sock("sbx_Z")}, "")
	if pid, ok := chPidForSockInScope(f.proc, f.cg, f.sock("sbx_A"), os.ReadFile); !ok || pid != 0 {
		t.Fatalf("got pid=%d ok=%v, want 0 true", pid, ok)
	}
}

func TestScopeLookupDefersWhenItCannotBeSure(t *testing.T) {
	f := newCHFixture(t)
	if _, ok := chPidForSockInScope(f.proc, f.cg, "/tmp/elsewhere/api.sock", os.ReadFile); ok {
		t.Fatal("a socket outside <dataRoot>/vms must go to the full walk")
	}
	f.ch("100", "sbx_A", true)
	f.proc_("100", "cloud-hyperviso", nil, "0::/user.slice") // it has left the scope since
	boom := func(p string) ([]byte, error) {
		if strings.HasSuffix(p, "cmdline") {
			return nil, os.ErrPermission
		}
		return os.ReadFile(p)
	}
	if _, ok := chPidForSockInScope(f.proc, f.cg, f.sock("sbx_A"), boom); ok {
		t.Fatal("an unreadable cmdline must go to the full walk")
	}
	if _, ok := chPidForSockInScope(f.proc, filepath.Join(f.cg, "missing"), f.sock("sbx_A"), os.ReadFile); ok {
		t.Fatal("a missing slice must go to the full walk")
	}
}

// A hypervisor whose argv does not answer is known by its scope. In no VM's scope
// nothing tells: the walk says so, and what else it found is right all the same.
func TestASlowHypervisorIsKnownByItsScope(t *testing.T) {
	f := newCHFixture(t)
	prev := chProcRoot
	chProcRoot = f.proc
	t.Cleanup(func() { chProcRoot = prev })
	f.ch("9000100", "sbx_A", true) // no such pid can exist
	f.ch("9000110", "sbx_B", true)
	slow := filepath.Join(f.proc, "9000100")
	if err := errors.Join(os.Remove(slow+"/cmdline"), os.Mkdir(slow+"/cmdline", 0o755)); err != nil { // reading it fails now
		t.Fatal(err)
	}
	for name, readFile := range map[string]func(string) ([]byte, error){
		"it cannot be read": os.ReadFile,
		"none answers":      func(string) ([]byte, error) { return nil, errProcWedged },
	} {
		if pid, ok := chPidForSockInScope(f.proc, f.cg, f.sock("sbx_A"), readFile); !ok || pid != 9000100 {
			t.Fatalf("%s, by its scope: pid=%d ok=%v", name, pid, ok)
		}
		if idx, ok := scanCHProcsWith(f.proc, readFile); !ok || idx[f.sock("sbx_A")] != 9000100 || idx[f.sock("sbx_B")] != 9000110 {
			t.Fatalf("%s, by the walk: %v ok=%v", name, idx, ok)
		}
	}
	if err := os.WriteFile(slow+"/cgroup", []byte("0::/user.slice\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if pid, ok := chPidForSock(f.sock("sbx_A")); ok || pid != 0 {
		t.Fatalf("in no VM's scope: pid=%d ok=%v", pid, ok)
	}
	if pid, ok := chPidForSock(f.sock("sbx_B")); !ok || pid != 9000110 {
		t.Fatalf("the one beside it: pid=%d ok=%v", pid, ok)
	}
	if chScopeIndexHolds(f.proc, f.cg, os.ReadFile) {
		t.Fatal("the scopes are not proven while one hypervisor cannot be placed")
	}
	endsMeanwhile := func(p string) ([]byte, error) { _ = os.RemoveAll(filepath.Dir(p)); return nil, errProcWedged }
	if idx, ok := scanCHProcsWith(f.proc, endsMeanwhile); !ok || len(idx) != 0 {
		t.Fatalf("both ended while they were asked: %v ok=%v", idx, ok)
	}
}

func TestScopeIndexHoldsOnlyWhenEveryHypervisorIsInItsOwnScope(t *testing.T) {
	f := newCHFixture(t)
	f.ch("100", "sbx_A", true)
	f.ch("110", "sbx_B", true)
	if !chScopeIndexHolds(f.proc, f.cg, os.ReadFile) {
		t.Fatal("every hypervisor is in its scope: the index must hold")
	}
	f.ch("120", "sbx_C", false) // launched outside the slice
	if chScopeIndexHolds(f.proc, f.cg, os.ReadFile) {
		t.Fatal("a hypervisor outside its scope must disable the scope lookup")
	}
}

func TestScopeIndexNeverHoldsInAnotherSandboxesScope(t *testing.T) {
	f := newCHFixture(t)
	f.ch("100", "sbx_A", true)
	// sbx_B's hypervisor sits in sbx_A's scope: a lookup for sbx_B would miss it.
	f.proc_("110", "cloud-hyperviso", []string{"/usr/local/bin/cloud-hypervisor", "--api-socket", f.sock("sbx_B")},
		"0::/pt.slice/pt-vms.slice/pt-vm-sbx_A-1793406122394100000.scope")
	if chScopeIndexHolds(f.proc, f.cg, os.ReadFile) {
		t.Fatal("a hypervisor in another sandbox's scope must disable the scope lookup")
	}
}

func TestAnUncappedLaunchTurnsTheScopeLookupOff(t *testing.T) {
	launchModeState.mu.Lock()
	savedCur, savedDegraded, savedUncapped := launchModeState.cur, launchModeState.everDegraded, launchModeState.uncappedVMs
	launchModeState.cur = launchMode{SystemdRun: true, VMSlice: true}
	launchModeState.everDegraded, launchModeState.uncappedVMs = false, 0
	launchModeState.mu.Unlock()
	prev := chScopeExact.Load()
	t.Cleanup(func() {
		launchModeState.mu.Lock()
		launchModeState.cur, launchModeState.everDegraded, launchModeState.uncappedVMs = savedCur, savedDegraded, savedUncapped
		launchModeState.mu.Unlock()
		chScopeExact.Store(prev)
	})
	chScopeExact.Store(true)
	noteUncappedVM()
	if chScopeExact.Load() {
		t.Fatal("an uncapped launch must turn the scope lookup off at once")
	}
}
