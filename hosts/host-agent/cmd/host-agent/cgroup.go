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
	"context"
	"fmt"
	"log"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// launchMode is the result of probing this host for per-VM cgroup isolation.
// Reason is "" when healthy.
type launchMode struct {
	SystemdRun bool
	VMSlice    bool
	BuildSlice bool
	Reason     string
}

// useSystemdRunV gates the per-VM pt-vms.slice scope wrapper.
//
// useBuildSliceV gates the pt-builds.slice CPU cap on build subprocess trees
// (lowPrioBuildCommand). Kept SEPARATE from useSystemdRunV because the two slices
// are provisioned independently: an older host may have pt-vms.slice but not the
// newer pt-builds.slice. If we wrapped builds in --slice=pt-builds.slice when the
// slice unit isn't installed, systemd-run would silently synthesise an EMPTY slice
// with none of the CPUWeight/CPUQuota properties — i.e. no CPU cap at all, exactly
// the starvation we are fixing, but now hidden behind a scope that LOOKS protected.
// So we only wrap when the slice is actually loaded; otherwise builds keep their
// pre-fix nice/ionice-only path.
//
// Both are atomics because the 30s capability watcher re-probes and writes them
// while launchCH / launchVirtiofsd / the build path read them concurrently.
var (
	useSystemdRunV atomic.Bool
	useBuildSliceV atomic.Bool
)

// useSystemdRun reports whether CH/virtiofsd are wrapped in pt-vms.slice scopes.
func useSystemdRun() bool { return useSystemdRunV.Load() }

// useBuildSlice reports whether build subprocess trees are wrapped in pt-builds.slice.
func useBuildSlice() bool { return useBuildSliceV.Load() }

// launchModeState carries the reported view of isolation health.
//
// everDegraded and uncappedVMs are STICKY on purpose: cgroup scopes are assigned
// at spawn and never re-parented, so a VM launched during a degraded window stays
// uncapped for its whole life even after the slice is installed. Reporting only
// the current flag would let a dashboard claim "healthy" while uncapped VMs are
// still running.
var launchModeState = struct {
	mu           sync.Mutex
	cur          launchMode
	everDegraded bool
	uncappedVMs  int
}{}

// setLaunchMode publishes a probe result to the atomics and the reported state.
func setLaunchMode(m launchMode) {
	useSystemdRunV.Store(m.VMSlice)
	useBuildSliceV.Store(m.BuildSlice)
	launchModeState.mu.Lock()
	launchModeState.cur = m
	if !m.VMSlice {
		launchModeState.everDegraded = true
	}
	launchModeState.mu.Unlock()
}

// currentLaunchMode returns the last published probe result plus the sticky
// degraded accounting (see launchModeState).
func currentLaunchMode() (m launchMode, everDegraded bool, uncappedVMs int) {
	launchModeState.mu.Lock()
	defer launchModeState.mu.Unlock()
	return launchModeState.cur, launchModeState.everDegraded, launchModeState.uncappedVMs
}

func noteUncappedVM() {
	launchModeState.mu.Lock()
	launchModeState.uncappedVMs++
	launchModeState.everDegraded = true
	launchModeState.mu.Unlock()
}

// probeLaunchMode decides the launch mode from two injected callbacks, so it is
// testable on macOS, which has no systemd at all. Semantics are identical to the
// original startup probe, except that a systemctl ERROR and an unloaded unit now
// produce distinct reasons.
func probeLaunchMode(lookPath func(string) (string, error), loadState func(string) (string, error)) launchMode {
	if _, err := lookPath("systemd-run"); err != nil {
		return launchMode{Reason: "systemd-run not on PATH"}
	}
	m := launchMode{SystemdRun: true}
	out, err := loadState("pt-vms.slice")
	if err != nil {
		m.Reason = "systemctl failed: " + err.Error()
		return m
	}
	if !strings.Contains(out, "LoadState=loaded") {
		m.Reason = "pt-vms.slice not loaded"
		return m
	}
	m.VMSlice = true
	// pt-builds.slice is probed ONLY once pt-vms.slice is confirmed, and kept as a
	// separate flag (see useBuildSliceV above for the synthesised-empty-slice trap).
	bout, berr := loadState("pt-builds.slice")
	if berr == nil && strings.Contains(bout, "LoadState=loaded") {
		m.BuildSlice = true
	}
	return m
}

// systemctlLoadState is the real loadState callback: `systemctl show <unit>
// --property=LoadState` with a 5s timeout and 3 attempts over ~15s. The original
// code called .Output() with no timeout at all; now that the control plane can
// gate on the answer, a wedged systemctl during early boot must not silently cost
// a host its caps.
func systemctlLoadState(unit string) (string, error) {
	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			time.Sleep(2 * time.Second)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		out, err := exec.CommandContext(ctx, "systemctl", "show", unit, "--property=LoadState").Output()
		cancel()
		if err == nil {
			return string(out), nil
		}
		lastErr = err
		// A definitive answer (systemctl ran and said something) is not an error;
		// only transport/timeout failures are retried.
		if len(out) > 0 && strings.Contains(string(out), "LoadState=") {
			return string(out), nil
		}
	}
	return "", lastErr
}

func initLaunchMode() {
	m := probeLaunchMode(exec.LookPath, systemctlLoadState)
	setLaunchMode(m)
	logLaunchMode(m)
}

// logLaunchMode keeps the original ENABLED/DISABLED lines verbatim and adds one
// unmistakable DEGRADED line (plus a Sentry event) when isolation is off.
func logLaunchMode(m launchMode) {
	if !m.SystemdRun {
		log.Printf("[host-agent] systemd-run not in PATH; per-VM cgroup isolation DISABLED")
	} else if !m.VMSlice {
		log.Printf("[host-agent] pt-vms.slice not loaded; per-VM cgroup isolation DISABLED " +
			"(install infra/systemd/pt-vms.slice and `systemctl daemon-reload` to enable)")
	} else {
		log.Printf("[host-agent] per-VM cgroup isolation ENABLED (pt-vms.slice loaded — CH + virtiofsd sheltered)")
		if m.BuildSlice {
			log.Printf("[host-agent] build CPU cap ENABLED (pt-builds.slice loaded)")
		} else {
			log.Printf("[host-agent] pt-builds.slice not loaded; build CPU cap DISABLED " +
				"(install infra/systemd/pt-builds.slice and `systemctl daemon-reload` to enable) — builds keep nice/ionice only")
		}
	}
	if m.VMSlice {
		return
	}
	log.Printf("[host-agent] DEGRADED: per-VM cgroup isolation OFF (%s) - VMs run with NO MemoryMax/CPUQuota "+
		"and CH inherits system.slice/platinum-host-agent.service, so an OOM can kill the host-agent itself", m.Reason)
	captureErr(fmt.Errorf("cgroup isolation degraded: %s", m.Reason), "launch-mode", map[string]string{"host": hostID})
}

// refreshLaunchMode re-probes and republishes the mode, logging any transition.
// Called from the existing 30s capability ticker so a slice installed by a deploy
// is picked up without restarting an agent that is carrying live VMs.
//
// Deliberately does NOT self-quarantine on a slice loss (unlike a genuine runtime
// capability failure): quarantining a host that already has live uncapped VMs
// strands them without fixing anything. The control plane owns that policy.
func refreshLaunchMode() {
	m := probeLaunchMode(exec.LookPath, systemctlLoadState)
	prev, _, _ := currentLaunchMode()
	if m == prev {
		return
	}
	setLaunchMode(m)
	log.Printf("[host-agent] cgroup launch mode changed: vmSlice %v→%v buildSlice %v→%v reason=%q",
		prev.VMSlice, m.VMSlice, prev.BuildSlice, m.BuildSlice, m.Reason)
	if !m.VMSlice {
		logLaunchMode(m)
	}
}

// launchCH spawns Cloud Hypervisor for a sandbox. When useSystemdRun() is true,
// CH is placed in a per-VM transient .scope inside pt-vms.slice with
// MemoryMax = ram_mb * 2 + 256 MiB (hard cap), CPUWeight = max(cpu*100, 100)
// (proportional fair share), CPUQuota = cpu*100% (noisy-neighbor cap),
// IOWeight = 100 (default), TasksMax = 1024.
//
// cpu / ramMb may be 0 — paths that don't carry the spec (recovery, older
// snapshots) get the slice-level controls only.
func launchCH(sandboxID string, cpu, ramMb int, chArgs []string) *exec.Cmd {
	if !useSystemdRun() {
		// This VM is launched with no cgroup caps and will NEVER be re-parented,
		// so count it: the heartbeat reports how many uncapped VMs this host bears.
		noteUncappedVM()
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
			// NOTE (2026-07-23 incident): `--property=MemoryOOMGroup=yes` was added
			// here (93c9af5) to kill the whole scope cleanly on a memcg OOM. But
			// `systemd-run --scope -p MemoryOOMGroup=yes` is REJECTED by systemd 255
			// ("Unknown assignment: MemoryOOMGroup=yes", exit 1) — the scope never
			// starts, so CH never launches. That broke EVERY VM launch
			// (creates/restores/boot-tests) on prod. MemoryOOMGroup is not settable
			// on a transient scope via systemd-run on this build; removed. MemoryMax
			// alone (already present) remains the memcg backstop.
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
	if !useSystemdRun() {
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
