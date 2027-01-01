package main

import (
	"os"
	"strings"
	"syscall"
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

// TestCoreCharNodeTable locks the FULL core /dev set the guard heals, with the
// kernel-fixed major:minor for each. These are the plain memory/entropy nodes
// that vanished in the .119 incident alongside kvm/tun. A wrong coordinate would
// mknod a node that opens but binds the wrong driver (e.g. a /dev/null that
// isn't actually the bit-bucket) — silently corrupting every consumer.
func TestCoreCharNodeTable(t *testing.T) {
	want := map[string]struct {
		major, minor uint32
		critical     bool
	}{
		// path → (major, minor, critical). All char-major 1 (mem driver), all
		// heal-and-warn (critical=false): they self-heal each cycle so must NOT
		// quarantine the host — only spawn-gating kvm/tun quarantine.
		"/dev/null":    {1, 3, false},
		"/dev/zero":    {1, 5, false},
		"/dev/random":  {1, 8, false},
		"/dev/urandom": {1, 9, false},
	}
	if len(coreCharNodes) != len(want) {
		t.Fatalf("coreCharNodes has %d entries; want %d (%v)", len(coreCharNodes), len(want), keysOf(want))
	}
	for _, n := range coreCharNodes {
		w, ok := want[n.path]
		if !ok {
			t.Fatalf("coreCharNodes has unexpected node %q", n.path)
		}
		if n.major != w.major || n.minor != w.minor {
			t.Fatalf("%s = (%d,%d); want kernel-fixed (%d,%d)", n.path, n.major, n.minor, w.major, w.minor)
		}
		if n.critical != w.critical {
			t.Fatalf("%s critical = %v; want %v (core mem/entropy nodes self-heal → heal-and-warn, never quarantine)", n.path, n.critical, w.critical)
		}
		// The packed dev_t the heal will hand mknod must round-trip back to the
		// same coordinates — proves ensureDevNode's create and devMatches's
		// verify agree, so a freshly-healed node is judged correct next cycle.
		dev := mkDev(n.major, n.minor)
		if gotMaj, gotMin := unix_major(dev), unix_minor(dev); gotMaj != n.major || gotMin != n.minor {
			t.Fatalf("%s dev_t round-trip: mkDev→decode = (%d,%d); want (%d,%d)", n.path, gotMaj, gotMin, n.major, n.minor)
		}
	}
}

func keysOf(m map[string]struct {
	major, minor uint32
	critical     bool
}) []string {
	ks := make([]string, 0, len(m))
	for k := range m {
		ks = append(ks, k)
	}
	return ks
}

// TestDevTDecodeInverse fences unix_major/unix_minor as the exact inverse of
// mkDev across the split-field boundary (minor ≥ 256, major ≥ 4096). devMatches
// relies on this to detect a char node pointing at the WRONG driver; a broken
// decode would make the guard think a mis-numbered node is correct and never
// heal it.
func TestDevTDecodeInverse(t *testing.T) {
	cases := []struct{ major, minor uint32 }{
		{1, 3}, {1, 5}, {1, 8}, {1, 9}, // the core nodes
		{10, 200}, {10, 232}, {10, 229}, // tun, kvm, fuse
		{259, 0},         // blk major that spills the 12-bit field (nvme)
		{4, 300},         // minor spills 8 bits
		{4096, 65536},    // both fields spill
		{0xfff, 0xfffff}, // max fields
	}
	for _, c := range cases {
		dev := mkDev(c.major, c.minor)
		if gotMaj, gotMin := unix_major(dev), unix_minor(dev); gotMaj != c.major || gotMin != c.minor {
			t.Fatalf("round-trip (%d,%d): dev=%#x decode=(%d,%d)", c.major, c.minor, dev, gotMaj, gotMin)
		}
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
	for _, want := range []string{"/dev/kvm", "/dev/net/tun", "cloud-hypervisor", "invm-agent", "vmlinux"} {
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

// TestCoreCharNodePolicy fences the heal-vs-quarantine policy for the core /dev
// set: they must be HEALED (mknod at fixed coords, regular-file replaced) but
// heal-and-warn only — a failed heal must NOT quarantine the host. This is the
// deliberate distinction from kvm/tun, which DO gate readiness.
func TestCoreCharNodePolicy(t *testing.T) {
	src := capabilitiesSrc(t)
	// The core-node heal must be wired into the guard.
	if !strings.Contains(src, "ensureCoreCharNodes()") {
		t.Fatal("verifyRuntimeCapabilities must call ensureCoreCharNodes() — the core /dev set (null/zero/random/urandom) is unhealed otherwise")
	}
	// It must be heal-and-warn (surface to Better Stack), never a hard return
	// that fails readiness — ensureCoreCharNodes returns nothing and is called as
	// a bare statement (not `if err := … ; err != nil { return }`).
	if strings.Contains(src, "if err := ensureCoreCharNodes()") {
		t.Fatal("ensureCoreCharNodes must NOT gate readiness — core mem/entropy nodes self-heal, so a failed heal warns, never quarantines")
	}
	if !strings.Contains(src, `captureErr(err, "dev-heal"`) {
		t.Fatal("a failed core-node heal must surface to Better Stack (captureErr with dev-heal tag)")
	}
	// ensureDevNode must detect a WRONG-TYPE node (regular file) AND a char node
	// with the WRONG driver (wrong major:minor) — a regular-file /dev/null must be
	// replaced. Fenced by the presence of the type check + the coordinate check.
	if !strings.Contains(src, "os.ModeCharDevice != 0 && devMatches(fi,") {
		t.Fatal("ensureDevNode must require BOTH correct type AND correct major:minor — else a regular-file or wrong-driver /dev/null is left in place")
	}
	if !strings.Contains(src, "func devMatches(") {
		t.Fatal("devMatches (major:minor comparison of an existing char node) missing — a wrong-driver node would be treated as correct")
	}
}

// TestDevIsDevtmpfsGuard fences the /dev-corruption backstop: /dev must be
// asserted to be a real devtmpfs mount (via /proc/self/mountinfo fstype), wired
// into the guard, and heal-and-WARN only (captured to Better Stack, never
// quarantine — a shadowed /dev, e.g. a leaked builder bind, is not safely
// auto-repairable mid-flight and quarantine-flapping helps no one). Any regression
// that drops the check, reverts to statfs magic, or turns it into a readiness gate
// tips this red.
// TestCoreCharNodesHealBeforeAnyExec fences the ordering. Every other check
// shells out, and os/exec opens /dev/null for a nil stdin, so with /dev/null
// gone the TAP probe failed with "open /dev/null: no such file or directory"
// and returned before the heal ran: the host never recovered. The heal must
// come before the first exec in the guard, and before the launch-mode probe
// in the watcher.
func TestCoreCharNodesHealBeforeAnyExec(t *testing.T) {
	src := capabilitiesSrc(t)
	start := strings.Index(src, "func verifyRuntimeCapabilities() error {")
	if start < 0 {
		t.Fatal("verifyRuntimeCapabilities not found")
	}
	body := src[start:]
	heal := strings.Index(body, "ensureCoreCharNodes()")
	if heal < 0 {
		t.Fatal("verifyRuntimeCapabilities must call ensureCoreCharNodes()")
	}
	for _, first := range []string{"ensureKVM()", "ensureTAPCapability()", "exec.Command("} {
		if i := strings.Index(body, first); i >= 0 && i < heal {
			t.Fatalf("%s runs before ensureCoreCharNodes(); with /dev/null missing it fails before the heal is reached", first)
		}
	}
	w := strings.Index(src, "func capabilityWatcher(")
	if w < 0 {
		t.Fatal("capabilityWatcher not found")
	}
	watch := src[w:]
	if v, r := strings.Index(watch, "verifyRuntimeCapabilities()"), strings.Index(watch, "refreshLaunchMode()"); v < 0 || r < 0 || r < v {
		t.Fatal("capabilityWatcher must run verifyRuntimeCapabilities (which heals /dev/null) before refreshLaunchMode execs systemctl")
	}
}

func TestDevIsDevtmpfsGuard(t *testing.T) {
	src := capabilitiesSrc(t)
	if !strings.Contains(src, "assertDevIsDevtmpfs()") {
		t.Fatal("verifyRuntimeCapabilities must call assertDevIsDevtmpfs() — a /dev shadowed by a leaked bind would go undetected otherwise (the /dev-corruption class)")
	}
	// Must read fstype from mountinfo, NOT statfs magic: devtmpfs sits on the
	// tmpfs/shmem superblock so statfs("/dev") returns TMPFS_MAGIC (0x1021994) —
	// no distinct DEVTMPFS magic exists — which would false-alarm on every healthy
	// host. (Caught live on prod node-1: the statfs approach flagged a devtmpfs
	// /dev as "not devtmpfs" every 30s.)
	if strings.Contains(src, `syscall.Statfs("/dev"`) || strings.Contains(src, "devtmpfsMagic") {
		t.Fatal("assertDevIsDevtmpfs must NOT use statfs magic — devtmpfs statfs returns TMPFS_MAGIC; read the fstype from /proc/self/mountinfo instead")
	}
	if !strings.Contains(src, `mountFstype("/dev")`) {
		t.Fatal("assertDevIsDevtmpfs must read /dev's fstype via mountFstype (parses /proc/self/mountinfo, the source findmnt uses)")
	}
	if !strings.Contains(src, `/proc/self/mountinfo`) {
		t.Fatal("mountFstype must read /proc/self/mountinfo — the authoritative per-mount fstype source")
	}
	// Must compare against the literal fstype "devtmpfs".
	if !strings.Contains(src, `!= "devtmpfs"`) {
		t.Fatal("assertDevIsDevtmpfs must require the /dev mount fstype to be exactly devtmpfs")
	}
	// Must surface to Better Stack (captureErr with the dev-fs-guard tag).
	if !strings.Contains(src, `"dev-fs-guard"`) {
		t.Fatal("a non-devtmpfs /dev must surface to Better Stack (captureErr with dev-fs-guard tag)")
	}
	// Must NOT gate readiness: assertDevIsDevtmpfs returns nothing and is called
	// as a bare statement, never `if err := … ; err != nil { return }`.
	if strings.Contains(src, "if err := assertDevIsDevtmpfs()") {
		t.Fatal("assertDevIsDevtmpfs must NOT gate readiness — a shadowed /dev warns, never quarantines (not safely auto-repairable mid-flight)")
	}
}

// TestMountFstypeParsing exercises mountFstype's mountinfo parsing directly with a
// synthetic file: the fstype comes from after the " - " separator, and when a path
// is mounted more than once (a stack) the LAST (topmost, visible) mount wins — the
// exact shadow the guard must catch.
func TestMountFstypeParsing(t *testing.T) {
	dir := t.TempDir()
	mi := dir + "/mountinfo"
	// Two /dev lines: a real devtmpfs, then a tmpfs stacked on top (the shadow).
	// Plus an unrelated mount to prove exact-path matching.
	content := "" +
		"22 1 0:5 / /dev rw,nosuid - devtmpfs udev rw,size=100k\n" +
		"999 22 0:99 / /devextra rw - ext4 /dev/sda1 rw\n" +
		"40 22 0:88 / /dev rw,nosuid - tmpfs shadow rw,size=1k\n"
	if err := os.WriteFile(mi, []byte(content), 0644); err != nil {
		t.Fatal(err)
	}
	got, err := mountFstypeFrom(mi, "/dev")
	if err != nil {
		t.Fatalf("mountFstypeFrom: %v", err)
	}
	if got != "tmpfs" {
		t.Fatalf("stacked /dev fstype = %q; want tmpfs (last/topmost mount wins — the shadow the guard catches)", got)
	}
	// Exact-path match: /devextra must not be confused with /dev.
	if got, _ := mountFstypeFrom(mi, "/devextra"); got != "ext4" {
		t.Fatalf("/devextra fstype = %q; want ext4 (exact-path match, no prefix confusion)", got)
	}
	if _, err := mountFstypeFrom(mi, "/nonexistent"); err == nil {
		t.Fatal("mountFstypeFrom must error for a path with no mount")
	}
}

// TestEnsureDevNodeHealLive actually exercises the mknod-heal on a temp path (NOT
// a real /dev node — safe, isolated). Root-gated: mknod needs CAP_MKNOD. Proves
// the three heal transitions the guard depends on:
//  1. missing        → created as the correct char device
//  2. regular file   → detected + replaced with the correct char device
//  3. wrong driver   → detected (wrong major:minor) + replaced
//
// This is the isolated reproduction the item asks for: given a missing/wrong
// node the guard recreates it as the correct char device.
func TestEnsureDevNodeHealLive(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("mknod needs root (CAP_MKNOD); heal path proven by the in-prod adversarial e2e")
	}
	dir := t.TempDir()
	// Use /dev/null's coordinates (1:3) at an isolated path — never touch the real node.
	const maj, min = 1, 3
	path := dir + "/fake-null"

	assertCorrectCharNode := func(stage string) {
		fi, err := os.Stat(path)
		if err != nil {
			t.Fatalf("%s: stat after heal: %v", stage, err)
		}
		if fi.Mode()&os.ModeCharDevice == 0 {
			t.Fatalf("%s: healed node is not a char device (mode %v)", stage, fi.Mode())
		}
		if !devMatches(fi, maj, min) {
			t.Fatalf("%s: healed node has wrong major:minor (want %d:%d)", stage, maj, min)
		}
		if fi.Mode().Perm() != 0o666 {
			t.Fatalf("%s: healed node perms = %v; want 0666", stage, fi.Mode().Perm())
		}
	}

	// 1. missing → created.
	if err := ensureDevNode(path, maj, min); err != nil {
		t.Fatalf("heal missing node: %v", err)
	}
	assertCorrectCharNode("missing")

	// Idempotent: a correct node is left in place (no error, still correct).
	if err := ensureDevNode(path, maj, min); err != nil {
		t.Fatalf("heal correct node (idempotent): %v", err)
	}
	assertCorrectCharNode("idempotent")

	// 2. regular file → replaced. THE "regular-file /dev/null must be replaced" case.
	if err := os.Remove(path); err != nil {
		t.Fatalf("remove node: %v", err)
	}
	if err := os.WriteFile(path, []byte("not a device"), 0644); err != nil {
		t.Fatalf("write regular file: %v", err)
	}
	if err := ensureDevNode(path, maj, min); err != nil {
		t.Fatalf("heal regular-file node: %v", err)
	}
	assertCorrectCharNode("regular-file-replaced")

	// 3. wrong driver (char node with wrong major:minor) → replaced.
	if err := os.Remove(path); err != nil {
		t.Fatalf("remove node: %v", err)
	}
	if err := syscall.Mknod(path, syscall.S_IFCHR|0o666, int(mkDev(1, 5))); err != nil { // /dev/zero coords
		t.Fatalf("mknod wrong-driver node: %v", err)
	}
	if err := ensureDevNode(path, maj, min); err != nil {
		t.Fatalf("heal wrong-driver node: %v", err)
	}
	assertCorrectCharNode("wrong-driver-replaced")
}
