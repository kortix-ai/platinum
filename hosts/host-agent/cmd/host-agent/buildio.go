package main

// Build I/O isolation + concurrency cap.
//
// STRUCTURAL GUARANTEE against the "heavy build I/O starves a guest boot past the
// 30s waitGuestReady deadline → cold boot fails" failure class.
//
// ROOT CAUSE: template builds (podman pull/export/build + mkfs.ext4 -d writing a
// 6-20 GB rootfs + tar extraction) and CAS chunk uploads/writes issue heavy disk
// I/O at the DEFAULT best-effort I/O priority — the SAME class a booting guest's
// virtio-vsock bring-up + first reads compete in. Under a build storm the guest's
// I/O is starved, its in-VM agent misses the 30s vsock deadline, and the cold boot
// flips to failed-start. Zero failures happen OUTSIDE the build-storm window.
//
// This is the SAME class as the backup fix (RC-4): `zstd -T0` CPU-starved serving
// VMs → nice/ionice -T2. Here it is DISK I/O, not CPU, but the remedy mirrors it.
//
// THE FIX (two structural layers, neither tunable — see feedback_no_slop_knobs):
//
//   1. I/O ISOLATION. Every build subprocess (the template-from-docker.sh handoff,
//      which fork-execs podman pull/export + tar + mkfs.ext4, AND the standalone
//      `podman build` steps) runs under `nice -n 10 ionice -c 3` — the IDLE I/O
//      class. The CFQ/BFQ/mq-deadline idle class is dispatched ONLY when no other
//      process wants the disk, so a guest boot's best-effort (default-class) I/O
//      ALWAYS preempts build I/O. The nice value likewise yields CPU. I/O class +
//      nice are inherited across fork AND exec AND sudo, so wrapping the top-level
//      command covers the whole podman/tar/mkfs process tree. In-process CAS
//      chunk reads/writes are lowered via ioprioSetIdleSelf() on their worker
//      threads (buildio_linux.go) since they aren't a subprocess we can prefix.
//
//   2. CONCURRENCY CAP. Command handling is one goroutine per command (main.go),
//      so builds were UNBOUNDED — a burst of template.build_from_* commands could
//      run N podman+mkfs storms at once and saturate the disk even ioniced (idle
//      class only helps vs. NON-build I/O; two idle builds still contend with each
//      other, and enough of them push aggregate latency up). buildGate caps
//      concurrent builds so a storm can't form in the first place.
//
// BACKSTOP (not fixed here, flagged for ops): the never-502 guard re-drives a
// contention-failed cold boot onto ANOTHER host. That backstop needs a 2nd healthy
// host — if node-2 is drained, node-1 is the only target and the re-drive has
// nowhere to land. See the report; do not rely on ionice alone while single-homed.

import (
	"fmt"
	"os"
	"os/exec"
	"time"
)

// buildGate bounds how many template builds run concurrently on this host. Builds
// are the disk-I/O-heaviest thing the host does (mkfs.ext4 -d writes the entire
// 6-20 GB rootfs, tar extracts the whole tree). Even ioniced to idle, two builds
// still contend with EACH OTHER; a burst of them pushes aggregate disk latency up
// enough that a co-resident guest boot's own I/O (best-effort, so it wins vs. the
// idle builds, but still shares the queue's total throughput ceiling) can stretch.
// Capping concurrency keeps the storm from forming.
//
// 2 (not 1): serializing builds entirely would needlessly slow the common
// two-tenant-building case and there is ample CPU/RAM headroom (one host = 96
// vcpu / 377 GB); 2 lets a second build proceed while still bounding the disk
// pressure to a level the idle-class ordering comfortably absorbs. Builds that
// exceed the cap simply queue on this channel — they are async (own goroutine)
// so nothing user-facing blocks; the command just completes a little later.
//
// Buffered channel as a counting semaphore: acquire = send, release = receive.
var buildGate = make(chan struct{}, 2)

func acquireBuildSlot() { buildGate <- struct{}{} }
func releaseBuildSlot() { <-buildGate }

// lowPrioBuildCommand builds an *exec.Cmd for a build subprocess wrapped so its
// (and its whole child process tree's) disk I/O AND CPU can NEVER starve a
// co-resident guest boot — specifically the virtio-fs vhost-user handshake that
// gates CH's --vsock bind (root cause, 2026-07-07):
//
//	systemd-run --scope --slice=pt-builds.slice -- nice -n 10 ionice -c 3 [sudo] <argv...>
//
//   - --slice=pt-builds.slice = CPU CGROUP CAP. This is the fix for the failure
//     #71 could NOT prevent: nice -n 10 is only a weak scheduler *yield*, so under
//     a build storm the podman/mkfs tree still grabbed enough CPU to starve
//     virtiofsd's answer to CH's vhost-user handshake → CH stalled before binding
//     --vsock → the guest never went vsock-ready → 31s timeout → failed-start.
//     pt-builds.slice pins the ENTIRE build workload to CPUWeight=50 + CPUQuota=50%
//     (vs pt-vms.slice's CPUWeight=10000 that now also shelters virtiofsd), so a
//     build can never win CPU against a booting VM. The scope is transient +
//     --collect (auto-GC'd on exit); a unique per-launch unit name avoids the
//     systemd deactivation-window name collision (same reason launchCH suffixes).
//   - ionice -c 3 = IDLE I/O class: the kernel dispatches this process's block I/O
//     only when no best-effort/RT process wants the disk. A booting guest's reads
//     run at the default best-effort class → they always preempt the build.
//   - nice -n 10 = lower CPU priority so build CPU (podman/tar/mkfs) also yields
//     WITHIN the build slice (kept as belt-and-braces alongside the cgroup cap).
//   - sudo (when we aren't root) is placed AFTER nice/ionice so the wrappers apply
//     to sudo and are inherited by its child. sudo preserves niceness and I/O class
//     across the exec, and podman/tar/mkfs inherit them in turn.
//
// FALLBACK (dev box / slice not loaded): if pt-builds.slice isn't loaded we drop
// the slice wrapper and keep just nice/ionice — identical to the pre-fix behaviour,
// so local builds and un-provisioned hosts still work (without the CPU shield, which
// only matters on a live multi-tenant host anyway). Gated on useBuildSlice (probed
// in initLaunchMode) so we never wrap in a slice systemd would synthesise EMPTY —
// which would look protected but carry none of the CPU cap properties.
//
// The caller's cmd.Env / cmd.Dir / CombinedOutput() all work unchanged: `systemd-run
// --scope` runs the command as a child of THIS process (not a detached unit), so it
// inherits our environment, working dir, and wires stdout/stderr straight through.
func lowPrioBuildCommand(argv ...string) *exec.Cmd {
	nicedArgv := append([]string{"nice", "-n", "10", "ionice", "-c", "3"}, argv...)
	if !useBuildSlice {
		return exec.Command(nicedArgv[0], nicedArgv[1:]...)
	}
	unitName := fmt.Sprintf("pt-build-%d", time.Now().UnixNano())
	full := append([]string{
		"systemd-run",
		"--scope", "--quiet", "--collect",
		"--unit=" + unitName,
		"--slice=pt-builds.slice",
		"--",
	}, nicedArgv...)
	return exec.Command(full[0], full[1:]...)
}

// maybeSudo prepends sudo to argv when the host-agent isn't already root. Build
// subprocesses (Cloud Hypervisor / podman / chroot / mkfs) need privileges; the
// call sites used to inline this. Centralised so lowPrioBuildCommand callers stay
// one-liners and the sudo/nice/ionice ordering is consistent everywhere.
func maybeSudo(argv []string) []string {
	if os.Geteuid() != 0 {
		return append([]string{"sudo"}, argv...)
	}
	return argv
}
