package main

// Per-VM cgroup isolation via systemd-run --scope inside pt-vms.slice.
// Before this code shipped, every CH process lived in the host-agent's
// own cgroup (/system.slice/platinum-host-agent.service): a memory OOM
// in one VM could kill the host-agent or any sibling VM, and there
// was no CPU/IO weight per sandbox.
//
// Now each CH spawn becomes a transient .scope under pt-vms.slice,
// carrying:
//   CPUWeight = max(cpu * 100, 100)             proportional fair share
//   MemoryMax = ram_mb * 2 + 256 MiB           hard OOM ceiling (UFFD page-cache slack)
//   MemoryHigh = MemoryMax - 64 MiB             kernel throttles before OOM
//   IOWeight  = 100                              disk fair share
//   TasksMax  = 1024                             vmexit-storm guard
//
// Fallback path: if systemd-run isn't on PATH (dev box) or the slice
// unit isn't loaded yet, launchCH falls back to direct exec.Command
// and we lose isolation. initLaunchMode logs ENABLED/DISABLED at startup
// so operators can tell which mode they're in.
//
// See research/noisy-neighbors-and-overcommit.md for the full rationale.

import (
	"fmt"
	"log"
	"os/exec"
	"strings"
	"time"
)

var useSystemdRun bool

// useBuildSlice gates the pt-builds.slice CPU cap on build subprocess trees
// (lowPrioBuildCommand). Kept SEPARATE from useSystemdRun because the two slices
// are provisioned independently: an older host may have pt-vms.slice but not the
// newer pt-builds.slice. If we wrapped builds in --slice=pt-builds.slice when the
// slice unit isn't installed, systemd-run would silently synthesise an EMPTY slice
// with none of the CPUWeight/CPUQuota properties — i.e. no CPU cap at all, exactly
// the starvation we are fixing, but now hidden behind a scope that LOOKS protected.
// So we only wrap when the slice is actually loaded; otherwise builds keep their
// pre-fix nice/ionice-only path.
var useBuildSlice bool

func initLaunchMode() {
	if _, err := exec.LookPath("systemd-run"); err != nil {
		log.Printf("[host-agent] systemd-run not in PATH; per-VM cgroup isolation DISABLED")
		return
	}
	out, err := exec.Command("systemctl", "show", "pt-vms.slice", "--property=LoadState").Output()
	if err != nil || !strings.Contains(string(out), "LoadState=loaded") {
		log.Printf("[host-agent] pt-vms.slice not loaded; per-VM cgroup isolation DISABLED " +
			"(install infra/systemd/pt-vms.slice and `systemctl daemon-reload` to enable)")
		return
	}
	useSystemdRun = true
	log.Printf("[host-agent] per-VM cgroup isolation ENABLED (pt-vms.slice loaded — CH + virtiofsd sheltered)")

	// pt-builds.slice is the CPU cap for template-build subprocess trees. Probed
	// independently so a host with only the older pt-vms.slice doesn't get an
	// unprotected (silently-empty) build slice.
	bout, berr := exec.Command("systemctl", "show", "pt-builds.slice", "--property=LoadState").Output()
	if berr == nil && strings.Contains(string(bout), "LoadState=loaded") {
		useBuildSlice = true
		log.Printf("[host-agent] build CPU cap ENABLED (pt-builds.slice loaded)")
	} else {
		log.Printf("[host-agent] pt-builds.slice not loaded; build CPU cap DISABLED " +
			"(install infra/systemd/pt-builds.slice and `systemctl daemon-reload` to enable) — builds keep nice/ionice only")
	}
}

// launchCH spawns Cloud Hypervisor for a sandbox. When useSystemdRun is true,
// CH is placed in a per-VM transient .scope inside pt-vms.slice with
// MemoryMax = ram_mb * 2 + 256 MiB (hard cap), CPUWeight = max(cpu*100, 100)
// (proportional fair share), CPUQuota = cpu*100% (noisy-neighbor cap),
// IOWeight = 100 (default), TasksMax = 1024.
//
// cpu / ramMb may be 0 — paths that don't carry the spec (recovery, older
// snapshots) get the slice-level controls only.
func launchCH(sandboxID string, cpu, ramMb int, chArgs []string) *exec.Cmd {
	if !useSystemdRun {
		return exec.Command(chBinary, chArgs...)
	}
	weight := cpu * 100
	if weight < 100 {
		weight = 100
	}
	// CPUQuota=N% caps a VM at N/100 cores. Without it a single CH process
	// can grab every physical core on the host — observed 178% CPU on a
	// 4-vCPU kortix sandbox under burst, starving 16 peers on the same
	// 12-core host (real CPU pinned at 100% while CPU-sold sat at 25%).
	// Cap at exactly the requested vCPUs so the noisy neighbor blast radius
	// is bounded by what the customer paid for.
	cpuQuotaPct := cpu * 100
	if cpuQuotaPct < 100 {
		cpuQuotaPct = 100
	}
	// systemd deactivates scopes a couple seconds AFTER the underlying
	// process exits, and `systemctl stop` returns when the job is queued,
	// not when the unit name is freed. The previous design used a fixed
	// `pt-vm-<sbxId>` unit name — every stop+start round-trip within
	// the deactivation lag hit "Unit was already loaded or has a fragment
	// file" and CH died immediately on launch (observed on every 8 GiB
	// kortix stop+start in e2e flow 16).
	//
	// Fix: append a per-launch nanosecond suffix to the unit name. Slice
	// stays `pt-vms.slice` so `systemctl list-units --slice=pt-vms.slice`
	// still enumerates every VM, and ch.log carries the chosen name in the
	// systemd-run banner for forensics. Names are unique per process so
	// systemd never tries to reuse one in its deactivation window.
	unitName := fmt.Sprintf("pt-vm-%s-%d", sandboxID, time.Now().UnixNano())
	// systemd-run requires --property=KEY=VAL (the -p form needs an
	// ARG-SEPARATED-BY-SPACE which exec.Command can't express). Using the
	// long form avoids the "Unknown assignment: =CPUWeight=400" error
	// systemd-run was throwing when called with -p=KEY=VAL.
	wrap := []string{
		"--scope", "--quiet", "--collect",
		"--unit=" + unitName,
		"--slice=pt-vms.slice",
		fmt.Sprintf("--property=CPUWeight=%d", weight),
		fmt.Sprintf("--property=CPUQuota=%d%%", cpuQuotaPct),
		"--property=IOWeight=100",
		"--property=TasksMax=1024",
	}
	if ramMb > 0 {
		// Slack absorbs CH's RSS (~30-50 MiB), page tables (~0.2% of RAM),
		// kernel slab + struct-page overhead, snapshot-write buffers, AND
		// — when UFFD ondemand restore is in use — the source memory-ranges
		// file's page cache. The UFFD handler reads from the snapshot file
		// to fault pages in; those reads populate the page cache and
		// charge it to the VM's memcg. Peak overlap during prefault: ~8
		// GiB shmem-rss (guest RAM) + ~8 GiB page cache for the source
		// file = ~2× guest RAM. The kernel WILL evict the page cache to
		// stay within memcg limit, but file pages under active read
		// resist eviction and the cgroup OOM-kills CH first
		// (observed 2026-05-28 on kortix-8GB with patched CH).
		//
		// Formula: MemoryMax = ramMb × 2 + 256 MiB. Cgroup limits are
		// caps, not reservations — non-UFFD VMs never reach the upper
		// half, so this costs zero RAM at steady state. Covers UFFD's
		// transient page-cache, copy-mode's snapshot-writeback spike,
		// AND any future memory-restore-mode that doubles file I/O.
		slack := 256
		wrap = append(wrap,
			fmt.Sprintf("--property=MemoryHigh=%dM", ramMb*2+slack-64),
			fmt.Sprintf("--property=MemoryMax=%dM", ramMb*2+slack),
		)
	}
	args := append([]string{}, wrap...)
	args = append(args, "--", chBinary)
	args = append(args, chArgs...)
	return exec.Command("systemd-run", args...)
}

// launchVirtiofsd spawns the per-sandbox virtio-fs daemon INSIDE pt-vms.slice —
// the same CPU-protected slice launchCH puts the VM's Cloud Hypervisor process in
// — instead of the host-agent's own service cgroup.
//
// WHY (root cause of the 2026-07-07 boot-failure-under-build-storm): a bare
// exec.Command inherits the host-agent's cgroup (system.slice, CPUWeight=100,
// nice 0). A podman build CPU-storm then out-competes virtiofsd for CPU; virtiofsd
// stalls answering CH's virtio-fs vhost-user handshake, and CH v52 blocks on that
// handshake BEFORE it binds the --vsock socket. The guest never reaches vsock-ready
// → 31s waitForGuestReady timeout → failed-start. CH itself is shielded (it's in
// pt-vms.slice, CPUWeight=10000) but virtiofsd was not — so protecting only CH left
// the handshake's OTHER end exposed. This puts virtiofsd under the same shield.
//
// virtiofsd is a thin FUSE-over-vhost-user relay; it doesn't need the VM's full
// per-vCPU quota, only enough CPU to always beat the build slice. We give it a
// modest fixed CPUWeight (200 — 2× a default task, far above pt-builds.slice's
// low weight, well below CH's cpu*100) and no CPUQuota (it must never be throttled
// mid-handshake). No MemoryMax: virtiofsd's RSS is tiny and bounding it risks an
// OOM on a large --cache=auto working set; the slice-level MemoryMax already caps
// the whole VM workload.
//
// Fallback identical to launchCH: no systemd-run / slice not loaded → bare exec so
// dev boxes and un-provisioned hosts still work (just without the CPU shield).
func launchVirtiofsd(sandboxID string, cpu, ramMb int, sockPath, shareDir string) *exec.Cmd {
	vfsdArgs := []string{
		"--socket-path", sockPath,
		"--shared-dir", shareDir,
		"--sandbox", "none",
		"--cache", "auto",
		"--xattr",
		"--posix-acl",
	}
	if !useSystemdRun {
		return exec.Command("/usr/local/bin/virtiofsd", vfsdArgs...)
	}
	// Per-launch unique unit name (same nanosecond-suffix rationale as launchCH:
	// systemd frees a scope's unit name a few seconds AFTER the process exits, so
	// a stop+start round-trip inside that window would collide on a fixed name).
	// Distinct `pt-vfsd-` prefix (not pt-vm-) so cgroupResStatsFor's `pt-vm-*`
	// glob never mistakes the daemon's scope for the VM's and mis-reports CPU/mem.
	unitName := fmt.Sprintf("pt-vfsd-%s-%d", sandboxID, time.Now().UnixNano())
	args := []string{
		"--scope", "--quiet", "--collect",
		"--unit=" + unitName,
		"--slice=pt-vms.slice",
		"--property=CPUWeight=200",
		"--property=IOWeight=100",
		"--property=TasksMax=64",
		"--", "/usr/local/bin/virtiofsd",
	}
	args = append(args, vfsdArgs...)
	return exec.Command("systemd-run", args...)
}
