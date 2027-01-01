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
//	PT_VM_DISK_BURST_S  seconds of the two disk rates a quiet disk may
//	                    save up and then spend at the device's full speed
//
// Unset, empty or 0 is OFF, and with all three off every CH argument is
// byte-for-byte what it was before this existed. A value that is not a whole
// number in range is OFF too, and logged once.
//
// How CH applies them (v52.0, the version infra/ch pins):
//   - --net/--disk take bw_size=<bytes>,bw_refill_time=<ms> and
//     ops_size=<ops>,ops_refill_time=<ms>. CH refills a bucket continuously,
//     size/refill_time per unit of time, up to size. The NIC bucket refills
//     over 1000 ms, so its size is the per-second rate and a full bucket is a
//     burst of at most one second. The disk buckets do too unless
//     PT_VM_DISK_BURST_S is set (below).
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
//
// Bursting (PT_VM_DISK_BURST_S=N). A one-second bucket makes the cap a
// ceiling at every instant: a sandbox that reads 300 MB once a minute waits
// 1.5 s for it although the disk sat idle the other 59. With N set, each disk
// bucket holds N seconds of its rate and refills over N seconds: the refill
// rate, so the sustained ceiling and what a writer that never stops gets, is
// exactly PT_VM_DISK_MBPS / PT_VM_DISK_IOPS as before, but a disk that was
// quiet can spend up to N seconds' worth (N x 200 MB at 200 MB/s) at the
// device's own speed first. Noisy-neighbour protection holds: over any
// window of T seconds one disk moves at most (N + T) seconds of its rate, so
// a sandbox that saturates its disk for good is back at the sustained rate
// after the first N seconds. A bucket starts full, so a fresh boot or restore
// begins with its burst (the cold page-in that boots are made of).
//
// Why a capped disk stalls ~100 ms, and why a shorter refill_time does not
// help. When a bucket runs dry CH blocks the whole device and arms a timer
// whose length is a constant, not the bucket's refill_time
// (rate_limiter/src/lib.rs REFILL_TIMER_INTERVAL_MS = 100 in v52.0). A disk
// held at its cap therefore moves in 100 ms pulses, and any request that
// lands while it is blocked (an fsync behind a bulk write) waits up to
// 100 ms. Shrinking refill_time and size together leaves the rate the same
// but the wait still 100 ms; a bucket smaller than 100 ms of its rate would
// also lose throughput, since each wake-up can only spend what the bucket
// holds. The cure is a deeper bucket (bursting) or a higher sustained rate,
// so that ordinary work does not empty it.
//
// Only the disk buckets: the NIC's stays one second. Everything that sizes
// itself to the disk rate (guest_writeback.go dirty limits, pt-guard's
// PT_GUARD_DISK_BPS, vold's backpressure floor) keeps the SUSTAINED rate, the
// pace a long write is drained at. Unset, 0 or 1 is today's one-second bucket,
// byte for byte; over vmRateMaxDiskBurstS is refused (OFF, logged once).

import (
	"fmt"
	"log"
	"os"
	"strconv"
	"strings"
	"sync"
)

const (
	envVMNetMbps    = "PT_VM_NET_MBPS"
	envVMDiskMBps   = "PT_VM_DISK_MBPS"
	envVMDiskIOPS   = "PT_VM_DISK_IOPS"
	envVMDiskBurstS = "PT_VM_DISK_BURST_S"

	// vmRateRefillMs is every bucket's refill_time: size is then a per-second
	// rate and the bucket's capacity one second of it.
	vmRateRefillMs = 1000

	// Above these a value is refused (OFF) rather than overflowing the byte
	// counts handed to CH. Each is far past anything a host can do.
	vmRateMaxNetMbps  = 1_000_000   // 1 Tb/s
	vmRateMaxDiskMBps = 1_000_000   // 1 TB/s
	vmRateMaxDiskIOPS = 100_000_000 // 100 M ops/s
	// An hour of saved-up rate is far past any useful burst; the byte count
	// it gives (1 TB/s x 3600 s) still fits a uint64.
	vmRateMaxDiskBurstS = 3600
)

// vmRateLimits is one host's per-sandbox caps. A zero field is no limit.
type vmRateLimits struct {
	NetMbps  uint64 // megabits/s, each direction
	DiskMBps uint64 // megabytes/s (10^6), each guest disk
	DiskIOPS uint64 // operations/s, each guest disk
	// DiskBurstS is how many seconds of each disk rate a disk's buckets hold
	// (and refill over). 0 and 1 are the same one-second bucket.
	DiskBurstS uint64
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
	l.DiskBurstS = l.diskBurstFromEnv()
	if fs := fairShareCHNetMbps(); fs > 0 {
		l.NetMbps = fs
	}
	return l
}

// diskBurstFromEnv is PT_VM_DISK_BURST_S for these disk rates: 0 without a
// disk rate (there is no bucket to deepen) and for 0 or 1 (the one-second
// bucket).
func (l vmRateLimits) diskBurstFromEnv() uint64 {
	if l.DiskMBps == 0 && l.DiskIOPS == 0 {
		return 0
	}
	if b := vmRateEnv(envVMDiskBurstS, vmRateMaxDiskBurstS); b > 1 {
		return b
	}
	return 0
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

// diskBurst is the disk buckets' depth in seconds of their rate (at least 1).
func (l vmRateLimits) diskBurst() uint64 { return max(l.DiskBurstS, 1) }

// diskRefillMs is the disk buckets' refill_time: size/refill_time is the rate.
func (l vmRateLimits) diskRefillMs() uint64 { return l.diskBurst() * vmRateRefillMs }

// diskBucketBytes / diskBucketOps are the disk buckets' sizes: the burst a
// full bucket allows.
func (l vmRateLimits) diskBucketBytes() uint64 { return l.diskBytesPerSec() * l.diskBurst() }
func (l vmRateLimits) diskBucketOps() uint64   { return l.DiskIOPS * l.diskBurst() }

// String is the limits for the boot and restore logs.
func (l vmRateLimits) String() string {
	return fmt.Sprintf("net=%d Mb/s disk=%d MB/s %d IOPS burst=%ds (0 = unlimited)", l.NetMbps, l.DiskMBps, l.DiskIOPS, l.diskBurst())
}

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
		fmt.Fprintf(&b, ",bw_size=%d,bw_refill_time=%d", l.diskBucketBytes(), l.diskRefillMs())
	}
	if l.DiskIOPS > 0 {
		fmt.Fprintf(&b, ",ops_size=%d,ops_refill_time=%d", l.diskBucketOps(), l.diskRefillMs())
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
func tokenBucketJSON(size, refillMs uint64) map[string]any {
	return map[string]any{"size": size, "one_time_burst": 0, "refill_time": refillMs}
}

// netRateLimiterJSON / diskRateLimiterJSON are CH's RateLimiterConfig
// (deny_unknown_fields: exactly bandwidth + ops), or nil for no limiter.
func (l vmRateLimits) netRateLimiterJSON() map[string]any {
	if l.NetMbps == 0 {
		return nil
	}
	return map[string]any{"bandwidth": tokenBucketJSON(l.netBytesPerSec(), vmRateRefillMs), "ops": nil}
}

func (l vmRateLimits) diskRateLimiterJSON() map[string]any {
	if l.DiskMBps == 0 && l.DiskIOPS == 0 {
		return nil
	}
	rl := map[string]any{"bandwidth": nil, "ops": nil}
	if l.DiskMBps > 0 {
		rl["bandwidth"] = tokenBucketJSON(l.diskBucketBytes(), l.diskRefillMs())
	}
	if l.DiskIOPS > 0 {
		rl["ops"] = tokenBucketJSON(l.diskBucketOps(), l.diskRefillMs())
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
