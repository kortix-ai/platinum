package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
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
	// The machine's own GPUs and its operator's scrub command are not the tests'.
	t.Setenv("GPU_PCIS", "")
	t.Setenv("PT_GPU_SCRUB_CMD", "")
	prevRoot := dataRoot
	dataRoot = g.root // the devices' locks
	prevScrub := scrubGPUInVM
	scrubGPUInVM = func(*gpuDevice, *os.File) error { return nil } // gpu_scrub_vm_test.go has the real one
	prev := []any{gpuSysfs, gpuVFIODir, gpuProcRoot, gpuGroupBusy, gpuPoll, gpuRetryPause, gpuDevices}
	gpuLaunchErr = nil
	prevRead, prevWrite := chACLRead, chACLWrite
	acls := &sync.Map{}
	chACLRead = func(p string) (posixACL, error) {
		if a, ok := acls.Load(p); ok {
			return a.(posixACL), nil
		}
		return aclFromMode(0o600), nil
	}
	chACLWrite = func(p string, a posixACL) error { acls.Store(p, a.normalize()); return nil }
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
		gpuDevices, dataRoot, scrubGPUInVM = prev[6].([]*gpuDevice), prevRoot, prevScrub
		chACLRead, chACLWrite, gpuLaunchErr = prevRead, prevWrite, nil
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

// canOpen reports whether uid, not root, gets read and write on a VFIO node.
func (g *gpuTree) canOpen(name string, uid int) bool {
	a, _ := chACLRead(gpuNode(name))
	return a.effectiveUserPerm(uint32(uid)) == aclPermR|aclPermW || a.base(aclOther) != 0
}

// hypervisor is a process that runs the sandbox with the devices.
func (g *gpuTree) hypervisor(pid, sandboxID string, bdfs ...string) {
	g.must(os.MkdirAll(g.root+"/proc/"+pid, 0o755))
	argv := append([]string{"cloud-hypervisor", "--api-socket", "/data/vms/" + sandboxID + "/api.sock"}, gpuDeviceArgs(bdfs)...)
	g.must(os.WriteFile(g.root+"/proc/"+pid+"/cmdline", []byte(strings.Join(argv, "\x00")+"\x00"), 0o644))
}

// startGPUs is what an agent does with its GPUs at start.
func startGPUs() { initGPUs(); startGPUResets() }

// launch claims a device for the sandbox as a boot that got its hypervisor up.
func (g *gpuTree) launch(sandboxID string) uint64 {
	g.t.Helper()
	claim, _, err := claimGPUs(sandboxID, 1)
	g.must(err)
	gpusLaunched(claim)
	return claim
}

func gpusOf(sandboxID string) int {
	gpuMu.Lock()
	defer gpuMu.Unlock()
	n := 0
	for _, d := range gpuDevices {
		if d.state == gpuAssigned && d.owner == sandboxID {
			n++
		}
	}
	return n
}

func (g *gpuTree) wasReset(bdf string) bool { return sysfsString(gpuPath(bdf)+"/reset") == "1" }

func waitGPU(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for i := 0; i < 10000; i++ {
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
	startGPUs()
	if _, _, err := claimGPUs("sbx_a", 2); err == nil || !strings.Contains(err.Error(), "gpu_unavailable") {
		t.Fatalf("2 of 1: %v", err)
	}
	claim, got, err := claimGPUs("sbx_a", 1) // waits for the first reset
	if err != nil || got[0] != gpuA {
		t.Fatalf("claim: %v %v", got, err)
	}
	g.must(writeSysfs(gpuPath(gpuA)+"/reset", "")) // forget the one at start
	g.hold("1", true)                              // sbx_a's hypervisor
	releaseGPUs(claim)
	releaseGPUs(claim) // idempotent
	claimed := make(chan error, 1)
	go func() { _, _, err := claimGPUs("sbx_b", 1); claimed <- err }()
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
	time.Sleep(50 * time.Millisecond) // a look at /proc that began before it is over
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
	startGPUs()
	waitGPU(t, "A quarantined, B free", func() bool { return gpuStateOf(gpuA) == "quarantined" && gpuStateOf(gpuB) == "free" })
	if gpuCapacity() != 1 {
		t.Fatalf("capacity %d, want 1", gpuCapacity())
	}
	claim := g.launch("sbx_a")
	scrub := filepath.Join(g.root, "scrub")
	g.must(os.WriteFile(scrub, []byte("#!/bin/sh\necho \"cannot clear $1\"; exit 1\n"), 0o755))
	t.Setenv("PT_GPU_SCRUB_CMD", scrub)
	releaseGPUs(claim)
	waitGPU(t, "B quarantined", func() bool { return gpuStateOf(gpuB) == "quarantined" })
	if why := gpuReport()[1]["why"]; !strings.Contains(why, "cannot clear "+gpuB) {
		t.Fatalf("why %q", why)
	}
	if _, _, err := claimGPUs("sbx_b", 1); err == nil {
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
	startGPUs()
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
	startGPUs()
	claim := g.launch("sbx_retry")
	vmsMu.Lock()
	vms["sbx_retry"] = &vmEntry{jailDir: g.root, epoch: 1, tapName: "pt-tap-none", gpus: 1, gpuClaim: claim}
	vmsMu.Unlock()
	setBootRetrying("sbx_retry", true)
	t.Cleanup(func() { setBootRetrying("sbx_retry", false) })
	done := make(chan struct{})
	go func() { releaseDeadVM("sbx_retry", "test", false, 1); close(done) }()
	for gone := false; !gone; { // the instant the next attempt could start
		vmsMu.Lock()
		if gone = vms["sbx_retry"] == nil; gone && gpusOf("sbx_retry") != 0 {
			t.Error("the entry is gone and its claim is not")
		}
		vmsMu.Unlock()
	}
	if _, _, err := claimGPUs("sbx_retry", 1); err != nil { // the next boot attempt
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
	g.hypervisor("4242", "sbx_live", gpuA)
	startGPUs()
	if gpusOf("sbx_live") != 1 || gpuCapacity() != 2 {
		t.Fatalf("not adopted: %v", gpuReport())
	}
	waitGPU(t, "B reset", func() bool { return gpuStateOf(gpuB) == "free" && g.wasReset(gpuB) })
	if _, got, err := claimGPUs("sbx_new", 1); err != nil || got[0] != gpuB {
		t.Fatalf("claimed %v %v, want %s", got, err, gpuB)
	}
	if g.wasReset(gpuA) {
		t.Fatal("a live VM's device was reset")
	}
	// Its VM exits. While anything still holds the VFIO group the sweep waits;
	// then it releases the device. sbx_new's boot, which no process names yet, is
	// left alone throughout.
	g.must(os.RemoveAll(g.root + "/proc/4242"))
	sweepLeakedGPUs()
	if gpuStateOf(gpuA) != "assigned" {
		t.Fatal("swept under an open VFIO group")
	}
	g.hold("1", false)
	sweepLeakedGPUs()
	waitGPU(t, "A swept", func() bool { return gpuStateOf(gpuA) == "free" })
	if gpusOf("sbx_new") != 1 {
		t.Fatal("the sweep took a booting sandbox's GPU")
	}
}

// The hypervisor's user opens the node of its own device only while its sandbox
// holds it: the access goes before the wait for the last holder, so nothing it
// left behind can take the device once that holder is gone.
func TestGPUNodeIsOpenOnlyWhileAssigned(t *testing.T) {
	const uid = 421
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	g.device(gpuB, "0x030200", "2", "vfio-pci", "flr")
	g.must(chACLWrite(gpuNode("1"), aclFromMode(0o666))) // a udev rule's doing
	startGPUs()
	waitGPU(t, "both free", func() bool { return gpuStateOf(gpuA) == "free" && gpuStateOf(gpuB) == "free" })
	grant := func(sbx string, bdfs ...string) error {
		chUIDs.mu.Lock()
		defer chUIDs.mu.Unlock()
		return grantGPUs(sbx, gpuDeviceArgs(bdfs), uid, func(string) error { return nil })
	}
	claim, got, err := claimGPUs("sbx_a", 1)
	g.must(err)
	if g.canOpen("1", uid) {
		t.Fatal("open before the launch")
	}
	g.must(grant("sbx_a", got...))
	if !g.canOpen("1", uid) || g.canOpen("1", uid+1) || g.canOpen("2", uid) {
		t.Fatal("want group 1 open to its user alone")
	}
	if err := grant("sbx_b", gpuA); err == nil {
		t.Fatal("another sandbox's launch was let into the device")
	}
	g.hold("1", true) // the hypervisor is still dying
	releaseGPUs(claim)
	waitGPU(t, "node closed", func() bool { return !g.canOpen("1", uid) })
	if gpuStateOf(gpuA) != "resetting" {
		t.Fatalf("closed only once the device was %s", gpuStateOf(gpuA))
	}
	if err := grant("sbx_a", gpuA); err == nil {
		t.Fatal("a launch that lost its device was let into it")
	}
	g.hold("1", false)
}

// The sweep looks at /proc without the lock. A VM that exits in that window and
// is replaced by the same sandbox's next one must not cost the new VM its GPU.
func TestGPUSweepSparesAClaimMadeDuringItsScan(t *testing.T) {
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	startGPUs()
	old := g.launch("sbx_a")
	// The scan reads this fifo and so stops there until it is written.
	g.must(os.MkdirAll(g.root+"/proc/1", 0o755))
	fifo := g.root + "/proc/1/cmdline"
	g.must(syscall.Mkfifo(fifo, 0o600))
	done := make(chan map[string]uint64, 1)
	go func() { done <- sweepLeakedGPUs() }()
	w, err := os.OpenFile(fifo, os.O_WRONLY, 0) // returns once the scan is there
	g.must(err)
	g.must(os.Remove(fifo)) // later scans, the reset's, do not stop
	releaseGPUs(old)
	next := g.launch("sbx_a")
	g.must(w.Close())
	if swept := <-done; len(swept) != 0 || gpuClaimOf("sbx_a") != next {
		t.Fatalf("the sweep ended %v; the new VM's claim was %d (pool %v)", swept, next, gpuReport())
	}
}

// Cleanup that names the claim it saw cannot end a later one, and a second boot
// of the sandbox cannot take the devices of one still in flight.
func TestGPUReleaseNamesItsClaim(t *testing.T) {
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	g.device(gpuB, "0x030200", "2", "vfio-pci", "flr")
	startGPUs()
	first, a, err := claimGPUs("sbx_a", 1)
	g.must(err)
	second, b, err := claimGPUs("sbx_a", 1)
	g.must(err)
	if a[0] == b[0] || gpusOf("sbx_a") != 2 {
		t.Fatalf("a boot in flight lost its device to another: %v %v", a, b)
	}
	releaseGPUs(first)
	releaseGPUs(first)
	releaseGPUs(0)
	gpusLaunched(second)
	if gpuClaimOf("sbx_a") != second {
		t.Fatalf("the second claim went with the first: %v", gpuReport())
	}
}

// A tracked VM with no death-watcher whose hypervisor is gone: the sweep frees
// its GPU and ends its entry. A VM that is alive keeps both.
func TestGPUSweepEndsATrackedVMThatIsGone(t *testing.T) {
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	g.device(gpuB, "0x030200", "2", "vfio-pci", "flr")
	g.hypervisor("41", "sbx_gone", gpuA)
	g.hypervisor("42", "sbx_alive", gpuB)
	startGPUs()
	withVMs(t, nil, func() {
		for _, id := range []string{"sbx_gone", "sbx_alive"} {
			trackVM(id, &vmEntry{jailDir: g.root, gpus: 1})
		}
		setBootRetrying("sbx_gone", true) // no report to a control plane
		defer setBootRetrying("sbx_gone", false)
		g.must(os.RemoveAll(g.root + "/proc/41"))
		reapLeakedGPUs()
		waitGPU(t, "A free, its VM untracked", func() bool {
			_, there := tracked("sbx_gone")
			return !there && gpuStateOf(gpuA) == "free"
		})
		if v, there := tracked("sbx_alive"); !there || gpuClaimOf("sbx_alive") != v.gpuClaim || v.gpuClaim == 0 {
			t.Fatal("a live VM lost its entry or its GPU")
		}
	})
}

// A hypervisor can answer recovery's probe and be gone before anybody looks at it
// again. Whoever watches an adopted VM finds that, and its GPU does not stay with it.
func TestGPUOfAVMThatExitedAfterItsProbeIsFree(t *testing.T) {
	g := newGPUTree(t)
	resetIPState(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	g.hypervisor("41", "sbx_exits", gpuA)
	startGPUs()
	jail := g.root + "/vms/sbx_exits"
	g.must(os.MkdirAll(jail, 0o755))
	g.must(os.WriteFile(jail+"/api.sock", nil, 0o600))
	bin := t.TempDir() // a ch-remote that answers once
	g.must(os.WriteFile(bin+"/ch-remote", []byte(`#!/bin/sh
[ -e "$0.asked" ] && exit 1
: > "$0.asked"
echo '{"state":"Running","config":{"net":[{"tap":"pt-tap-1","mac":"02:42:00:00:01:09"}],"cpus":{"boot_vcpus":2},"memory":{"size":1073741824},"devices":[{"path":"/sys/bus/pci/devices/0000:01:00.0"}]}}'
`), 0o755))
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	v, err := entryFromDisk("sbx_exits")
	if err != nil || v.gpus != 1 {
		t.Fatalf("the adopted entry must carry its GPU count: %+v %v", v, err)
	}
	g.must(os.Remove(bin + "/ch-remote.asked"))
	g.must(os.RemoveAll(g.root + "/proc/41"))
	setBootRetrying("sbx_exits", true) // no report to a control plane
	defer setBootRetrying("sbx_exits", false)
	recoverRunningVMs()
	waitGPU(t, "its VM untracked", func() bool { _, there := tracked("sbx_exits"); return !there })
	reapLeakedGPUs()
	waitGPU(t, "its GPU free", func() bool { return gpuStateOf(gpuA) == "free" })
}

// The wakeup at the deadline is the only one a claim can count on: every device
// may stay in its reset. So it must reach a claim that has just checked the time
// and is about to wait, which this test stands in for by holding gpuMu.
func TestGPUClaimTimeoutIsNotLost(t *testing.T) {
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	g.hold("1", true)
	startGPUs()
	prev := gpuClaimWait
	gpuClaimWait = 100 * time.Millisecond
	t.Cleanup(func() { gpuClaimWait = prev; g.hold("1", false) })
	claimed := make(chan error, 1)
	go func() { _, _, err := claimGPUs("sbx_a", 1); claimed <- err }()
	time.Sleep(20 * time.Millisecond) // it waits
	woken := make(chan struct{})
	go func() {
		gpuMu.Lock()
		time.Sleep(200 * time.Millisecond) // the deadline passes
		gpuChanged.Wait()
		gpuMu.Unlock()
		close(woken)
	}()
	select {
	case <-woken:
	case <-time.After(5 * time.Second):
		gpuMu.Lock()
		gpuChanged.Broadcast()
		gpuMu.Unlock()
		t.Error("the wakeup at the deadline was lost")
	}
	if err := <-claimed; err == nil || !strings.Contains(err.Error(), "gpu_unavailable") {
		t.Fatalf("claimed a device in its reset: %v", err)
	}
}

// orphanScrub starts a scrub of A whose agent is gone before it ends. end lets it
// finish.
func (g *gpuTree) orphanScrub() (end func()) {
	scrub := filepath.Join(g.root, "scrub")
	g.must(os.WriteFile(scrub, []byte("#!/bin/sh\n: > "+g.root+"/started\nwhile [ ! -e "+g.root+"/go ]; do sleep 0.01; done\n"), 0o755))
	agent := exec.Command(os.Args[0], "-test.run=^TestGPUScrubbingAgent$")
	agent.Env = append(os.Environ(), "GPU_TEST_AGENT_ROOT="+g.root, "PT_GPU_SCRUB_CMD="+scrub)
	g.must(agent.Start())
	g.t.Cleanup(func() { _ = os.WriteFile(g.root+"/go", nil, 0o644) }) // a failed test's too
	waitGPU(g.t, "the old scrub to start", func() bool { _, err := os.Stat(g.root + "/started"); return err == nil })
	g.must(agent.Process.Kill())
	_ = agent.Wait()
	return func() { g.must(os.WriteFile(g.root+"/go", nil, 0o644)) }
}

// TestGPUScrubbingAgent is orphanScrub's agent, in a process of its own.
func TestGPUScrubbingAgent(t *testing.T) {
	root := os.Getenv("GPU_TEST_AGENT_ROOT")
	if root == "" {
		t.Skip("run by orphanScrub")
	}
	dataRoot = root
	_ = scrubGPU(&gpuDevice{bdf: gpuA}, lockGPU(gpuA))
}

// A scrub outlives the agent that ran it. The next agent leaves the device alone
// until that scrub ends.
func TestGPUResetWaitsForAnEarlierScrub(t *testing.T) {
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	initGPUs()
	end := g.orphanScrub()
	startGPUResets()
	time.Sleep(100 * time.Millisecond)
	if g.wasReset(gpuA) || gpuStateOf(gpuA) != "resetting" {
		t.Errorf("reset under an earlier agent's scrub (state %s)", gpuStateOf(gpuA))
	}
	end()
	waitGPU(t, "free after the old scrub", func() bool { return g.wasReset(gpuA) && gpuStateOf(gpuA) == "free" })
}

// A device an earlier agent's scrub has on another driver is found all the same.
func TestGPUDiscoveryWaitsForAnEarlierScrub(t *testing.T) {
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	end := g.orphanScrub()
	link := gpuPath(gpuA) + "/driver"
	g.must(os.Remove(link))
	g.must(os.Symlink(g.root+"/sys/bus/pci/drivers/nvidia", link))
	found := make(chan struct{})
	go func() { initGPUs(); close(found) }()
	time.Sleep(100 * time.Millisecond)
	g.must(os.Remove(link))
	g.must(os.Symlink(g.root+"/sys/bus/pci/drivers/vfio-pci", link))
	end()
	<-found
	if gpuCapacity() != 1 {
		t.Fatal("the device was lost to its scrub")
	}
	startGPUResets()
}

// Resets report through state main is still setting up when it finds the GPUs.
func TestGPUResetsWaitForTheHostToBeRegistered(t *testing.T) {
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	initGPUs()
	time.Sleep(20 * time.Millisecond)
	if g.wasReset(gpuA) || gpuCapacity() != 1 {
		t.Error("finding the GPUs must count them and start no reset")
	}
	startGPUResets()
	waitGPU(t, "free", func() bool { return gpuStateOf(gpuA) == "free" })
	src := funcBody(t, readSource(t, "main.go"), "func main() {")
	at := func(s string) int { return strings.Index(src, "\n\t"+s) }
	if !(at("initGPUs()") > 0 && at("initGPUs()") < at("id, err := register()") && at("hostID = id\n") < at("startGPUResets()") &&
		at("initObservability(") < at("startGPUResets()") && at("startGPUResets()") < at("recoverRunningVMs()")) {
		t.Fatal("main must find the GPUs before it registers and reset them once it has its id and error tracking")
	}
}

// A stop records the GPUs its VM had even when that VM died under it and its
// claim is already gone.
func TestGPUStopRecordOutlivesTheClaim(t *testing.T) {
	const id = "sbx_stopgpu"
	jail := withStopMemoryJail(t, id)
	v := &vmEntry{jailDir: jail, cpu: 2, ramMb: 1024, gpus: 2, gpuClaim: 99}
	if err := writeDiskOnlyStopMeta(id, v, filepath.Join(jail, "stop-snap"), 2, 1024, ""); err != nil {
		t.Fatal(err)
	}
	if m := readStopMeta(t, jail); m.Gpus != 2 {
		t.Fatalf("recorded %d GPUs, want 2", m.Gpus)
	}
}

func readStopMeta(t *testing.T, jail string) (m stopSnapMeta) {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(jail, "stop-snap", "stop-meta.json"))
	if err == nil {
		err = json.Unmarshal(b, &m)
	}
	if err != nil {
		t.Fatal(err)
	}
	return m
}

// A start never comes back with fewer GPUs than asked for: a record that names
// none takes the control plane's count, any other difference fails it.
func TestGPUStartReconcilesTheStopRecord(t *testing.T) {
	const id = "sbx_startgpu"
	jail := withStopMemoryJail(t, id)
	for _, c := range []struct {
		diskOnly        bool
		recorded, asked int
		want            int
		refused         bool
	}{
		{true, 0, 0, 0, false},  // no GPUs
		{false, 0, 0, 0, false}, // no GPUs, a memory image
		{true, 0, 1, 1, false},  // a stop from before the field
		{true, 2, 2, 2, false},
		{true, 2, 0, 2, false}, // an older control plane names none
		{true, 2, 1, 2, true},
		{true, 1, 2, 1, true},
		{false, 0, 1, 0, true},
	} {
		mb, _ := json.Marshal(stopSnapMeta{Cpu: 2, RamMb: 1024, Cid: 7, DiskOnly: c.diskOnly, Gpus: c.recorded})
		if err := os.WriteFile(filepath.Join(jail, "stop-snap", "stop-meta.json"), mb, 0o644); err != nil {
			t.Fatal(err)
		}
		err := reconcileStopMetaGPUs(id, jail, c.asked)
		if (err != nil) != c.refused {
			t.Errorf("%+v: %v", c, err)
		}
		if m := readStopMeta(t, jail); m.Gpus != c.want || m.Cid != 7 || m.DiskOnly != c.diskOnly {
			t.Errorf("%+v: left %+v", c, m)
		}
	}
	start := readSource(t, "main.go")
	start = start[strings.Index(start, `case "sandbox.start":`):]
	if a, b := strings.Index(start, "reconcileStopMetaGPUs("), strings.Index(start, "loadAndResumeLocked("); a < 0 || a > b {
		t.Fatal("sandbox.start must settle its GPU count before it boots")
	}
}

// A boot holds a clone slot for its clone only: what it waits for afterwards (a
// GPU's reset, up to 90 s) must not keep other sandboxes from cloning.
func TestBootReleasesItsCloneSlotAfterTheClone(t *testing.T) {
	const id = "sbx_cloneslot"
	withStopMemoryJail(t, id)
	src := filepath.Join(t.TempDir(), "rootfs")
	if err := os.WriteFile(src, []byte("disk"), 0o644); err != nil {
		t.Fatal(err)
	}
	// The boot stops where it waits for its volumes, the first wait past the clone.
	p := &volBootPrep{done: make(chan struct{}), err: errors.New("stop here")}
	volBootMu.Lock()
	volBootPreps[id] = p
	volBootMu.Unlock()
	t.Cleanup(func() { volDropBootPrepare(id) })
	boot := func(rootfs string) chan error {
		done := make(chan error, 1)
		go func() { _, err := startVMAt(id, 1, 512, 1, 0, src, rootfs, 4242, 5, nil); done <- err }()
		return done
	}
	overlay := filepath.Join(jailDirFor(id), "rootfs.ext4")
	done := boot(src)
	waitGPU(t, "the clone", func() bool { b, _ := os.ReadFile(overlay); return string(b) == "disk" })
	waitGPU(t, "the clone slot back", func() bool { n, _, _ := cloneGate.stats(); return n == 0 })
	close(p.done)
	if err := <-done; err == nil || !strings.Contains(err.Error(), "stop here") {
		t.Fatalf("the boot ended elsewhere: %v", err)
	}
	if err := <-boot(t.TempDir()); err == nil || !strings.Contains(err.Error(), "clone rootfs") {
		t.Fatalf("a directory cloned as a rootfs: %v", err)
	}
	if n, _, _ := cloneGate.stats(); n != 0 {
		t.Fatalf("a failed clone kept %d slot(s)", n)
	}
}

// The fixture must not run the scrub command of the machine the tests run on.
func TestGPUFixtureIgnoresTheMachine(t *testing.T) {
	t.Setenv("GPU_PCIS", gpuB)
	t.Setenv("PT_GPU_SCRUB_CMD", "/bin/false")
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	startGPUs()
	waitGPU(t, "A free", func() bool { return gpuStateOf(gpuA) == "free" })
}

// Many sandboxes racing for few devices: no device is ever in two hands.
func TestGPUClaimsNeverOverlap(t *testing.T) {
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	g.device(gpuB, "0x030200", "2", "vfio-pci", "flr")
	startGPUs()
	var mu sync.Mutex
	held := map[string]string{}
	var wg sync.WaitGroup
	for i := 0; i < 40; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			id := fmt.Sprintf("sbx_%d", i)
			claim, got, err := claimGPUs(id, 1+i%2)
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
			releaseGPUs(claim)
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
}

// The watchdog in kill mode destroys a boot it gives up on, disk included: it
// must outwait the readiness gate of a GPU boot, whatever PT_BOOT_GRACE_S says.
func TestBootGraceOutlastsAGPUBoot(t *testing.T) {
	for _, env := range []string{"", "30"} {
		t.Setenv("PT_BOOT_GRACE_S", env)
		if g, r := bootGrace(1, 262144), gpuReadyTimeout(1, 262144); g < r {
			t.Errorf("PT_BOOT_GRACE_S=%q: grace %s is shorter than the %s a 256 GiB GPU boot may take", env, g, r)
		}
	}
	if got := bootGrace(0, 32768); got != 30*time.Second {
		t.Errorf("a boot without GPUs: grace %s, want PT_BOOT_GRACE_S as it was", got)
	}
}

// A launch refused its device never reaches the hypervisor; one that holds it
// opens its node as a uid no other VM has.
func TestGPULaunchRefusedItsDeviceNeverRuns(t *testing.T) {
	h := newPerVMHarness(t)
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	snapshotLaunchState(t)
	src, _ := fakeCH(t)
	setLaunchMode(launchMode{SystemdRun: true, Reason: "pt-vms.slice not loaded"})
	ran := filepath.Join(t.TempDir(), "ran")
	g.must(os.WriteFile(src, []byte("#!/bin/sh\necho x >> "+ran+"\n"), 0o755))
	fakeSetpriv(t, false)
	fakePrlimit(t, 0)
	startGPUs()
	_, got, err := claimGPUs("sbx_gpu", 1)
	g.must(err)
	jail := h.jail("sbx_gpu")
	args := append(bootArgs("sbx_gpu"), gpuDeviceArgs(got)...)
	if _, err := startCH("sbx_other", 1, 512, args, nil); err == nil {
		t.Fatal("launched with a device it does not hold")
	}
	if _, err := os.Stat(ran); err == nil {
		t.Fatal("the hypervisor ran after its grant was refused")
	}
	cmd, err := startCH("sbx_gpu", 1, 512, args, nil)
	g.must(err)
	g.must(cmd.Wait())
	if _, err := os.Stat(ran); err != nil {
		t.Fatal("the hypervisor did not run")
	}
	if uid := h.owner(jail)[0]; !chPerVMInRange(uid) || !g.canOpen("1", uid) || g.canOpen("1", uid+1) {
		t.Fatalf("jail owner %d: want a uid of its own that alone opens the node", uid)
	}
}

// A recording that fails leaves no entry behind that nothing would revoke.
func TestGPUGrantIsRecordedFirst(t *testing.T) {
	g := newGPUTree(t)
	g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
	startGPUs()
	_, got, err := claimGPUs("sbx_a", 1)
	g.must(err)
	full := errors.New("no space")
	if err := grantGPUs("sbx_a", gpuDeviceArgs(got), 421, func(string) error { return full }); !errors.Is(err, full) {
		t.Fatalf("got %v", err)
	}
	if g.canOpen("vfio", 421) || g.canOpen("1", 421) {
		t.Fatal("granted without a record")
	}
}

// A host offers GPUs only with a uid per VM and a launch that works. Otherwise
// they are quarantined with the reason and their nodes closed; a live VM keeps its
// own until it gives it back.
func TestGPUsAreNotOfferedWhereTheyCannotLaunch(t *testing.T) {
	const uid = 421 // a dead VM's in group 2, sbx_live's in group 1
	for _, tc := range []struct {
		name, perVM, shared, drop string
		prlimit                   int
		why                       string // "" = offered
	}{
		{"uid per VM", "1", "", "1", 0, ""},
		{"uid per VM and a broken prlimit", "1", "", "1", 1, "exit status 1"},
		{"shared user", "", "platinum-vmm", "1", 0, "GPUs need PT_CH_UID_PER_VM=1 in host.env"},
		{"uid 0 without capabilities", "", "", "1", 0, "GPUs need PT_CH_UID_PER_VM=1 in host.env"},
		{"no drop", "", "", "", 0, "GPUs need PT_CH_UID_PER_VM=1 in host.env"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newGPUTree(t)
			fakeCH(t)
			fakeSetpriv(t, false)
			fakePrlimit(t, tc.prlimit)
			t.Setenv(chUIDPerVMEnv, tc.perVM)
			t.Setenv(chUIDEnv, tc.shared)
			t.Setenv(chPrivDropEnv, tc.drop)
			g.device(gpuA, "0x030200", "1", "vfio-pci", "flr")
			g.device(gpuB, "0x030200", "2", "vfio-pci", "flr")
			g.hypervisor("4242", "sbx_live", gpuA)
			for _, group := range []string{"1", "2"} {
				g.must(chACLWrite(gpuNode(group), aclFromMode(0o600).withUser(uid, aclPermR|aclPermW)))
			}
			initGPUs()
			checkGPULaunch()
			if tc.why == "" {
				if gpuCapacity() != 2 {
					t.Fatalf("not offered: %v", gpuReport())
				}
				startGPUResets()
				waitGPU(t, "B free", func() bool { return gpuStateOf(gpuB) == "free" })
				return
			}
			if gpuCapacity() != 1 || !strings.Contains(gpuReport()[1]["why"], tc.why) {
				t.Fatalf("want B quarantined for %q: %v", tc.why, gpuReport())
			}
			if g.canOpen("2", uid) || !g.canOpen("1", uid) {
				t.Fatal("want the node no live VM holds closed, and the live VM's left alone")
			}
			g.must(os.RemoveAll(g.root + "/proc/4242"))
			releaseGPUs(gpuClaimOf("sbx_live"))
			waitGPU(t, "A quarantined", func() bool { return gpuStateOf(gpuA) == "quarantined" && !g.canOpen("1", uid) })
		})
	}
}

// fakePrlimit stands in for prlimit: it exits with code, or execs what follows.
func fakePrlimit(t *testing.T, code int) {
	t.Helper()
	p := filepath.Join(t.TempDir(), "prlimit")
	body := "#!/bin/sh\nshift\nexec \"$@\"\n"
	if code != 0 {
		body = fmt.Sprintf("#!/bin/sh\nexit %d\n", code)
	}
	if err := os.WriteFile(p, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	prev := prlimitBinary
	prlimitBinary = p
	t.Cleanup(func() { prlimitBinary = prev })
}
