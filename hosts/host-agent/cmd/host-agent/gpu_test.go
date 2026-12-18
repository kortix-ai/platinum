package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// gpuTree is a fake /sys, /dev/vfio and /proc under the real pool code. The
// same paths were run against real vfio-pci devices on a nested KVM rig.
type gpuTree struct {
	t    *testing.T
	root string
	mu   sync.Mutex
	busy map[string]bool // VFIO groups a process holds
}

func newGPUTree(t *testing.T) *gpuTree {
	g := &gpuTree{t: t, root: t.TempDir(), busy: map[string]bool{}}
	prev := []any{gpuSysfs, gpuVFIODir, gpuProcRoot, gpuGroupBusy, gpuPoll, gpuRetryPause, gpuDevices}
	gpuSysfs, gpuVFIODir, gpuProcRoot = g.root+"/sys", g.root+"/vfio", g.root+"/proc"
	gpuPoll, gpuRetryPause = time.Millisecond, time.Millisecond
	gpuGroupBusy = func(group string) bool { g.mu.Lock(); defer g.mu.Unlock(); return g.busy[group] }
	t.Cleanup(func() {
		waitGPU(t, "resets to end", func() bool {
			for _, d := range gpuReport() {
				if d["state"] == "resetting" {
					return false
				}
			}
			return true
		})
		gpuSysfs, gpuVFIODir, gpuProcRoot = prev[0].(string), prev[1].(string), prev[2].(string)
		gpuGroupBusy, gpuPoll, gpuRetryPause = prev[3].(func(string) bool), prev[4].(time.Duration), prev[5].(time.Duration)
		gpuDevices = prev[6].([]*gpuDevice)
	})
	for _, d := range []string{"/sys/bus/pci/drivers/vfio-pci", "/sys/bus/pci/drivers/nvidia", "/vfio", "/proc"} {
		g.must(os.MkdirAll(g.root+d, 0o755))
	}
	return g
}

func (g *gpuTree) must(err error) {
	if err != nil {
		g.t.Helper()
		g.t.Fatal(err)
	}
}

func (g *gpuTree) hold(group string, held bool) { g.mu.Lock(); g.busy[group] = held; g.mu.Unlock() }

func (g *gpuTree) device(bdf, class, group, driver, resetMethods string) {
	dev := g.root + "/sys/bus/pci/devices/" + bdf
	grp := g.root + "/sys/kernel/iommu_groups/" + group
	g.must(os.MkdirAll(dev, 0o755))
	g.must(os.MkdirAll(grp+"/devices", 0o755))
	g.must(os.WriteFile(dev+"/class", []byte(class+"\n"), 0o644))
	g.must(os.WriteFile(dev+"/config", []byte{0xde, 0x10, 0x30, 0x23}, 0o644))
	g.must(os.WriteFile(dev+"/reset_method", []byte(resetMethods+"\n"), 0o644))
	g.must(os.WriteFile(dev+"/reset", nil, 0o644))
	g.must(os.WriteFile(g.root+"/vfio/"+group, nil, 0o644))
	g.must(os.Symlink(g.root+"/sys/bus/pci/drivers/"+driver, dev+"/driver"))
	g.must(os.Symlink(grp, dev+"/iommu_group"))
	g.must(os.Symlink(dev, grp+"/devices/"+bdf))
	g.must(os.Symlink(dev, g.root+"/sys/bus/pci/drivers/"+driver+"/"+bdf))
}

func (g *gpuTree) wasReset(bdf string) bool { return sysfsString(gpuPath(bdf)+"/reset") == "1" }

func waitGPU(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for i := 0; i < 2000; i++ {
		if ok() {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("timed out: %s (pool %v)", what, gpuReport())
}

func gpuStateOf(bdf string) string {
	for _, d := range gpuReport() {
		if d["bdf"] == bdf {
			return d["state"]
		}
	}
	return ""
}

const (
	gpuA = "0000:01:00.0"
	gpuB = "0000:02:00.0"
)

// Only a GPU that can be passed through and reset is offered.
func TestGPUDiscovery(t *testing.T) {
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr pm bus")
	g.device("0000:01:00.1", "0x040300", "1", "vfio-pci", "bus") // its audio function
	g.device("0000:03:00.0", "0x020000", "3", "vfio-pci", "flr") // a NIC
	g.device("0000:04:00.0", "0x068000", "4", "vfio-pci", "flr") // an NVSwitch
	g.device("0000:05:00.0", "0x030200", "5", "nvidia", "flr")   // the host's
	g.device("0000:06:00.0", "0x030200", "6", "vfio-pci", "pm")  // no real reset
	g.device("0000:07:00.0", "0x030200", "7", "vfio-pci", "flr") // two in one group
	g.device("0000:08:00.0", "0x030200", "7", "vfio-pci", "flr")
	names := func() string {
		var out []string
		for _, d := range discoverGPUs() {
			out = append(out, d.bdf)
		}
		return strings.Join(out, " ")
	}
	if got := names(); got != gpuA {
		t.Fatalf("offered %q, want only %s", got, gpuA)
	}
	if got := sysfsString(gpuPath(gpuA) + "/reset_method"); got != "flr bus" {
		t.Fatalf("reset methods %q: the power-state round trip must be gone", got)
	}
	// Named devices skip the class check and no other.
	t.Setenv("GPU_PCIS", "03:00.0, 0000:05:00.0,0000:0f:00.0,nonsense,03:00.0")
	if got := names(); got != "0000:03:00.0" {
		t.Fatalf("GPU_PCIS offered %q", got)
	}
}

// A released device reaches the next sandbox only after its reset, and the
// reset only starts once the last hypervisor let go of it.
func TestGPUReleaseResetsBeforeReuse(t *testing.T) {
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	initGPUs()
	if _, err := claimGPUs("sbx_a", 2); err == nil || !strings.Contains(err.Error(), "gpu_unavailable") {
		t.Fatalf("2 of 1: %v", err)
	}
	if got, err := claimGPUs("sbx_a", 1); err != nil || got[0] != gpuA { // waits for the first reset
		t.Fatalf("claim: %v %v", got, err)
	}
	g.must(writeSysfs(gpuPath(gpuA)+"/reset", "")) // forget the one at start
	g.hold("1", true)                              // sbx_a's hypervisor
	releaseGPUs("sbx_a")
	releaseGPUs("sbx_a") // idempotent
	claimed := make(chan error, 1)
	go func() { _, err := claimGPUs("sbx_b", 1); claimed <- err }()
	select {
	case err := <-claimed:
		t.Fatalf("handed out while the old VM held it (%v)", err)
	case <-time.After(50 * time.Millisecond):
	}
	if g.wasReset(gpuA) {
		t.Fatal("reset under a live VM")
	}
	// A launch that names the device but has not opened it yet counts as well.
	g.must(os.MkdirAll(g.root+"/proc/77", 0o755))
	g.must(os.WriteFile(g.root+"/proc/77/cmdline", []byte("setpriv\x00--api-socket\x00/d/vms/sbx_a/api.sock\x00--device\x00path="+gpuPath(gpuA)+"\x00"), 0o644))
	g.hold("1", false)
	time.Sleep(50 * time.Millisecond)
	if g.wasReset(gpuA) {
		t.Fatal("reset under a VM about to open it")
	}
	g.must(os.RemoveAll(g.root + "/proc/77"))
	if err := <-claimed; err != nil {
		t.Fatal(err)
	}
	if !g.wasReset(gpuA) || gpusOf("sbx_b") != 1 || gpusOf("sbx_a") != 0 {
		t.Fatalf("handed over without a reset: %v", gpuReport())
	}
}

// A device that cannot be reset, or whose memory cannot be cleared, leaves the
// pool and the advertised capacity.
func TestGPUFailedResetQuarantines(t *testing.T) {
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	g.device(gpuB, "0x030200", "2", "vfio-pci", "flr")
	g.must(os.Remove(gpuPath(gpuA) + "/reset"))
	initGPUs()
	waitGPU(t, "A quarantined, B free", func() bool { return gpuStateOf(gpuA) == "quarantined" && gpuStateOf(gpuB) == "free" })
	if gpuCapacity() != 1 {
		t.Fatalf("capacity %d, want 1", gpuCapacity())
	}
	if _, err := claimGPUs("sbx_a", 1); err != nil {
		t.Fatal(err)
	}
	scrub := filepath.Join(g.root, "scrub")
	g.must(os.WriteFile(scrub, []byte("#!/bin/sh\necho \"cannot clear $1\"; exit 1\n"), 0o755))
	t.Setenv("PT_GPU_SCRUB_CMD", scrub)
	releaseGPUs("sbx_a")
	waitGPU(t, "B quarantined", func() bool { return gpuStateOf(gpuB) == "quarantined" })
	if why := gpuReport()[1]["why"]; !strings.Contains(why, "cannot clear "+gpuB) {
		t.Fatalf("why %q", why)
	}
	if _, err := claimGPUs("sbx_b", 1); err == nil {
		t.Fatal("a quarantined device was handed out")
	}
}

// A scrub that hangs, with a child holding its output open, ends in quarantine.
func TestGPUScrubHangQuarantines(t *testing.T) {
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	prev := gpuScrubTimeout
	gpuScrubTimeout = 100 * time.Millisecond
	t.Cleanup(func() { gpuScrubTimeout = prev })
	scrub := filepath.Join(g.root, "scrub")
	g.must(os.WriteFile(scrub, []byte("#!/bin/sh\nsleep 60\n"), 0o755))
	t.Setenv("PT_GPU_SCRUB_CMD", scrub)
	t0 := time.Now()
	initGPUs()
	waitGPU(t, "quarantined", func() bool { return gpuStateOf(gpuA) == "quarantined" })
	if d := time.Since(t0); d > 2*time.Second {
		t.Fatalf("took %s: the scrub's child outlived its timeout", d)
	}
}

// A dying VM's late cleanup must not release what the sandbox's next VM claimed:
// the claim ends with the entry, before the next VM can start.
func TestGPUClaimEndsWithTheVMEntry(t *testing.T) {
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	initGPUs()
	if _, err := claimGPUs("sbx_retry", 1); err != nil {
		t.Fatal(err)
	}
	vmsMu.Lock()
	vms["sbx_retry"] = &vmEntry{jailDir: g.root, epoch: 1, tapName: "pt-tap-none"}
	vmsMu.Unlock()
	setBootRetrying("sbx_retry", true)
	t.Cleanup(func() { setBootRetrying("sbx_retry", false) })
	done := make(chan struct{})
	go func() { releaseDeadVM("sbx_retry", "test", 1); close(done) }()
	for gone := false; !gone; { // the instant the next attempt could start
		vmsMu.Lock()
		if gone = vms["sbx_retry"] == nil; gone && gpusOf("sbx_retry") != 0 {
			t.Error("the entry is gone and its claim is not")
		}
		vmsMu.Unlock()
	}
	if _, err := claimGPUs("sbx_retry", 1); err != nil { // the next boot attempt
		t.Fatal(err)
	}
	<-done
	if gpusOf("sbx_retry") != 1 {
		t.Fatal("the dead VM's cleanup released the next VM's GPU")
	}
}

// An agent that starts beside a live GPU VM takes the device as that VM's, and
// resets the one whose owner died while no agent was watching.
func TestGPURestartAdoptsLiveVM(t *testing.T) {
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	g.device(gpuB, "0x030200", "2", "vfio-pci", "flr")
	g.hold("1", true)
	g.must(os.MkdirAll(g.root+"/proc/4242", 0o755))
	argv := append([]string{"cloud-hypervisor", "--api-socket", "/data/vms/sbx_live/api.sock"}, gpuDeviceArgs([]string{gpuA})...)
	g.must(os.WriteFile(g.root+"/proc/4242/cmdline", []byte(strings.Join(argv, "\x00")+"\x00"), 0o644))
	initGPUs()
	if gpusOf("sbx_live") != 1 || gpuCapacity() != 2 {
		t.Fatalf("not adopted: %v", gpuReport())
	}
	waitGPU(t, "B reset", func() bool { return gpuStateOf(gpuB) == "free" && g.wasReset(gpuB) })
	if got, err := claimGPUs("sbx_new", 1); err != nil || got[0] != gpuB {
		t.Fatalf("claimed %v %v, want %s", got, err, gpuB)
	}
	if g.wasReset(gpuA) {
		t.Fatal("a live VM's device was reset")
	}
	// Its VM dies and no teardown path releases it: the sweep does.
	g.must(os.RemoveAll(g.root + "/proc/4242"))
	g.hold("1", false)
	sweepLeakedGPUs(func(string) bool { return false })
	if gpuStateOf(gpuA) != "assigned" {
		t.Fatal("a fresh claim was swept")
	}
	for _, d := range gpuDevices {
		d.since = time.Now().Add(-gpuSweepAfter - time.Second)
	}
	sweepLeakedGPUs(func(id string) bool { return id == "sbx_new" })
	waitGPU(t, "A swept", func() bool { return gpuStateOf(gpuA) == "free" })
	if gpusOf("sbx_new") != 1 {
		t.Fatal("the sweep took a live sandbox's GPU")
	}
}

// Many sandboxes racing for few devices: no device is ever in two hands.
func TestGPUClaimsNeverOverlap(t *testing.T) {
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	g.device(gpuB, "0x030200", "2", "vfio-pci", "flr")
	initGPUs()
	var mu sync.Mutex
	held := map[string]string{}
	var wg sync.WaitGroup
	for i := 0; i < 40; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			id := fmt.Sprintf("sbx_%d", i)
			got, err := claimGPUs(id, 1+i%2)
			if err != nil {
				t.Error(err)
				return
			}
			mu.Lock()
			for _, b := range got {
				if o := held[b]; o != "" {
					t.Errorf("%s is %s's and was given to %s", b, o, id)
				}
				held[b] = id
			}
			mu.Unlock()
			time.Sleep(time.Millisecond)
			mu.Lock()
			for _, b := range got {
				delete(held, b)
			}
			mu.Unlock()
			releaseGPUs(id)
		}()
	}
	wg.Wait()
}

func TestGPUVMArguments(t *testing.T) {
	if got := gpuCPUsArg(chCPUsArg(4, nil), 0); got != "boot=4,max_phys_bits=39" {
		t.Fatalf("a VM without GPUs changed: %q", got)
	}
	if got := gpuCPUsArg(chCPUsArg(4, nil), 2); got != "boot=4" {
		t.Fatalf("with GPUs: %q", got)
	}
	if gpuDeviceArgs(nil) != nil || gpuReadyTimeout(0, 65536) != guestReadyTimeout() {
		t.Fatal("a VM without GPUs changed")
	}
	if got := strings.Join(chKeepCaps(gpuDeviceArgs([]string{gpuA, gpuB})), ","); got != "ipc_lock" {
		t.Fatalf("a launch with GPUs keeps %q, want ipc_lock to pin guest RAM", got)
	}
}
