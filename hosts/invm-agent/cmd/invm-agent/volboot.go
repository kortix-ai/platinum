package main

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"time"
)

// A kernel reset inside the VM keeps its virtio disks but drops their
// mounts. The hypervisor never exited, so the host's normal boot sequence
// (ping, vol_mount, then running) does not repeat. Don't let an exec write
// into the directory underneath a missing volume. The guest cannot infer
// the intended path or read-only policy from a disk, so only the host may
// repair it. A managed cold start runs the normal sequence again.
//
// Opt in with PT_GUEST_CMDLINE_EXTRA=pt_vol_boot_guard=1 on the host.
// This is a boot interlock only. Once released, a live pull or detach is
// handled by the usual hold mechanism, never by polling sysfs per exec.
var bootVolumes *volumeBootCheck

type volumeBootCheck struct {
	blocks, mountinfo string
	settle            time.Time
	ready             atomic.Bool
}

func initVolumeBootCheck() {
	cmdline, _ := os.ReadFile("/proc/cmdline")
	if slices.Contains(strings.Fields(string(cmdline)), "pt_vol_boot_guard=1") {
		bootVolumes = &volumeBootCheck{blocks: "/sys/block", mountinfo: "/proc/self/mountinfo", settle: time.Now().Add(volDeviceWait)}
	}
}

// Check the current inventory, not a cached count: failed optional devices
// are removed by the host before boot completes, and a root volume already
// mounted at / must count as present. A private view alone is insufficient.
func (b *volumeBootCheck) pending() bool {
	if b == nil || b.ready.Load() {
		return false
	}
	disks, err := os.ReadDir(b.blocks)
	if err != nil || len(disks) == 0 {
		return true
	}
	mounts, err := readMountinfo(b.mountinfo)
	if err != nil {
		return true
	}
	// Do not latch an early ping while virtio is still probing. A guest
	// with only its ordinary vda can answer immediately. Once a volume
	// has appeared, it must be mounted or physically removed, even when
	// an optional mount failed and the host is still removing its disk.
	sawRoot := false
	for _, disk := range disks {
		if !strings.HasPrefix(disk.Name(), "vd") {
			continue
		}
		if disk.Name() == "vda" {
			// /dev/vda boots the guest. It need not carry a volume serial.
			sawRoot = true
			continue
		}
		dir := filepath.Join(b.blocks, disk.Name())
		raw, err := os.ReadFile(filepath.Join(dir, "serial"))
		if err != nil {
			return true
		}
		if !isVolSerial(strings.TrimRight(string(raw), "\x00 \n")) {
			continue
		}
		dev, err := readDevT(filepath.Join(dir, "dev"))
		if err != nil {
			return true
		}
		if !slices.ContainsFunc(mounts, func(m mountEntry) bool {
			return m.dev == dev && !pathWithin(m.mountPoint, volViewRoot)
		}) {
			return true
		}
	}
	if !sawRoot {
		return true
	}
	if !time.Now().Before(b.settle) {
		b.ready.Store(true)
	}
	return false
}

func userVolumeOp(op string) bool {
	switch op {
	case "exec", "pty", "proc_start", "read_file", "write_file", "replace_file", "stage_files", "stat_file", "list_dir", "delete_path", "mkdir":
		return true
	}
	return false
}
