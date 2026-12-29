package main

// One sandbox's own disk limits and NIC cap, from its org (control plane: the
// org's vmDiskMBps / vmDiskIOPS, orgDiskLimits, and vmNetMbps, orgNetMbps, in
// apps/api/src/config.ts).
//
// The host's PT_VM_DISK_MBPS / PT_VM_DISK_IOPS (vm_ratelimit.go) cap every
// guest disk on the host the same: prod runs 200 MB/s and 10000 IOPS, so a
// 256 MB write + sync in a guest measured 345-386 MB/s (one full 200 MB bucket
// plus 200 MB/s refill) on NVMe that does several GB/s. An org given its own
// numbers gets them in place of the host's, higher or lower, on every guest
// disk of its sandboxes: the root disk, each volume and the scratch disk, at
// cold boot (startVMAt), on every restore (rewriteSnapConfigForRestore,
// patchSnapshotConfig) and on a hot-plugged volume (volAddDisk).
//
// Wire: every command that brings a VM up (vmLifecycleOps) may carry
//
//	"diskLimits": {"mbps": <MB/s>, "iops": <ops/s>}
//	"netLimits":  {"mbps": <Mb/s each way>}
//
// in its payload, keyed by the payload's sandboxId (the VM being brought up:
// for a clone, the new sandbox). A field that is absent, 0 or not a whole
// number in range keeps the host's own value for that field, so 0 never means
// unlimited through this path. A lifecycle command WITHOUT either object
// forgets any override the sandbox had, so the VM it brings up gets the host
// flags exactly as before this existed.
//
// The NIC (netLimits). The org's Mb/s replaces PT_VM_NET_MBPS as the size of
// the guest NIC's CH token bucket (one per direction, vm_ratelimit.go), at cold
// boot and in every restore rewrite, exactly where the host's own value goes.
// It is clamped to orgNetMbpsMin..orgNetMbpsMax. It is the bucket of both
// directions, as the host's is: raising it raises what the guest may send too,
// on purpose (one number, like PT_VM_NET_MBPS; floodguard.go's packet guards
// are per sandbox and unchanged). While fair sharing is active
// (PT_NET_FAIR_LINK_MBPS, vm_fairshare.go) CH's bucket is the guest budget and
// the host's tc classes set each guest's rate, and those already let one guest
// download at the whole budget: an org cap there can only lower the bucket,
// never raise it past the budget.
//
// Host-wide fairness without fair sharing. Each guest's bucket is its own, so
// an org cap is a per-sandbox ceiling, not a share: k of the org's sandboxes
// moving data at once can ask for k x its Mb/s, and past the uplink they
// share it with every other guest and the host's own traffic through TCP, as
// k guests at the host's cap already do. A host of link L Mb/s carries
// floor(0.85 x L / cap) such sandboxes at full rate together before they
// contend (0.85: the share fair sharing gives guests). Prod us-east 2026-12-27:
// the OVH host's link is 1 Gb/s and its PT_VM_NET_MBPS 850, so a cap of 1000
// lets one guest reach the link's goodput instead of 850 and a second one at
// full rate already contends; a cap above the link buys nothing there.
//
// Compatibility: a control plane that predates this sends neither field (host
// flags, as today); a host that predates it ignores both (host flags), and one
// that predates the NIC field ignores netLimits (the host's NIC).
//
// The override is kept in memory and in a root-only store outside every jail,
// <data>/disk-limits/<id>.json (dir 0700, file 0600, owned by the agent),
// so a host agent that restarted still gives a hot-plugged volume and a
// baseline re-run the org's numbers, and the vold child (another process)
// reads them. Never in the jail: chownJailForCH hands vms/<id> to the Cloud
// Hypervisor user before each launch, and a file there could be planted. A
// stored file not owned by the agent, writable by group or other, or not a
// regular file is ignored, and every value is clamped to the control plane's
// caps (1..orgDiskMBpsMax MB/s, 1..orgDiskIOPSMax IOPS, orgNetMbpsMin..orgNetMbpsMax
// Mb/s) whatever its source.
// Only noteSandboxDiskLimits writes it, under the same lock that forget takes,
// so a forgotten override is never written back.

import (
	"bytes"
	"encoding/json"
	"io"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"
)

const (
	// The control plane's clamps (apps/api/src/config.ts ORG_VM_DISK_*_MAX):
	// the most an org's own disk limits may be, here as on the control plane.
	orgDiskMBpsMax = 5000
	orgDiskIOPSMax = 500_000
	// ORG_VM_NET_MBPS_MIN / _MAX: an org's own NIC cap, Mb/s each way.
	orgNetMbpsMin = 100
	orgNetMbpsMax = 10_000
)

// diskLimitOverride is one sandbox's own numbers: its disks' and its NIC's.
// A zero field keeps the host's value for that field.
type diskLimitOverride struct {
	MBps uint64 `json:"mbps"`
	IOPS uint64 `json:"iops"`
	// NetMbps is the org's NIC cap (the payload's netLimits.mbps), Mb/s each way.
	NetMbps uint64 `json:"netMbps,omitempty"`
}

// hasDisk: the override sets a disk field (the guest guard and the burst follow the disk rates).
func (o diskLimitOverride) hasDisk() bool { return o.MBps > 0 || o.IOPS > 0 }

var (
	// diskLimitsMu guards diskLimitsMem and every read and write of the store.
	diskLimitsMu  sync.Mutex
	diskLimitsMem = map[string]diskLimitOverride{}
	// diskLimitsOwner is the uid a stored file must belong to: the agent's own
	// (root on a host). A test seam.
	diskLimitsOwner = os.Geteuid
)

// diskLimitsDir is the root-only store, outside every jail.
func diskLimitsDir() string { return filepath.Join(dataRoot, "disk-limits") }

// diskLimitsFile is one sandbox's stored override, or "" for an id that is
// not a plain file name.
func diskLimitsFile(id string) string {
	if id == "" || id != filepath.Base(id) || id == "." || id == ".." {
		return ""
	}
	return filepath.Join(diskLimitsDir(), id+".json")
}

// trustedByAgent: a regular file or directory owned by the agent and not
// writable by group or other (lstat: a symlink is refused).
func trustedByAgent(path string, dir bool) bool {
	fi, err := os.Lstat(path)
	if err != nil || (dir && !fi.IsDir()) || (!dir && !fi.Mode().IsRegular()) || fi.Mode().Perm()&0o022 != 0 {
		return false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	return ok && int(st.Uid) == diskLimitsOwner()
}

// writeDiskLimitsFileLocked stores o for id. Caller holds diskLimitsMu.
func writeDiskLimitsFileLocked(id string, o diskLimitOverride) {
	p := diskLimitsFile(id)
	if p == "" {
		return
	}
	dir := diskLimitsDir()
	if err := os.MkdirAll(dir, 0o700); err != nil || os.Chmod(dir, 0o700) != nil || !trustedByAgent(dir, true) {
		log.Printf("[host-agent] %s: disk limits store %s unusable (%v): kept in memory only", id, dir, err)
		return
	}
	b, _ := json.Marshal(o)
	tmp, err := os.CreateTemp(dir, id+".*.tmp")
	if err != nil {
		log.Printf("[host-agent] %s: keep disk limits: %v", id, err)
		return
	}
	_, werr := tmp.Write(b)
	cerr := tmp.Close()
	if werr != nil || cerr != nil || os.Chmod(tmp.Name(), 0o600) != nil || os.Rename(tmp.Name(), p) != nil {
		_ = os.Remove(tmp.Name())
		log.Printf("[host-agent] %s: keep disk limits: write %v close %v", id, werr, cerr)
	}
}

// removeDiskLimitsFileLocked drops id's stored override. Caller holds diskLimitsMu.
func removeDiskLimitsFileLocked(id string) {
	if p := diskLimitsFile(id); p != "" {
		if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
			log.Printf("[host-agent] %s: drop disk limits: %v", id, err)
		}
	}
}

// readDiskLimitsFile is the stored override, if the store and the file are
// the agent's own; values are clamped to the control plane's caps.
func readDiskLimitsFile(id string) (diskLimitOverride, bool) {
	p := diskLimitsFile(id)
	if p == "" || !trustedByAgent(diskLimitsDir(), true) {
		return diskLimitOverride{}, false
	}
	// Open without following a symlink, then judge the file that was opened
	// (fstat on the descriptor), so nothing can swap the path between the
	// check and the read.
	f, err := os.OpenFile(p, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		if !os.IsNotExist(err) {
			log.Printf("[host-agent] %s: ignoring %s: %v", id, p, err)
		}
		return diskLimitOverride{}, false
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return diskLimitOverride{}, false
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !fi.Mode().IsRegular() || fi.Mode().Perm()&0o022 != 0 || !ok || int(st.Uid) != diskLimitsOwner() {
		log.Printf("[host-agent] %s: ignoring %s: not a regular file of the agent's, or writable by others", id, p)
		return diskLimitOverride{}, false
	}
	b, err := io.ReadAll(io.LimitReader(f, 4096))
	if err != nil {
		return diskLimitOverride{}, false
	}
	return parseDiskLimits(b)
}

// sandboxDiskOverride is the sandbox's override: memory first, else the store
// (a host agent that restarted). Read and memoized under the lock forget
// takes, so a forgotten override does not come back.
func sandboxDiskOverride(id string) (diskLimitOverride, bool) {
	diskLimitsMu.Lock()
	defer diskLimitsMu.Unlock()
	if o, ok := diskLimitsMem[id]; ok {
		return o, true
	}
	o, ok := readDiskLimitsFile(id)
	if ok {
		diskLimitsMem[id] = o
	}
	return o, ok
}

// limitFields decodes a limits object into its raw fields; nil when it is
// absent, null or not an object.
func limitFields(raw json.RawMessage) map[string]json.RawMessage {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil
	}
	return m
}

// limitField is one whole-number field of a limits object: 0 when it is
// absent, 0, negative or not a whole number; clamped to max above it.
func limitField(m map[string]json.RawMessage, k string, max uint64) uint64 {
	t := string(bytes.TrimSpace(m[k]))
	if t == "" || t[0] == '-' {
		return 0
	}
	v, err := strconv.ParseUint(t, 10, 64)
	if err != nil {
		if ne, ok := err.(*strconv.NumError); ok && ne.Err == strconv.ErrRange {
			return max // a whole number past uint64
		}
		return 0
	}
	if v > max { // the package has an int min of its own
		return max
	}
	return v
}

// clampNetMbps holds an org NIC cap to the control plane's range; 0 stays 0
// (the host's value).
func clampNetMbps(v uint64) uint64 {
	switch {
	case v == 0:
		return 0
	case v < orgNetMbpsMin:
		return orgNetMbpsMin
	case v > orgNetMbpsMax:
		return orgNetMbpsMax
	}
	return v
}

// parseDiskLimits reads a stored override: a diskLimits object plus the NIC's
// netMbps. A field that is absent, 0 or not a whole number keeps the host's
// value; one outside the control plane's range is clamped into it. ok is false
// when it is absent, null, malformed, or carries no usable field.
func parseDiskLimits(raw json.RawMessage) (diskLimitOverride, bool) {
	m := limitFields(raw)
	if m == nil {
		return diskLimitOverride{}, false
	}
	o := diskLimitOverride{
		MBps:    limitField(m, "mbps", orgDiskMBpsMax),
		IOPS:    limitField(m, "iops", orgDiskIOPSMax),
		NetMbps: clampNetMbps(limitField(m, "netMbps", orgNetMbpsMax)),
	}
	return o, o.hasDisk() || o.NetMbps > 0
}

// parseVMLimits reads a lifecycle payload's diskLimits and netLimits objects
// into one override, each field as parseDiskLimits reads it.
func parseVMLimits(disk, net json.RawMessage) (diskLimitOverride, bool) {
	var o diskLimitOverride
	if m := limitFields(disk); m != nil {
		o.MBps = limitField(m, "mbps", orgDiskMBpsMax)
		o.IOPS = limitField(m, "iops", orgDiskIOPSMax)
	}
	if m := limitFields(net); m != nil {
		o.NetMbps = clampNetMbps(limitField(m, "mbps", orgNetMbpsMax))
	}
	return o, o.hasDisk() || o.NetMbps > 0
}

// noteSandboxDiskLimits records (or forgets) the disk limits and NIC cap a
// lifecycle command carries, before the command runs. fallbackID is the
// command's sandbox_id, used when the payload names none.
func noteSandboxDiskLimits(op, fallbackID string, payload json.RawMessage) {
	var p struct {
		SandboxID  string          `json:"sandboxId"`
		DiskLimits json.RawMessage `json:"diskLimits"`
		NetLimits  json.RawMessage `json:"netLimits"`
	}
	_ = json.Unmarshal(payload, &p)
	id := p.SandboxID
	if id == "" {
		id = fallbackID
	}
	if id == "" {
		return
	}
	o, ok := parseVMLimits(p.DiskLimits, p.NetLimits)
	if !ok {
		forgetSandboxDiskLimits(id)
		return
	}
	diskLimitsMu.Lock()
	diskLimitsMem[id] = o
	writeDiskLimitsFileLocked(id, o)
	diskLimitsMu.Unlock()
	log.Printf("[host-agent] %s %s: org limits disk %d MB/s %d IOPS, net %d Mb/s in place of the host's (0 = the host's value)", id, op, o.MBps, o.IOPS, o.NetMbps)
}

// forgetSandboxDiskLimits drops a sandbox's override from memory, the store
// and the vold cache.
func forgetSandboxDiskLimits(id string) {
	diskLimitsMu.Lock()
	delete(diskLimitsMem, id)
	removeDiskLimitsFileLocked(id)
	diskLimitsMu.Unlock()
	voldDiskBpsForget(id)
}

// vmRateLimitsFor is this host's limits for one sandbox: the host flags, with
// the sandbox's own numbers in place of the fields it sets, and the host's
// PT_VM_DISK_BURST_S over the disk rates. The NIC takes the sandbox's own cap
// while fair sharing is off (fairShareCHNetMbps 0); with it on, CH's bucket is
// the guest budget and the tc classes set the rate, so an org cap only lowers it.
func vmRateLimitsFor(sandboxID string) vmRateLimits {
	l := vmRateLimitsFromEnv()
	if isBuildVM(sandboxID) {
		l.DiskMBps, l.DiskIOPS = buildVMDiskMBps, buildVMDiskIOPS
	}
	if o, ok := sandboxDiskOverride(sandboxID); ok {
		if o.MBps > 0 {
			l.DiskMBps = o.MBps
		}
		if o.IOPS > 0 {
			l.DiskIOPS = o.IOPS
		}
		// The burst follows the disk rates in force: an org rate on a host
		// with no disk rate of its own deepens its buckets too.
		l.DiskBurstS = l.diskBurstFromEnv()
		if o.NetMbps > 0 && (fairShareCHNetMbps() == 0 || o.NetMbps < l.NetMbps) {
			l.NetMbps = o.NetMbps
		}
	}
	return l
}

// voldGuestDiskBps is one sandbox's guest disk rate for vold's backpressure
// (vold.Config.GuestDiskBpsFor): the org's own MB/s from the store, or 0
// (vold then uses the host's). vold runs as a child process, so it reads the
// store, not the host agent's memory; an answer is reused for voldDiskBpsTTL.
// The cache drops answers past their TTL every minute and is emptied past
// voldDiskBpsMax entries, so sandboxes gone from the host do not stay.
func voldGuestDiskBps(sandboxID string) int64 {
	now := time.Now()
	voldDiskBpsMu.Lock()
	if c, ok := voldDiskBps[sandboxID]; ok && now.Sub(c.at) < voldDiskBpsTTL {
		voldDiskBpsMu.Unlock()
		return c.bps
	}
	voldDiskBpsMu.Unlock()
	var bps int64
	if o, ok := readDiskLimitsFile(sandboxID); ok && o.MBps > 0 {
		bps = int64(o.MBps) * 1_000_000
	}
	voldDiskBpsMu.Lock()
	defer voldDiskBpsMu.Unlock()
	if now.Sub(voldDiskBpsSwept) >= voldDiskBpsSweepEvery || len(voldDiskBps) >= voldDiskBpsMax {
		for id, c := range voldDiskBps {
			if now.Sub(c.at) >= voldDiskBpsTTL {
				delete(voldDiskBps, id)
			}
		}
		if len(voldDiskBps) >= voldDiskBpsMax {
			voldDiskBps = map[string]voldDiskBpsAt{}
		}
		voldDiskBpsSwept = now
	}
	voldDiskBps[sandboxID] = voldDiskBpsAt{bps: bps, at: now}
	return bps
}

// voldDiskBpsForget drops one sandbox's cached answer.
func voldDiskBpsForget(id string) {
	voldDiskBpsMu.Lock()
	delete(voldDiskBps, id)
	voldDiskBpsMu.Unlock()
}

const (
	voldDiskBpsTTL        = 10 * time.Second
	voldDiskBpsSweepEvery = time.Minute
	voldDiskBpsMax        = 4096
)

type voldDiskBpsAt struct {
	bps int64
	at  time.Time
}

var (
	voldDiskBpsMu    sync.Mutex
	voldDiskBps      = map[string]voldDiskBpsAt{}
	voldDiskBpsSwept time.Time
)
