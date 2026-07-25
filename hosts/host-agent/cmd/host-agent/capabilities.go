package main

// Host runtime-capability guard — ONE authority for the boot-critical host
// prerequisites, enforced at register-time AND on a runtime ticker.
//
// Background: runSelfTestAndMarkReady() (main.go) historically checked binaries
// + /dev/kvm but its comment SKIPPED the network path ("first-real-spawn
// validates the rest"). That was the exact blind spot behind the node-2 (.119)
// incident: /dev/net/tun vanished (device node gone + `tun` module unloaded)
// while the host was ALREADY 'ready', so every sandbox scheduled onto it failed
// at setupTAP (`ip tuntap add … mode tap: open: No such file or directory`) and
// every user session on that host died — with no startup check able to catch a
// runtime regression.
//
// verifyRuntimeCapabilities() folds every per-boot-critical prerequisite into a
// single heal-then-verify authority:
//   - it self-heals what's healable (modprobe the module + mknod the node)
//     BEFORE judging, so a host repairs itself on boot and at runtime;
//   - it only reports failure if the heal didn't take;
//   - the self-test calls it (a TAP-less/kvm-less host refuses to go ready);
//   - a runtime ticker (capabilityWatcher) re-runs it every 30s, so a host that
//     loses a capability mid-flight self-quarantines out of scheduling within
//     ~30s and automatically returns to 'ready' once healed — instead of failing
//     user sessions indefinitely.
//
// SCOPE — what is enforced here and WHY only these:
// The guard checks capabilities a RUNNING sandbox's cold boot actually depends
// on and that can be lost/broken at runtime:
//   /dev/kvm            — cloud-hypervisor cannot start ANY VM without it.
//   /dev/net/tun + TAP  — every spawn's setupTAP opens it (TUNSETIFF); the .119
//                         failure. A present-but-broken node fails (we CREATE a
//                         real TAP, not just Stat the node).
//   core /dev char nodes— /dev/null,/dev/zero,/dev/random,/dev/urandom. These
//                         also vanished in the .119 incident. Healed (mknod at
//                         the kernel-fixed major:minor, replacing a wrong-type
//                         node) + warned, but NOT quarantine-gating: they
//                         self-heal each cycle, so demoting on them would flap
//                         the host. See coreCharNodes for the per-node reasoning.
//   /dev is devtmpfs    — /dev must be a real devtmpfs mount, not shadowed by a
//                         leaked builder bind or replaced fs (the /dev-corruption
//                         class). Warn + captureErr only, never quarantine — a
//                         shadowed /dev isn't safely auto-repairable mid-flight.
//   data root writable  — rootfs reflinks + per-VM jail dirs land here.
//   cloud-hypervisor    — the VMM binary; a broken install fails every spawn.
//   virtiofsd           — per-sandbox /mnt/pt-share; CH's --fs hot-plug needs it.
//   invm-agent          — the in-VM init; absent → guest never reaches vsock.
//   guest vmlinux       — every spawn boots this exact kernel image.
//
// DELIBERATELY NOT enforced: /dev/vhost-vsock and /dev/vhost-net. Grepped the
// whole tree — CH here is launched with `--vsock cid=…,socket=<unix>` (its
// userspace HYBRID vsock over a unix socket, NOT the /dev/vhost-vsock kernel
// backend) and `--net tap=…` (userspace virtio-net over the TAP fd, no
// vhost=on). Neither kernel node is a dependency; a host with vhost_vsock/
// vhost_net unloaded boots every sandbox fine today. Enforcing them would add a
// false failure mode (wrongly self-quarantining a healthy host) for a
// capability the platform never uses — so they're excluded on purpose. If CH is
// ever switched to a vhost backend, add them here.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	// TUN/TAP driver: kernel-fixed misc device (major 10, minor 200). Same
	// numbers systemd static-nodes + every distro's tmpfiles rule use.
	tunDevPath  = "/dev/net/tun"
	tunDevMajor = 10
	tunDevMinor = 200
	// KVM: kernel-fixed misc device (major 10, minor 232).
	kvmDevPath  = "/dev/kvm"
	kvmDevMajor = 10
	kvmDevMinor = 232
)

// coreCharNodes is the fixed table of core /dev char devices the guard heals.
// These are the nodes observed vanishing in the .119 incident: alongside
// /dev/kvm + /dev/net/tun (handled by their own heal-and-probe paths above),
// the plain memory/entropy nodes /dev/null, /dev/zero, /dev/random and
// /dev/urandom disappeared too (a bad tmpfiles rule / devtmpfs remount can wipe
// or replace them with a regular file). Their major:minor are kernel-fixed and
// universal across every Linux distro:
//
//	/dev/null    1:3   — the bit-bucket; countless spawn/host code paths write here.
//	/dev/zero    1:5   — zero source; used for sparse fills / mmap-zero.
//	/dev/random  1:8   — blocking entropy.
//	/dev/urandom 1:9   — non-blocking entropy; guest + host RNG.
//	/dev/fuse    10:229 — virtiofsd's FUSE channel; healed only if the device
//	                      driver is present (see note below).
//
// QUARANTINE POLICY — critical vs. non-critical, reasoned per node:
//
//	critical=true  → a heal failure QUARANTINES the host (same as kvm/tun): the
//	                 node directly gates whether a sandbox can boot, so a broken
//	                 host must stop taking work. None of the *core* nodes below
//	                 are marked critical because their loss does not deterministic-
//	                 ally break every spawn the way a missing /dev/kvm does, AND
//	                 they self-heal on the very next cycle — quarantining on them
//	                 would flap the host in/out of rotation for a condition we
//	                 just repaired. kvm + tun keep their dedicated critical paths.
//	critical=false → heal + WARN, but never quarantine. If the mknod itself fails
//	                 (e.g. read-only /dev) we log loudly + surface to Better Stack
//	                 but keep the host schedulable: null/zero/urandom being briefly
//	                 wrong is a warn-worthy anomaly, not a reason to fail every
//	                 user session on the box. The next 30s cycle re-attempts.
//
// /dev/fuse is intentionally heal-if-present-only: unlike the misc-major (10)
// nodes, fuse needs its module loaded to be meaningful; we modprobe it and, if
// the node is still missing, we leave it (virtiofsd's own start would surface a
// real FUSE outage). It is non-critical here for the same reason: not every
// spawn mounts pt-share, and the dedicated virtiofsd presence check already
// covers the binary.
var coreCharNodes = []struct {
	path         string
	major, minor uint32
	critical     bool
}{
	{"/dev/null", 1, 3, false},
	{"/dev/zero", 1, 5, false},
	{"/dev/random", 1, 8, false},
	{"/dev/urandom", 1, 9, false},
}

// verifyRuntimeCapabilities is the single authority. It self-heals then verifies
// every boot-critical host prerequisite. Returns nil only when the host can
// actually launch a sandbox right now; a descriptive error otherwise. Safe to
// call repeatedly (startup + ticker): fully idempotent.
//
// It DOES leave lasting state: ensureL2Isolation installs the cross-tenant
// isolation tables and re-asserts them on every cycle. The probe TAP is still
// deleted before returning. Nothing here ever arms anti-spoof — that is phase B
// (ensureAntispoof), which runs only after VM recovery has populated the sets.
//
// Fail-CLOSED: any check that errors returns an error → caller refuses ready /
// self-quarantines. We never swallow a failure into a pass.
func verifyRuntimeCapabilities() error {
	// 1. /dev/kvm — heal (modprobe kvm + the vendor module + backfill the node)
	//    then require it. Without it cloud-hypervisor can't start any VM.
	if err := ensureKVM(); err != nil {
		return fmt.Errorf("/dev/kvm unavailable: %w (bare metal with VT-x/AMD-V required)", err)
	}

	// 2. /dev/net/tun + a REAL TAP create. The authoritative network check —
	//    heals the tun module + node, then proves setupTAP will work by creating
	//    and deleting an actual TAP. A present-but-broken node fails here.
	if err := ensureTAPCapability(); err != nil {
		return fmt.Errorf("TAP capability: %w", err)
	}

	// 2a. Cross-tenant isolation. CRITICAL and fail-closed: without it every
	//     sandbox on this host can reach every co-resident sandbox's bound
	//     ports, so a host that cannot install it must not be scheduled on.
	//     Safe to gate on because it only installs the two DROPS (plus empty
	//     sets and an empty anti-spoof chain) — no rule here depends on set
	//     contents, so it can stop guest-to-guest traffic but can never
	//     blackhole a running guest. See l2iso.go.
	if err := ensureL2Isolation(); err != nil {
		return fmt.Errorf("cross-tenant isolation: %w — nft could not install the guest-to-guest drops; "+
			"check `nft list ruleset` and that the kernel has nf_tables_bridge. Note PT_L2_ISOLATION=audit "+
			"does NOT bypass this gate: it only downgrades the anti-spoof rules to counters", err)
	}

	// 2b. Core /dev char nodes (null/zero/random/urandom). Heal-and-warn only —
	//     these vanished in the .119 incident too, but they self-heal each cycle,
	//     so a failed heal here WARNS + surfaces to Better Stack but does NOT
	//     quarantine (quarantining would flap the host on a self-repairing
	//     condition). Only kvm/tun (spawn-gating) hard-fail this function.
	ensureCoreCharNodes()

	// 2c. /dev must actually BE a devtmpfs mount — not shadowed by a leaked bind
	//     or replaced by another filesystem. The template builder (template-from-
	//     docker.sh) `mount --bind /dev "$rfs/dev"` inside the host root mount
	//     namespace; before the rslave fix a SIGKILLed build could leave a live
	//     bind of the host /dev under /tmp, and a bind/unmount that propagated
	//     back to the shared peer group corrupted the real /dev (the /dev-
	//     corruption incident). If /dev is ever NOT devtmpfs we've either lost
	//     the devtmpfs mount or something shadowed it — the core-node heal above
	//     papers over missing nodes but can't detect a wholesale shadow. Warn +
	//     surface to Better Stack (like the core nodes: non-quarantining, since a
	//     bad heal here isn't something we can safely auto-repair mid-flight and
	//     quarantine-flapping helps no one), so the anomaly is VISIBLE instead of
	//     silently rotting the host.
	assertDevIsDevtmpfs()

	// 2d. The VM launch scope must be ACCEPTED by the local systemd. CRITICAL +
	//     fail-closed. launchCH runs cloud-hypervisor via `systemd-run --scope` with
	//     a set of --property flags; if systemd rejects ANY of them the scope never
	//     starts and CH never launches — every create/restore/boot-test dies with
	//     "CH died unexpectedly". That is exactly what `--property=MemoryOOMGroup=yes`
	//     did on 2026-07-23 (systemd 255: "Unknown assignment: MemoryOOMGroup=yes",
	//     exit 1), silently breaking ALL launches for ~1h. CI cannot catch it (the
	//     property is a valid Go string; only the real systemd rejects it at runtime)
	//     and the deploy health-gate only checks that EXISTING VMs re-adopt, not that
	//     NEW launches work. So the host proves — at startup and every cycle — that
	//     its OWN real launch property set (vmScopeArgs) is accepted, and refuses to
	//     go ready otherwise. A ready-refusal aborts the deploy roll, so a
	//     launch-breaking property can never reach live traffic.
	if err := verifyLaunchScopeAccepted(); err != nil {
		return fmt.Errorf("VM launch scope rejected by systemd (cloud-hypervisor could never start): %w", err)
	}

	// 3. Data root writable — rootfs reflinks + per-VM jail dirs land here.
	if err := os.MkdirAll(dataRoot, 0755); err != nil {
		return fmt.Errorf("data root %s not writable: %w", dataRoot, err)
	}
	probe := filepath.Join(dataRoot, ".self-test-write")
	if err := os.WriteFile(probe, []byte("ok"), 0644); err != nil {
		return fmt.Errorf("can't write to data root %s: %w", dataRoot, err)
	}
	_ = os.Remove(probe)

	// 4. cloud-hypervisor runnable — a broken install fails every spawn.
	if out, err := exec.Command("cloud-hypervisor", "--version").CombinedOutput(); err != nil {
		return fmt.Errorf("cloud-hypervisor not runnable: %w (output: %s)", err, strings.TrimSpace(string(out)))
	}

	// 5. virtiofsd present (Ubuntu 24.04 default path, then legacy path).
	if _, e1 := os.Stat("/usr/libexec/virtiofsd"); e1 != nil {
		if _, e2 := os.Stat("/usr/lib/virtiofsd"); e2 != nil {
			return fmt.Errorf("virtiofsd missing: not at /usr/libexec/virtiofsd or /usr/lib/virtiofsd (sandbox /mnt/pt-share won't mount)")
		}
	}

	// 6. invm-agent present — the in-VM init; absent → guest never reaches vsock.
	invm := filepath.Join(dataRoot, "builds", "invm-agent")
	if _, err := os.Stat(invm); err != nil {
		return fmt.Errorf("invm-agent missing at %s: %w (the in-VM init is needed to bring up the guest)", invm, err)
	}

	// 7. Guest kernel image present + plausibly sized — every spawn boots it.
	kernelPath := filepath.Join(dataRoot, "templates", "_kernel", "vmlinux")
	if fi, err := os.Stat(kernelPath); err != nil || fi.Size() < 1024*1024 {
		return fmt.Errorf("guest kernel %s missing or implausibly small: run `bash /opt/platinum/infra/scripts/get-vmlinux.sh %s`", kernelPath, kernelPath)
	}
	return nil
}

// ─────────────────────────── /dev/kvm ───────────────────────────

// ensureKVM heals-then-verifies /dev/kvm. Like tun, the node can be absent on a
// host where the module isn't loaded (or was stripped). Heal: modprobe kvm +
// the CPU-vendor module, then backfill the node if still missing. Fail only if
// /dev/kvm still isn't a usable char device afterwards. KVM presence is required
// but cannot be exercised as cheaply as a TAP create — Stat-after-heal is the
// strongest safe check (a full KVM_GET_API_VERSION ioctl would prove more, but a
// VMM launch on first spawn already covers the residual).
func ensureKVM() error {
	if kvmUsable() {
		return nil
	}
	// modprobe the core module + whichever vendor module this CPU needs. Errors
	// are non-fatal individually (may be built-in / wrong-vendor); judged below.
	for _, m := range []string{"kvm", "kvm_intel", "kvm_amd"} {
		exec.Command("modprobe", m).Run()
	}
	if err := ensureDevNode(kvmDevPath, kvmDevMajor, kvmDevMinor); err != nil {
		log.Printf("[host-agent] kvm-heal: could not create %s: %v", kvmDevPath, err)
	}
	if !kvmUsable() {
		return fmt.Errorf("/dev/kvm still absent after `modprobe kvm` + mknod — virtualization likely disabled in BIOS/firmware")
	}
	log.Printf("[host-agent] kvm-heal: /dev/kvm restored (self-healed kvm module / node)")
	return nil
}

// kvmUsable reports whether /dev/kvm exists as a char device.
func kvmUsable() bool {
	fi, err := os.Stat(kvmDevPath)
	return err == nil && fi.Mode()&os.ModeCharDevice != 0
}

// ─────────────────────────── /dev/net/tun ───────────────────────────

// ensureTAPCapability heals-then-verifies TAP capability. Idempotent; on the
// success path it leaves no interface behind (the probe TAP is deleted).
func ensureTAPCapability() error {
	// Fast path: on a healthy host a create+delete just works — no modprobe /
	// mknod / logging noise, only the authoritative check.
	if err := probeTAPCreate(); err == nil {
		return nil
	}
	// Heal both failure modes (module unloaded / node missing), then re-verify.
	// modprobe first — loading tun is what lets the node bind, and on many
	// kernels loading it also (re)creates the node via its static-node rule.
	healed := false
	if out, err := exec.Command("modprobe", "tun").CombinedOutput(); err != nil {
		log.Printf("[host-agent] tap-heal: modprobe tun failed (may be built-in): %v (%s)", err, strings.TrimSpace(string(out)))
	} else {
		log.Printf("[host-agent] tap-heal: modprobe tun ok")
		healed = true
	}
	if err := ensureDevNode(tunDevPath, tunDevMajor, tunDevMinor); err != nil {
		log.Printf("[host-agent] tap-heal: could not create %s: %v", tunDevPath, err)
	} else {
		healed = true
	}
	if err := probeTAPCreate(); err != nil {
		return fmt.Errorf("TAP creation still failing after self-heal (modprobe tun + mknod %s): %w — "+
			"every sandbox spawn on this host would fail at setupTAP. Remediate: `modprobe tun && "+
			"mkdir -p /dev/net && mknod /dev/net/tun c 10 200 && chmod 0666 /dev/net/tun`, "+
			"and add /etc/modules-load.d + /etc/tmpfiles.d persistence.", tunDevPath, err)
	}
	if healed {
		log.Printf("[host-agent] tap-heal: TAP capability restored (self-healed tun module / %s)", tunDevPath)
	}
	return nil
}

// probeTAPCreate is the authoritative TAP check: it creates a TAP EXACTLY the
// way setupTAP does (`ip tuntap add dev <name> mode tap` → opens /dev/net/tun +
// TUNSETIFF), then deletes it. If this succeeds every real spawn's setupTAP
// will too; if it fails they'd all fail-start. Mirroring the production code
// path is stronger than re-implementing a subset via raw ioctl. The probe name
// is fixed, host-agent-owned, and deliberately NOT pt-tap-* so sweepOrphanTaps
// ignores it; teardown runs before (clear a crashed-probe orphan) and after.
func probeTAPCreate() error {
	const probeTap = "pt-tapchk"
	exec.Command("ip", "link", "del", "dev", probeTap).Run()
	if out, err := exec.Command("ip", "tuntap", "add", "dev", probeTap, "mode", "tap").CombinedOutput(); err != nil {
		return fmt.Errorf("ip tuntap add %s mode tap: %w: %s", probeTap, err, strings.TrimSpace(string(out)))
	}
	if out, err := exec.Command("ip", "link", "del", "dev", probeTap).CombinedOutput(); err != nil {
		// Capability proven (add worked); cleanup didn't. Warn, don't fail — a
		// single lingering interface is harmless vs. refusing ready.
		log.Printf("[host-agent] tap-check: WARNING could not delete probe tap %s: %v (%s)", probeTap, err, strings.TrimSpace(string(out)))
	}
	return nil
}

// ─────────────────────── device-node helper ───────────────────────

// ensureDevNode creates a char device node (path, major, minor) at 0666 if it's
// missing, the wrong kind of node, OR a char device with the WRONG major:minor
// (a node that opens but binds the wrong driver). Idempotent: a correct existing
// node — right type AND right coordinates — is left in place (perms re-asserted).
// Shared by the tun + kvm + core-node heals.
func ensureDevNode(path string, major, minor uint32) error {
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		return fmt.Errorf("mkdir %s: %w", filepath.Dir(path), err)
	}
	if fi, err := os.Stat(path); err == nil {
		if fi.Mode()&os.ModeCharDevice != 0 && devMatches(fi, major, minor) {
			// Correct char device at the right coordinates — leave it, re-assert perms.
			if fi.Mode().Perm() != 0o666 {
				_ = os.Chmod(path, 0o666)
			}
			return nil
		}
		// Exists but wrong: a regular file (bad tmpfiles rule), a directory, or a
		// char device pointing at the WRONG driver (wrong major:minor). Remove so
		// mknod can recreate it correctly. This is the "regular-file /dev/null must
		// be detected and replaced" case.
		if err := os.Remove(path); err != nil {
			return fmt.Errorf("remove stale %s: %w", path, err)
		}
	}
	dev := int(mkDev(major, minor))
	if err := syscall.Mknod(path, syscall.S_IFCHR|0o666, dev); err != nil {
		return fmt.Errorf("mknod %s c %d %d: %w", path, major, minor, err)
	}
	_ = os.Chmod(path, 0o666) // mknod honours umask; force the mode
	log.Printf("[host-agent] dev-heal: created %s (c %d %d, 0666)", path, major, minor)
	return nil
}

// devMatches reports whether an existing char-device stat has the expected
// major:minor. Uses the same dev_t decode the kernel/syscall layer packs on
// Linux, so a char node pointing at the wrong driver is caught (not just wrong
// *type*). Only meaningful when fi is already a char device.
func devMatches(fi os.FileInfo, major, minor uint32) bool {
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		// Non-Linux/unknown stat backend: can't compare coordinates. Be
		// conservative — treat as a match so we never churn a node we can't read.
		return true
	}
	return unix_major(uint64(st.Rdev)) == major && unix_minor(uint64(st.Rdev)) == minor
}

// unix_major/unix_minor decode a Linux dev_t (mirror of glibc gnu_dev_major/
// gnu_dev_minor — the inverse of mkDev). Kept local so capabilities.go stays
// self-contained and testable without pulling golang.org/x/sys.
func unix_major(dev uint64) uint32 {
	return uint32((dev>>8)&0xfff) | uint32((dev>>32)&^uint64(0xfff))
}
func unix_minor(dev uint64) uint32 {
	return uint32(dev&0xff) | uint32((dev>>12)&^uint64(0xff))
}

// ensureCoreCharNodes heals every node in coreCharNodes (null/zero/random/
// urandom): mknod at the kernel-fixed major:minor if missing/wrong-type/wrong-
// driver. Heal-and-warn only — a failed heal is logged loudly and surfaced to
// Better Stack but NEVER quarantines the host (see coreCharNodes policy note).
// Returns nothing: by design these do not gate readiness.
func ensureCoreCharNodes() {
	for _, n := range coreCharNodes {
		if err := ensureDevNode(n.path, n.major, n.minor); err != nil {
			// critical would gate readiness, but no core node is critical today
			// (kvm/tun have dedicated paths). Warn + surface, keep host schedulable.
			log.Printf("[host-agent] dev-heal: WARNING could not heal core node %s (c %d %d): %v — host stays schedulable, retrying next cycle",
				n.path, n.major, n.minor, err)
			captureErr(err, "dev-heal", map[string]string{"host": hostID, "node": n.path})
		}
	}
}

// assertDevIsDevtmpfs verifies /dev is a real devtmpfs mount and not shadowed by
// a leaked bind (e.g. a builder's `mount --bind /dev "$rfs/dev"` that propagated
// back / never got torn down) or replaced by another filesystem. Non-quarantining
// heal-and-warn, same policy as the core char nodes: it captures to Better Stack
// so the anomaly is visible, but never fails readiness — a shadowed host /dev is
// not something we can safely auto-repair from inside the running agent, and
// flapping the host in/out of scheduling on it would help no one. This is the
// runtime backstop for the /dev-corruption class: even if the builder rslave fix
// regresses, a /dev that stops being devtmpfs surfaces loudly here within ~30s.
//
// It reads the fstype from /proc/self/mountinfo, NOT statfs. devtmpfs is built on
// the shmem/tmpfs superblock, so statfs("/dev") returns TMPFS_MAGIC (0x1021994) —
// there is no distinct DEVTMPFS statfs magic — which would false-alarm on every
// healthy host. mountinfo is the authority findmnt itself uses.
func assertDevIsDevtmpfs() {
	fstype, err := mountFstype("/dev")
	if err != nil {
		log.Printf("[host-agent] dev-fs-guard: WARNING could not read /dev mount fstype: %v", err)
		captureErr(err, "dev-fs-guard", map[string]string{"host": hostID, "check": "mountinfo"})
		return
	}
	if fstype != "devtmpfs" {
		e := fmt.Errorf("/dev is %q, not devtmpfs — /dev may be shadowed by a leaked bind or replaced filesystem; the host's device nodes may be wrong", fstype)
		log.Printf("[host-agent] dev-fs-guard: WARNING %v — host stays schedulable, surfacing to Better Stack", e)
		captureErr(e, "dev-fs-guard", map[string]string{"host": hostID, "fstype": fstype})
	}
}

// mountFstype returns the filesystem type of the mount at exactly `target`, read
// from /proc/self/mountinfo (the same source findmnt uses).
func mountFstype(target string) (string, error) {
	return mountFstypeFrom("/proc/self/mountinfo", target)
}

// mountFstypeFrom parses a mountinfo-format file and returns the fstype of the
// mount at exactly `target`. If `target` is a mount point more than once (a stack
// of mounts), the LAST matching line wins — that's the mount actually visible at
// the path, i.e. a tmpfs/bind stacked over /dev is reported, which is exactly the
// shadow we want to catch. mountinfo field layout (man 5 proc): fields[4]=mount
// point; after the " - " separator, the next field is the fstype. Split out from
// mountFstype so the parser is unit-testable against a synthetic file.
func mountFstypeFrom(path, target string) (string, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	fstype := ""
	for _, line := range strings.Split(string(b), "\n") {
		if line == "" {
			continue
		}
		// Split on the mandatory " - " separator: pre[4]=mount point; post[0]=fstype.
		sep := strings.Index(line, " - ")
		if sep < 0 {
			continue
		}
		pre := strings.Fields(line[:sep])
		post := strings.Fields(line[sep+3:])
		if len(pre) < 5 || len(post) < 1 {
			continue
		}
		if pre[4] == target {
			fstype = post[0] // keep scanning; last match wins (topmost stacked mount)
		}
	}
	if fstype == "" {
		return "", fmt.Errorf("no mount found at %s in %s", target, path)
	}
	return fstype, nil
}

// mkDev packs (major, minor) into the dev_t layout syscall.Mknod expects on
// Linux (glibc gnu_dev_makedev: minor low 8 bits + high 12 bits, major in the
// middle). For our fixed nodes this reduces to (major<<8)|minor, but do it
// properly so the helper is correct for any node.
func mkDev(major, minor uint32) uint64 {
	dev := (uint64(minor) & 0xff) | ((uint64(major) & 0xfff) << 8)
	dev |= (uint64(minor) &^ 0xff) << 12
	dev |= (uint64(major) &^ 0xfff) << 32
	return dev
}

// ─────────────────────── runtime watcher ───────────────────────

// capSelfQuarantine tracks whether WE demoted this host to 'quarantined' due to
// a runtime capability failure. Guards the watcher against fighting an operator:
// we only re-assert 'ready' on recovery if the quarantine was OURS, never a
// manual one. Reset once we successfully flip back to ready.
var (
	capQuarMu         sync.Mutex
	capSelfQuarantine bool
)

// capabilityWatcher periodically re-verifies (and heals) every boot-critical
// capability on a RUNNING host. The startup self-test proves them once; this
// closes the runtime window where `tun`/`kvm` is rmmod'd, a /dev node is
// deleted, or an unattended-upgrade swaps the kernel out from under a running
// agent — after which every spawn would fail while the host still reported ready
// (the .119 failure was exactly a RUNTIME loss).
//
// On an un-healable failure it self-quarantines (POST /state quarantined) so the
// scheduler stops placing sandboxes here; captureErr surfaces it in Better Stack
// and the dashboard shows the state flip. On the next cycle where the check
// passes it re-asserts ready (only if the quarantine was ours). 30s cadence
// pulls a broken host out of rotation inside ~30s (vs. every session failing
// indefinitely) and is free on a healthy host.
func capabilityWatcher(ctx context.Context) {
	t := time.NewTicker(30 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		// Cheap re-probe of the cgroup launch mode on the SAME ticker: a deploy that
		// installs pt-vms.slice takes effect within 30s without restarting an agent
		// that is carrying live VMs. Deliberately does not self-quarantine on loss
		// (see refreshLaunchMode) — the control plane owns that policy.
		refreshLaunchMode()
		// Reflink (FICLONE) re-probe on the SAME ticker — but REPORT-ONLY and
		// NON-GATING: it never influences verifyRuntimeCapabilities below or host
		// readiness. Fired via a single-flight helper that runs the ioctl in its own
		// 5s-bounded goroutine, so a hung FICLONE can NEVER stall this watcher (the
		// only runtime kvm/tun-loss detector). Skips if a probe is still in flight.
		kickReflinkProbe()
		if err := verifyRuntimeCapabilities(); err != nil {
			log.Printf("[host-agent] cap-watch: host capability LOST at runtime and self-heal failed: %v — self-quarantining", err)
			captureErr(err, "cap-watch", map[string]string{"host": hostID})
			capQuarMu.Lock()
			already := capSelfQuarantine
			capQuarMu.Unlock()
			if already {
				continue // already demoted; don't spam /state
			}
			if serr := postJSON("/internal/hosts/"+hostID+"/state", map[string]any{"state": "quarantined"}, nil); serr != nil {
				log.Printf("[host-agent] cap-watch: failed to POST /state quarantined: %v", serr)
			} else {
				capQuarMu.Lock()
				capSelfQuarantine = true
				capQuarMu.Unlock()
				log.Printf("[host-agent] cap-watch: host state → quarantined (scheduler will skip this host until capability recovers)")
			}
			continue
		}
		// Healthy this cycle. If WE had quarantined the host, bring it back.
		capQuarMu.Lock()
		ours := capSelfQuarantine
		capQuarMu.Unlock()
		if ours {
			if serr := postJSON("/internal/hosts/"+hostID+"/state", map[string]any{"state": "ready"}, nil); serr != nil {
				log.Printf("[host-agent] cap-watch: capability recovered but failed to POST /state ready: %v — retrying next cycle", serr)
			} else {
				capQuarMu.Lock()
				capSelfQuarantine = false
				capQuarMu.Unlock()
				log.Printf("[host-agent] cap-watch: capability recovered → host state back to ready")
			}
		}
	}
}

// ─────────────────────── reflink (FICLONE) probe ───────────────────────
//
// A REPORT-ONLY, NON-GATING probe of whether the data-root filesystem supports
// reflinks (FICLONE / copy-on-write clones). Every per-VM overlay + template
// clone is a `cp --reflink=auto` (clone.go); on a reflink fs (XFS reflink=1, Btrfs)
// that's an O(1) CoW share, on a non-reflink fs it silently degrades to a full
// byte copy. Knowing which a host is on is the foundation the control plane needs
// to make placement/sizing decisions — but this PR is DELIBERATELY report-only:
// nothing here changes host readiness, placement, or clone behavior, and there is
// no strict mode. Enforcement is a later PR. verifyRuntimeCapabilities() never
// consults this verdict — that is the anti-mass-quarantine guarantee (a host on a
// non-reflink fs must keep serving; it just copies instead of clones).
//
// The probe is a FUNCTIONAL FICLONE: it writes a real nonzero source file and
// clones it to a real destination, then reads the clone back and byte-compares —
// so a kernel/fs that accepts the ioctl but produces a wrong image is caught as a
// distinct verify-mismatch (canary), not reported as supported.
//
// Robustness rules (all enforced below):
//   - QUAD-STATE verdict: UNKNOWN | SUPPORTED | UNSUPPORTED | ERROR(operational).
//   - Errno classification: EOPNOTSUPP/ENOTTY/EXDEV/EINVAL/ENOSYS => the fs
//     definitively does NOT support reflinks (UNSUPPORTED). EIO/ENOSPC/EROFS/
//     EACCES / any unknown errno / a setup failure / a timeout => an OPERATIONAL
//     error (ERROR) that says nothing about reflink support. A successful ioctl
//     whose readback bytes differ => verify-mismatch => ERROR/canary.
//   - SINGLE-FLIGHT + 5s TIMEOUT in a helper goroutine, so a hung ioctl can never
//     stall capabilityWatcher; skip-if-in-flight so probes never pile up.
//   - STICKY-LAST-DEFINITIVE: an operational ERROR never overwrites the last
//     definitive SUPPORTED/UNSUPPORTED verdict.
//   - DEBOUNCE: a transition only latches after 2 consecutive identical DEFINITIVE
//     results (~one extra 30s tick); the counter resets if the data-root st_dev
//     changes (a mount swapped under us) or an operational error interrupts.
//   - CLEANUP on every path + a pre-sweep of stale `.pt-reflinkchk-*` probe dirs.

// reflinkVerdict is the quad-state result of a reflink probe.
type reflinkVerdict int

const (
	reflinkUnknown     reflinkVerdict = iota // no definitive probe yet — heartbeat OMITS reflinkSupported
	reflinkSupported                         // FICLONE worked + verified — reflinkSupported=true
	reflinkUnsupported                       // FICLONE definitively rejected by the fs — reflinkSupported=false
	reflinkErrorState                        // operational error (I/O, setup, timeout, verify-mismatch) — sticky, never latches
)

func (v reflinkVerdict) String() string {
	switch v {
	case reflinkSupported:
		return "SUPPORTED"
	case reflinkUnsupported:
		return "UNSUPPORTED"
	case reflinkErrorState:
		return "ERROR"
	default:
		return "UNKNOWN"
	}
}

const (
	// reflinkProbeTimeout bounds one functional probe. A hung FICLONE ioctl must
	// never stall the capability watcher, so the probe runs in its own goroutine
	// and this is the wall it hits.
	reflinkProbeTimeout = 5 * time.Second
	// reflinkchkPrefix names the throwaway per-probe dirs under templates/ and vms/.
	// The leading dot + this exact prefix is what template/vm sweeps key off to skip
	// them (see reaper.go / presence.go), and what the probe pre-sweeps at start.
	reflinkchkPrefix = ".pt-reflinkchk-"
	// reflinkDebounceN is how many consecutive identical DEFINITIVE results are
	// required before a transition latches (~one extra 30s tick of confirmation).
	reflinkDebounceN = 2
)

// ficloneFn is the FICLONE ioctl, injected through a package var so tests can force
// any outcome (success/errno/verify-mismatch) without needing a real reflink fs.
var ficloneFn = func(dstFd, srcFd int) error { return unix.IoctlFileClone(dstFd, srcFd) }

// reflinkDevFn returns the st_dev of the data root, injected so tests can force a
// mount-race (dev change) to prove the debounce counter resets.
var reflinkDevFn = func() (uint64, bool) { return statDev(dataRoot) }

// reflinkProbeResult is one probe outcome: a verdict plus a short operational or
// classification detail (empty on a clean SUPPORTED).
type reflinkProbeResult struct {
	verdict reflinkVerdict
	errText string
}

var (
	reflinkMu             sync.Mutex
	reflinkLatched        reflinkVerdict // last DEFINITIVE verdict latched (Unknown/Supported/Unsupported)
	reflinkProbeErrText   string         // last operational/classification detail (heartbeat: reflinkProbeError)
	reflinkInFlight       bool           // single-flight guard
	reflinkPendingVerdict reflinkVerdict // debounce candidate
	reflinkPendingCount   int            // consecutive identical DEFINITIVE results
	reflinkDataRootDev    uint64         // st_dev of dataRoot at last apply (mount-race reset)
	reflinkDevKnown       bool
)

// statDev returns the st_dev of path.
func statDev(path string) (uint64, bool) {
	var st syscall.Stat_t
	if err := syscall.Stat(path, &st); err != nil {
		return 0, false
	}
	return uint64(st.Dev), true
}

// classifyFICLONEError maps a raw FICLONE ioctl error to a verdict. This is the
// pure, FS-free classification core (unit-tested against every errno):
//   - nil                                         => SUPPORTED (caller still verifies bytes)
//   - EOPNOTSUPP/ENOTTY/EXDEV/EINVAL/ENOSYS       => UNSUPPORTED (fs can't reflink)
//   - EIO/ENOSPC/EROFS/EACCES/unknown/non-errno   => ERROR (operational; says nothing about support)
func classifyFICLONEError(err error) reflinkProbeResult {
	if err == nil {
		return reflinkProbeResult{verdict: reflinkSupported}
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		switch errno {
		case unix.EOPNOTSUPP, unix.ENOTTY, unix.EXDEV, unix.EINVAL, unix.ENOSYS:
			return reflinkProbeResult{verdict: reflinkUnsupported, errText: "FICLONE unsupported (" + errno.Error() + ")"}
		case unix.EIO, unix.ENOSPC, unix.EROFS, unix.EACCES:
			return reflinkProbeResult{verdict: reflinkErrorState, errText: "FICLONE operational error (" + errno.Error() + ")"}
		}
		// Unknown errno — treat as operational, NEVER as a definitive unsupported.
		return reflinkProbeResult{verdict: reflinkErrorState, errText: "FICLONE unexpected errno (" + errno.Error() + ")"}
	}
	// Non-errno error (our own wrapper / setup) — operational.
	return reflinkProbeResult{verdict: reflinkErrorState, errText: "FICLONE error: " + err.Error()}
}

// sweepStaleReflinkchk removes any leftover `.pt-reflinkchk-*` probe dirs under dir
// (from a crashed or timed-out prior probe). Best-effort.
func sweepStaleReflinkchk(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		if e.IsDir() && strings.HasPrefix(e.Name(), reflinkchkPrefix) {
			_ = os.RemoveAll(filepath.Join(dir, e.Name()))
		}
	}
}

// probeReflinkOnce runs ONE functional FICLONE probe against `root`: it creates a
// unique 0700 probe dir under both templates/ and vms/, writes a nonzero 0600
// source (O_NOFOLLOW) in the templates probe dir, FICLONEs it into a 0600 dst in
// the vms probe dir, then reads the dst back and byte-verifies. Every path — setup
// failure, unsupported, error, success — cleans up both probe dirs. Returns the
// classified result; the ioctl itself is `ficloneFn` so tests can force outcomes.
func probeReflinkOnce(root string) reflinkProbeResult {
	templatesDir := filepath.Join(root, "templates")
	vmsDir := filepath.Join(root, "vms")
	// Pre-sweep stale probe dirs from a prior crashed/timed-out probe.
	sweepStaleReflinkchk(templatesDir)
	sweepStaleReflinkchk(vmsDir)

	if err := os.MkdirAll(templatesDir, 0755); err != nil {
		return reflinkProbeResult{verdict: reflinkErrorState, errText: "probe setup: mkdir templates: " + err.Error()}
	}
	if err := os.MkdirAll(vmsDir, 0755); err != nil {
		return reflinkProbeResult{verdict: reflinkErrorState, errText: "probe setup: mkdir vms: " + err.Error()}
	}
	// MkdirTemp creates the dir 0700 with a unique `.pt-reflinkchk-<rand>` name.
	srcDir, err := os.MkdirTemp(templatesDir, reflinkchkPrefix+"*")
	if err != nil {
		return reflinkProbeResult{verdict: reflinkErrorState, errText: "probe setup: srcdir: " + err.Error()}
	}
	defer os.RemoveAll(srcDir)
	dstDir, err := os.MkdirTemp(vmsDir, reflinkchkPrefix+"*")
	if err != nil {
		return reflinkProbeResult{verdict: reflinkErrorState, errText: "probe setup: dstdir: " + err.Error()}
	}
	defer os.RemoveAll(dstDir)

	srcPath := filepath.Join(srcDir, "src")
	dstPath := filepath.Join(dstDir, "dst")

	// Nonzero source, 0600, O_EXCL|O_NOFOLLOW. FICLONE of a zero-length file can
	// no-op on some fs and prove nothing, so write a real payload.
	content := []byte(fmt.Sprintf("pt-reflink-probe\x00%x%s", time.Now().UnixNano(), strings.Repeat("x", 4096)))
	sf, err := os.OpenFile(srcPath, os.O_CREATE|os.O_WRONLY|os.O_EXCL|unix.O_NOFOLLOW, 0600)
	if err != nil {
		return reflinkProbeResult{verdict: reflinkErrorState, errText: "probe setup: create src: " + err.Error()}
	}
	if _, err := sf.Write(content); err != nil {
		sf.Close()
		return reflinkProbeResult{verdict: reflinkErrorState, errText: "probe setup: write src: " + err.Error()}
	}
	if err := sf.Sync(); err != nil {
		sf.Close()
		return reflinkProbeResult{verdict: reflinkErrorState, errText: "probe setup: sync src: " + err.Error()}
	}
	sf.Close()

	srcRO, err := os.OpenFile(srcPath, os.O_RDONLY|unix.O_NOFOLLOW, 0)
	if err != nil {
		return reflinkProbeResult{verdict: reflinkErrorState, errText: "probe: open src: " + err.Error()}
	}
	defer srcRO.Close()
	dstF, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_EXCL|unix.O_NOFOLLOW, 0600)
	if err != nil {
		return reflinkProbeResult{verdict: reflinkErrorState, errText: "probe: create dst: " + err.Error()}
	}
	cloneErr := ficloneFn(int(dstF.Fd()), int(srcRO.Fd()))
	dstF.Close()

	res := classifyFICLONEError(cloneErr)
	if res.verdict != reflinkSupported {
		return res // UNSUPPORTED or ERROR — no readback needed
	}
	// ioctl reported success — VERIFY the bytes. A mismatch is a distinct
	// verify-mismatch canary (ERROR), never reported as SUPPORTED.
	got, err := os.ReadFile(dstPath)
	if err != nil {
		return reflinkProbeResult{verdict: reflinkErrorState, errText: "probe: readback dst: " + err.Error()}
	}
	if !bytes.Equal(got, content) {
		return reflinkProbeResult{verdict: reflinkErrorState, errText: fmt.Sprintf("FICLONE verify-mismatch: clone is %d bytes, source is %d (canary)", len(got), len(content))}
	}
	return reflinkProbeResult{verdict: reflinkSupported}
}

// applyReflinkResult folds one probe result into the sticky/debounced state under
// the lock. Sticky-last-definitive: an operational ERROR never clobbers the latched
// SUPPORTED/UNSUPPORTED. Debounce: 2 consecutive identical definitive results latch
// a transition; a data-root st_dev change (mount race) or an operational error
// resets the debounce streak.
func applyReflinkResult(res reflinkProbeResult) {
	reflinkMu.Lock()
	defer reflinkMu.Unlock()

	// Mount-race reset: a swapped data-root fs invalidates any debounce streak
	// measured against the old device.
	if dev, ok := reflinkDevFn(); ok {
		if reflinkDevKnown && dev != reflinkDataRootDev {
			reflinkPendingVerdict = reflinkUnknown
			reflinkPendingCount = 0
		}
		reflinkDataRootDev = dev
		reflinkDevKnown = true
	}

	switch res.verdict {
	case reflinkSupported, reflinkUnsupported:
		if res.verdict == reflinkPendingVerdict {
			reflinkPendingCount++
		} else {
			reflinkPendingVerdict = res.verdict
			reflinkPendingCount = 1
		}
		if reflinkPendingCount >= reflinkDebounceN {
			reflinkLatched = res.verdict
		}
		// On SUPPORTED errText is ""; on UNSUPPORTED it carries the classifying errno.
		reflinkProbeErrText = res.errText
	default: // operational ERROR — sticky-last-definitive: DO NOT touch reflinkLatched.
		reflinkProbeErrText = res.errText
		reflinkPendingVerdict = reflinkUnknown
		reflinkPendingCount = 0
	}
}

// releaseReflinkInFlight clears the single-flight guard.
func releaseReflinkInFlight() {
	reflinkMu.Lock()
	reflinkInFlight = false
	reflinkMu.Unlock()
}

// kickReflinkProbe launches a single-flight, 5s-bounded probe and RETURNS
// IMMEDIATELY — capabilityWatcher is never blocked. If a probe is already in
// flight it is a no-op (no goroutine pileup). On timeout it records an operational
// error (the sticky rule keeps any prior verdict) and holds the single-flight until
// the hung probe actually returns, so a wedged ioctl cannot spawn a pileup.
func kickReflinkProbe() {
	reflinkMu.Lock()
	if reflinkInFlight {
		reflinkMu.Unlock()
		return
	}
	reflinkInFlight = true
	reflinkMu.Unlock()

	go func() {
		done := make(chan reflinkProbeResult, 1)
		go func() { done <- probeReflinkOnce(dataRoot) }()
		select {
		case res := <-done:
			applyReflinkResult(res)
			releaseReflinkInFlight()
		case <-time.After(reflinkProbeTimeout):
			applyReflinkResult(reflinkProbeResult{verdict: reflinkErrorState, errText: "reflink probe timed out after " + reflinkProbeTimeout.String()})
			// Release only once the hung probe finishes — never before, or a wedged
			// ioctl would let the next tick pile on another probe.
			go func() { <-done; releaseReflinkInFlight() }()
		}
	}()
}

// reflinkStartupProbe runs one bounded functional probe at startup, applies it, and
// logs a one-line banner for ssh-level visibility. The verdict does not fully latch
// until the debounce is satisfied by the next capabilityWatcher tick.
func reflinkStartupProbe() {
	done := make(chan reflinkProbeResult, 1)
	go func() { done <- probeReflinkOnce(dataRoot) }()
	var res reflinkProbeResult
	select {
	case res = <-done:
	case <-time.After(reflinkProbeTimeout):
		res = reflinkProbeResult{verdict: reflinkErrorState, errText: "reflink probe timed out after " + reflinkProbeTimeout.String()}
	}
	applyReflinkResult(res)
	detail := ""
	if res.errText != "" {
		detail = " — " + res.errText
	}
	log.Printf("[host-agent] reflink probe (startup): %s%s [REPORT-ONLY: never gates readiness/placement/clone; reflinkSupported is advertised only after a debounced definitive verdict]", res.verdict, detail)
}

// reflinkHeartbeatFields returns the wire-contract reflink fields to merge into a
// heartbeat body:
//   - supported is non-nil ONLY when a definitive verdict is latched: &true for
//     SUPPORTED, &false ONLY for a definitive UNSUPPORTED. UNKNOWN => nil => the
//     caller OMITS reflinkSupported (never a speculative default-false).
//   - probeErr is the last operational/classification detail, or "" to omit.
func reflinkHeartbeatFields() (supported *bool, probeErr string) {
	reflinkMu.Lock()
	defer reflinkMu.Unlock()
	switch reflinkLatched {
	case reflinkSupported:
		t := true
		supported = &t
	case reflinkUnsupported:
		f := false
		supported = &f
	}
	return supported, reflinkProbeErrText
}
