package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// Host integration fence for the restoreVM non-clone TAP+IP leak fix (PR #27,
// fix #2). It drives the REAL restoreVM down the non-clone error path AFTER the
// IP + TAP have been reserved — forcing MkdirAll(jailDir/snap) to fail by
// pre-creating that path as a regular file — then asserts the IP slot was
// released back into usedIPs and the TAP was torn down.
//
//	FIX : IP released, TAP gone.
//	BUG : usedIPs still holds the slot (leaks until restart) and the TAP lingers.
//
// Needs root (`ip tuntap add` → CAP_NET_ADMIN) and the host bridge pt-br0, so
// it self-skips unless PT_HOST_INTEGRATION=1. Run on a host with:
//
//	sudo -E env PT_HOST_INTEGRATION=1 go test -run TestRestoreVMNonClone -v ./cmd/host-agent
func TestRestoreVMNonCloneCleansUpOnError(t *testing.T) {
	if os.Getenv("PT_HOST_INTEGRATION") != "1" {
		t.Skip("host integration test; set PT_HOST_INTEGRATION=1 on a real host to run")
	}
	if os.Geteuid() != 0 {
		t.Fatal("must run as root (ip tuntap add needs CAP_NET_ADMIN)")
	}
	dataRoot = t.TempDir()

	const sbx = "sbx_ttest_restorevm"
	const snap = "snap_ttest"
	const tap = "pt-ttest9"
	const mac = "02:42:00:00:63:63" // → ip 10.42.99.99
	const ipOct = (99 << 8) | 99

	// Snapshot dir: a Net device (so an IP+TAP get reserved), NO disks (skip the
	// rootfs cp), no snap-meta.json (not disk-only), no rootfs.ext4.
	snapDir := filepath.Join(dataRoot, "snapshots", sbx, snap)
	if err := os.MkdirAll(snapDir, 0o755); err != nil {
		t.Fatal(err)
	}
	cfg := map[string]any{
		"disks":  []any{},
		"net":    []map[string]string{{"Tap": tap, "Mac": mac}},
		"cpus":   map[string]int{"boot_vcpus": 1},
		"memory": map[string]int64{"size": 512 * 1024 * 1024},
	}
	cb, _ := json.Marshal(cfg)
	if err := os.WriteFile(filepath.Join(snapDir, "config.json"), cb, 0o644); err != nil {
		t.Fatal(err)
	}

	// Force the post-reservation step (MkdirAll(jailDir/snap)) to fail by
	// pre-creating jailDir/snap as a FILE.
	jailDir := filepath.Join(dataRoot, "vms", sbx)
	if err := os.MkdirAll(jailDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(jailDir, "snap"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Clear any residue from a previous run so the assertion is meaningful.
	teardownTAP(tap)
	releaseIP(ipOct)

	_, err := restoreVM(sbx, snap, 3, false, "", "/nonexistent-kernel", "/nonexistent-rootfs", nil, nil)
	if err == nil {
		teardownTAP(tap)
		releaseIP(ipOct)
		t.Fatal("expected restoreVM to fail at MkdirAll(jailDir/snap), got nil")
	}
	t.Logf("restoreVM failed at the injected fault as designed: %v", err)

	ipMu.Lock()
	ipLeaked := usedIPs[ipOct]
	ipMu.Unlock()
	tapPresent := exec.Command("ip", "link", "show", "dev", tap).Run() == nil

	if ipLeaked || tapPresent {
		teardownTAP(tap) // never let the test itself leak
		releaseIP(ipOct)
		t.Fatalf("LEAK reproduced: usedIPs[%d]=%v tapPresent=%v", ipOct, ipLeaked, tapPresent)
	}
	t.Logf("OK: IP slot released (usedIPs[%d]=false) and TAP %q torn down", ipOct, tap)
}
