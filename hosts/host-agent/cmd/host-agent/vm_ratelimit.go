package main

// Per-sandbox network and disk speed limits.
//
// Nothing stopped one sandbox from filling its host's uplink (prod public
// egress tops out near 1.05 Gb/s per host) or its disk queue and starving
// every neighbour. Cloud Hypervisor has a token-bucket rate limiter on each
// virtio device; this turns it on for the guest NIC and the guest disks, from
// three host-agent env flags (/etc/platinum/host.env):
//
//	PT_VM_NET_MBPS   megabits/s, per direction (guest RX and TX each)
//	PT_VM_DISK_MBPS  megabytes/s (10^6 bytes), per guest disk, reads+writes
//	PT_VM_DISK_IOPS  operations/s, per guest disk, reads+writes
//
// Unset, empty or 0 is OFF, and with all three off every CH argument is
// byte-for-byte what it was before this existed. A value that is not a whole
// number in range is OFF too, and logged once.
//
// How CH applies them (v52.0, the version infra/ch pins):
//   - --net/--disk take bw_size=<bytes>,bw_refill_time=<ms> and
//     ops_size=<ops>,ops_refill_time=<ms>. Every bucket here refills over
//     1000 ms, so size is the per-second rate, and a full bucket is a burst of
//     at most one second.
//   - virtio-net builds one RX and one TX limiter per queue pair from the same
//     config. The NIC has the default single pair, so the cap is per direction
//     per sandbox.
//   - virtio-blk shares one limiter across all of a disk's queues, so the cap
//     is per disk: the root disk, each volume and the scratch disk each get
//     the full rate. The module disk (guestkmod_disk.go, read-only, platform
//     owned) is never limited, and neither is the vsock control channel.
//
// Restores. CH rebuilds devices from the snapshot's config.json, not from argv,
// and the limiter is device CONFIG only: neither BlockState nor NetState
// serialises any limiter state, so a restore can gain or lose a limiter without
// touching anything the saved device state depends on. The restore rewrites
// (rewriteSnapConfigForRestore, patchSnapshotConfig) therefore set every
// limited device's rate_limiter_config to THIS host's flags. That matters
// because most boots are restores: a warm-pool create is a clone of a template
// snapshot, a /start is a stop-snap resume. Without it the flags would reach
// only cold boots, and a template built on a limited host would carry its
// caps into every clone on every host. With the flags off, a snapshot taken
// under a limit restores unlimited, so unsetting the flags is a working kill
// switch; a snapshot that never had one is left exactly as it was.
//
// Hot-plugged volume disks (vol_attach.go volAddDisk) take the same disk opts.

import (
	"fmt"
	"log"
	"os"
	"strconv"
	"strings"
	"sync"
)

const (
	envVMNetMbps  = "PT_VM_NET_MBPS"
	envVMDiskMBps = "PT_VM_DISK_MBPS"
	envVMDiskIOPS = "PT_VM_DISK_IOPS"

	// vmRateRefillMs is every bucket's refill_time: size is then a per-second
	// rate and the bucket's capacity one second of it.
	vmRateRefillMs = 1000

	// Above these a value is refused (OFF) rather than overflowing the byte
	// counts handed to CH. Each is far past anything a host can do.
	vmRateMaxNetMbps  = 1_000_000   // 1 Tb/s
	vmRateMaxDiskMBps = 1_000_000   // 1 TB/s
	vmRateMaxDiskIOPS = 100_000_000 // 100 M ops/s
)

// vmRateLimits is one host's per-sandbox caps. A zero field is no limit.
type vmRateLimits struct {
	NetMbps  uint64 // megabits/s, each direction
	DiskMBps uint64 // megabytes/s (10^6), each guest disk
	DiskIOPS uint64 // operations/s, each guest disk
}

// vmRateLimitsFromEnv reads the flags. Read on every boot and restore, so a
// change to host.env takes effect at the agent's next restart without anything
// cached in between.
//
// While fair sharing is active (vm_fairshare.go) the NIC bucket is the guest
// budget instead of PT_VM_NET_MBPS: the host's tc classes set each guest's
// rate, and its TX ceiling there is never above PT_VM_NET_MBPS.
func vmRateLimitsFromEnv() vmRateLimits {
	l := vmRateLimits{
		NetMbps:  vmRateEnv(envVMNetMbps, vmRateMaxNetMbps),
		DiskMBps: vmRateEnv(envVMDiskMBps, vmRateMaxDiskMBps),
		DiskIOPS: vmRateEnv(envVMDiskIOPS, vmRateMaxDiskIOPS),
	}
	if fs := fairShareCHNetMbps(); fs > 0 {
		l.NetMbps = fs
	}
	return l
}

// vmRateEnvWarned dedupes the bad-value log: a typo is said once, not per boot.
var vmRateEnvWarned sync.Map

func vmRateEnv(name string, max uint64) uint64 {
	raw := strings.TrimSpace(os.Getenv(name))
	if raw == "" {
		return 0
	}
	v, err := strconv.ParseUint(raw, 10, 64)
	if err != nil || v > max {
		if _, seen := vmRateEnvWarned.LoadOrStore(name+"="+raw, true); !seen {
			log.Printf("[host-agent] %s=%q is not a whole number in 0..%d: that limit is OFF", name, raw, max)
		}
		return 0
	}
	return v
}

func (l vmRateLimits) enabled() bool { return l.NetMbps > 0 || l.DiskMBps > 0 || l.DiskIOPS > 0 }

// netBytesPerSec is the NIC bucket size: megabits to bytes, decimal
// (1 Mb/s = 1,000,000 bits/s = 125,000 bytes/s).
func (l vmRateLimits) netBytesPerSec() uint64 { return l.NetMbps * 1_000_000 / 8 }

// diskBytesPerSec is a disk's bandwidth bucket size (1 MB/s = 1,000,000 B/s).
func (l vmRateLimits) diskBytesPerSec() uint64 { return l.DiskMBps * 1_000_000 }

// netOpts is appended to the --net spec; "" when the NIC is unlimited.
func (l vmRateLimits) netOpts() string {
	if l.NetMbps == 0 {
		return ""
	}
	return fmt.Sprintf(",bw_size=%d,bw_refill_time=%d", l.netBytesPerSec(), vmRateRefillMs)
}

// diskOpts is appended to each guest disk spec (--disk and add-disk); "" when
// disks are unlimited.
func (l vmRateLimits) diskOpts() string {
	var b strings.Builder
	if l.DiskMBps > 0 {
		fmt.Fprintf(&b, ",bw_size=%d,bw_refill_time=%d", l.diskBytesPerSec(), vmRateRefillMs)
	}
	if l.DiskIOPS > 0 {
		fmt.Fprintf(&b, ",ops_size=%d,ops_refill_time=%d", l.DiskIOPS, vmRateRefillMs)
	}
	return b.String()
}

// chNetSpec is startVMAt's --net value.
func chNetSpec(tapName, mac string, l vmRateLimits) string {
	return fmt.Sprintf("tap=%s,mac=%s", tapName, mac) + l.netOpts()
}

// withDiskRateLimits appends the disk opts to every spec in guestDisks. Only
// guest disks go through it; startVMAt appends the module disk afterwards.
func withDiskRateLimits(guestDisks []string, l vmRateLimits) []string {
	opts := l.diskOpts()
	if opts == "" {
		return guestDisks
	}
	out := make([]string, len(guestDisks))
	for i, s := range guestDisks {
		out[i] = s + opts
	}
	return out
}

// tokenBucketJSON is CH's TokenBucketConfig as config.json carries it, in the
// shape CH itself writes for a device booted with bw_size/ops_size.
func tokenBucketJSON(size uint64) map[string]any {
	return map[string]any{"size": size, "one_time_burst": 0, "refill_time": vmRateRefillMs}
}

// netRateLimiterJSON / diskRateLimiterJSON are CH's RateLimiterConfig
// (deny_unknown_fields: exactly bandwidth + ops), or nil for no limiter.
func (l vmRateLimits) netRateLimiterJSON() map[string]any {
	if l.NetMbps == 0 {
		return nil
	}
	return map[string]any{"bandwidth": tokenBucketJSON(l.netBytesPerSec()), "ops": nil}
}

func (l vmRateLimits) diskRateLimiterJSON() map[string]any {
	if l.DiskMBps == 0 && l.DiskIOPS == 0 {
		return nil
	}
	rl := map[string]any{"bandwidth": nil, "ops": nil}
	if l.DiskMBps > 0 {
		rl["bandwidth"] = tokenBucketJSON(l.diskBytesPerSec())
	}
	if l.DiskIOPS > 0 {
		rl["ops"] = tokenBucketJSON(l.DiskIOPS)
	}
	return rl
}

// applyVMRateLimitsToSnapConfig sets the NIC's and every guest disk's
// rate_limiter_config in a decoded CH config.json to l, and reports whether it
// set or lifted any limiter (for the restore log). Off lifts a limit the snapshot carries and adds nothing to
// a device without one. Skipped: the module disk (by serial), vhost-user
// devices (CH refuses a limiter on them) and a disk in a rate_limit_group (CH
// refuses both on one disk; the agent never makes groups).
func applyVMRateLimitsToSnapConfig(c map[string]any, l vmRateLimits) bool {
	touched := false
	set := func(dev map[string]any, rl map[string]any) {
		cur, has := dev["rate_limiter_config"]
		if rl == nil {
			if has && cur != nil {
				dev["rate_limiter_config"] = nil
				touched = true
			}
			return
		}
		dev["rate_limiter_config"] = rl
		touched = true
	}
	if nets, ok := c["net"].([]any); ok {
		rl := l.netRateLimiterJSON()
		for _, n := range nets {
			nm, _ := n.(map[string]any)
			if nm == nil || nm["vhost_user"] == true {
				continue
			}
			set(nm, rl)
		}
	}
	if disks, ok := c["disks"].([]any); ok {
		rl := l.diskRateLimiterJSON()
		for _, d := range disks {
			dm, _ := d.(map[string]any)
			if dm == nil || dm["vhost_user"] == true || dm["serial"] == guestKmodSerial {
				continue
			}
			if g, _ := dm["rate_limit_group"].(string); g != "" {
				continue
			}
			set(dm, rl)
		}
	}
	return touched
}
