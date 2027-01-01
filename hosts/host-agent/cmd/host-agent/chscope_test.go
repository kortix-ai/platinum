package main

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// chscope.go: a hypervisor is found through its sandbox's own scope, and only
// while one full /proc walk has proven every hypervisor is in its scope.

// chFixture is a made-up /proc and the sandboxes' slice beside it. No process of this
// machine is in it: the numbers of its own can be anybody's, so they are only looked up
// and never opened.
type chFixture struct {
	t        *testing.T
	proc, cg string
}

func newCHFixture(t *testing.T) *chFixture {
	t.Helper()
	root := t.TempDir()
	f := &chFixture{t: t, proc: filepath.Join(root, "proc"), cg: filepath.Join(root, "cg", "pt-vms.slice")}
	for _, d := range []string{f.proc, f.cg} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	data, proc, scopes, exact := dataRoot, chProcRoot, chScopeDir, chScopeExact.Load()
	dataRoot, chProcRoot, chScopeDir = filepath.Join(root, "data"), f.proc, f.cg
	t.Cleanup(func() { dataRoot, chProcRoot, chScopeDir = data, proc, scopes; chScopeExact.Store(exact) })
	return f
}

// byScope trusts the scopes, as the agent does once they are proven.
func (f *chFixture) byScope() { chScopeExact.Store(true) }

func (f *chFixture) want(vm string, pids []int, sure bool) {
	f.t.Helper()
	if got, ok := vmPids(vm); !slices.Equal(got, pids) || ok != sure {
		f.t.Errorf("%s: %v sure=%v, want %v sure=%v", vm, got, ok, pids, sure)
	}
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
	f.ch("120", "sbx_C", false) // which only a walk of /proc finds
	f.want("sbx_C", []int{120}, true)
	f.byScope()
	f.want("sbx_A", []int{100}, true)
	f.want("sbx_B", nil, true)
	f.want("sbx_C", nil, true)
}

// What sits in a sandbox's scope and is no hypervisor is not taken for one.
func TestScopeLookupIgnoresANonHypervisor(t *testing.T) {
	f := newCHFixture(t)
	f.byScope()
	f.ch("100", "sbx_A", true)
	scope := "pt-vm-sbx_A-1793406122394100000.scope"
	if err := os.WriteFile(filepath.Join(f.cg, scope, "cgroup.procs"), []byte("101\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	f.proc_("101", "virtiofsd", []string{"/usr/libexec/virtiofsd", "--api-socket", f.sock("sbx_A")}, "0::/pt.slice/pt-vms.slice/"+scope)
	f.want("sbx_A", nil, true)
}

// Without the slice every process is looked at, and without /proc nothing is known.
func TestScopeLookupDefersWhenItCannotBeSure(t *testing.T) {
	f := newCHFixture(t)
	f.byScope()
	f.ch("100", "sbx_A", true)
	chScopeDir = filepath.Join(f.cg, "missing")
	f.want("sbx_A", []int{100}, true)
	chProcRoot = filepath.Join(f.proc, "missing")
	f.want("sbx_A", nil, false)
}

// A hypervisor whose argv does not answer is known by its scope. In no VM's scope
// nothing tells: the walk says so, and what else it found is right all the same.
func TestASlowHypervisorIsKnownByItsScope(t *testing.T) {
	f := newCHFixture(t)
	f.ch("100", "sbx_A", true)
	f.ch("110", "sbx_B", true)
	slow := filepath.Join(f.proc, "100")
	if err := errors.Join(os.Remove(slow+"/cmdline"), os.Mkdir(slow+"/cmdline", 0o755)); err != nil { // reading it fails now
		t.Fatal(err)
	}
	f.want("sbx_A", []int{100}, true)
	if !chScopeIndexHolds() {
		t.Error("every hypervisor is in its scope")
	}
	if err := os.WriteFile(slow+"/cgroup", []byte("0::/user.slice\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	f.want("sbx_A", nil, false)
	f.want("sbx_B", []int{110}, false)
	if chScopeIndexHolds() {
		t.Error("the scopes are not proven while one hypervisor cannot be placed")
	}
}

func TestScopeIndexHoldsOnlyWhenEveryHypervisorIsInItsOwnScope(t *testing.T) {
	f := newCHFixture(t)
	f.ch("100", "sbx_A", true)
	f.ch("110", "sbx_B", true)
	f.proc_("130", "cloud-hyperviso", []string{"/usr/local/bin/cloud-hypervisor", "--api-socket", "/elsewhere/vms/sbx_D/api.sock"}, "0::/user.slice")
	if !chScopeIndexHolds() {
		t.Fatal("every hypervisor of this agent is in its scope: the index must hold")
	}
	f.ch("120", "sbx_C", false) // launched outside the slice
	if chScopeIndexHolds() {
		t.Fatal("a hypervisor outside its scope must disable the scope lookup")
	}
}

func TestScopeIndexNeverHoldsInAnotherSandboxesScope(t *testing.T) {
	f := newCHFixture(t)
	f.ch("100", "sbx_A", true)
	// sbx_B's hypervisor sits in sbx_A's scope: a lookup for sbx_B would miss it.
	f.proc_("110", "cloud-hyperviso", []string{"/usr/local/bin/cloud-hypervisor", "--api-socket", f.sock("sbx_B")},
		"0::/pt.slice/pt-vms.slice/pt-vm-sbx_A-1793406122394100000.scope")
	if chScopeIndexHolds() {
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
