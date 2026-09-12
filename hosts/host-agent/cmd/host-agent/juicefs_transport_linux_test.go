//go:build linux

package main

import (
	"bytes"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestJuiceFSTransportProcessHelper(t *testing.T) {
	for i, arg := range os.Args {
		if arg == "--juicefs-transport-helper" && i+1 < len(os.Args) {
			listener, err := net.Listen("unix", os.Args[i+1])
			if err != nil {
				os.Exit(3)
			}
			defer listener.Close()
			for {
				time.Sleep(time.Second)
			}
		}
	}
}

func juicefsTransportTestScope(t *testing.T, scope string) {
	t.Helper()
	oldState, oldEmpty := sharedVolumeScopeStateForStop, sharedVolumeScopeCgroupEmptyForStop
	sharedVolumeScopeStateForStop = func(got string) (sharedVolumeSystemdScopeState, error) {
		if scope != "" && got != scope {
			return sharedVolumeSystemdScopeState{}, errors.New("wrong generation scope")
		}
		return sharedVolumeSystemdScopeState{LoadState: "not-found"}, nil
	}
	sharedVolumeScopeCgroupEmptyForStop = func(string, string) (bool, error) { return true, nil }
	t.Cleanup(func() { sharedVolumeScopeStateForStop, sharedVolumeScopeCgroupEmptyForStop = oldState, oldEmpty })
}

// Drive the production start/stop path with a real child and Unix socket, then
// abort before the add-fs/guest publication that starts the supervisor. This
// used to wait five seconds on an unowned completion and leave a zombie.
func TestJuiceFSAttachAbortReapsChildBeforeSupervisor(t *testing.T) {
	withAttachmentRoot(t, t.TempDir())
	snapshotLaunchState(t)
	setLaunchMode(launchMode{SystemdRun: true, VMSlice: true})
	juicefsTransportTestScope(t, "")
	bin := t.TempDir()
	socket := filepath.Join(bin, "transport.sock")
	script := "#!/bin/sh\nexec " + shellQuote(os.Args[0]) + " -test.run='^TestJuiceFSTransportProcessHelper$' -- --juicefs-transport-helper " + shellQuote(socket) + "\n"
	if err := os.WriteFile(filepath.Join(bin, "systemd-run"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	meta := juicefsResumeDetachTestMeta("att_abort_before_publication")
	m := &juicefsVolumeMount{meta: meta, export: filepath.Join(juicefsAttachmentRoot, meta.AttachmentID, "export"), socket: socket, done: make(chan struct{})}
	if err := os.MkdirAll(m.export, 0700); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = juicefsStopVirtiofsd(m) })
	if err := startJuiceFSVirtiofsd(m, 1, 1024); err != nil {
		t.Fatal(err)
	}
	if err := juicefsStopVirtiofsd(m); err != nil {
		t.Fatalf("attach rollback before supervisor publication did not reap: %v", err)
	}
	if err := juicefsStopVirtiofsd(m); err != nil {
		t.Fatalf("repeated rollback waited twice or lost process identity: %v", err)
	}
	if m.cmd.ProcessState == nil {
		t.Fatal("child has no Wait result after successful cleanup")
	}
	if _, err := sharedVolumeProcStartTicks(m.pid); !os.IsNotExist(err) {
		t.Fatalf("child remains in proc after stop: %v", err)
	}
	select {
	case <-m.done:
		t.Fatal("attach abort invented supervisor completion")
	default:
	}
}

func juicefsOwnedTestChild(t *testing.T, m *juicefsVolumeMount) *juicefsVirtiofsProcess {
	t.Helper()
	cmd := exec.Command("sleep", "30")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	process := adoptJuiceFSVirtiofsProcess(m, cmd)
	t.Cleanup(func() { _ = stopJuiceFSVirtiofsProcess(process) })
	return process
}

func TestJuiceFSReplacementStopDoesNotUseOldCompletion(t *testing.T) {
	m := &juicefsVolumeMount{generation: 1}
	first := juicefsOwnedTestChild(t, m)
	if err := stopJuiceFSVirtiofsProcess(first); err != nil {
		t.Fatal(err)
	}
	m.generation++
	second := juicefsOwnedTestChild(t, m)
	if first.done == second.done || first.generation == second.generation {
		t.Fatal("replacement reused the first process generation")
	}
	if err := stopJuiceFSVirtiofsProcess(first); err != nil {
		t.Fatal(err)
	}
	if !sharedVolumeRecordedProcessAlive(second.pid, second.start) {
		t.Fatal("stale cleanup terminated the replacement")
	}
	if err := juicefsStopVirtiofsd(m); err != nil {
		t.Fatal(err)
	}
	select {
	case <-second.done:
	default:
		t.Fatal("replacement stop used the previous generation's closed completion")
	}
}

func TestJuiceFSStopRequiresScopeProofAfterWait(t *testing.T) {
	m := &juicefsVolumeMount{scope: sharedVolumeProcessScope("jfs", "att_scope_error")}
	process := juicefsOwnedTestChild(t, m)
	juicefsTransportTestScope(t, m.scope)
	sharedVolumeScopeStateForStop = func(string) (sharedVolumeSystemdScopeState, error) {
		return sharedVolumeSystemdScopeState{}, errors.New("injected scope read failure")
	}
	if err := juicefsStopVirtiofsd(m); err == nil {
		t.Fatal("successful Wait was accepted without scope absence proof")
	}
	select {
	case <-process.done:
	default:
		t.Fatal("scope failure prevented child reaping")
	}
	sharedVolumeScopeStateForStop = func(string) (sharedVolumeSystemdScopeState, error) {
		return sharedVolumeSystemdScopeState{LoadState: "not-found"}, nil
	}
	if err := juicefsStopVirtiofsd(m); err != nil {
		t.Fatalf("scope recovery could not finish the same stop: %v", err)
	}
}

func TestJuiceFSSupervisorWaitsForDetachAndRechecksStopIntent(t *testing.T) {
	withAttachmentRoot(t, t.TempDir())
	meta := juicefsResumeDetachTestMeta("att_supervisor_detach")
	m := &juicefsVolumeMount{meta: meta, generation: 1, done: make(chan struct{})}
	process := juicefsOwnedTestChild(t, m)
	juicefsVolumes.Store(meta.AttachmentID, m)
	t.Cleanup(func() { juicefsVolumes.Delete(meta.AttachmentID) })
	if err := writeJuiceFSAttachmentState(m, "active", ""); err != nil {
		t.Fatal(err)
	}
	unlock := juicefsAttachmentLock(meta.AttachmentID)
	go juicefsSuperviseVirtiofs(m, 1, 1024)
	_ = process.cmd.Process.Signal(syscall.SIGTERM)
	<-process.done
	select {
	case <-m.done:
		unlock()
		t.Fatal("supervisor raced a detach holding the attachment lock")
	case <-time.After(50 * time.Millisecond):
	}
	if err := juicefsStopVirtiofsd(m); err != nil {
		unlock()
		t.Fatal(err)
	}
	unlock()
	select {
	case <-m.done:
	case <-time.After(2 * time.Second):
		t.Fatal("supervisor did not finish after intentional stop")
	}
	state, err := readJuiceFSAttachmentState(meta.AttachmentID)
	if err != nil || state.RecoveryState != "active" || state.Generation != 1 {
		t.Fatalf("stale supervisor rewrote attachment state: state=%+v error=%v", state, err)
	}
}

func TestJuiceFSIdentityReadFailureStillHasWaitOwner(t *testing.T) {
	old := sharedVolumeVirtiofsIdentityForPublication
	sharedVolumeVirtiofsIdentityForPublication = func(*exec.Cmd) (int, uint64) { return 0, 0 }
	t.Cleanup(func() { sharedVolumeVirtiofsIdentityForPublication = old })
	m := &juicefsVolumeMount{}
	process := juicefsOwnedTestChild(t, m)
	if process.start != 0 {
		t.Fatal("identity fault was not injected")
	}
	if err := juicefsStopVirtiofsd(m); err != nil {
		t.Fatal(err)
	}
	if _, err := sharedVolumeProcStartTicks(process.pid); !os.IsNotExist(err) {
		t.Fatalf("unidentified child was not reaped: %v", err)
	}
}

func TestJuiceFSChildHasOneWaitOwnerOnEveryStart(t *testing.T) {
	start := funcBody(t, srcOf(t, "juicefs_volumes.go"), "func startJuiceFSVirtiofsd(")
	own := strings.Index(start, "adoptJuiceFSVirtiofsProcess(m, cmd)")
	persist := strings.Index(start, `writeJuiceFSAttachmentState(m, "transport_ready"`)
	if own < 0 || persist <= own || strings.Contains(start, "stopUnsupervisedSharedVirtiofsd") {
		t.Fatal("a post-spawn failure can bypass generation ownership")
	}
}

func TestJuiceFSTransportRecoveryRequiresReleasedCheckpointBarrier(t *testing.T) {
	oldRoot := juicefsCheckpointQuiesceStateRoot
	juicefsCheckpointQuiesceStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsCheckpointQuiesceStateRoot = oldRoot })
	meta := juicefsResumeDetachTestMeta("att_transport_checkpoint_guard")
	if err := juicefsCheckpointAllowsTransportRecovery(meta.AttachmentID); err != nil {
		t.Fatalf("absent checkpoint blocked ordinary transport: %v", err)
	}
	for _, phase := range []string{"freezing", "frozen", "host_readonly", "quiesced", "resuming", "unknown", "resumed", "aborted"} {
		barrier := juicefsCheckpointQuiesceState{AttachmentID: meta.AttachmentID, OperationID: "op_checkpoint", CheckpointLeaseID: "lease_checkpoint", State: phase}
		if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(meta.AttachmentID), barrier); err != nil {
			t.Fatal(err)
		}
		allowed := phase == "resumed" || phase == "aborted"
		if err := juicefsCheckpointAllowsTransportRecovery(meta.AttachmentID); (err == nil) != allowed {
			t.Fatalf("checkpoint phase %q has wrong recovery admission: %v", phase, err)
		}
		if !allowed {
			if err := juicefsRecoverTransport(&juicefsVolumeMount{meta: meta}, 1, 1024); err == nil || !strings.Contains(err.Error(), "checkpoint barrier") {
				t.Fatalf("direct recovery touched the VM before its checkpoint guard: %v", err)
			}
		}
	}
	if err := os.WriteFile(juicefsCheckpointQuiesceStatePath(meta.AttachmentID), []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := juicefsCheckpointAllowsTransportRecovery(meta.AttachmentID); err == nil {
		t.Fatal("corrupt checkpoint ownership was treated as no lease")
	}
}

func TestJuiceFSCheckpointDaemonDeathCannotKillScopeOrReplaceTransport(t *testing.T) {
	for _, corrupt := range []bool{false, true} {
		t.Run(map[bool]string{false: "active barrier", true: "corrupt barrier"}[corrupt], func(t *testing.T) {
			withAttachmentRoot(t, t.TempDir())
			oldRoot := juicefsCheckpointQuiesceStateRoot
			juicefsCheckpointQuiesceStateRoot = t.TempDir()
			t.Cleanup(func() { juicefsCheckpointQuiesceStateRoot = oldRoot })
			meta := juicefsResumeDetachTestMeta("att_checkpoint_daemon_death")
			m := &juicefsVolumeMount{meta: meta, generation: 1, scope: sharedVolumeProcessScope("jfs", meta.AttachmentID), done: make(chan struct{})}
			juicefsTransportTestScope(t, m.scope)
			process := juicefsOwnedTestChild(t, m)
			juicefsVolumes.Store(meta.AttachmentID, m)
			t.Cleanup(func() { juicefsVolumes.Delete(meta.AttachmentID) })
			if err := writeJuiceFSAttachmentState(m, "active", ""); err != nil {
				t.Fatal(err)
			}
			barrier := juicefsCheckpointQuiesceState{AttachmentID: meta.AttachmentID, OperationID: "op_checkpoint", CheckpointLeaseID: "lease_checkpoint", State: "quiesced"}
			path := juicefsCheckpointQuiesceStatePath(meta.AttachmentID)
			if err := writeJuiceFSJSON(path, barrier); err != nil {
				t.Fatal(err)
			}
			if corrupt {
				if err := os.WriteFile(path, []byte("corrupt barrier"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			before, _ := os.ReadFile(path)
			var scopeActions atomic.Int32
			sharedVolumeScopeStateForStop = func(string) (sharedVolumeSystemdScopeState, error) {
				scopeActions.Add(1)
				return sharedVolumeSystemdScopeState{LoadState: "not-found"}, nil
			}
			go juicefsSuperviseVirtiofs(m, 1, 1024)
			if err := process.cmd.Process.Signal(syscall.SIGTERM); err != nil {
				t.Fatal(err)
			}
			select {
			case <-m.done:
			case <-time.After(2 * time.Second):
				t.Fatal("checkpoint-held supervisor did not retire after child reaping")
			}
			if scopeActions.Load() != 0 {
				t.Fatal("checkpoint daemon death entered generic scope cleanup")
			}
			state, err := readJuiceFSAttachmentState(meta.AttachmentID)
			if err != nil || state.RecoveryState != "checkpoint_manual_required" || state.Generation != 1 || state.VirtiofsPID != process.pid || state.VirtiofsStart != process.start {
				t.Fatalf("checkpoint death replaced exact transport evidence: %+v %v", state, err)
			}
			after, _ := os.ReadFile(path)
			if !bytes.Equal(before, after) {
				t.Fatal("generic supervisor rewrote the checkpoint lease")
			}
			if m.process != process || m.generation != 1 || m.stopping {
				t.Fatal("generic supervisor started or stopped checkpoint-owned transport")
			}
		})
	}
}
