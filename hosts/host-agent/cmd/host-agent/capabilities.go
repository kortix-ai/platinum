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
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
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

// verifyRuntimeCapabilities is the single authority. It self-heals then verifies
// every boot-critical host prerequisite. Returns nil only when the host can
// actually launch a sandbox right now; a descriptive error otherwise. Safe to
// call repeatedly (startup + ticker): fully idempotent, leaves no lasting state
// on the success path (the probe TAP it creates is deleted before returning).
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
// missing or the wrong kind of node. Idempotent: a correct existing node is left
// in place (perms re-asserted). Shared by the tun + kvm heals.
func ensureDevNode(path string, major, minor uint32) error {
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		return fmt.Errorf("mkdir %s: %w", filepath.Dir(path), err)
	}
	if fi, err := os.Stat(path); err == nil {
		if fi.Mode()&os.ModeCharDevice != 0 {
			if fi.Mode().Perm() != 0o666 {
				_ = os.Chmod(path, 0o666)
			}
			return nil
		}
		// Exists but wrong type (e.g. a regular file from a bad tmpfiles rule) —
		// remove so mknod can recreate it correctly.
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
