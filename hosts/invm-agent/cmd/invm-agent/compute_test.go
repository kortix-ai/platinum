package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fakeSys builds a /sys and /proc with cpu0 (no online file, as on x86),
// cpu1 online, and cpu2..cpu3 hot-added offline, which is what the guest
// kernel leaves behind after an ACPI CPU hotplug.
func fakeSys(t *testing.T) (sys, proc string) {
	t.Helper()
	root := t.TempDir()
	sys, proc = filepath.Join(root, "sys"), filepath.Join(root, "proc")
	cpu := filepath.Join(sys, "devices", "system", "cpu")
	mk := func(p, v string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(v), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(cpu, "cpu0"), 0o755); err != nil {
		t.Fatal(err)
	}
	mk(filepath.Join(cpu, "cpu1", "online"), "1\n")
	mk(filepath.Join(cpu, "cpu2", "online"), "0\n")
	mk(filepath.Join(cpu, "cpu3", "online"), "0\n")
	// Not CPUs: the kernel puts these beside them.
	if err := os.MkdirAll(filepath.Join(cpu, "cpufreq"), 0o755); err != nil {
		t.Fatal(err)
	}
	mk(filepath.Join(cpu, "possible"), "0-15\n")
	mk(filepath.Join(proc, "meminfo"), "MemTotal:        4030512 kB\nMemFree:          100 kB\nMemAvailable:    1048576 kB\n")
	old1, old2 := sysRoot, procRoot
	sysRoot, procRoot = sys, proc
	t.Cleanup(func() { sysRoot, procRoot = old1, old2 })
	return sys, proc
}

func TestCPUOnlineBringsUpEveryHotAddedCPU(t *testing.T) {
	sys, _ := fakeSys(t)
	cpu := filepath.Join(sys, "devices", "system", "cpu")
	// The kernel updates the list when a CPU comes up; the fake cannot, so it
	// says what the real one would after the writes.
	if err := os.WriteFile(filepath.Join(cpu, "online"), []byte("0-3\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	out := doCPUOnline()
	if !out.OK || out.Compute == nil {
		t.Fatalf("cpu_online = %+v", out)
	}
	st := out.Compute
	if st.CPUsPresent != 4 || st.CPUsOnline != 4 {
		t.Fatalf("present=%d online=%d, want 4/4", st.CPUsPresent, st.CPUsOnline)
	}
	if len(st.Onlined) != 2 || st.Onlined[0] != 2 || st.Onlined[1] != 3 {
		t.Fatalf("onlined %v, want [2 3]", st.Onlined)
	}
	for _, n := range []string{"cpu2", "cpu3"} {
		if b, _ := os.ReadFile(filepath.Join(cpu, n, "online")); strings.TrimSpace(string(b)) != "1" {
			t.Errorf("%s/online = %q, want 1", n, b)
		}
	}
	if st.MemTotalKB != 4030512 || st.MemAvailableKB != 1048576 {
		t.Errorf("mem_total_kb = %d, mem_available_kb = %d", st.MemTotalKB, st.MemAvailableKB)
	}
	// A second call changes nothing and says so.
	again, err := onlineCPUs()
	if err != nil || len(again.Onlined) != 0 || again.CPUsOnline != 4 {
		t.Fatalf("second call: %+v %v", again, err)
	}
}

func TestCPUOnlineWithoutAListFileCountsTheDirectories(t *testing.T) {
	fakeSys(t)
	st, err := onlineCPUs()
	if err != nil {
		t.Fatal(err)
	}
	if st.CPUsOnline != 4 {
		t.Fatalf("online = %d, want 4 (cpu0..cpu3)", st.CPUsOnline)
	}
}

func TestCountCPUList(t *testing.T) {
	for in, want := range map[string]int{
		"0": 1, "0-3": 4, "0-3,6,8-9": 7, "": 0, "0-1,\n": 2, "garbage": 0, "3-1": 0,
	} {
		if got := countCPUList(in); got != want {
			t.Errorf("countCPUList(%q) = %d, want %d", in, got, want)
		}
	}
}

func TestVirtioMemIsLoadedOnlyWhenTheDeviceIsUnbound(t *testing.T) {
	sys, _ := fakeSys(t)
	devs := filepath.Join(sys, "bus", "virtio", "devices")
	mkdev := func(name, id string) string {
		d := filepath.Join(devs, name)
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(d, "device"), []byte(id+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		return d
	}
	var loads []string
	load := func(n string) error { loads = append(loads, n); return nil }

	ensureVirtioMem(load)      // no virtio devices at all
	mkdev("virtio0", "0x0001") // a net device
	ensureVirtioMem(load)
	if len(loads) != 0 {
		t.Fatalf("loaded %v with no virtio-mem device", loads)
	}
	mem := mkdev("virtio3", virtioMemDeviceID)
	if virtioMemBound() {
		t.Fatal("an unbound device reads as bound")
	}
	ensureVirtioMem(load)
	if len(loads) != 1 || loads[0] != "virtio_mem" {
		t.Fatalf("loads = %v, want [virtio_mem]", loads)
	}
	// Once bound, nothing more is loaded and cpu_online reports it.
	if err := os.Symlink("../../drivers/virtio_mem", filepath.Join(mem, "driver")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(sys, "bus", "virtio", "drivers", "virtio_mem"), 0o755); err != nil {
		t.Fatal(err)
	}
	ensureVirtioMem(load)
	if len(loads) != 1 {
		t.Fatalf("loaded again once bound: %v", loads)
	}
	st, _ := onlineCPUs()
	if !st.VirtioMem {
		t.Fatal("cpu_online does not report the bound driver")
	}
	// A failed load is logged, never fatal.
	_ = os.Remove(filepath.Join(mem, "driver"))
	ensureVirtioMem(func(string) error { return errors.New("not found") })
}

func TestCPUOnlineReplyIsAdditive(t *testing.T) {
	fakeSys(t)
	b, _ := json.Marshal(doCPUOnline())
	if !strings.Contains(string(b), `"compute":{`) {
		t.Fatalf("reply %s has no compute object", b)
	}
	b, _ = json.Marshal(resp{OK: true})
	if strings.Contains(string(b), "compute") {
		t.Fatalf("a reply to another verb grew a compute key: %s", b)
	}
	if !strings.Contains(strings.Join(guestCaps(), ","), "cpu_online") {
		t.Fatal("agent_info does not advertise cpu_online")
	}
}
