//go:build linux

package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func waitSharedVolumeZombie(t *testing.T, pid int) uint64 {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
		state, err := sharedVolumeProcState(pid)
		if err != nil {
			t.Fatal(err)
		}
		if state.exited() {
			return state.start
		}
	}
	t.Fatal("child did not enter zombie state before its parent Wait")
	return 0
}

func TestSharedVolumeInheritedZombieRequiresScopeAndGroupProof(t *testing.T) {
	cmd := exec.Command("true")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Wait() })
	start := waitSharedVolumeZombie(t, cmd.Process.Pid)
	if sharedVolumeRecordedProcessAlive(cmd.Process.Pid, start) {
		t.Fatal("a zombie was treated as an I/O-capable process")
	}
	scope := sharedVolumeProcessScope("jfs", "att_zombie")
	juicefsTransportTestScope(t, scope)
	if err := stopRecordedSharedVolumeProcess(cmd.Process.Pid, start, scope); err != nil {
		t.Fatalf("dead wrapper with absent scope could not converge: %v", err)
	}
	if state, err := sharedVolumeProcState(cmd.Process.Pid); err != nil || !state.exited() {
		t.Fatalf("inherited stop stole another owner's Wait: state=%+v error=%v", state, err)
	}
}

func TestSharedVolumeZombieDoesNotHideLiveGroupMember(t *testing.T) {
	dir := t.TempDir()
	ready, release := filepath.Join(dir, "ready"), filepath.Join(dir, "release")
	cmd := startSharedVolumeFuseTestChild(t, "orphan", ready, "", release)
	t.Cleanup(func() {
		// The unreaped leader reserves this exact group ID until Wait below.
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		_ = cmd.Wait()
	})
	waitForSharedVolumeFuseTestFile(t, ready)
	if err := os.WriteFile(release, nil, 0600); err != nil {
		t.Fatal(err)
	}
	start := waitSharedVolumeZombie(t, cmd.Process.Pid)
	scope := sharedVolumeProcessScope("jfs", "att_zombie_live_child")
	juicefsTransportTestScope(t, scope)
	if err := stopRecordedSharedVolumeProcess(cmd.Process.Pid, start, scope); err == nil {
		t.Fatal("zombie leader hid a live I/O-capable group member")
	}
}
