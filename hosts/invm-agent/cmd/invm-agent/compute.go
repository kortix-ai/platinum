package main

// Live CPU and memory resize, guest half.
//
// The host can resize a running VM in place (host-agent live_resize.go: Cloud
// Hypervisor vm.resize). What each half of that needs from the guest differs:
//
//   - vCPUs arrive through ACPI. The kernel creates /sys/devices/system/cpu/cpuN
//     for each one and leaves it OFFLINE; a normal distro brings it up from a
//     udev rule, and this guest runs no udev. cpu_online writes the 1 instead.
//     A removed vCPU needs nothing: the kernel's ACPI eject handler offlines and
//     removes it on its own.
//   - memory arrives through virtio-mem. The host's kernel command line carries
//     memhp_default_state=online, so the kernel onlines every block the driver
//     adds without help. The driver itself is a module in the Ubuntu kernel, and
//     with no udev nothing loads it for the device: ensureVirtioMem does that at
//     boot, from the host's module disk (modprobe.go).
//
// cpu_online reports what the guest now has, so the host can tell the caller
// what landed rather than what it asked for.

import (
	"bufio"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// sysRoot and procRoot are where the agent reads the kernel's view. Variables so
// a test can point them at a fake tree.
var (
	sysRoot  = "/sys"
	procRoot = "/proc"
)

// virtioMemDeviceID is VIRTIO_ID_MEM (include/uapi/linux/virtio_ids.h), as the
// virtio bus prints it in /sys/bus/virtio/devices/*/device.
const virtioMemDeviceID = "0x0018"

// computeStats is cpu_online's reply. host-agent liveGuestCompute mirrors it.
type computeStats struct {
	CPUsOnline  int   `json:"cpus_online"`
	CPUsPresent int   `json:"cpus_present"`
	Onlined     []int `json:"onlined,omitempty"`
	MemTotalKB  int64 `json:"mem_total_kb"`
	// MemAvailableKB is /proc/meminfo MemAvailable: the host never shrinks a
	// guest's memory past what it is using (plus a margin), or the guest's own
	// kernel would OOM-kill its work to make room.
	MemAvailableKB int64 `json:"mem_available_kb"`
	// SwapTotalKB and SwapFreeKB: a swapped-out page (zram: compressed in
	// RAM) comes back whole when touched, so the host counts what is swapped
	// out as in use too before it shrinks the guest.
	SwapTotalKB int64 `json:"swap_total_kb"`
	SwapFreeKB  int64 `json:"swap_free_kb"`
	// VirtioMem: a virtio-mem device exists AND a driver is bound to it. The
	// host refuses a memory resize without it, because the request would be
	// accepted by the hypervisor and never reach the guest.
	VirtioMem bool   `json:"virtio_mem"`
	Errors    string `json:"errors,omitempty"`
}

var cpuDirRe = regexp.MustCompile(`^cpu([0-9]+)$`)

func doCPUOnline() resp {
	st, err := onlineCPUs()
	if err != nil {
		return resp{OK: false, Error: err.Error()}
	}
	return resp{OK: true, Compute: st}
}

// onlineCPUs brings every present-but-offline vCPU online and reports the
// result. Idempotent: on a guest whose CPUs are all up it changes nothing.
func onlineCPUs() (*computeStats, error) {
	base := filepath.Join(sysRoot, "devices", "system", "cpu")
	ents, err := os.ReadDir(base)
	if err != nil {
		return nil, err
	}
	st := &computeStats{}
	var errs []string
	for _, e := range ents {
		m := cpuDirRe.FindStringSubmatch(e.Name())
		if m == nil {
			continue
		}
		n, _ := strconv.Atoi(m[1])
		st.CPUsPresent++
		f := filepath.Join(base, e.Name(), "online")
		b, err := os.ReadFile(f)
		if err != nil {
			// cpu0 on x86 usually has no `online` file: it cannot be offlined.
			continue
		}
		if strings.TrimSpace(string(b)) == "1" {
			continue
		}
		if err := os.WriteFile(f, []byte("1"), 0o644); err != nil {
			errs = append(errs, fmt.Sprintf("cpu%d: %v", n, err))
			continue
		}
		st.Onlined = append(st.Onlined, n)
	}
	st.CPUsOnline = countCPUList(readTrim(filepath.Join(base, "online")))
	if st.CPUsOnline == 0 {
		st.CPUsOnline = st.CPUsPresent // no list file: trust the directory count
	}
	st.MemTotalKB = meminfoKB(filepath.Join(procRoot, "meminfo"), "MemTotal:")
	st.MemAvailableKB = meminfoKB(filepath.Join(procRoot, "meminfo"), "MemAvailable:")
	st.SwapTotalKB = meminfoKB(filepath.Join(procRoot, "meminfo"), "SwapTotal:")
	st.SwapFreeKB = meminfoKB(filepath.Join(procRoot, "meminfo"), "SwapFree:")
	st.VirtioMem = virtioMemBound()
	st.Errors = strings.Join(errs, "; ")
	if len(st.Onlined) > 0 {
		log.Printf("[invm-agent] cpu_online: onlined %v (%d online of %d present)", st.Onlined, st.CPUsOnline, st.CPUsPresent)
	}
	return st, nil
}

// countCPUList counts a kernel cpu list such as "0-3,6,8-9".
func countCPUList(s string) int {
	n := 0
	for _, part := range strings.Split(strings.TrimSpace(s), ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		lo, hi, isRange := strings.Cut(part, "-")
		a, err := strconv.Atoi(lo)
		if err != nil {
			continue
		}
		if !isRange {
			n++
			continue
		}
		b, err := strconv.Atoi(hi)
		if err != nil || b < a {
			continue
		}
		n += b - a + 1
	}
	return n
}

func readTrim(p string) string {
	b, err := os.ReadFile(p)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func meminfoKB(meminfo, key string) int64 {
	f, err := os.Open(meminfo)
	if err != nil {
		return 0
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) >= 2 && fields[0] == key {
			v, _ := strconv.ParseInt(fields[1], 10, 64)
			return v
		}
	}
	return 0
}

// virtioMemDevices lists the virtio bus devices that are virtio-mem.
func virtioMemDevices() []string {
	devs, _ := filepath.Glob(filepath.Join(sysRoot, "bus", "virtio", "devices", "*"))
	var out []string
	for _, d := range devs {
		if readTrim(filepath.Join(d, "device")) == virtioMemDeviceID {
			out = append(out, d)
		}
	}
	return out
}

// virtioMemBound reports whether some virtio-mem device has a driver.
func virtioMemBound() bool {
	for _, d := range virtioMemDevices() {
		if _, err := os.Stat(filepath.Join(d, "driver")); err == nil {
			return true
		}
	}
	return false
}

// ensureVirtioMem loads the virtio_mem driver when the VM has the device and
// nothing has bound it. Runs once at cold start, after the module disk is set
// up; every failure leaves the guest exactly as it was (memory just cannot be
// resized live, and the host says so).
func ensureVirtioMem(load func(name string) error) {
	if len(virtioMemDevices()) == 0 || virtioMemBound() {
		return
	}
	if err := load("virtio_mem"); err != nil {
		log.Printf("[invm-agent] virtio_mem: %v (memory cannot be resized live)", err)
		return
	}
	log.Printf("[invm-agent] virtio_mem loaded")
}

// loadModuleByName is ensureVirtioMem's real loader: the template's own tree
// first, then the host's, through the same path pt-modprobe takes.
func loadModuleByName(name string) error {
	dirs := []string{"/lib/modules/" + kernelRelease(), sharedModDir}
	return probeModule(name, "", dirs, finitModule)
}
