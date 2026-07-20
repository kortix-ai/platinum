package main

// VFIO GPU pool. We detect VFIO-bound GPUs at host-agent startup and
// hand them out one-shot to sandboxes via Cloud Hypervisor's `--device
// path=/sys/bus/pci/devices/<BDF>,iommu=on`. Atomic all-or-nothing
// claim (claimGPUs) so concurrent spawns don't deadlock on partial
// reservations.
//
// Two state maps:
//   gpuPool          — every BDF we ever offer (immutable after startup)
//   gpuInUse         — which BDF is currently assigned (BDF → sandboxId)
//   vmGpuAssignments — reverse map for cleanup (sandboxId → []BDF)
//
// Set GPU_PCIS env at startup to override auto-detection (useful for
// testing or for hosts where some VFIO devices should stay reserved).

import (
	"log"
	"os"
	"strings"
	"sync"
	"time"
)

var (
	gpuPoolMu          sync.Mutex
	gpuPool            []string              // detected at startup, set in main via initGPUPool
	gpuInUse           = map[string]string{} // BDF -> sandboxID
	vmGpuAssignmentsMu sync.Mutex
	vmGpuAssignments   = map[string][]string{} // sandboxID -> []BDF
)

func initGPUPool() { gpuPoolMu.Lock(); gpuPool = detectGPUs(); gpuPoolMu.Unlock() }

func claimGPUs(n int) []string {
	gpuPoolMu.Lock()
	defer gpuPoolMu.Unlock()
	out := []string{}
	for _, bdf := range gpuPool {
		if _, used := gpuInUse[bdf]; used {
			continue
		}
		out = append(out, bdf)
		if len(out) == n {
			break
		}
	}
	// Atomic all-or-nothing: previous code returned a partial set of GPUs
	// already marked '<reserving>' in gpuInUse, then the caller's "did we
	// get N?" check ran a separate releaseGPUs(out) — but in the window
	// between the partial mark and the release, a concurrent claim saw
	// those BDFs as in-use and got nothing. Either claim ALL n, or claim
	// NONE so concurrent callers see a consistent view.
	if len(out) < n {
		return nil
	}
	for _, bdf := range out {
		gpuInUse[bdf] = "<reserving>"
	}
	return out
}

func releaseGPUs(bdfs []string) {
	gpuPoolMu.Lock()
	for _, bdf := range bdfs {
		delete(gpuInUse, bdf)
	}
	gpuPoolMu.Unlock()
	// Rebind each GPU to vfio-pci so any dangling CUDA context from an
	// ungracefully killed sandbox (CH SIGKILL, kernel panic, OOM) gets
	// cleared. Without this, the next sandbox claiming the same BDF hits
	// NVRM Xid 140 ("uncorrectable ECC") on init — actually a stale BAR
	// mapping from the previous context. Fast: unbind/bind take <200 ms
	// per device and the BDF is already out of gpuInUse so a concurrent
	// claim can't race onto a half-bound device.
	for _, bdf := range bdfs {
		go rebindVfioPci(bdf)
	}
}

// rebindVfioPci unbinds the device from vfio-pci and immediately rebinds it.
// Resets the device state without needing a host reboot. Idempotent + safe
// even if the device was already in a clean state.
func rebindVfioPci(bdf string) {
	for _, path := range []string{
		"/sys/bus/pci/drivers/vfio-pci/unbind",
		"/sys/bus/pci/drivers/vfio-pci/bind",
	} {
		if err := os.WriteFile(path, []byte(bdf), 0); err != nil {
			// EBUSY on unbind = device already detached; ENODEV on bind = race
			// with a concurrent driver-init. Either way log + carry on; the
			// next claim will pick a different free BDF or refuse.
			log.Printf("[gpu-rebind] %s %s: %v", path, bdf, err)
		}
		time.Sleep(150 * time.Millisecond)
	}
}

// detectGPUs returns a list of PCI BDFs (e.g. "0000:01:00.0") for VFIO-bound GPUs.
// Set GPU_PCIS env to a comma-separated list to override (e.g. "0000:01:00.0,0000:02:00.0").
// Otherwise scans /sys/bus/pci/drivers/vfio-pci/ for devices already bound to VFIO.
func detectGPUs() []string {
	if v := os.Getenv("GPU_PCIS"); v != "" {
		out := []string{}
		for _, p := range strings.Split(v, ",") {
			p = strings.TrimSpace(p)
			if p != "" {
				out = append(out, p)
			}
		}
		return out
	}
	entries, err := os.ReadDir("/sys/bus/pci/drivers/vfio-pci")
	if err != nil {
		return nil
	}
	out := []string{}
	for _, e := range entries {
		name := e.Name()
		// VFIO bind dirs look like "0000:01:00.0" — 4-2-2.1 BDF format.
		if len(name) == 12 && name[4] == ':' && name[7] == ':' && name[10] == '.' {
			out = append(out, name)
		}
	}
	return out
}
