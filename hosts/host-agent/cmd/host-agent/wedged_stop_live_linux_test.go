//go:build linux

package main

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/recovery"
)

// A stop whose hypervisor wedges mid-snapshot must still leave a sandbox that
// starts. Prod 2026-09-23 (node-4): `snapshot` timed out, `resume` timed out,
// the VM was force-torn down with no stop-meta.json, and every later start
// failed on "read stop-meta: no such file or directory" with the disk intact.
//
// Runs under scripts/snapshot-live-harness.sh (real CH, private netns). Only the
// wedge is faked: a ch-remote first in PATH that hangs `snapshot` and `resume`.
func TestSnapshotLiveWedgedStop(t *testing.T) {
	if os.Getenv("PT_SNAPSHOT_LIVE") != "1" {
		t.Skip("set PT_SNAPSHOT_LIVE=1 in the isolated Linux snapshot harness")
	}
	rootfs := mustSnapshotLiveEnv(t, "PT_SNAPSHOT_LIVE_ROOTFS")
	kernel := mustSnapshotLiveEnv(t, "PT_SNAPSHOT_LIVE_KERNEL")
	t.Setenv("PT_STOP_SNAP_S3", "0")
	// A disk-only start cold-boots the host's shared kernel, not the template's.
	if err := os.MkdirAll(filepath.Join(dataRoot, "templates", "_kernel"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(kernel, filepath.Join(dataRoot, "templates", "_kernel", "vmlinux")); err != nil && !os.IsExist(err) {
		t.Fatal(err)
	}

	const sandboxID = "sbx_snapshot_live_wedged_92355"
	defer stopVMKeepDisk(sandboxID)
	if _, err := startVM(sandboxID, 1, 512, 0, 2, kernel, rootfs, 92355, nil); err != nil {
		t.Fatalf("production startVM: %v", err)
	}
	if !waitForGuestReady(sandboxID, guestReadyTimeout()) {
		t.Fatal("guest did not become ready")
	}
	snapshotLiveGuestExec(t, sandboxID, "echo wedged-92355 > /root/.wedged-marker && sync")

	realCHRemote, err := exec.LookPath("ch-remote")
	if err != nil {
		t.Fatal(err)
	}
	shimDir := t.TempDir()
	shim := "#!/bin/sh\nfor a in \"$@\"; do case \"$a\" in snapshot|resume) exec sleep 100000;; esac; done\nexec " + realCHRemote + " \"$@\"\n"
	if err := os.WriteFile(filepath.Join(shimDir, "ch-remote"), []byte(shim), 0o755); err != nil {
		t.Fatal(err)
	}
	path := os.Getenv("PATH")
	os.Setenv("PATH", shimDir+":"+path)
	stopErr := pauseAndSave(sandboxID, "wedged-capture-92355")
	os.Setenv("PATH", path)
	if stopErr != nil {
		t.Fatalf("a wedged stop still completes the teardown: %v", stopErr)
	}

	started := time.Now()
	if _, err := loadAndResume(sandboxID, nil); err != nil {
		t.Fatalf("start after a wedged stop: %v", err)
	}
	t.Logf("cold-booted the kept disk in %s", time.Since(started))
	if got := strings.TrimSpace(snapshotLiveGuestExec(t, sandboxID, "cat /root/.wedged-marker")); got != "wedged-92355" {
		t.Fatalf("disk written before the wedged stop was lost: %q", got)
	}
}

// A jail an older agent left after a wedged stop: disk kept, no stop-meta at
// all. The start must cold-boot that disk when the CP sends the shape, and
// fail exactly as before when it does not.
func TestSnapshotLiveMissingStopMetaRecovered(t *testing.T) {
	if os.Getenv("PT_SNAPSHOT_LIVE") != "1" {
		t.Skip("set PT_SNAPSHOT_LIVE=1 in the isolated Linux snapshot harness")
	}
	rootfs := mustSnapshotLiveEnv(t, "PT_SNAPSHOT_LIVE_ROOTFS")
	kernel := mustSnapshotLiveEnv(t, "PT_SNAPSHOT_LIVE_KERNEL")
	t.Setenv("PT_STOP_SNAP_S3", "0")
	if err := os.MkdirAll(filepath.Join(dataRoot, "templates", "_kernel"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(kernel, filepath.Join(dataRoot, "templates", "_kernel", "vmlinux")); err != nil && !os.IsExist(err) {
		t.Fatal(err)
	}

	const sandboxID = "sbx_snapshot_live_nometa_92356"
	defer stopVMKeepDisk(sandboxID)
	if _, err := startVM(sandboxID, 1, 512, 0, 2, kernel, rootfs, 92356, nil); err != nil {
		t.Fatalf("production startVM: %v", err)
	}
	if !waitForGuestReady(sandboxID, guestReadyTimeout()) {
		t.Fatal("guest did not become ready")
	}
	snapshotLiveGuestExec(t, sandboxID, "echo nometa-92356 > /root/.nometa-marker && sync")
	// What the pre-fix wedged path did: force the VM down, keep the disk, write nothing.
	stopVMKeepDisk(sandboxID)
	jailDir := filepath.Join(dataRoot, "vms", sandboxID)
	_ = os.RemoveAll(filepath.Join(jailDir, "stop-snap"))

	if ok, err := recoverMissingStopMeta(sandboxID, jailDir, 0, 0, 0, 0); ok || err != nil {
		t.Fatalf("without the shape nothing may be written: ok=%v err=%v", ok, err)
	}
	if _, err := loadAndResume(sandboxID, nil); err == nil || !strings.Contains(err.Error(), "read stop-meta") {
		t.Fatalf("an older CP (no shape) keeps the old failure, got %v", err)
	}

	if ok, err := recoverMissingStopMeta(sandboxID, jailDir, 1, 512, 0, 92356); !ok || err != nil {
		t.Fatalf("recover: ok=%v err=%v", ok, err)
	}
	if _, err := loadAndResume(sandboxID, nil); err != nil {
		t.Fatalf("start after recovery: %v", err)
	}
	if got := strings.TrimSpace(snapshotLiveGuestExec(t, sandboxID, "cat /root/.nometa-marker")); got != "nometa-92356" {
		t.Fatalf("disk written before the stop was lost: %q", got)
	}
}

// A stop whose guest fs will not freeze goes disk-only, and the start after it
// must come back on the box's own cid and address. It used to cold-boot on a
// random cid (a VM resumed from a memory image had lost it) and a fresh
// address, while the stop's hold kept the old address out of the pool.
func TestSnapshotLiveFreezeRefusedKeepsAddress(t *testing.T) {
	if os.Getenv("PT_SNAPSHOT_LIVE") != "1" {
		t.Skip("set PT_SNAPSHOT_LIVE=1 in the isolated Linux snapshot harness")
	}
	rootfs := mustSnapshotLiveEnv(t, "PT_SNAPSHOT_LIVE_ROOTFS")
	kernel := mustSnapshotLiveEnv(t, "PT_SNAPSHOT_LIVE_KERNEL")
	t.Setenv("PT_STOP_SNAP_S3", "0")
	if err := os.MkdirAll(filepath.Join(dataRoot, "templates", "_kernel"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(kernel, filepath.Join(dataRoot, "templates", "_kernel", "vmlinux")); err != nil && !os.IsExist(err) {
		t.Fatal(err)
	}

	const sandboxID = "sbx_snapshot_live_freeze_92357"
	const cid = 92357
	defer stopVMKeepDisk(sandboxID)
	ip0, err := startVM(sandboxID, 1, 512, 0, 2, kernel, rootfs, cid, nil)
	if err != nil {
		t.Fatalf("production startVM: %v", err)
	}
	if !waitForGuestReady(sandboxID, guestReadyTimeout()) {
		t.Fatal("guest did not become ready")
	}
	// Memory stop and resume first: the VM the failed freeze then stops is one
	// restored from a memory image, which is where the cid went missing.
	if err := pauseAndSave(sandboxID, "freeze-capture-92357-a"); err != nil {
		t.Fatalf("memory stop: %v", err)
	}
	if _, err := loadAndResume(sandboxID, nil); err != nil {
		t.Fatalf("memory resume: %v", err)
	}
	snapshotLiveGuestExec(t, sandboxID, "echo freeze-92357 > /root/.freeze-marker && sync && fsfreeze -f /")
	if err := pauseAndSave(sandboxID, "freeze-capture-92357-b"); err != nil {
		t.Fatalf("stop with a guest fs that will not freeze: %v", err)
	}
	var meta stopSnapMeta
	mb, err := os.ReadFile(filepath.Join(dataRoot, "vms", sandboxID, "stop-snap", "stop-meta.json"))
	if err != nil || json.Unmarshal(mb, &meta) != nil {
		t.Fatalf("read stop-meta: %v", err)
	}
	if !meta.DiskOnly || meta.IP != ip0 || meta.Cid != cid {
		t.Errorf("stop-meta = %s, want disk-only on ip %s cid %d", mb, ip0, cid)
	}

	ip1, err := loadAndResume(sandboxID, nil)
	if err != nil {
		t.Fatalf("start after the disk-only stop: %v", err)
	}
	idx0, _ := recovery.IPOct(ip0)
	ipMu.Lock()
	_, leaked := stoppedIPOwner[idx0][sandboxID]
	ipMu.Unlock()
	vmsMu.Lock()
	gotCid := vms[sandboxID].vsockCid
	vmsMu.Unlock()
	t.Logf("before stop ip=%s cid=%d; after disk-only resume ip=%s cid=%d; old address still held for the box=%v", ip0, cid, ip1, gotCid, leaked)
	if ip1 != ip0 || gotCid != cid || leaked {
		t.Fatalf("disk-only resume moved the box: ip %s -> %s, cid %d -> %d, old address held=%v", ip0, ip1, cid, gotCid, leaked)
	}
	if got := strings.TrimSpace(snapshotLiveGuestExec(t, sandboxID, "cat /root/.freeze-marker")); got != "freeze-92357" {
		t.Fatalf("disk written before the stop was lost: %q", got)
	}
}
