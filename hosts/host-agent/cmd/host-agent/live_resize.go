package main

// Live CPU and memory resize of a running sandbox (sandbox.resize_live).
//
// /resize used to change cpu or ram_mb only by cold-booting a stopped box at
// the new size, so every process and every byte of guest RAM was lost. Cloud
// Hypervisor can resize a running VM (vm.resize): vCPUs through ACPI hotplug,
// memory through a virtio-mem device. Both need headroom chosen at BOOT:
// `--cpus boot=N,max=M` and `--memory size=N,hotplug_method=virtio-mem,
// hotplug_size=H`. A VM booted without it cannot grow, so this is two halves:
//
//  1. Boot (startVMAt). With PT_LIVE_RESIZE on, a cold boot gets the headroom
//     (planLiveResizeBoot). Restores keep the config their snapshot recorded,
//     so nothing that already exists changes shape, and warm-pool builders and
//     template boot tests opt out (noteLiveResizeOptOut): a template snapshot
//     must not carry a hotplug device into every clone.
//  2. Resize (resizeSandboxLive). Read the VM's own config, refuse what it
//     cannot do with liveResizeUnsupported (the control plane falls back to the
//     stop-and-resize path), raise the per-VM cgroup caps, call ch-remote
//     resize, have the guest online the new vCPUs (invm-agent cpu_online), and
//     report what actually landed.
//
// Memory is onlined by the guest kernel itself (memhp_default_state=online on
// the boot command line, with the auto-movable policy so added memory stays
// unpluggable while the kernel keeps enough of its own zone). vCPUs are not:
// the kernel adds them offline and a normal distro's udev brings them up, and
// this guest runs no udev.
//
// Shrinking: a vCPU is removed by ACPI eject, which the guest kernel performs
// on its own. Memory can only go back down to the boot size, and only as far
// as the guest can empty movable blocks, so a memory shrink may land partly;
// the result says so (`partial`) and reports what the VM has.
//
// The cgroup memory caps are raised for a grow and never lowered live: a cap
// below what the VM already holds would have the kernel reclaim or OOM-kill
// the hypervisor. The next boot recomputes them from the new size.

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// liveResizeUnsupported starts every refusal the control plane must answer by
// falling back to the stop-and-resize path rather than by retrying.
// apps/api/src/liveResize.ts LIVE_RESIZE_UNSUPPORTED mirrors it byte for byte.
const liveResizeUnsupported = "resize_live unsupported: "

// liveResizeBusy starts a refusal that a retry in a moment can get past.
// apps/api/src/liveResize.ts LIVE_RESIZE_BUSY mirrors it.
const liveResizeBusy = "resize_live busy: "

// liveResizeWireVersion is advertised as metadata.liveResizeV. 1 = this agent
// implements sandbox.resize_live. It says nothing about any one VM: whether a
// VM can grow is decided by the config it booted with, which only the op reads.
const liveResizeWireVersion = 1

// liveResizeMode reads PT_LIVE_RESIZE: "1"/"all" gives every eligible cold boot
// hotplug headroom, "root" only root-volume sandboxes, anything else none.
func liveResizeMode() string {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("PT_LIVE_RESIZE"))) {
	case "1", "all", "on", "true":
		return "all"
	case "root":
		return "root"
	}
	return "off"
}

func envInt(name string, def int) int {
	if v, err := strconv.Atoi(strings.TrimSpace(os.Getenv(name))); err == nil && v > 0 {
		return v
	}
	return def
}

// liveResizeBoot is the headroom one cold boot gets.
type liveResizeBoot struct {
	MaxCPU    int // --cpus max; equal to boot when there is no CPU headroom
	HotplugMb int // virtio-mem region; 0 when there is no memory headroom
}

func (b liveResizeBoot) maxRamMb(bootRamMb int) int { return bootRamMb + b.HotplugMb }

// Bounds of the headroom planLiveResizeBoot hands out.
const (
	// virtio-mem regions are 128 MiB aligned (CH VIRTIO_MEM_ALIGN_SIZE).
	virtioMemAlignMb = 128
	// The boot size is at least 1/8 of the maximum. The guest's struct pages for
	// hotplugged memory (1.6% of it) and every kernel allocation have to come out
	// of boot memory; past 8x a box that grew would be short of its own kernel.
	liveResizeMaxRamRatio = 8
)

// planLiveResizeBoot decides one cold boot's headroom. Pure, so the whole
// policy is testable: mode is liveResizeMode, capCPU/capRamMb the host's
// ceilings (PT_LIVE_RESIZE_MAX_CPU / PT_LIVE_RESIZE_MAX_RAM_MB), hostCPUs the
// host's own core count.
func planLiveResizeBoot(mode string, optOut, rootVol bool, gpus, cpu, ramMb, hostCPUs, capCPU, capRamMb int) (liveResizeBoot, bool) {
	if mode == "off" || (mode == "root" && !rootVol) || optOut || gpus > 0 || cpu < 1 || ramMb < 1 {
		// GPUs: VFIO with a virtio-mem region is untested on this fleet.
		return liveResizeBoot{}, false
	}
	b := liveResizeBoot{MaxCPU: cpu}
	if m := min(capCPU, hostCPUs); m > cpu {
		b.MaxCPU = m
	}
	maxRam := min(capRamMb, ramMb*liveResizeMaxRamRatio)
	if maxRam > ramMb {
		b.HotplugMb = (maxRam - ramMb) / virtioMemAlignMb * virtioMemAlignMb
	}
	if b.MaxCPU == cpu && b.HotplugMb == 0 {
		return liveResizeBoot{}, false
	}
	return b, true
}

// chCPUsArg is the --cpus value. max_phys_bits=39 is the fleet-wide floor (see
// the startVMAt comment); it does not depend on the vCPU count.
func chCPUsArg(cpu int, lr *liveResizeBoot) string {
	if lr != nil && lr.MaxCPU > cpu {
		return fmt.Sprintf("boot=%d,max=%d,max_phys_bits=39", cpu, lr.MaxCPU)
	}
	return fmt.Sprintf("boot=%d,max_phys_bits=39", cpu)
}

// chMemoryArg is the --memory value. shared=on is required for snapshot/restore.
func chMemoryArg(ramMb int, lr *liveResizeBoot) string {
	if lr != nil && lr.HotplugMb > 0 {
		return fmt.Sprintf("size=%dM,thp=on,shared=on,hotplug_method=virtio-mem,hotplug_size=%dM", ramMb, lr.HotplugMb)
	}
	return fmt.Sprintf("size=%dM,thp=on,shared=on", ramMb)
}

// liveResizeCmdline is what a boot with memory headroom adds to the guest
// kernel command line: auto-online every block virtio-mem adds, movable while
// the kernel zone can afford it (memory_hotplug.online_policy=auto-movable,
// kernel >= 5.16), so a later shrink can empty it again.
func liveResizeCmdline(lr *liveResizeBoot) string {
	if lr == nil || lr.HotplugMb == 0 {
		return ""
	}
	return " memhp_default_state=online memory_hotplug.online_policy=auto-movable"
}

// liveResizeOptOut holds the sandboxes whose boots must not get headroom:
// warm-pool builders (their snapshot becomes every clone's config) and
// template boot tests. Set from the sandbox.create payload (`liveResize:false`).
var liveResizeOptOut sync.Map

func noteLiveResizeOptOut(sandboxID string, out bool) {
	if out {
		liveResizeOptOut.Store(sandboxID, true)
	} else {
		liveResizeOptOut.Delete(sandboxID)
	}
}

// liveResizeBootFor is planLiveResizeBoot with this host's settings.
func liveResizeBootFor(sandboxID string, gpus, cpu, ramMb int, rootVol bool) *liveResizeBoot {
	_, optOut := liveResizeOptOut.Load(sandboxID)
	// Template boot tests (boottest.go) prove the template boots; they are
	// never resized and never kept.
	optOut = optOut || strings.HasPrefix(sandboxID, "boottest-")
	b, ok := planLiveResizeBoot(liveResizeMode(), optOut, rootVol, gpus, cpu, ramMb,
		runtime.NumCPU(), envInt("PT_LIVE_RESIZE_MAX_CPU", 16), envInt("PT_LIVE_RESIZE_MAX_RAM_MB", 32768))
	if !ok {
		return nil
	}
	return &b
}

// chCompute is the part of `ch-remote info` a resize reads.
type chCompute struct {
	State        string
	BootVcpus    int
	MaxVcpus     int
	SizeMb       int // boot memory
	HotplugMb    int // virtio-mem region (0 = none)
	HotpluggedMb int // what was last requested on top of SizeMb
	ActualMb     int // boot + what the guest has plugged
	VirtioMem    bool
}

func (c chCompute) requestedRamMb() int { return c.SizeMb + c.HotpluggedMb }
func (c chCompute) maxRamMb() int       { return c.SizeMb + c.HotplugMb }

func parseCHCompute(out []byte) (chCompute, error) {
	var info struct {
		State            string `json:"state"`
		MemoryActualSize int64  `json:"memory_actual_size"`
		Config           struct {
			Cpus struct {
				BootVcpus int `json:"boot_vcpus"`
				MaxVcpus  int `json:"max_vcpus"`
			} `json:"cpus"`
			Memory struct {
				Size           int64  `json:"size"`
				HotplugMethod  string `json:"hotplug_method"`
				HotplugSize    *int64 `json:"hotplug_size"`
				HotpluggedSize *int64 `json:"hotplugged_size"`
			} `json:"memory"`
		} `json:"config"`
	}
	if err := json.Unmarshal(out, &info); err != nil {
		return chCompute{}, fmt.Errorf("ch-remote info: %w", err)
	}
	m := info.Config.Memory
	c := chCompute{
		State:     info.State,
		BootVcpus: info.Config.Cpus.BootVcpus,
		MaxVcpus:  info.Config.Cpus.MaxVcpus,
		SizeMb:    int(m.Size >> 20),
		VirtioMem: m.HotplugMethod == "VirtioMem" && m.HotplugSize != nil && *m.HotplugSize > 0,
	}
	if c.MaxVcpus < c.BootVcpus {
		c.MaxVcpus = c.BootVcpus
	}
	if c.VirtioMem {
		c.HotplugMb = int(*m.HotplugSize >> 20)
		if m.HotpluggedSize != nil {
			c.HotpluggedMb = int(*m.HotpluggedSize >> 20)
		}
	}
	c.ActualMb = int(info.MemoryActualSize >> 20)
	if c.ActualMb == 0 {
		c.ActualMb = c.requestedRamMb()
	}
	if c.BootVcpus < 1 || c.SizeMb < 1 {
		return chCompute{}, errors.New("ch-remote info: no cpus/memory in config")
	}
	return c, nil
}

// liveResizePlan is what one request changes.
type liveResizePlan struct {
	CPU, Memory bool
}

// planLiveResize checks a request against the VM's own config. Every refusal
// it returns is final for this boot and starts with liveResizeUnsupported.
func planLiveResize(c chCompute, cpu, ramMb int) (liveResizePlan, error) {
	var p liveResizePlan
	unsupported := func(f string, a ...any) (liveResizePlan, error) {
		return liveResizePlan{}, errors.New(liveResizeUnsupported + fmt.Sprintf(f, a...))
	}
	if c.State != "Running" {
		return unsupported("the VM is %s, not Running", strings.ToLower(c.State))
	}
	if cpu != c.BootVcpus {
		if c.MaxVcpus <= c.BootVcpus && cpu > c.BootVcpus {
			return unsupported("this boot has no vCPU headroom (max %d)", c.MaxVcpus)
		}
		if cpu > c.MaxVcpus {
			return unsupported("cpu %d is above this boot's maximum of %d", cpu, c.MaxVcpus)
		}
		p.CPU = true
	}
	if ramMb != c.requestedRamMb() {
		switch {
		case !c.VirtioMem:
			return unsupported("this boot has no memory hotplug")
		case ramMb > c.maxRamMb():
			return unsupported("ram_mb %d is above this boot's maximum of %d", ramMb, c.maxRamMb())
		case ramMb < c.SizeMb:
			return unsupported("ram_mb %d is below the %d MB this VM booted with; only memory added live can be removed live", ramMb, c.SizeMb)
		case (ramMb-c.SizeMb)%2 != 0:
			return unsupported("ram_mb must differ from the boot size by a multiple of 2 MB")
		}
		p.Memory = true
	}
	return p, nil
}

// liveGuestCompute mirrors invm-agent computeStats.
type liveGuestCompute struct {
	CPUsOnline  int    `json:"cpus_online"`
	CPUsPresent int    `json:"cpus_present"`
	Onlined     []int  `json:"onlined,omitempty"`
	MemTotalKB  int64  `json:"mem_total_kb"`
	VirtioMem   bool   `json:"virtio_mem"`
	Errors      string `json:"errors,omitempty"`
}

// Seams for the tests: the guest call, the CH pid, /proc, systemctl, timing.
var (
	liveResizeGuest      = guestCallCompute
	liveResizeCHPid      = findCHPidForSock
	liveResizeProcRoot   = "/proc"
	liveResizeSetProps   = systemctlSetRuntimeProps
	liveResizePoll       = 200 * time.Millisecond
	liveResizeSettle     = 15 * time.Second
	liveResizeCHDeadline = 30 * time.Second
)

// guestCallCompute runs cpu_online in the guest.
func guestCallCompute(sandboxID string) (*liveGuestCompute, error) {
	var out struct {
		OK      bool              `json:"ok"`
		Error   string            `json:"error,omitempty"`
		Compute *liveGuestCompute `json:"compute,omitempty"`
	}
	gate := guestGateFor(sandboxID)
	gate.enter()
	defer gate.leave()
	conn, err := dialGuestForSandbox(sandboxID, guestPort, 5*time.Second)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	if err := writeJSON(conn, guestReq{Op: "cpu_online"}); err != nil {
		return nil, err
	}
	if err := readJSON(conn, &out, 15*time.Second); err != nil {
		return nil, err
	}
	if !out.OK {
		return nil, &guestOpError{out.Error}
	}
	if out.Compute == nil {
		return nil, &guestOpError{"cpu_online returned no compute stats"}
	}
	return out.Compute, nil
}

// systemctlSetRuntimeProps changes a running unit's cgroup limits until it ends.
func systemctlSetRuntimeProps(unit string, props []string) error {
	args := append([]string{"set-property", "--runtime", unit}, props...)
	out, err := exec.Command("systemctl", args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("systemctl set-property %s: %v: %s", unit, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// vmScopeUnitForPid names the pt-vms.slice scope a hypervisor runs in, from
// its cgroup path, or "" when it runs in none (launched uncapped). Read from
// the process rather than remembered from the launch, so a VM adopted by a
// restarted agent resizes the same way.
func vmScopeUnitForPid(procRoot string, pid int) string {
	b, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "cgroup"))
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(b), "\n") {
		// cgroup v2: "0::/pt-vms.slice/pt-vm-sbx_x-1729.scope"
		_, path, ok := strings.Cut(line, "::")
		if !ok || !strings.Contains(path, "/pt-vms.slice/") {
			continue
		}
		unit := filepath.Base(strings.TrimSpace(path))
		if strings.HasPrefix(unit, "pt-vm-") && strings.HasSuffix(unit, ".scope") {
			return unit
		}
	}
	return ""
}

// liveScopeProps are the cgroup limits for a VM of this size, by the same rule
// as vmScopeArgs at launch. withMemory=false leaves the memory caps alone.
func liveScopeProps(cpu, ramMb int, withMemory bool) []string {
	weight, quota := max(cpu*100, 100), max(cpu*100, 100)
	props := []string{fmt.Sprintf("CPUWeight=%d", weight), fmt.Sprintf("CPUQuota=%d%%", quota)}
	if withMemory && ramMb > 0 {
		slack := 256
		props = append(props,
			fmt.Sprintf("MemoryHigh=%dM", ramMb*2+slack-64),
			fmt.Sprintf("MemoryMax=%dM", ramMb*2+slack))
	}
	return props
}

// resizeSandboxLive is sandbox.resize_live.
func resizeSandboxLive(sandboxID string, cpu, ramMb int) (map[string]any, error) {
	if cpu < 1 || cpu > 255 || ramMb < 128 || ramMb > 1<<20 {
		return nil, fmt.Errorf("resize_live: cpu %d / ram_mb %d out of range", cpu, ramMb)
	}
	if sandboxBusyElsewhere(sandboxID) {
		return nil, errors.New(liveResizeBusy + "another operation is running on this sandbox")
	}
	vmsMu.Lock()
	v := vms[sandboxID]
	vmsMu.Unlock()
	if v == nil {
		return nil, fmt.Errorf("sandbox %s not running on this host", sandboxID)
	}
	sock := v.apiSock
	pid := liveResizeCHPid(sock)
	if pid <= 0 {
		return nil, fmt.Errorf("sandbox %s not running on this host", sandboxID)
	}
	t0 := time.Now()
	before, err := chComputeOf(sock)
	if err != nil {
		return nil, fmt.Errorf("resize_live: %w", err)
	}
	plan, err := planLiveResize(before, cpu, ramMb)
	if err != nil {
		return nil, err
	}
	// The guest has to be able to take what it is given BEFORE the hypervisor
	// gives it: a vCPU nobody onlines and memory no driver plugs would be billed
	// and never usable.
	g, err := liveResizeGuest(sandboxID)
	if err != nil {
		var opErr *guestOpError
		if errors.As(err, &opErr) && strings.Contains(opErr.msg, "unknown op") {
			return nil, errors.New(liveResizeUnsupported + "the guest agent predates live resize")
		}
		return nil, fmt.Errorf("resize_live: guest probe: %w", err)
	}
	if plan.Memory && !g.VirtioMem {
		return nil, errors.New(liveResizeUnsupported + "the guest has no virtio_mem driver")
	}
	if !plan.CPU && !plan.Memory {
		return liveResizeResult(before, before, g, before.BootVcpus, before.requestedRamMb(), cpu, ramMb, t0), nil
	}
	// Raise the caps first, to the larger of both sizes: the VM must never run
	// above its quota, and memory caps are never lowered while it runs.
	unit := vmScopeUnitForPid(liveResizeProcRoot, pid)
	if unit != "" {
		if err := liveResizeSetProps(unit, liveScopeProps(max(cpu, before.BootVcpus), max(ramMb, before.requestedRamMb()), true)); err != nil {
			return nil, fmt.Errorf("resize_live: raise cgroup limits: %w", err)
		}
	}
	args := []string{"resize"}
	if plan.CPU {
		args = append(args, "--cpus", strconv.Itoa(cpu))
	}
	if plan.Memory {
		args = append(args, "--memory", fmt.Sprintf("%dM", ramMb))
	}
	if out, err := chRemoteCtx(sock, liveResizeCHDeadline, args...); err != nil {
		msg := strings.TrimSpace(string(out))
		if strings.Contains(msg, "PendingRemovedVcpu") {
			return nil, errors.New(liveResizeBusy + "a vCPU removed earlier is still being ejected by the guest")
		}
		return nil, fmt.Errorf("resize_live: ch-remote %s: %v: %s", strings.Join(args, " "), err, msg)
	}
	// The hypervisor's config already says the new size (a reboot or a stop
	// snapshot takes it), so the entry follows it now, not after the guest.
	vmsMu.Lock()
	if vms[sandboxID] == v {
		v.cpu, v.ramMb = cpu, ramMb
	}
	vmsMu.Unlock()

	after := before
	for deadline := time.Now().Add(liveResizeSettle); ; {
		if gg, err := liveResizeGuest(sandboxID); err == nil {
			g = gg
		}
		if c, err := chComputeOf(sock); err == nil {
			after = c
		}
		if g.CPUsOnline == cpu && after.ActualMb == ramMb {
			break
		}
		if time.Now().After(deadline) {
			break
		}
		time.Sleep(liveResizePoll)
	}
	if unit != "" && cpu < before.BootVcpus {
		if err := liveResizeSetProps(unit, liveScopeProps(cpu, 0, false)); err != nil {
			log.Printf("[host-agent] %s resize_live: lower CPU quota: %v", sandboxID, err)
		}
	}
	res := liveResizeResult(before, after, g, g.CPUsOnline, after.ActualMb, cpu, ramMb, t0)
	log.Printf("[host-agent] %s resized live %dc/%dm -> %dc/%dm (asked %dc/%dm, partial=%v, %dms)",
		sandboxID, before.BootVcpus, before.requestedRamMb(), res["cpu"], res["ramMb"], cpu, ramMb, res["partial"], res["ms"])
	return res, nil
}

func chComputeOf(sock string) (chCompute, error) {
	out, err := chRemoteCtx(sock, 10*time.Second, "info")
	if err != nil {
		return chCompute{}, fmt.Errorf("ch-remote info: %v: %s", err, strings.TrimSpace(string(out)))
	}
	return parseCHCompute(out)
}

func liveResizeResult(before, after chCompute, g *liveGuestCompute, gotCPU, gotRamMb, cpu, ramMb int, t0 time.Time) map[string]any {
	return map[string]any{
		"cpu": gotCPU, "ramMb": gotRamMb,
		"requestedCpu": cpu, "requestedRamMb": ramMb,
		"fromCpu": before.BootVcpus, "fromRamMb": before.requestedRamMb(),
		"maxCpu": after.MaxVcpus, "maxRamMb": after.maxRamMb(), "bootRamMb": after.SizeMb,
		"guestCpusOnline": g.CPUsOnline, "guestMemTotalMb": g.MemTotalKB >> 10,
		"partial": gotCPU != cpu || gotRamMb != ramMb,
		"ms":      time.Since(t0).Milliseconds(),
	}
}
