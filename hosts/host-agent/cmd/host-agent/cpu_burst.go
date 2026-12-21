package main

// BURST vCPUs: a VM that runs more vCPUs (its threads) than its size (its
// charge, the cpu the control plane placed and bills). The control plane's
// limits.org_overrides[org].sandboxBurstVcpus restores an org's sandbox from a
// capture taken at that many vCPUs and names them on the restore (cpuMax), while
// placement, pools and billing count the cpu its row says. Its scope is
//
//	CPUWeight = cpu x 100       its charge: under contention it gets exactly the
//	                            share of a VM of its size, never more
//	CPUQuota  = cpuMax x 100%   its threads: with idle cores it may use up to that many
//
// The weight covers the whole VM. CFS splits a group's weight across the CPUs
// its threads run on, so four busy vCPUs of a 1 vCPU burst VM each compete with
// a quarter of one vCPU's weight, and the VM as a whole with one vCPU's
// (cgroup.go records why the quota exists: an uncapped VM took idle cores its
// peers then had to win back; the weight is what bounds it under contention).
//
// Where the threads come from: a capture holds its vCPU count (CH restores the
// guest it saved), so the burst is a property of the IMAGE, and the cap is
// never above the vCPUs the image restores with (snapshotBootVcpus). Paths:
//
//   - restore_clone: the payload's cpuMax, at most the capture's vCPUs.
//   - stop with memory: stop-meta.json keeps cpu_max; the resume and a memory
//     clone of the stopped sandbox restore it, at most the image's vCPUs.
//   - a cold boot of a create that asks for it (sandbox.create cpuMax, the
//     same grant): it boots with that many vCPUs, at most burstMaxVcpus and the
//     host's own CPUs (coldBurstFloor). Every other cold boot (a disk-only
//     stop, a user snapshot, a resize's restart) boots at its charge.
//   - a live resize keeps the burst: N is the VM's burst FLOOR, kept in the
//     record whatever its charge. Resized to c it runs max(c, N) vCPUs,
//     weighted as c (live_resize.go), so it never drops below the N it booted
//     with, also after a resize to N or past it and back. A revoked grant
//     changes new creates and later cold boots the control plane makes; a
//     running or stopped sandbox keeps its floor (its record, its stop meta)
//     until it is deleted.
//   - an agent restart: the record below gives an adopted VM its charge back.
//     Without it CH's own count (its threads) would become its charge, and its
//     next memory stop would weigh it at its threads.
//
// The record lives in burstRecordDir: root's, 0700, outside every jail (a jail
// belongs to the CH user, and a record there could raise its own charge). It is
// written before the launch; a burst whose record cannot be written does not
// happen (the VM is capped at its charge), as restore_cpu_headroom.go does.
//
// An agent without this file ignores cpuMax and caps the VM at its charge: a
// burst capture restored on it is its threads sharing its charge's cores.

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
)

// burstMaxVcpus is the most threads a burst VM may have, whatever a command
// asks for: the control plane's SANDBOX_BURST_VCPUS_MAX.
const burstMaxVcpus = 8

// cpuBurstWireVersion is advertised at register as metadata.cpuBurstV: this
// agent honours restore_clone's cpuMax (the control plane sends burst captures
// only to a host that says so).
const cpuBurstWireVersion = 1

// diskCloneRamWireVersion is advertised at register as metadata.diskCloneRamV:
// this agent boots a disk-only snapshot's clone at the sandbox.clone command's
// ramMb (restoreVM). The control plane names it for a copy of a burst RAM
// sandbox, which then boots at the RAM its source asked for, not the burst RAM
// the snapshot recorded.
const diskCloneRamWireVersion = 1

// vmCPUMax: sandboxID -> the VM's burst floor N: the vCPUs it keeps whatever
// its charge. It runs max(charge, N). Held from a burst launch until the VM's
// next launch without one (or its delete), through live resizes.
var vmCPUMax sync.Map

// burstAsk: sandboxID -> the vCPUs its create asked a cold boot for
// (sandbox.create cpuMax), held only while that create runs.
var burstAsk sync.Map

// noteBurstAsk records (cpuMax > 0) or forgets a create's burst ask.
func noteBurstAsk(sandboxID string, cpuMax int) {
	if cpuMax > 0 {
		burstAsk.Store(sandboxID, cpuMax)
	} else {
		burstAsk.Delete(sandboxID)
	}
}

// burstAskFor is the burst a running create asked for (0: none).
func burstAskFor(sandboxID string) int {
	if v, ok := burstAsk.Load(sandboxID); ok {
		n, _ := v.(int)
		return n
	}
	return 0
}

// burstHostCPUs is this host's CPU count, a cold boot's ceiling (a test seam).
var burstHostCPUs = runtime.NumCPU

// coldBurstFloor is the burst floor a cold boot asked for (its create's, a
// resize restart's or a disk-only stop's cpuMax) gets: at most burstMaxVcpus
// and the host's own CPUs; 0 (none) with GPUs or no ask. The boot runs
// max(cpu, floor) vCPUs (setVMBurst).
func coldBurstFloor(ask, gpus, hostCPUs int) int {
	if gpus > 0 || ask <= 0 {
		return 0
	}
	return min(min(ask, hostCPUs), burstMaxVcpus)
}

// burstRecordDir holds one record per burst VM, named by sandbox: "<cpu> <cpuMax>".
func burstRecordDir() string { return filepath.Join(dataRoot, "cpu-burst") }

func burstRecordPath(sandboxID string) string {
	return filepath.Join(burstRecordDir(), filepath.Base(sandboxID))
}

// burstThreads is the cap a launch of a VM charged cpu may have when asked for
// cpuMax threads and its image restores with imageVcpus (0: not known, which
// allows no burst): cpu when it does not burst.
func burstThreads(cpu, cpuMax, imageVcpus int) int {
	n := min(min(cpuMax, imageVcpus), burstMaxVcpus)
	if cpu <= 0 || n <= cpu {
		return cpu
	}
	return n
}

// setVMCPUMax records a launch's threads (cpuMax) beside its charge (cpu)
// before it, and returns the cap its scope gets. cpuMax at or below cpu (or no
// charge) means the launch does not burst: any earlier record is cleared. A
// record that cannot be written leaves the VM capped at its charge.
func setVMCPUMax(sandboxID string, cpu, cpuMax int) int {
	if cpu <= 0 || min(cpuMax, burstMaxVcpus) <= cpu {
		clearVMCPUMax(sandboxID)
		return cpu
	}
	return setVMBurst(sandboxID, cpu, cpuMax)
}

// setVMBurst records a VM's charge (cpu) and its burst floor (at most
// burstMaxVcpus; at or below cpu is kept too: a VM resized up to its floor
// keeps it for a later resize down), and returns its vCPUs, max(cpu, floor).
// No floor clears the record. A record that cannot be written leaves the VM
// with no floor: capped at its charge.
func setVMBurst(sandboxID string, cpu, floor int) int {
	floor = min(floor, burstMaxVcpus)
	if cpu <= 0 || floor <= 0 {
		clearVMCPUMax(sandboxID)
		return max(cpu, 0)
	}
	if err := writeBurstRecord(sandboxID, cpu, floor); err != nil {
		log.Printf("[host-agent] %s cpu-burst not applied (record: %v): capped at its %d vCPU", sandboxID, err, cpu)
		clearVMCPUMax(sandboxID)
		return cpu
	}
	vmCPUMax.Store(sandboxID, floor)
	return max(cpu, floor)
}

// restoreBurst sets the burst of a VM restored from a memory image with
// imageVcpus vCPUs, charged cpu, whose restore asked for floor (a burst
// capture's cpuMax, or a stopped burst VM's stop meta): never above the image's
// vCPUs. No ask clears any earlier burst. Returns the scope's cap.
func restoreBurst(sandboxID string, cpu, floor, imageVcpus int) int {
	if floor <= 0 {
		clearVMCPUMax(sandboxID)
		return cpu
	}
	return setVMBurst(sandboxID, cpu, min(floor, imageVcpus))
}

// burstFloorFor is the VM's burst floor, 0 when it has none.
func burstFloorFor(sandboxID string) int {
	if v, ok := vmCPUMax.Load(sandboxID); ok {
		n, _ := v.(int)
		return n
	}
	return 0
}

// clearVMCPUMax forgets a VM's burst: its record and the in-memory cap.
func clearVMCPUMax(sandboxID string) {
	vmCPUMax.Delete(sandboxID)
	if sandboxID == "" {
		return
	}
	if err := os.Remove(burstRecordPath(sandboxID)); err != nil && !os.IsNotExist(err) {
		log.Printf("[host-agent] %s cpu-burst: remove record: %v", sandboxID, err)
	}
}

func writeBurstRecord(sandboxID string, cpu, cpuMax int) error {
	if sandboxID == "" || filepath.Base(sandboxID) != sandboxID || strings.HasPrefix(sandboxID, ".") {
		return fmt.Errorf("bad sandbox id %q", sandboxID)
	}
	d := burstRecordDir()
	if err := os.MkdirAll(d, 0o700); err != nil {
		return err
	}
	st, err := os.Lstat(d)
	if err != nil {
		return err
	}
	if !st.IsDir() {
		return fmt.Errorf("%s is not a directory", d)
	}
	if st.Mode().Perm() != 0o700 {
		if err := os.Chmod(d, 0o700); err != nil {
			return err
		}
	}
	tmp := burstRecordPath(sandboxID) + ".tmp"
	if err := os.WriteFile(tmp, []byte(fmt.Sprintf("%d %d\n", cpu, cpuMax)), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, burstRecordPath(sandboxID))
}

// readBurstRecord is a VM's record: its charge and threads; ok false when it
// has none or it does not parse.
func readBurstRecord(sandboxID string) (cpu, cpuMax int, ok bool) {
	b, err := os.ReadFile(burstRecordPath(sandboxID))
	if err != nil {
		return 0, 0, false
	}
	f := strings.Fields(string(b))
	if len(f) != 2 {
		return 0, 0, false
	}
	c, e1 := strconv.Atoi(f[0])
	m, e2 := strconv.Atoi(f[1])
	if e1 != nil || e2 != nil || c < 1 || m < 1 || m > burstMaxVcpus {
		return 0, 0, false
	}
	return c, m, true
}

// vmCPUMaxFor is the VM's cap in vCPUs: its threads while it bursts, else its
// charge.
func vmCPUMaxFor(sandboxID string, cpu int) int {
	if v, ok := vmCPUMax.Load(sandboxID); ok {
		if n, _ := v.(int); n > cpu {
			return n
		}
	}
	return cpu
}

// stopMetaCPUMax is what a stop records for its resume: the VM's burst floor
// (also at or below its charge), else 0 (the field is left out).
func stopMetaCPUMax(sandboxID string, cpu int) int {
	return burstFloorFor(sandboxID)
}

// adoptedCPU is the charge a restarted agent records for a VM it adopts with
// vcpus vCPUs (CH's own count). A VM with a record charged at most its vCPUs
// keeps that charge and its burst floor (at most its vCPUs). Anything else is
// recorded at vcpus, as before; a record that does not describe the VM (a
// charge above its vCPUs) is dropped.
func adoptedCPU(sandboxID string, vcpus int) int {
	cpu, floor, ok := readBurstRecord(sandboxID)
	if !ok || cpu > vcpus {
		if ok {
			clearVMCPUMax(sandboxID)
		}
		return vcpus
	}
	vmCPUMax.Store(sandboxID, min(floor, vcpus))
	log.Printf("[host-agent] %s adopted as a burst VM: %d vCPUs charged as %d (floor %d)", sandboxID, vcpus, cpu, min(floor, vcpus))
	return cpu
}

// burstCaptureNames are the burst captures of the template capture `name` under
// root: `<name>-vcpu<N>`, `<name>-vcpu<N>-ram<M>` and `<name>-ram<M>` (the
// control plane's seedBaker.ts burstSnapshotName: an org's burst vCPUs, its
// burst RAM, or both, in one image).
func burstCaptureNames(root, name string) []string {
	ents, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	var out []string
	for _, e := range ents {
		n, ok := strings.CutPrefix(e.Name(), name+"-")
		if !ok || !e.IsDir() {
			continue
		}
		if burstCaptureSuffix(n) {
			out = append(out, e.Name())
		}
	}
	return out
}

// burstCaptureSuffix reports whether s (what follows "<name>-") names a burst
// capture: "vcpu<N>", "vcpu<N>-ram<M>" or "ram<M>", each a whole number.
func burstCaptureSuffix(s string) bool {
	if v, ok := strings.CutPrefix(s, "vcpu"); ok {
		num, ram, hasRAM := strings.Cut(v, "-ram")
		return wholeNumber(num) && (!hasRAM || wholeNumber(ram))
	}
	if m, ok := strings.CutPrefix(s, "ram"); ok {
		return wholeNumber(m)
	}
	return false
}

// wholeNumber reports whether s is one or more decimal digits.
func wholeNumber(s string) bool {
	if s == "" || strings.Trim(s, "0123456789") != "" {
		return false
	}
	_, err := strconv.Atoi(s)
	return err == nil
}

// snapshotBootVcpus is the vCPU count a CH snapshot config restores with, or 0
// when it does not say.
func snapshotBootVcpus(cfg []byte) int {
	var c struct {
		Cpus struct {
			BootVcpus int `json:"boot_vcpus"`
		} `json:"cpus"`
	}
	if json.Unmarshal(cfg, &c) != nil {
		return 0
	}
	return c.Cpus.BootVcpus
}

// snapshotDirBootVcpus is snapshotBootVcpus of snapDir's config.json (0 unread).
func snapshotDirBootVcpus(snapDir string) int {
	b, err := os.ReadFile(filepath.Join(snapDir, "config.json"))
	if err != nil {
		return 0
	}
	return snapshotBootVcpus(b)
}
