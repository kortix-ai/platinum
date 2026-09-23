//go:build linux

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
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
	if _, err := startVM(sandboxID, 1, 512, 0, 2, kernel, rootfs, 92355, nil, nil); err != nil {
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
