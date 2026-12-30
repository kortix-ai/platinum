package main

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// A sandbox's scope is, argument for argument, what it was before build VMs
// had a slice of their own; a build VM's differs in the slice and nothing else.
func TestVMScopeArgsSliceByVM(t *testing.T) {
	want := func(unit, slice string) []string {
		return []string{
			"--scope", "--quiet", "--collect",
			"--unit=" + unit,
			"--slice=" + slice,
			"--property=Before=platinum-host-agent.service",
			"--property=CPUWeight=400",
			"--property=CPUQuota=400%",
			"--property=IOWeight=100",
			"--property=TasksMax=1024",
			"--property=MemoryHigh=16576M",
			"--property=MemoryMax=16640M",
		}
	}
	for unit, slice := range map[string]string{
		"pt-vm-sbx_01ABC-1793406122394100000":        "pt-vms.slice",
		"pt-vm-boottest-0a1b2c3d1-17934061223941000": "pt-vms.slice",
		"pt-vm-warmcap-1-1793406122394100000":        "pt-vms.slice",
		"pt-ch-probe-1":                              "pt-vms.slice",
		"pt-vm-buildvm-0a1b2c3d-1793406122394100000": "pt-builds.slice",
	} {
		if got := vmScopeArgsCap(unit, 4, 4, 8192); !reflect.DeepEqual(got, want(unit, slice)) {
			t.Errorf("%s:\n got %q\nwant %q", unit, got, want(unit, slice))
		}
	}
}

// The agent's own PID 1 connection puts a build VM in the same slice as
// systemd-run does, and only accepts it there.
func TestNativeScopeSliceByVM(t *testing.T) {
	for unit, slice := range map[string]string{
		"pt-vm-sbx_a-1.scope":     "pt-vms.slice",
		"pt-vm-buildvm-a-1.scope": "pt-builds.slice",
	} {
		props, err := nativeVMScopeProperties(unit, 123, 2, 2, 1024)
		if err != nil {
			t.Fatal(err)
		}
		got := ""
		for _, p := range props {
			if p.Name == "Slice" {
				got, _ = p.Value.Value().(string)
			}
		}
		if got != slice {
			t.Errorf("%s: Slice=%q, want %q", unit, got, slice)
		}
	}
}

func (f *chFixture) buildCH(pid, id, slice string) {
	scope := "pt-vm-" + id + "-1793406122394100000.scope"
	dir := filepath.Join(filepath.Dir(f.cg), slice, scope)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		f.t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "cgroup.procs"), []byte(pid+"\n"), 0o644); err != nil {
		f.t.Fatal(err)
	}
	f.proc_(pid, "cloud-hyperviso", []string{"/usr/local/bin/cloud-hypervisor", "--api-socket", f.sock(id)}, "0::/pt.slice/"+slice+"/"+scope)
}

// A build VM in the builds' slice is found there, and leaves the lookup by
// scope trusted for every sandbox beside it.
func TestScopeLookupWithABuildVM(t *testing.T) {
	f := newCHFixture(t)
	f.ch("100", "sbx_A", true)
	f.buildCH("300", "buildvm-1", "pt-builds.slice")
	if !chScopeIndexHolds(f.proc, f.cg, os.ReadFile) {
		t.Fatal("a build VM in its own slice must not end the scope lookup of sandboxes")
	}
	if pid, ok := chPidForSockInScope(f.proc, f.cg, f.sock("buildvm-1"), os.ReadFile); !ok || pid != 300 {
		t.Fatalf("build VM: got pid=%d ok=%v, want 300 true", pid, ok)
	}
	if pid, ok := chPidForSockInScope(f.proc, f.cg, f.sock("sbx_A"), os.ReadFile); !ok || pid != 100 {
		t.Fatalf("sbx_A: got pid=%d ok=%v, want 100 true", pid, ok)
	}
	// In the sandboxes' slice it is not where its id says: the lookup is off.
	f.buildCH("301", "buildvm-2", "pt-vms.slice")
	if chScopeIndexHolds(f.proc, f.cg, os.ReadFile) {
		t.Fatal("a build VM outside the builds' slice must end the scope lookup")
	}
}
