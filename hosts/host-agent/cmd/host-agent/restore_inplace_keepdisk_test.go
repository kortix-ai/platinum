package main

import (
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// An in-place restore (sandbox.restore) runs in the jail of a STOPPED sandbox,
// whose rootfs and stop-snap are the user's. The CH-API wait and the resume
// added to restoreVM fail it with the hypervisor already launched; they must
// keep that jail, as every other failure branch of the handler does
// (stopVMKeepDisk), not remove it (stopVM) and turn a transient failure into
// data loss. Drives the real restoreVM with a stand-in hypervisor process.
func TestRestoreVMInPlaceFailureKeepsTheDisk(t *testing.T) {
	sleepBin, err := exec.LookPath("sleep")
	if err != nil {
		t.Skip("no sleep binary")
	}
	cpBin, err := exec.LookPath("cp")
	if err != nil {
		t.Skip("no cp binary")
	}
	for _, tc := range []struct {
		name    string
		apiWait error // nil: the API answers, and the resume fails (no ch-remote on PATH)
		wantErr string
	}{
		{"ch api never answers", errors.New("ch api.sock never reached pingable state (no restore progress)"), "restore: ch api.sock never reached pingable state"},
		{"resume fails", nil, "resume after restore"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			oldRoot, oldLaunch := dataRoot, restoreVMLaunch
			t.Cleanup(func() { dataRoot, restoreVMLaunch = oldRoot, oldLaunch })
			dataRoot = t.TempDir()
			// ch-remote resolves through PATH: one holding only cp (the rootfs
			// copy) makes the resume fail.
			bin := t.TempDir()
			if err := os.Symlink(cpBin, filepath.Join(bin, "cp")); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", bin)

			const sbx, snap = "sbx_inplace_keepdisk", "snap_keepdisk"
			jailDir := filepath.Join(dataRoot, "vms", sbx)
			snapDir := filepath.Join(dataRoot, "snapshots", sbx, snap)
			for _, d := range []string{jailDir, snapDir} {
				if err := os.MkdirAll(d, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			// The stopped sandbox's own files: its rootfs (the restore overwrites
			// it from the snapshot's) and its stop-snap.
			userRootfs := filepath.Join(jailDir, "rootfs.ext4")
			stopSnap := filepath.Join(jailDir, "stop-snap", "state.json")
			_ = os.MkdirAll(filepath.Dir(stopSnap), 0o755)
			for _, f := range []string{userRootfs, stopSnap} {
				if err := os.WriteFile(f, []byte("user data"), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(filepath.Join(snapDir, "rootfs.ext4"), []byte("snapshot disk"), 0o644); err != nil {
				t.Fatal(err)
			}
			cfg, _ := json.Marshal(map[string]any{
				"disks":  []map[string]string{{"path": userRootfs, "id": "_disk0"}},
				"net":    []any{},
				"cpus":   map[string]int{"boot_vcpus": 1},
				"memory": map[string]int64{"size": 512 << 20},
			})
			if err := os.WriteFile(filepath.Join(snapDir, "config.json"), cfg, 0o644); err != nil {
				t.Fatal(err)
			}

			var chPid int
			restoreVMLaunch.startCH = func(_ string, _, _ int, _ []string, chLog *os.File) (*exec.Cmd, error) {
				cmd := exec.Command(sleepBin, "30")
				cmd.Stdout, cmd.Stderr = chLog, chLog
				cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
				if err := cmd.Start(); err != nil {
					return nil, err
				}
				chPid = cmd.Process.Pid
				return cmd, nil
			}
			restoreVMLaunch.waitCHAPIReady = func(string, string, string, int) error { return tc.apiWait }

			withVMs(t, nil, func() {
				_, err := restoreVM(sbx, snap, 3, false, "", "/nonexistent-kernel", "/nonexistent-rootfs", 0, nil)
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("restoreVM error = %v, want one containing %q", err, tc.wantErr)
				}
				if _, still := tracked(sbx); still {
					t.Fatal("the failed restore left its VM tracked")
				}
			})
			if chPid == 0 {
				t.Fatal("the stand-in hypervisor never started: the failure branches were not reached")
			}
			for _, f := range []string{userRootfs, stopSnap} {
				if _, err := os.Stat(f); err != nil {
					t.Fatalf("an in-place restore failure removed the stopped sandbox's %s: %v", filepath.Base(f), err)
				}
			}
		})
	}
}

// A clone's jail is the new sandbox's own: its failures keep removing it, as
// the clone handler's other failure branches (stopVM) do.
func TestRestoreVMFailTeardownRemovesOnlyAClonesJail(t *testing.T) {
	withDataRoot(t, t.TempDir())
	for _, clone := range []bool{false, true} {
		jail := vmJail(t, "sbx_teardown_pick")
		withVMs(t, map[string]*vmEntry{"sbx_teardown_pick": {jailDir: jail}}, func() {
			restoreVMFailTeardown("sbx_teardown_pick", clone)
		})
		_, err := os.Stat(jail)
		if gone := os.IsNotExist(err); gone != clone {
			t.Fatalf("clone=%v: jail removed=%v, want %v", clone, gone, clone)
		}
	}
}
