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
	"time"
)

type checkpointRecoveryFixture struct {
	p                        juicefsCheckpointQuiesceRequest
	ops                      juicefsCheckpointResumeOps
	state                    juicefsCheckpointQuiesceState
	ro, frozen, rootRecovery bool
	events                   []string
	fail                     string
}

func newCheckpointRecoveryFixture(t *testing.T, phase string) *checkpointRecoveryFixture {
	t.Helper()
	withJuiceFSAbsentSandboxProcs(t)
	oldAttachments, oldBarriers := juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot
	juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot = t.TempDir(), t.TempDir()
	t.Cleanup(func() { juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot = oldAttachments, oldBarriers })
	p := juicefsCheckpointQuiesceRequest{juicefsDetachRequest: juicefsDetachRequest{
		juicefsVolumeRequest: juicefsVolumeRequest{VolumeID: "vol_checkpoint", OrganizationID: "org_checkpoint", OperationID: "op_quiesce",
			NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "1", QuotaBytes: 1 << 30, InodeQuota: 100, CheckpointLeaseID: "lease_checkpoint"},
		AttachmentID: "att_checkpoint", SandboxID: "sbx_checkpoint", MountPath: "/mnt/shared", AttachEpoch: 3,
	}, Mode: "rw"}
	meta := juicefsAttachmentMeta{AttachmentID: p.AttachmentID, VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, SandboxID: p.SandboxID,
		MountPath: p.MountPath, Mode: p.Mode, NamespaceFingerprint: p.NamespaceFingerprint, VolumeGeneration: p.VolumeGeneration,
		AttachEpoch: p.AttachEpoch, OperationID: "op_attach"}
	m := &juicefsVolumeMount{meta: meta, export: filepath.Join(juicefsAttachmentRoot, p.AttachmentID, "export"), cmd: &exec.Cmd{}, done: make(chan struct{})}
	juicefsVolumes.Store(p.AttachmentID, m)
	t.Cleanup(func() { juicefsVolumes.Delete(p.AttachmentID) })
	if err := writeJuiceFSJSON(juicefsAttachmentStatePath(p.AttachmentID), juicefsAttachmentState{Meta: meta, RecoveryState: "active"}); err != nil {
		t.Fatal(err)
	}
	f := &checkpointRecoveryFixture{p: p, state: juicefsCheckpointQuiesceStateFor(p, phase)}
	f.frozen = phase != "" && phase != "aborted" && phase != "resumed"
	f.ro = phase == "host_readonly" || phase == "quiesced"
	if phase != "" {
		if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(p.AttachmentID), f.state); err != nil {
			t.Fatal(err)
		}
	}
	step := func(name string) error {
		f.events = append(f.events, name)
		if f.fail == name {
			return errors.New("injected " + name)
		}
		return nil
	}
	f.ops = juicefsCheckpointResumeOps{
		readOnly: func(string) (bool, error) { return f.ro, nil },
		remount: func(_ string, ro bool) error {
			if ro {
				t.Fatal("resume enabled RO")
			}
			if err := step("host-rw"); err != nil {
				return err
			}
			f.ro = false
			return nil
		},
		transport: func(_ juicefsAttachmentState, ro bool) error {
			if ro != f.ro {
				return errors.New("transport mode mismatch")
			}
			return step("proof")
		},
		thaw: func(juicefsCheckpointQuiesceRequest) error {
			if f.ro {
				t.Fatal("thaw before RW")
			}
			if err := step("thaw"); err != nil {
				return err
			}
			f.frozen = false
			return nil
		},
		writesAllowed: func(juicefsCheckpointQuiesceRequest, juicefsAttachmentState) (func(), error) {
			if f.rootRecovery {
				return nil, errors.New("root recovery")
			}
			return func() {}, nil
		},
		deletedAbsent: func(juicefsCheckpointQuiesceState) error { return step("deleted-absence") },
	}
	return f
}

func (f *checkpointRecoveryFixture) resume() juicefsCheckpointQuiesceRequest {
	p := f.p
	p.OperationID = "op_resume"
	p.QuiesceOperationID = f.p.OperationID
	return p
}

func TestJuiceFSRetainedCheckpointCancellationPersistsNoFreezeBeforeDelayedQuiesce(t *testing.T) {
	f := newCheckpointRecoveryFixture(t, "")
	p := f.resume()
	p.RetainedCheckpointCancellation = true
	proofs := 0
	f.ops.retainedCancellation = func(got juicefsCheckpointQuiesceRequest) error {
		proofs++
		if got.QuiesceOperationID != f.p.OperationID || got.CheckpointLeaseID != f.p.CheckpointLeaseID || got.AttachmentID != f.p.AttachmentID {
			return errors.New("wrong retained cancellation identity")
		}
		return nil
	}
	result, err := checkpointResumeJuiceFSAttachmentWith(p, f.ops)
	if err != nil || result["resumed"] != true || result["checkpointCancelled"] != true || result["guestTransportAbsent"] != true || proofs != 1 {
		t.Fatalf("retained cancellation = %#v, %v, proofs=%d", result, err, proofs)
	}
	state, err := readJuiceFSCheckpointQuiesceState(p.AttachmentID)
	if err != nil || state.State != "resumed" || !state.NoFreeze || state.OperationID != f.p.OperationID || state.ResumeOperationID != p.OperationID {
		t.Fatalf("retained cancellation durable tombstone = %#v, %v", state, err)
	}
	if _, err := checkpointQuiesceJuiceFSAttachment(f.p); err == nil {
		t.Fatal("delayed original quiesce bypassed retained terminal tombstone")
	}
	juicefsVolumes.Delete(f.p.AttachmentID)
	if result, err := checkpointResumeJuiceFSAttachmentWith(p, f.ops); err != nil || result["checkpointCancelled"] != true || result["guestTransportAbsent"] != true || proofs != 1 {
		t.Fatalf("retained cancellation retry = %#v, %v, proofs=%d", result, err, proofs)
	}
}

func TestJuiceFSRetainedCheckpointCancellationRefusesUnprovenAbsence(t *testing.T) {
	f := newCheckpointRecoveryFixture(t, "")
	p := f.resume()
	p.RetainedCheckpointCancellation = true
	f.ops.retainedCancellation = func(juicefsCheckpointQuiesceRequest) error { return errors.New("guest remains live") }
	if _, err := checkpointResumeJuiceFSAttachmentWith(p, f.ops); err == nil || !juicefsIsPostEffectUncertain(err) {
		t.Fatalf("unproven retained cancellation = %v", err)
	}
	if _, err := readJuiceFSCheckpointQuiesceState(p.AttachmentID); !os.IsNotExist(err) {
		t.Fatalf("unproven retained cancellation wrote a barrier: %v", err)
	}
}

func TestJuiceFSRetainedCheckpointCancellationRefusesDelayedLegacyBarrierWithoutThaw(t *testing.T) {
	f := newCheckpointRecoveryFixture(t, "quiesced")
	p := f.resume()
	p.RetainedCheckpointCancellation = true
	f.ops.retainedCancellation = func(juicefsCheckpointQuiesceRequest) error {
		t.Fatal("retained proof ran after a barrier existed")
		return nil
	}
	if _, err := checkpointResumeJuiceFSAttachmentWith(p, f.ops); err == nil {
		t.Fatal("retained cancellation accepted a delayed legacy quiesce barrier")
	}
	if len(f.events) != 0 || !f.ro || !f.frozen {
		t.Fatalf("retained cancellation touched delayed barrier: events=%v ro=%v frozen=%v", f.events, f.ro, f.frozen)
	}
	state, err := readJuiceFSCheckpointQuiesceState(p.AttachmentID)
	if err != nil || state.State != "quiesced" || state.NoFreeze || state.ResumeOperationID != "" || state.RetainedCancellation {
		t.Fatalf("retained cancellation changed delayed barrier: %#v, %v", state, err)
	}
}

func TestJuiceFSCheckpointEveryFreezePhaseCanBeCancelled(t *testing.T) {
	for _, phase := range []string{"freezing", "frozen", "host_readonly", "quiesced", "resuming", "aborted"} {
		t.Run(phase, func(t *testing.T) {
			f := newCheckpointRecoveryFixture(t, phase)
			juicefsVolumes.Delete(f.p.AttachmentID) // a restarted agent has no map
			result, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops)
			if err != nil || result["resumed"] != true || f.ro || f.frozen {
				t.Fatalf("cancel failed: result=%v err=%v ro=%v frozen=%v", result, err, f.ro, f.frozen)
			}
			if result["attachmentAbsent"] == true {
				t.Fatal("live resume fabricated attachment absence")
			}
			state, err := readJuiceFSCheckpointQuiesceState(f.p.AttachmentID)
			if err != nil || state.State != "resumed" || state.OperationID != f.p.OperationID || state.ResumeOperationID != "op_resume" {
				t.Fatalf("lost exact evidence: %+v %v", state, err)
			}
			n := len(f.events)
			if _, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops); err != nil {
				t.Fatal(err)
			}
			for _, event := range f.events[n:] {
				if event == "thaw" || event == "host-rw" {
					t.Fatalf("double resume mutated: %v", f.events[n:])
				}
			}
		})
	}
}

func TestJuiceFSCheckpointCancelledBeforeStartFencesDelayedQuiesce(t *testing.T) {
	f := newCheckpointRecoveryFixture(t, "")
	f.ops.thaw = func(juicefsCheckpointQuiesceRequest) error {
		t.Fatal("cancellation with no freeze thawed a guest")
		return nil
	}
	if _, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops); err != nil {
		t.Fatal(err)
	}
	oldFreeze := juicefsGuestCheckpointFreeze
	juicefsGuestCheckpointFreeze = func(string, string, bool) error { t.Fatal("delayed cancelled quiesce froze the guest"); return nil }
	t.Cleanup(func() { juicefsGuestCheckpointFreeze = oldFreeze })
	if _, err := checkpointQuiesceJuiceFSAttachment(f.p); err == nil {
		t.Fatal("cancelled quiesce was accepted")
	}
	state, err := readJuiceFSCheckpointQuiesceState(f.p.AttachmentID)
	if err != nil || !state.NoFreeze {
		t.Fatalf("no-effect cancellation not durable: %+v %v", state, err)
	}
	state.State = "resuming" // crash after intent, before final tombstone
	if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(f.p.AttachmentID), state); err != nil {
		t.Fatal(err)
	}
	if _, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops); err != nil {
		t.Fatal(err)
	}
}

func TestJuiceFSCheckpointUnsupportedFreezeIsTerminalWithoutReleasingOtherLeases(t *testing.T) {
	f := newCheckpointRecoveryFixture(t, "")
	oldFreeze := juicefsGuestCheckpointFreeze
	juicefsGuestCheckpointFreeze = func(string, string, bool) error { return errJuiceFSCheckpointUnsupported }
	t.Cleanup(func() { juicefsGuestCheckpointFreeze = oldFreeze })
	if _, err := checkpointQuiesceJuiceFSAttachment(f.p); !errors.Is(err, errJuiceFSCheckpointUnsupported) {
		t.Fatalf("unsupported became uncertain: %v", err)
	}
	state, err := readJuiceFSCheckpointQuiesceState(f.p.AttachmentID)
	if err != nil || state.State != "aborted" || !state.NoFreeze {
		t.Fatalf("unsupported left active barrier: %+v %v", state, err)
	}
	if !juicefsCheckpointTerminal(state) {
		t.Fatal("unsupported still fences startup")
	}
	f.ops.thaw = func(juicefsCheckpointQuiesceRequest) error { t.Fatal("unsupported freeze was thawed"); return nil }
	if _, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops); err != nil {
		t.Fatal(err)
	}
	f.p.OperationID = "op_next"
	f.p.CheckpointLeaseID = "lease_next"
	if _, err := checkpointQuiesceJuiceFSAttachment(f.p); !errors.Is(err, errJuiceFSCheckpointUnsupported) {
		t.Fatalf("terminal prior checkpoint blocked a later lease: %v", err)
	}
}

func TestJuiceFSCheckpointAmbiguousFreezeRetainsBarrier(t *testing.T) {
	f := newCheckpointRecoveryFixture(t, "")
	oldFreeze := juicefsGuestCheckpointFreeze
	juicefsGuestCheckpointFreeze = func(string, string, bool) error { return errors.New("lost freeze response") }
	t.Cleanup(func() { juicefsGuestCheckpointFreeze = oldFreeze })
	if _, err := checkpointQuiesceJuiceFSAttachment(f.p); err == nil || !juicefsIsPostEffectUncertain(err) {
		t.Fatalf("ambiguous freeze lost fence: %v", err)
	}
	state, err := readJuiceFSCheckpointQuiesceState(f.p.AttachmentID)
	if err != nil || state.State != "freezing" || juicefsCheckpointTerminal(state) {
		t.Fatalf("uncertain barrier lost: %+v %v", state, err)
	}
}

func TestJuiceFSCheckpointInterruptedResumeConvergesWithoutNewIdentity(t *testing.T) {
	for _, where := range []string{"host-rw", "thaw"} {
		t.Run(where, func(t *testing.T) {
			f := newCheckpointRecoveryFixture(t, "quiesced")
			f.fail = where
			if _, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops); err == nil {
				t.Fatal("injected failure ignored")
			}
			state, _ := readJuiceFSCheckpointQuiesceState(f.p.AttachmentID)
			if state.State != "resuming" {
				t.Fatalf("lost partial state %+v", state)
			}
			f.fail = ""
			if _, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops); err != nil {
				t.Fatal(err)
			}
			if f.ro || f.frozen {
				t.Fatal("replay did not restore writer")
			}
		})
	}
}

func TestJuiceFSCheckpointStaleIdentityAndRootRecoveryCannotReleaseWrites(t *testing.T) {
	for _, change := range []string{"lease", "epoch", "quiesce", "resume", "root"} {
		t.Run(change, func(t *testing.T) {
			f := newCheckpointRecoveryFixture(t, "quiesced")
			p := f.resume()
			switch change {
			case "lease":
				p.CheckpointLeaseID = "wrong_lease"
			case "epoch":
				p.AttachEpoch++
			case "quiesce":
				p.QuiesceOperationID = "wrong_op"
			case "resume":
				f.state.ResumeOperationID = "another_resume"
				writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(p.AttachmentID), f.state)
			case "root":
				f.rootRecovery = true
			}
			if _, err := checkpointResumeJuiceFSAttachmentWith(p, f.ops); err == nil {
				t.Fatal("unsafe resume succeeded")
			}
			if !f.ro || !f.frozen {
				t.Fatal("unsafe resume released writes")
			}
			for _, event := range f.events {
				if event == "host-rw" || event == "thaw" {
					t.Fatal("unsafe resume mutated transport")
				}
			}
		})
	}
}

func TestJuiceFSCheckpointDeletedGuestCancellationNeverResurrectsOrReleasesWrites(t *testing.T) {
	f := newCheckpointRecoveryFixture(t, "freezing")
	f.state.GuestDeleted = true
	f.rootRecovery = true
	if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(f.p.AttachmentID), f.state); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(juicefsAttachmentStatePath(f.p.AttachmentID)); err != nil {
		t.Fatal(err)
	}
	f.ops.transport = func(juicefsAttachmentState, bool) error { t.Fatal("deleted guest transport restored"); return nil }
	f.fail = "deleted-absence"
	if _, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops); err == nil {
		t.Fatal("unproven absence released lease")
	}
	f.fail = ""
	if result, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops); err != nil || result["resumed"] != true {
		t.Fatalf("deleted cancellation failed: %v %v", result, err)
	}
}

func checkpointGuestExecStub(t *testing.T, toolBody string) func(string, []string, time.Duration) (any, error) {
	t.Helper()
	dir := t.TempDir()
	bin := filepath.Join(dir, "fsfreeze")
	mounts := filepath.Join(dir, "mounts")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\n"+toolBody+"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(mounts, []byte(sharedVolumeTag("att_checkpoint")+" /mnt/shared virtiofs rw 0 0\n"), 0600); err != nil {
		t.Fatal(err)
	}
	return func(_ string, args []string, _ time.Duration) (any, error) {
		cmd := exec.Command("sh", "-c", strings.ReplaceAll(args[2], "/proc/mounts", shellQuote(mounts)))
		cmd.Env = []string{"PATH=" + dir + ":/usr/bin:/bin"}
		out, err := cmd.Output()
		code := 0
		if err != nil {
			if e, ok := err.(*exec.ExitError); ok {
				code = e.ExitCode()
			} else {
				return nil, err
			}
		}
		return map[string]any{"exit_code": code, "stdout": string(out)}, nil
	}
}

func TestJuiceFSCheckpointGuestFreezeAndThawClassifyOnlyDefiniteKernelResults(t *testing.T) {
	for _, tc := range []struct {
		name, body  string
		unsupported bool
	}{
		{"unsupported", "echo 'fsfreeze: /mnt/shared: freeze failed: Operation not supported' >&2; exit 1", true},
		{"io-error", "echo 'fsfreeze: /mnt/shared: freeze failed: Input/output error' >&2; exit 1", false},
		{"busy", "echo 'fsfreeze: /mnt/shared: freeze failed: Device or resource busy' >&2; exit 1", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := juicefsGuestCheckpointFreezeWith(checkpointGuestExecStub(t, tc.body), "sbx_checkpoint", "/mnt/shared", true)
			if err == nil || errors.Is(err, errJuiceFSCheckpointUnsupported) != tc.unsupported {
				t.Fatalf("classification mismatch: %v", err)
			}
		})
	}
	f := newCheckpointRecoveryFixture(t, "")
	for _, body := range []string{"exit 0", "echo 'fsfreeze: /mnt/shared: unfreeze failed: Invalid argument' >&2; exit 1"} {
		if err := juicefsGuestCheckpointThawWith(checkpointGuestExecStub(t, body), f.p); err != nil {
			t.Fatal(err)
		}
	}
	if err := juicefsGuestCheckpointThawWith(checkpointGuestExecStub(t, "echo 'fsfreeze: /mnt/shared: unfreeze failed: Input/output error' >&2; exit 1"), f.p); err == nil {
		t.Fatal("I/O error converted into thaw success")
	}
}

func TestJuiceFSCheckpointResumeReceiptBindsOriginalQuiesceOperation(t *testing.T) {
	old := juicefsOperationStateRoot
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot = old })
	f := newCheckpointRecoveryFixture(t, "")
	p := f.resume()
	payload := map[string]any{"operationId": p.OperationID, "volumeId": p.VolumeID, "organizationId": p.OrganizationID, "namespaceFingerprint": p.NamespaceFingerprint, "volumeGeneration": 1, "quotaBytes": 1 << 30, "inodeQuota": 100, "attachmentId": p.AttachmentID, "sandboxId": p.SandboxID, "mountPath": p.MountPath, "subpath": "", "mode": "rw", "attachEpoch": p.AttachEpoch, "checkpointLeaseId": p.CheckpointLeaseID, "quiesceOperationId": p.QuiesceOperationID, "retainedCheckpointCancellation": true}
	raw, _ := json.Marshal(payload)
	if err := juicefsPersistOperationIntent("volume.juicefs_checkpoint_resume", raw); err != nil {
		t.Fatal(err)
	}
	var receipt juicefsOperationReceipt
	if err := readJuiceFSJSON(juicefsOperationReceiptPath(p.OperationID), &receipt); err != nil || receipt.QuiesceOperationID != p.QuiesceOperationID || !receipt.RetainedCheckpointCancellation {
		t.Fatalf("original quiesce lost: %+v %v", receipt, err)
	}
	payload["quiesceOperationId"] = "op_foreign"
	changed, _ := json.Marshal(payload)
	if _, handled, err := juicefsRecoverReceiptReplay("volume.juicefs_checkpoint_resume", changed); !handled || err == nil {
		t.Fatal("resume receipt accepted foreign quiesce")
	}
}

func TestJuiceFSRetainedCheckpointStartedReceiptReconstructsNoFreezeCancellation(t *testing.T) {
	oldOps, oldReceiptRoot, oldBarrierRoot := juicefsCheckpointResumeRuntime, juicefsOperationStateRoot, juicefsCheckpointQuiesceStateRoot
	juicefsOperationStateRoot, juicefsCheckpointQuiesceStateRoot = t.TempDir(), t.TempDir()
	t.Cleanup(func() {
		juicefsCheckpointResumeRuntime, juicefsOperationStateRoot, juicefsCheckpointQuiesceStateRoot = oldOps, oldReceiptRoot, oldBarrierRoot
	})
	f := newCheckpointRecoveryFixture(t, "")
	p := f.resume()
	p.RetainedCheckpointCancellation = true
	payload := map[string]any{"operationId": p.OperationID, "volumeId": p.VolumeID, "organizationId": p.OrganizationID,
		"namespaceFingerprint": p.NamespaceFingerprint, "volumeGeneration": 1, "quotaBytes": 1 << 30, "inodeQuota": 100,
		"attachmentId": p.AttachmentID, "sandboxId": p.SandboxID, "mountPath": p.MountPath, "subpath": "", "mode": "rw",
		"attachEpoch": p.AttachEpoch, "checkpointLeaseId": p.CheckpointLeaseID, "quiesceOperationId": p.QuiesceOperationID,
		"retainedCheckpointCancellation": true}
	raw, _ := json.Marshal(payload)
	if err := juicefsPersistOperationIntent("volume.juicefs_checkpoint_resume", raw); err != nil {
		t.Fatal(err)
	}
	called := false
	juicefsCheckpointResumeRuntime.retainedCancellation = func(got juicefsCheckpointQuiesceRequest) error {
		called = true
		if !got.RetainedCheckpointCancellation || got.OperationID != p.OperationID || got.QuiesceOperationID != p.QuiesceOperationID || got.CheckpointLeaseID != p.CheckpointLeaseID {
			return errors.New("reconstructor lost retained cancellation identity")
		}
		return nil
	}
	var receipt juicefsOperationReceipt
	if err := readJuiceFSJSON(juicefsOperationReceiptPath(p.OperationID), &receipt); err != nil {
		t.Fatal(err)
	}
	result, err := juicefsReconstructStartedOperation(receipt)
	if err != nil || !called || result["checkpointCancelled"] != true || result["guestTransportAbsent"] != true {
		t.Fatalf("started retained reconstruction = %#v, %v, called=%v", result, err, called)
	}
	state, err := readJuiceFSCheckpointQuiesceState(p.AttachmentID)
	if err != nil || state.State != "resumed" || !state.NoFreeze || !state.RetainedCancellation || state.OperationID != p.QuiesceOperationID || state.ResumeOperationID != p.OperationID {
		t.Fatalf("retained reconstruction tombstone = %#v, %v", state, err)
	}
	if err := juicefsPersistCompletionReceipt("volume.juicefs_checkpoint_resume", raw, result); err != nil {
		t.Fatal(err)
	}
	if replayed, handled, err := juicefsRecoverReceiptReplay("volume.juicefs_checkpoint_resume", raw); err != nil || !handled || replayed["checkpointCancelled"] != true {
		t.Fatalf("completed retained receipt replay = %#v, handled=%v, err=%v", replayed, handled, err)
	}
	payload["retainedCheckpointCancellation"] = false
	downgraded, _ := json.Marshal(payload)
	if _, handled, err := juicefsRecoverReceiptReplay("volume.juicefs_checkpoint_resume", downgraded); !handled || err == nil {
		t.Fatalf("retained receipt accepted downgraded replay: handled=%v err=%v", handled, err)
	}
}

func TestScanCHProcsCannotProveDeathFromUnreadableLiveProcess(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "100"), 0700); err != nil {
		t.Fatal(err)
	}
	for _, reason := range []error{syscall.EACCES, syscall.EIO} {
		if _, ok := scanCHProcsWith(dir, func(string) ([]byte, error) { return nil, reason }); ok {
			t.Fatalf("unreadable process counted as absent: %v", reason)
		}
	}
	for _, reason := range []error{syscall.ENOENT, syscall.ESRCH} {
		if _, ok := scanCHProcsWith(dir, func(string) ([]byte, error) { return nil, reason }); !ok {
			t.Fatalf("exited process counted as unreadable: %v", reason)
		}
	}
	idx, ok := scanCHProcsWith(dir, func(string) ([]byte, error) {
		return []byte("/usr/local/bin/cloud-hypervisor\x00--api-socket\x00/rig/vms/sbx/api.sock\x00"), nil
	})
	if !ok || idx["/rig/vms/sbx/api.sock"] != 100 {
		t.Fatalf("live CH not indexed: %v %v", idx, ok)
	}
}

func TestJuiceFSCheckpointLegacyDeletedSandboxCanRecordExactAbsenceWithoutAttachmentMetadata(t *testing.T) {
	f := newCheckpointRecoveryFixture(t, "freezing")
	if err := os.Remove(juicefsAttachmentStatePath(f.p.AttachmentID)); err != nil {
		t.Fatal(err)
	}
	juicefsVolumes.Delete(f.p.AttachmentID)
	if _, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops); err == nil {
		t.Fatal("ordinary resume invented deletion authority from missing metadata")
	}
	prove := func(state juicefsCheckpointQuiesceState) error {
		if !juicefsCheckpointQuiesceStateMatches(state, f.p) {
			t.Fatal("delete cleanup lost exact checkpoint identity")
		}
		return nil
	}
	if err := juicefsRecordDeletedSandboxCheckpointAbsenceWith("sbx_unrelated", prove); err != nil {
		t.Fatal(err)
	}
	state, _ := readJuiceFSCheckpointQuiesceState(f.p.AttachmentID)
	if state.GuestDeleted {
		t.Fatal("unrelated delete authorized checkpoint cancellation")
	}
	if err := juicefsRecordDeletedSandboxCheckpointAbsenceWith(f.p.SandboxID, func(juicefsCheckpointQuiesceState) error { return errors.New("export still live") }); err == nil {
		t.Fatal("failed transport absence was ignored")
	}
	if err := juicefsRecordDeletedSandboxCheckpointAbsenceWith(f.p.SandboxID, prove); err != nil {
		t.Fatal(err)
	}
	f.rootRecovery = true
	result, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops)
	if err != nil || result["attachmentAbsent"] != true {
		t.Fatalf("deleted checkpoint lacks positive absent result: %v %v", result, err)
	}
}

func TestJuiceFSCheckpointResumeIntentWriteFailureIsNeverTerminal(t *testing.T) {
	f := newCheckpointRecoveryFixture(t, "quiesced")
	f.ops.transport = func(juicefsAttachmentState, bool) error {
		// Simulate losing the writable state directory after readback. The
		// caller cannot know whether a durable rename or only its fsync failed.
		path := juicefsCheckpointQuiesceStatePath(f.p.AttachmentID)
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
		return nil
	}
	if _, err := checkpointResumeJuiceFSAttachmentWith(f.resume(), f.ops); err == nil || !juicefsIsPostEffectUncertain(err) {
		t.Fatalf("resume intent I/O failure became a terminal failure: %v", err)
	}
	if !f.ro || !f.frozen {
		t.Fatal("resume mutated before durable intent")
	}
}
