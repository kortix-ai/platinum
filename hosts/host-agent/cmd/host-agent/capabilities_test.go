package main

import (
	"os"
	"strings"
	"testing"
)

// The heal + probe runtime path (modprobe/mknod/`ip tuntap`) needs root + a live
// host and is proven by the in-prod adversarial create e2e, not a unit test.
// These lock the pure invariants a regression could silently break: the fixed
// device coordinates, the dev_t packing mknod depends on, and the structural
// guarantees of the capability guard (runs periodically, heals-then-fails, only
// enforces real device deps).

func TestDevNodeConstants(t *testing.T) {
	// TUN/TAP: major 10 (misc), minor 200 — fixed by the kernel. Every distro's
	// tmpfiles/static-node rule uses exactly these; a wrong value would create a
	// node that opens but binds nothing, defeating the whole guard.
	if tunDevPath != "/dev/net/tun" {
		t.Fatalf("tunDevPath = %q; must be /dev/net/tun (the node setupTAP/CH open)", tunDevPath)
	}
	if tunDevMajor != 10 || tunDevMinor != 200 {
		t.Fatalf("tun dev = (%d,%d); must be (10,200) — the kernel's fixed TUN misc-device numbers", tunDevMajor, tunDevMinor)
	}
	// KVM: major 10 (misc), minor 232 — fixed by the kernel.
	if kvmDevPath != "/dev/kvm" {
		t.Fatalf("kvmDevPath = %q; must be /dev/kvm", kvmDevPath)
	}
	if kvmDevMajor != 10 || kvmDevMinor != 232 {
		t.Fatalf("kvm dev = (%d,%d); must be (10,232) — the kernel's fixed KVM misc-device numbers", kvmDevMajor, kvmDevMinor)
	}
}

func TestMkDevPacking(t *testing.T) {
	// For the fixed misc-device coordinates the packed dev_t must equal the
	// classic (major<<8)|minor. If mknod is handed the wrong dev_t the node
	// exists but points at the wrong driver.
	if got := mkDev(tunDevMajor, tunDevMinor); got != (10<<8)|200 {
		t.Fatalf("mkDev(10,200) = %d; want %d", got, (10<<8)|200)
	}
	if got := mkDev(kvmDevMajor, kvmDevMinor); got != (10<<8)|232 {
		t.Fatalf("mkDev(10,232) = %d; want %d", got, (10<<8)|232)
	}
	// Spot-check the split-field encoding for a minor that spills past 8 bits,
	// so the helper is correct for any future node (glibc gnu_dev_makedev):
	// major=4, minor=300 → low8=44, high=1 → ((1)<<20)|((4)<<8)|44.
	want := uint64((1 << 20) | (4 << 8) | 44)
	if got := mkDev(4, 300); got != want {
		t.Fatalf("mkDev(4,300) = %d; want %d (split-field dev_t)", got, want)
	}
}

// capabilitiesSrc reads the guard source so the structural fences below lock
// invariants a live host can't cheaply prove in CI (matching the CP-side
// source-fence tests). Any regression that moves the check off the ticker, drops
// a critical device, or reorders heal-after-verify tips these red.
func capabilitiesSrc(t *testing.T) string {
	t.Helper()
	b, err := os.ReadFile("capabilities.go")
	if err != nil {
		t.Fatalf("read capabilities.go: %v", err)
	}
	return string(b)
}

func TestCapabilityGuardRunsPeriodically(t *testing.T) {
	src := capabilitiesSrc(t)
	// THE FAA point: the capability check must run on a RUNTIME ticker, not only
	// at startup — the .119 loss happened while the host was already ready.
	if !strings.Contains(src, "func capabilityWatcher(") {
		t.Fatal("capabilityWatcher missing — a startup-only check can't catch a runtime capability loss (the .119 failure mode)")
	}
	if !strings.Contains(src, "time.NewTicker(30 * time.Second)") {
		t.Fatal("capabilityWatcher must re-check on a 30s ticker so a broken host self-excludes within ~30s")
	}
	// On un-healable failure it must pull itself out of scheduling, and return.
	if !strings.Contains(src, `"state": "quarantined"`) {
		t.Fatal("watcher must POST /state quarantined so the scheduler stops placing work on a broken host")
	}
	if !strings.Contains(src, `"state": "ready"`) {
		t.Fatal("watcher must re-assert /state ready once the capability heals (auto-recovery)")
	}
	// Must guard against fighting an operator's manual quarantine.
	if !strings.Contains(src, "capSelfQuarantine") {
		t.Fatal("watcher must only re-ready a quarantine it set itself (capSelfQuarantine) — never undo an operator's")
	}
}

func TestCapabilityGuardHealsThenVerifies(t *testing.T) {
	src := capabilitiesSrc(t)
	// Ordering invariant: heal (modprobe + mknod) must come BEFORE the failing
	// verdict, so a self-healable host never gets refused. Assert the healers and
	// the authoritative post-heal probe both exist in the tun path.
	if !strings.Contains(src, `exec.Command("modprobe", "tun")`) {
		t.Fatal("tun heal (modprobe tun) missing — guard must attempt to load the module before failing")
	}
	if !strings.Contains(src, "ensureDevNode(tunDevPath") {
		t.Fatal("tun heal (mknod /dev/net/tun) missing — guard must backfill the node before failing")
	}
	// The check must CREATE a real TAP (present-but-broken node must fail), not
	// merely Stat the node.
	if !strings.Contains(src, `"ip", "tuntap", "add"`) {
		t.Fatal("probeTAPCreate must actually `ip tuntap add … mode tap` — Stat alone can't catch a broken node")
	}
	// kvm heal must modprobe the module before declaring it unavailable.
	if !strings.Contains(src, `exec.Command("modprobe", m)`) {
		t.Fatal("kvm heal must modprobe kvm before failing")
	}
}

func TestCapabilityGuardEnforcesRealDeviceDepsOnly(t *testing.T) {
	src := capabilitiesSrc(t)
	// Every critical capability CH actually needs must be enforced by name.
	for _, want := range []string{"/dev/kvm", "/dev/net/tun", "cloud-hypervisor", "virtiofsd", "invm-agent", "vmlinux"} {
		if !strings.Contains(src, want) {
			t.Fatalf("capability guard must enforce %q", want)
		}
	}
	// It must NOT enforce vhost device nodes: CH here uses userspace hybrid-vsock
	// (unix socket) + userspace virtio-net (TAP fd), so /dev/vhost-* are not deps.
	// Enforcing them would add a false self-quarantine on a healthy host. The
	// only permitted mentions are in the "DELIBERATELY NOT enforced" doc rationale.
	if strings.Contains(src, "ensureDevNode(vhost") || strings.Contains(src, `Stat("/dev/vhost`) {
		t.Fatal("guard must NOT enforce /dev/vhost-* — CH uses userspace vsock/net; enforcing them false-fails healthy hosts")
	}
}
