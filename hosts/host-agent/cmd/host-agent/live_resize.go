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
//
// Memory has a FLOOR and a CEILING. The VM boots with BootRamMb of ordinary
// memory (the floor: virtio-mem can only take back what it added, so a live
// shrink stops here) and a virtio-mem region reaching up to the ceiling, of
// which PluggedMb is plugged at boot so the guest still has the size that was
// asked for. Live, the size then moves anywhere between floor and ceiling.
type liveResizeBoot struct {
	MaxCPU    int // --cpus max; equal to boot when there is no CPU headroom
	BootRamMb int // --memory size: the floor (the requested size without a floor)
	HotplugMb int // virtio-mem region; 0 when there is no memory headroom
	PluggedMb int // of the region, plugged at boot (requested − floor)
}

func (b liveResizeBoot) maxRamMb() int { return b.BootRamMb + b.HotplugMb }

// Bounds of the headroom planLiveResizeBoot hands out.
const (
	// virtio-mem regions are 128 MiB aligned (CH VIRTIO_MEM_ALIGN_SIZE), and
	// so is what a boot plugs (the guest adds memory in 128 MiB blocks).
	virtioMemAlignMb = 128
	// The boot size is at least 1/8 of the maximum. The guest's struct pages for
	// hotplugged memory (1.6% of it) and every kernel allocation have to come out
	// of boot memory; past 8x a box that grew would be short of its own kernel.
	liveResizeMaxRamRatio = 8
	// The floor is a quarter of the requested size, never under 2 GiB: a
	// 64 GiB box can go down to 16 GiB live and up to 128 GiB (8x the floor),
	// and at the size it asked for its movable:kernel memory is 3:1, inside
	// the kernel's own auto-movable default.
	liveResizeFloorDiv   = 4
	liveResizeMinFloorMb = 2048
)

// planLiveResizeBoot decides one cold boot's headroom. Pure, so the whole
// policy is testable: mode is liveResizeMode, capCPU/capRamMb the host's
// ceilings (PT_LIVE_RESIZE_MAX_CPU / PT_LIVE_RESIZE_MAX_RAM_MB), hostCPUs the
// host's own core count. plugAtBoot says the guest is certain to load
// virtio_mem as it boots (the platform agent, from the module disk): only
// then does the boot take a floor below the requested size, because memory
// above the floor reaches the guest only through that driver.
func planLiveResizeBoot(mode string, optOut, rootVol bool, gpus, cpu, ramMb, hostCPUs, capCPU, capRamMb int, plugAtBoot bool) (liveResizeBoot, bool) {
	if mode == "off" || (mode == "root" && !rootVol) || optOut || gpus > 0 || cpu < 1 || ramMb < 1 {
		// GPUs: VFIO with a virtio-mem region is untested on this fleet.
		return liveResizeBoot{}, false
	}
	b := liveResizeBoot{MaxCPU: cpu, BootRamMb: ramMb}
	if m := min(capCPU, hostCPUs); m > cpu {
		b.MaxCPU = m
	}
	floor := ramMb
	if plugAtBoot && ramMb > liveResizeMinFloorMb {
		f := max(liveResizeMinFloorMb, ramMb/liveResizeFloorDiv)
		floor = ramMb - (ramMb-f)/virtioMemAlignMb*virtioMemAlignMb
	}
	maxRam := min(capRamMb, floor*liveResizeMaxRamRatio)
	if maxRam < ramMb {
		// The host's ceiling is below what this box asked for over its
		// floor: no floor, headroom above the requested size only.
		floor, maxRam = ramMb, min(capRamMb, ramMb*liveResizeMaxRamRatio)
	}
	if maxRam > floor {
		b.HotplugMb = (maxRam - floor) / virtioMemAlignMb * virtioMemAlignMb
	}
	if b.HotplugMb > 0 && b.HotplugMb >= ramMb-floor {
		b.BootRamMb, b.PluggedMb = floor, ramMb-floor
	} else {
		b.HotplugMb = 0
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
// With memory headroom the boot size is the floor and hotplugged_size plugs the
// rest of the requested size through virtio-mem as the guest boots.
func chMemoryArg(ramMb int, lr *liveResizeBoot) string {
	if lr != nil && lr.HotplugMb > 0 {
		s := fmt.Sprintf("size=%dM,thp=on,shared=on,hotplug_method=virtio-mem,hotplug_size=%dM", lr.BootRamMb, lr.HotplugMb)
		if lr.PluggedMb > 0 {
			s += fmt.Sprintf(",hotplugged_size=%dM", lr.PluggedMb)
		}
		return s
	}
	return fmt.Sprintf("size=%dM,thp=on,shared=on", ramMb)
}

// liveResizeCmdline is what a boot with memory headroom adds to the guest
// kernel command line:
//
//   - memhp_default_state=online_movable: the kernel onlines every block
//     virtio-mem adds, into ZONE_MOVABLE, so a shrink can always empty it down
//     to the floor. Measured on a dev host (2026-10-30): with the auto-movable
//     policy (even at ratio 700) the kernel put a block of virtio-mem's dynamic
//     group into the kernel zone, an unmovable page landed in it, and shrinks to
//     the floor stopped 6-128 MB short. The kernel zone is the floor itself,
//     at least 1/8 of the maximum (planLiveResizeBoot), which holds the memmap
//     of the whole maximum (1.6%) and every kernel allocation.
//   - init_on_alloc=0: virtio-mem empties a block before unplugging it by
//     allocating all of it (alloc_contig_range), and with init_on_alloc on (the
//     Ubuntu default) the kernel zeroes every one of those pages first. Measured
//     on the dev host: 240 ms of a ~300 ms per-128 MiB unplug was that zeroing,
//     and it faulted in host memory only to discard it. The VM is the tenant
//     boundary; this is in-guest hardening between the guest's own kernel and
//     its own processes.
func liveResizeCmdline(lr *liveResizeBoot) string {
	if lr == nil || lr.HotplugMb == 0 {
		return ""
	}
	return " memhp_default_state=online_movable init_on_alloc=0"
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
		runtime.NumCPU(), liveResizeMaxCPU(), liveResizeMaxRamMb(), liveResizePlugAtBoot())
	if !ok {
		return nil
	}
	return &b
}

// The host's ceilings. Defaults sized for the production hosts (240 threads,
// 384 GB): a 64 GB box gets 16..128 GB live. The API's own per-sandbox caps
// still decide what a customer may ask for; headroom above them costs nothing
// (the region is sparse, an absent vCPU is a slot in a table).
func liveResizeMaxCPU() int   { return envInt("PT_LIVE_RESIZE_MAX_CPU", 32) }
func liveResizeMaxRamMb() int { return envInt("PT_LIVE_RESIZE_MAX_RAM_MB", 131072) }

// liveResizePlugAtBoot: the module disk is attached, so the guest can load
// virtio_mem and take the memory above the floor: a current agent loads it as
// it starts, an older one (a template or root disk from before live resize,
// with PT_PLATFORM_AGENT off) gets it loaded through exec by waitBootPlug.
// Without the module disk a floor would leave the guest at its floor while it
// is billed for the size it asked for.
func liveResizePlugAtBoot() bool {
	return guestKmodDiskSpec() != ""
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
	CPUsOnline  int   `json:"cpus_online"`
	CPUsPresent int   `json:"cpus_present"`
	Onlined     []int `json:"onlined,omitempty"`
	MemTotalKB  int64 `json:"mem_total_kb"`
	// 0 from a guest agent older than the field: no in-use guard then.
	MemAvailableKB int64 `json:"mem_available_kb"`
	// Swap (zram on a guest the host gave one, guest_guard.go): what is
	// swapped out comes back whole when touched. 0 from an older agent.
	SwapTotalKB int64  `json:"swap_total_kb"`
	SwapFreeKB  int64  `json:"swap_free_kb"`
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
	// Under the control plane's 5-minute stale-claim window.
	liveResizeSettleMax   = 3 * time.Minute
	liveResizeStall       = 8 * time.Second
	liveResizeNudge       = 2 * time.Second
	liveResizeBootPlugMax = 60 * time.Second
	liveResizeInfo        = chComputeOf
)

// guestCallCompute runs cpu_online in the guest, or, for an agent that
// predates it, the same through exec (guestComputeViaExec).
func guestCallCompute(sandboxID string) (*liveGuestCompute, error) {
	if os.Getenv("PT_LIVE_RESIZE_GUEST_EXEC") == "1" { // tests the fallback on a current guest
		return guestComputeViaExec(sandboxID)
	}
	g, err := guestCallComputeOp(sandboxID)
	var opErr *guestOpError
	if err != nil && errors.As(err, &opErr) && strings.Contains(opErr.msg, "unknown op") {
		return guestComputeViaExec(sandboxID)
	}
	return g, err
}

// guestComputeScript is cpu_online for a guest agent without it (every root
// disk and template from before 2026-10-27 keeps its own agent unless
// PT_PLATFORM_AGENT is on): load virtio_mem from the module disk when the
// device has no driver, online every offline vCPU, report what the guest has.
// POSIX sh and coreutils only; every step tolerates a missing tool.
const guestComputeScript = `d=/sys/bus/virtio/devices
vm() { for x in $d/*; do [ "$(cat $x/device 2>/dev/null)" = 0x0018 ] && { [ -e $x/driver ] && echo bound || echo dev; }; done; }
s=$(vm)
case "$s" in *dev*) case "$s" in *bound*) ;; *)
  modprobe virtio_mem 2>/dev/null
  s=$(vm)
  case "$s" in *bound*) ;; *)
    # An agent this old never mounted the module disk (serial pt-kmod; its
    # root is the kernel's module tree): mount it read-only and insmod from it.
    m=/run/pt-kmod-lr
    for b in /sys/block/vd*; do [ "$(cat $b/serial 2>/dev/null)" = pt-kmod ] && k=/dev/${b##*/}; done
    if [ -n "$k" ]; then
      mkdir -p $m
      grep -q " $m " /proc/mounts || mount -t squashfs -o ro "$k" $m 2>/dev/null
      f=$(find $m /lib/modules/$(uname -r) -name 'virtio_mem.ko*' 2>/dev/null | head -n1)
      [ -n "$f" ] && insmod "$f" 2>/dev/null
    fi
    s=$(vm) ;; esac ;; esac ;; esac
on=""
for f in /sys/devices/system/cpu/cpu[0-9]*/online; do [ "$(cat $f 2>/dev/null)" = 0 ] && echo 1 > $f 2>/dev/null && on="$on ${f%/online}"; done
echo "present=$(ls -d /sys/devices/system/cpu/cpu[0-9]* | wc -l)"
echo "online=$(cat /sys/devices/system/cpu/online)"
echo "onlined=$on"
awk '/^MemTotal:/{print "memtotal="$2} /^MemAvailable:/{print "memavail="$2} /^SwapTotal:/{print "swaptotal="$2} /^SwapFree:/{print "swapfree="$2}' /proc/meminfo
case "$s" in *bound*) echo virtio_mem=1 ;; *) echo virtio_mem=0 ;; esac
`

func guestComputeViaExec(sandboxID string) (*liveGuestCompute, error) {
	r, err := guestExec(sandboxID, []string{"/bin/sh", "-c", guestComputeScript}, 15*time.Second)
	if err != nil {
		return nil, err
	}
	m, _ := r.(map[string]any)
	out, _ := m["stdout"].(string)
	if e, _ := m["error"].(string); e != "" && out == "" {
		return nil, &guestOpError{"unknown op cpu_online, and exec failed: " + e}
	}
	g := parseGuestComputeExec(out)
	if g == nil {
		return nil, &guestOpError{"unknown op cpu_online, and exec gave no compute stats"}
	}
	return g, nil
}

// parseGuestComputeExec reads guestComputeScript's key=value lines.
func parseGuestComputeExec(out string) *liveGuestCompute {
	g := &liveGuestCompute{}
	seen := false
	for _, l := range strings.Split(out, "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(l), "=")
		if !ok {
			continue
		}
		v = strings.TrimSpace(v)
		switch k {
		case "present":
			g.CPUsPresent, _ = strconv.Atoi(v)
		case "online":
			g.CPUsOnline, seen = countCPUs(v), true
		case "memtotal":
			g.MemTotalKB, _ = strconv.ParseInt(v, 10, 64)
		case "memavail":
			g.MemAvailableKB, _ = strconv.ParseInt(v, 10, 64)
		case "swaptotal":
			g.SwapTotalKB, _ = strconv.ParseInt(v, 10, 64)
		case "swapfree":
			g.SwapFreeKB, _ = strconv.ParseInt(v, 10, 64)
		case "virtio_mem":
			g.VirtioMem = v == "1"
		}
	}
	if !seen || g.MemTotalKB == 0 {
		return nil
	}
	return g
}

// countCPUs counts a kernel cpu list such as "0-3,6" (invm-agent countCPUList).
func countCPUs(s string) int {
	n := 0
	for _, part := range strings.Split(strings.TrimSpace(s), ",") {
		lo, hi, isRange := strings.Cut(strings.TrimSpace(part), "-")
		a, err := strconv.Atoi(lo)
		if err != nil {
			continue
		}
		if !isRange {
			n++
			continue
		}
		if b, err := strconv.Atoi(hi); err == nil && b >= a {
			n += b - a + 1
		}
	}
	return n
}

// guestCallComputeOp runs the agent's own cpu_online.
func guestCallComputeOp(sandboxID string) (*liveGuestCompute, error) {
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
	if path := vmScopeCgroupPath(procRoot, pid); path != "" {
		return filepath.Base(path)
	}
	return ""
}

// vmScopeCgroupPath is the cgroup v2 path (below the cgroup root) of the
// pt-vms.slice scope a hypervisor runs in, or "" when it runs in none.
func vmScopeCgroupPath(procRoot string, pid int) string {
	b, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "cgroup"))
	if err != nil {
		return ""
	}
	for _, line := range strings.Split(string(b), "\n") {
		// cgroup v2: "0::/pt-vms.slice/pt-vm-sbx_x-1729.scope"
		_, path, ok := strings.Cut(line, "::")
		path = strings.TrimSpace(path)
		if !ok || !strings.Contains(path, "/pt-vms.slice/") || strings.Contains(path, "..") {
			continue
		}
		unit := filepath.Base(path)
		if strings.HasPrefix(unit, "pt-vm-") && strings.HasSuffix(unit, ".scope") {
			return path
		}
	}
	return ""
}

// liveScopeProps are the cgroup limits for a VM of this size, by the same rule
// as vmScopeArgs at launch. withMemory=false leaves the memory caps alone.
func liveScopeProps(cpu, ramMb int, withMemory bool) []string {
	return liveScopePropsCap(cpu, cpu, ramMb, withMemory)
}

// liveScopePropsCap is liveScopeProps for a VM weighted as cpu and capped at
// threads vCPUs (a burst VM, cpu_burst.go).
func liveScopePropsCap(cpu, threads, ramMb int, withMemory bool) []string {
	weight, quota := max(cpu*100, 100), max(max(cpu, threads)*100, 100)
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
	before, err := liveResizeInfo(sock)
	if err != nil {
		return nil, fmt.Errorf("resize_live: %w", err)
	}
	// A burst VM (cpu_burst.go) runs more vCPUs (its threads) than its charge.
	// Resized to cpu it keeps them: it runs max(cpu, threads) vCPUs, weighted as
	// cpu, so a smaller charge never takes a vCPU from the guest and a larger
	// one past its threads hot-plugs the rest. What lands is reported as the
	// charge (burstLanded), never as its threads: the row bills the charge.
	vmsMu.Lock()
	charge := v.cpu
	vmsMu.Unlock()
	burst := burstFloorFor(sandboxID)
	threads := max(cpu, burst)
	plan, err := planLiveResize(before, threads, ramMb)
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
	// A memory shrink never takes what the guest is using: virtio-mem empties
	// whatever is free, and a guest squeezed to its last free page OOM-kills
	// its own work a moment later. The target stops at in-use + a margin.
	memTarget, inUseMb := ramMb, 0
	if plan.Memory && ramMb < before.requestedRamMb() {
		memTarget, inUseMb = liveShrinkTarget(before, g, ramMb)
		if memTarget == before.requestedRamMb() {
			plan.Memory = false
		}
	}
	if !plan.CPU && !plan.Memory && burst == 0 {
		res := liveResizeResult(before, before, g, before.BootVcpus, before.requestedRamMb(), cpu, ramMb, t0)
		if inUseMb > 0 {
			res["inUseMb"] = inUseMb
		}
		return res, nil
	}
	// Raise the caps first, to the larger of both sizes: the VM must never run
	// above its quota, and memory caps are never lowered while it runs.
	unit := vmScopeUnitForPid(liveResizeProcRoot, pid)
	// A restore's CPU headroom still on (restore_cpu_headroom.go) ends here, its
	// cap put back first: from now on the scope's cap is this resize's.
	endRestoreCPUHeadroom(sandboxID, "resize")
	// So does an exec priority window (exec_priority.go): the weight is the resize's from now on.
	endExecPriority(sandboxID, "resize")
	if unit != "" {
		if err := liveResizeSetProps(unit, liveScopePropsCap(max(cpu, charge, 1), max(threads, before.BootVcpus), max(ramMb, before.requestedRamMb()), true)); err != nil {
			return nil, fmt.Errorf("resize_live: raise cgroup limits: %w", err)
		}
	}
	args := []string{"resize"}
	if plan.CPU {
		args = append(args, "--cpus", strconv.Itoa(threads))
	}
	if plan.Memory {
		args = append(args, "--memory", fmt.Sprintf("%dM", memTarget))
	}
	if len(args) > 1 {
		if out, err := chRemoteCtx(sock, liveResizeCHDeadline, args...); err != nil {
			msg := strings.TrimSpace(string(out))
			if strings.Contains(msg, "PendingRemovedVcpu") {
				return nil, errors.New(liveResizeBusy + "a vCPU removed earlier is still being ejected by the guest")
			}
			return nil, fmt.Errorf("resize_live: ch-remote %s: %v: %s", strings.Join(args, " "), err, msg)
		}
	}
	// The hypervisor's config already says the new size (a reboot or a stop
	// snapshot takes it), so the entry follows it now, not after the guest. A
	// burst VM keeps its threads above its new charge (none once cpu reaches them).
	vmsMu.Lock()
	if vms[sandboxID] == v {
		v.cpu, v.ramMb = cpu, ramMb
	}
	vmsMu.Unlock()
	if burst > 0 {
		setVMBurst(sandboxID, cpu, burst) // the floor stays, whatever the charge
	}

	after := before
	// Memory moves 128 MiB at a time. A shrink that stops moving has met
	// memory the guest cannot give up (unmovable kernel pages, or a workload
	// that holds it): waiting out the whole window would change nothing.
	lastMb, lastMove := before.ActualMb, time.Now()
	var lastNudge time.Time
	nudges := 0
	for deadline := time.Now().Add(liveResizeShrinkSettle(before.ActualMb, memTarget)); ; {
		if gg, err := liveResizeGuest(sandboxID); err == nil {
			g = gg
		}
		if c, err := liveResizeInfo(sock); err == nil {
			after = c
		}
		if after.ActualMb != lastMb {
			lastMb, lastMove = after.ActualMb, time.Now()
		}
		// A burst VM whose vCPUs this resize does not change is done with them
		// whatever the guest has online (it may hold one offline itself).
		cpuDone := g.CPUsOnline == threads || (burst > 0 && !plan.CPU)
		if cpuDone && (!plan.Memory || after.ActualMb == memTarget) {
			break
		}
		// A block the guest could not empty (a page pinned for I/O at that
		// moment, or per-CPU lists of vCPUs being ejected) is retried by the
		// guest only after 50 s (virtio-mem VIRTIO_MEM_RETRY_TIMER_MIN_MS). A
		// change of the requested size makes it try again at once: ask for
		// one device block more, then the target again.
		if plan.Memory && after.ActualMb > memTarget && time.Since(lastMove) > liveResizeNudge && time.Since(lastNudge) > liveResizeNudge && nudges < 3 {
			nudges++
			lastNudge = time.Now()
			_, _ = chRemoteCtx(sock, liveResizeCHDeadline, "resize", "--memory", fmt.Sprintf("%dM", memTarget+2))
			_, _ = chRemoteCtx(sock, liveResizeCHDeadline, "resize", "--memory", fmt.Sprintf("%dM", memTarget))
		}
		if cpuDone && time.Since(lastMove) > liveResizeStall {
			break
		}
		if time.Now().After(deadline) {
			break
		}
		time.Sleep(liveResizePoll)
	}
	// A shrink that landed partly: tell the hypervisor the size the guest kept.
	// Left at the smaller request, the guest would go on unplugging in the
	// background, under a row (and a bill) that says it still has the memory.
	if plan.Memory && memTarget < before.ActualMb && after.ActualMb > memTarget && after.ActualMb >= after.SizeMb {
		keep := after.ActualMb
		if (keep-after.SizeMb)%2 != 0 { // virtio-mem device blocks are 2 MiB
			keep++
		}
		if out, err := chRemoteCtx(sock, liveResizeCHDeadline, "resize", "--memory", fmt.Sprintf("%dM", keep)); err != nil {
			log.Printf("[host-agent] %s resize_live: settle the partial shrink at %d MB: %v: %s", sandboxID, keep, err, strings.TrimSpace(string(out)))
		} else {
			vmsMu.Lock()
			if vms[sandboxID] == v {
				v.ramMb = keep
			}
			vmsMu.Unlock()
		}
	}
	if unit != "" && (threads < before.BootVcpus || cpu < max(charge, threads)) {
		if err := liveResizeSetProps(unit, liveScopePropsCap(cpu, threads, 0, false)); err != nil {
			log.Printf("[host-agent] %s resize_live: lower CPU weight and quota: %v", sandboxID, err)
		}
	}
	res := liveResizeResult(before, after, g, burstLanded(g.CPUsOnline, cpu, threads, burst, plan.CPU), after.ActualMb, cpu, ramMb, t0)
	if inUseMb > 0 && memTarget > ramMb {
		res["inUseMb"] = inUseMb
	}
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

// burstLanded is the charge a live resize landed: the guest's online vCPUs for
// a VM that does not burst. For a burst VM, the asked charge when the resize
// changed none of its vCPUs (planCPU false) or once all of them are online;
// else the vCPUs that are (a grow past its floor that stopped short). Never
// its threads as such: the row bills the charge.
func burstLanded(online, cpu, threads, burst int, planCPU bool) int {
	if burst == 0 {
		return online
	}
	if !planCPU || online >= threads {
		return cpu
	}
	return online
}

// liveResizeRange is what one boot can be resized to live. The control plane
// shows it (heartbeat sandboxResStats.liveResize) so a client knows before it
// asks whether a size needs a restart.
type liveResizeRange struct {
	MaxCPU   int `json:"maxCpu"`
	MinRamMb int `json:"minRamMb"`
	MaxRamMb int `json:"maxRamMb"`
	// PlugMb is plugged at boot above MinRamMb; the readiness wait holds the
	// box until the guest has it (waitBootPlug). 0 once landed or for a
	// restored VM. Never reported.
	PlugMb int `json:"-"`
}

// liveResizeRangeOfBoot is a cold boot's range from its plan (nil = none).
func liveResizeRangeOfBoot(cpu, ramMb int, lr *liveResizeBoot) *liveResizeRange {
	r := &liveResizeRange{MaxCPU: cpu, MinRamMb: ramMb, MaxRamMb: ramMb}
	if lr != nil {
		r.MaxCPU = max(cpu, lr.MaxCPU)
		if lr.HotplugMb > 0 {
			r.MinRamMb, r.MaxRamMb, r.PlugMb = lr.BootRamMb, lr.maxRamMb(), lr.PluggedMb
		}
	}
	return r
}

// liveResizeRangeOf reads a running VM's range from its own config.
func liveResizeRangeOf(c chCompute) *liveResizeRange {
	r := &liveResizeRange{MaxCPU: c.MaxVcpus, MinRamMb: c.requestedRamMb(), MaxRamMb: c.requestedRamMb()}
	if c.VirtioMem {
		r.MinRamMb, r.MaxRamMb = c.SizeMb, c.maxRamMb()
	}
	return r
}

// liveRangeFor is a VM's range for the heartbeat: the boot's, else read once
// from ch-remote (a restored or adopted VM) and kept on its entry.
func liveRangeFor(sandboxID string) *liveResizeRange {
	vmsMu.Lock()
	v := vms[sandboxID]
	var known *liveResizeRange
	var sock string
	if v != nil {
		known, sock = v.liveRange, v.apiSock
	}
	vmsMu.Unlock()
	if v == nil {
		return nil
	}
	if known != nil {
		cp := *known
		return &cp
	}
	c, err := liveResizeInfo(sock)
	if err != nil || c.State != "Running" {
		return nil
	}
	r := liveResizeRangeOf(c)
	vmsMu.Lock()
	if vms[sandboxID] == v && v.liveRange == nil {
		v.liveRange = r
	}
	vmsMu.Unlock()
	cp := *r
	return &cp
}

// waitBootPlug holds a cold boot's readiness until the guest has the memory
// plugged above its floor (hotplugged_size): virtio_mem loads with the agent,
// a second or two after the kernel. Bounded; a guest that never takes it is
// logged and left at its floor, and its range says so.
func waitBootPlug(sandboxID string, budget time.Duration) {
	vmsMu.Lock()
	v := vms[sandboxID]
	var want int
	var sock string
	if v != nil && v.liveRange != nil && v.liveRange.PlugMb > 0 {
		want, sock = v.liveRange.MinRamMb+v.liveRange.PlugMb, v.apiSock
	}
	vmsMu.Unlock()
	if want == 0 {
		return
	}
	if budget < 5*time.Second {
		budget = 5 * time.Second
	}
	if budget > liveResizeBootPlugMax {
		budget = liveResizeBootPlugMax
	}
	t0 := time.Now()
	got := 0
	kicked := false
	for {
		if c, err := liveResizeInfo(sock); err == nil {
			got = c.ActualMb
			if got >= want {
				break
			}
		}
		// An agent from before live resize does not load virtio_mem: have it
		// loaded (guestComputeViaExec) on the first poll that finds the memory
		// short. The kick is idempotent on any agent (a current one loads the
		// driver itself and cpu_online only onlines vCPUs already online), so
		// there is nothing to wait for. Prod 2026-11-04: waiting 2 s first made
		// every such boot's bootPlug 2,261-2,314 ms (n=8 in an hour, all old
		// template agents), the plug itself ~260 ms once kicked.
		if !kicked {
			kicked = true
			if g, err := liveResizeGuest(sandboxID); err != nil || !g.VirtioMem {
				log.Printf("[host-agent] %s boot plug: virtio_mem not bound yet (err=%v)", sandboxID, err)
			}
		}
		if time.Since(t0) > budget {
			log.Printf("[host-agent] %s boot plug: guest has %d of %d MB after %s; it stays at what it has", sandboxID, got, want, budget)
			return
		}
		time.Sleep(liveResizePoll)
	}
	vmsMu.Lock()
	if vms[sandboxID] == v {
		v.liveRange.PlugMb = 0
	}
	vmsMu.Unlock()
	log.Printf("[perf] %s bootPlug=%dms (%d MB)", sandboxID, time.Since(t0).Milliseconds(), want)
}

// liveShrinkTarget is how far a memory shrink to ramMb may go: never below what
// the guest is using (less the memmap of what is removed, plus what it has
// swapped out) plus a margin (1 GiB
// or an eighth of it, the larger),
// counted on the VM's own size (the guest's MemTotal is that minus what its
// kernel reserved), in whole 128 MiB blocks above the boot memory, and never
// above where the VM is. inUseMb is what the guest uses; 0 when unknown.
func liveShrinkTarget(c chCompute, g *liveGuestCompute, ramMb int) (target, inUseMb int) {
	cur := c.requestedRamMb()
	if g == nil || g.MemTotalKB <= 0 || g.MemAvailableKB <= 0 || g.MemAvailableKB > g.MemTotalKB {
		return ramMb, 0
	}
	inUseMb = int((g.MemTotalKB - g.MemAvailableKB) >> 10)
	// Part of what the guest counts as used is the memmap (64 bytes per 4 KiB
	// page) of the very memory being removed, which goes with it: a 32 to
	// 4 GiB shrink otherwise stopped at 4.1 GiB on the dev host.
	if gone := c.ActualMb - ramMb; gone > 0 {
		inUseMb = max(0, inUseMb-gone/64)
	}
	// What is swapped out (zram) counts as in use, whole: MemAvailable already
	// counts its compressed copy as used, but touched again each page comes
	// back at full size, and a guest shrunk to its resident use would then
	// have nowhere to put it (and OOM-kill its work). Counting the compressed
	// copy twice errs on the side of RAM.
	if sw := g.SwapTotalKB - g.SwapFreeKB; g.SwapTotalKB > 0 && sw > 0 {
		inUseMb += int(sw >> 10)
	}
	reserved := max(0, c.ActualMb-int(g.MemTotalKB>>10))
	need := inUseMb + reserved + max(liveShrinkMarginMb, inUseMb/8)
	if need <= ramMb {
		return ramMb, inUseMb
	}
	t := c.SizeMb + (need-c.SizeMb+virtioMemAlignMb-1)/virtioMemAlignMb*virtioMemAlignMb
	if t > cur {
		t = cur
	}
	return t, inUseMb
}

// liveShrinkMarginMb is the least free memory a shrink leaves the guest.
// Measured on a dev host: a workload still allocating as the shrink ran used
// up a tenth in seconds, so the margin is an eighth and at least 1 GiB.
const liveShrinkMarginMb = 1024

// liveResizeShrinkSettle is how long a resize waits for the guest to give
// memory back: the base window plus a second per GiB removed (the guest
// empties and unplugs it 128 MiB at a time), never past liveResizeSettleMax.
func liveResizeShrinkSettle(fromMb, toMb int) time.Duration {
	d := liveResizeSettle
	if toMb < fromMb {
		d += time.Duration((fromMb-toMb+1023)/1024) * time.Second
	}
	if d > liveResizeSettleMax {
		d = liveResizeSettleMax
	}
	return d
}

// freePageReportingArgs adds `--balloon size=0,free_page_reporting=on` to a
// cold boot when PT_GUEST_FREE_PAGE_REPORTING is on: the guest's
// virtio_balloon driver (built into the guest kernel) reports pages it has
// had free for a while (2 MiB and up), and Cloud Hypervisor punches them out of
// the VM's memory file (balloon.rs release_memory_range: fallocate
// PUNCH_HOLE, then MADV_DONTNEED). Memory a guest used once and freed goes
// back to the host instead of staying resident until the VM stops.
//
// Root-volume boots (their stop is a disk commit) get it with the flag alone.
// A boot that becomes a memory snapshot also needs
// PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS: without the balloon its stop image is
// every page the guest EVER touched, not what it holds now. Prod 2026-11-03,
// one tenant's 12 GiB boxes on .126: a box that touches ~10 GB in one 30-min
// session (1-2 GB images before) writes 11-12 GB on every stop after, forever:
// stop p50 3.0 s -> 6.2 s, snapshot write 0.9 -> 4.4 s, and 12 GB to S3 and back
// per cycle. 96% of those pages are not zero, so only the guest can say which
// are free.
//
// On a UFFD (on-demand) restore the balloon is safe: a page CH punches after the
// handler served it faults again and is installed again from the snapshot
// (UFFDIO_COPY, the page is absent), and the guest does not read a free page's
// contents; once prefault is done the ranges are unregistered (CH patch 0005)
// and a punched page reads back as zero. Lane, PR #1673 (8 GiB box, 5 GiB anon
// freed): image 5,602 -> 608 MiB, stop 3.9 -> 0.66 s, remote resume 1.9 -> 0.84
// s, 16/16 resumes with the same RAM hash. Live page cache is NOT freed, so it
// still rides in the image.
//
// Not for warm-pool builders, template boot tests or GPU boxes, as for live
// resize.
func freePageReportingArgs(sandboxID string, gpus int, rootVol bool) []string {
	if !envFlagOn("PT_GUEST_FREE_PAGE_REPORTING") {
		return nil
	}
	if !rootVol && !envFlagOn("PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS") {
		return nil
	}
	if gpus > 0 || strings.HasPrefix(sandboxID, "boottest-") {
		return nil
	}
	if _, out := liveResizeOptOut.Load(sandboxID); out {
		return nil
	}
	return []string{"--balloon", "size=0,deflate_on_oom=on,free_page_reporting=on"}
}

// envFlagOn reads a boolean host.env flag: 1, on or true.
func envFlagOn(name string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(name))) {
	case "1", "on", "true":
		return true
	}
	return false
}
