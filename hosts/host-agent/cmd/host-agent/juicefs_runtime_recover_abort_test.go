package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func runtimeAbortRequest() juicefsRuntimeRecoverAbortRequest {
	return juicefsRuntimeRecoverAbortRequest{OperationID: "op_runtime_abort", VolumeID: "vol_runtime_abort", OrganizationID: "org_runtime_abort", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "7", CheckpointLeaseID: "lease_runtime_abort", ClientGeneration: "123e4567-e89b-12d3-a456-426614174001", PreviousClientGeneration: "123e4567-e89b-12d3-a456-426614174000", FilesystemUUID: "123e4567-e89b-12d3-a456-426614174002", RecoveryOperationID: "op_recovery_abort", RecoveryIncidentID: "incident_runtime_abort", RecoveryLeaseID: "lease_recovery_abort", RecoveryProofDigest: strings.Repeat("b", 64)}
}

func runtimeAbortEvidence(p juicefsRuntimeRecoverAbortRequest) juicefsRuntimeRecoverAbortEvidence {
	return juicefsRuntimeRecoverAbortEvidence{RootFenced: true, TransportComplete: true, TransportCount: 0, CurrentGeneration: p.ClientGeneration, CurrentRootGeneration: "root_current", FilesystemUUID: p.FilesystemUUID,
		Incident:   juicefsRootRecoveryIncidentState{IncidentID: p.RecoveryIncidentID, State: "required", PreviousRootGeneration: "root_generation", RootGeneration: "root_current", RootTransportRecoveryManifestComplete: true},
		Checkpoint: juicefsRuntimeCheckpointState{Protocol: juicefsRuntimeCheckpointProtocol, CheckpointLeaseID: p.CheckpointLeaseID, VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint, VolumeGeneration: p.VolumeGeneration, RootGeneration: "root_generation", ClientGeneration: p.PreviousClientGeneration, ClientPID: 1, Nonce: strings.Repeat("d", 64), Phase: "sealed"}}
}

func TestRuntimeRecoverAbortAuthorizationRequiresActiveFenceAndEmptyCompleteInventory(t *testing.T) {
	p := runtimeAbortRequest()
	for name, mutate := range map[string]func(*juicefsRuntimeRecoverAbortEvidence){
		"positive":              func(*juicefsRuntimeRecoverAbortEvidence) {},
		"not fenced":            func(e *juicefsRuntimeRecoverAbortEvidence) { e.RootFenced = false },
		"incident acknowledged": func(e *juicefsRuntimeRecoverAbortEvidence) { e.Incident.State = "acknowledged" },
		"inventory incomplete":  func(e *juicefsRuntimeRecoverAbortEvidence) { e.TransportComplete = false },
		"old transport present": func(e *juicefsRuntimeRecoverAbortEvidence) { e.TransportCount = 1 },
		// A changed current root is never caller authority. The production path
		// may accept it only after juicefsCurrentRootRecoveryWitness validated
		// the separate durable witness under the active fence.
		"unwitnessed current root drift":   func(e *juicefsRuntimeRecoverAbortEvidence) { e.CurrentRootGeneration = "other_root" },
		"wrong historical checkpoint root": func(e *juicefsRuntimeRecoverAbortEvidence) { e.Incident.PreviousRootGeneration = "other_root" },
		"wrong previous generation":        func(e *juicefsRuntimeRecoverAbortEvidence) { e.Checkpoint.ClientGeneration = e.CurrentGeneration },
	} {
		t.Run(name, func(t *testing.T) {
			e := runtimeAbortEvidence(p)
			mutate(&e)
			err := juicefsValidateRuntimeRecoverAbortAuthorization(p, e)
			if (name == "positive") != (err == nil) {
				t.Fatalf("authorization err=%v", err)
			}
		})
	}
	// The historical incident remains bound to the checkpoint while the current
	// client/root comes from a separately validated fenced witness. A
	// client-only restart must therefore not be rejected merely for differing
	// from the original incident root.
	e := runtimeAbortEvidence(p)
	e.CurrentRootGeneration, e.CurrentWitnessValidated = "new_current_root", true
	if err := juicefsValidateRuntimeRecoverAbortAuthorization(p, e); err != nil {
		t.Fatalf("validated current witness did not admit client-only restart: %v", err)
	}
}

func TestRuntimeRecoverAbortStatusPromotesOnlyExactDurableRuntimeProof(t *testing.T) {
	oldJournal, oldReceipts := juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot
	juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = t.TempDir(), t.TempDir()
	t.Cleanup(func() {
		juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = oldJournal, oldReceipts
	})
	p := runtimeAbortRequest()
	s := runtimeAbortEvidence(p).Checkpoint
	s.Phase, s.ClientReleased = "aborted", true
	s.Abort = &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}
	// Completion has been lost after the runtime side effect: status may promote
	// only this exact local proof, and must retain published/clone evidence.
	s.Published = &juicefsRuntimeCheckpointPublication{SnapshotID: "snap_retained"}
	if err := juicefsSaveRuntimeCheckpoint(&s); err != nil {
		t.Fatal(err)
	}
	if err := juicefsSaveRuntimeRecoverAbortReceipt(&juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started"}); err != nil {
		t.Fatal(err)
	}
	got, err := juicefsRuntimeRecoverAbortStatus(p.OperationID)
	if err != nil || got["aborted"] != true {
		t.Fatalf("lost-ack status = %#v, %v", got, err)
	}
	r, err := juicefsReadRuntimeRecoverAbortReceipt(p.OperationID)
	if err != nil || r.State != "succeeded" {
		t.Fatalf("receipt not promoted: %#v %v", r, err)
	}
	journal, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil || journal.Published == nil || journal.Published.SnapshotID != "snap_retained" {
		t.Fatalf("abort discarded retained checkpoint evidence: %#v %v", journal, err)
	}
	journal.Abort.RecoveryProofDigest = strings.Repeat("c", 64)
	if err := juicefsSaveRuntimeCheckpoint(&journal); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsRuntimeRecoverAbortStatus(p.OperationID); err == nil {
		t.Fatal("status accepted mismatched runtime abort proof")
	}
}

func TestRuntimeRecoverAbortStatusRetainsPublishedEvidenceAfterRestart(t *testing.T) {
	f, _ := newRuntimeCheckpointFixture(t)
	snapshot := runtimeCheckpointSnapshot(f)
	s := runtimeCheckpointPublicationState(f, snapshot, "aborted")
	s.ClientReleased = true
	published := runtimePublishResult(snapshot, *s.Clone)
	s.Published = &juicefsRuntimeCheckpointPublication{SnapshotID: snapshot.SnapshotID, OperationID: snapshot.OperationID, SourceGeneration: snapshot.SourceGeneration, CompletedAt: time.Now().UTC(), Result: published}
	p := runtimeAbortRequest()
	p.VolumeID, p.OrganizationID, p.NamespaceFingerprint, p.VolumeGeneration = s.VolumeID, s.OrganizationID, s.NamespaceFingerprint, s.VolumeGeneration
	p.CheckpointLeaseID, p.PreviousClientGeneration, p.ClientGeneration, p.FilesystemUUID = s.CheckpointLeaseID, s.ClientGeneration, "123e4567-e89b-12d3-a456-426614174003", f.config.FilesystemUUID
	s.Abort = &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}
	if err := juicefsSaveRuntimeCheckpoint(&s); err != nil {
		t.Fatal(err)
	}
	oldReceipts := juicefsRuntimeRecoverAbortStateRoot
	juicefsRuntimeRecoverAbortStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsRuntimeRecoverAbortStateRoot = oldReceipts })
	if err := juicefsSaveRuntimeRecoverAbortReceipt(&juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsRuntimeRecoverAbortStatus(p.OperationID); err != nil {
		t.Fatalf("restarted abort status did not replay durable proof: %v", err)
	}
	if result, err := juicefsRuntimeCheckpointPublishedEvidence(snapshot); err != nil || result["published"] != true {
		t.Fatalf("aborted checkpoint discarded valid published evidence: result=%#v err=%v", result, err)
	}
	journal, err := juicefsReadRuntimeCheckpoint(snapshot.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	journal.Abort.PreviousClientGeneration = p.ClientGeneration
	if err := juicefsSaveRuntimeCheckpoint(&journal); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsRuntimeCheckpointPublishedEvidence(snapshot); err == nil {
		t.Fatal("published evidence accepted an abort not bound to the original checkpoint client")
	}
}

func TestRuntimeRecoverAbortStatusRecoversLostAckAfterAnotherRuntimeRestart(t *testing.T) {
	oldJournal, oldReceipts := juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot
	juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = t.TempDir(), t.TempDir()
	t.Cleanup(func() {
		juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = oldJournal, oldReceipts
	})
	oldConfig, oldNamespace := juicefsRuntimeRecoverAbortStatusConfig, juicefsRuntimeRecoverAbortStatusNamespace
	oldProbe, oldNonce, oldControl := juicefsRuntimeRecoverAbortStatusProbe, juicefsRuntimeRecoverAbortStatusNonce, juicefsRuntimeRecoverAbortStatusControl
	t.Cleanup(func() {
		juicefsRuntimeRecoverAbortStatusConfig, juicefsRuntimeRecoverAbortStatusNamespace = oldConfig, oldNamespace
		juicefsRuntimeRecoverAbortStatusProbe, juicefsRuntimeRecoverAbortStatusNonce, juicefsRuntimeRecoverAbortStatusControl = oldProbe, oldNonce, oldControl
	})
	p := runtimeAbortRequest()
	evidence := runtimeAbortEvidence(p)
	if err := juicefsSaveRuntimeCheckpoint(&evidence.Checkpoint); err != nil {
		t.Fatal(err)
	}
	if err := juicefsSaveRuntimeRecoverAbortReceipt(&juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: true}); err != nil {
		t.Fatal(err)
	}
	currentGeneration := "123e4567-e89b-12d3-a456-426614174003"
	juicefsRuntimeRecoverAbortStatusConfig = func() (juicefsConfig, error) {
		return juicefsConfig{FilesystemUUID: p.FilesystemUUID}, nil
	}
	juicefsRuntimeRecoverAbortStatusNamespace = func(juicefsConfig, string) error { return nil }
	juicefsRuntimeRecoverAbortStatusProbe = func(juicefsConfig) (juicefsRuntimeControlResponse, error) {
		return juicefsRuntimeControlResponse{ClientGeneration: currentGeneration, FilesystemUUID: p.FilesystemUUID}, nil
	}
	juicefsRuntimeRecoverAbortStatusNonce = func() (string, error) { return strings.Repeat("e", 64), nil }
	juicefsRuntimeRecoverAbortStatusControl = func(_ juicefsConfig, request juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
		if request.Action != "status" || request.ClientGeneration != currentGeneration || request.CheckpointLeaseID != p.CheckpointLeaseID {
			t.Fatalf("status did not query the restarted runtime generation: %#v", request)
		}
		// This is the private runtime status wire after a second restart: its
		// outer generation is current while the durable attestation remains
		// bound to the original abort authorization.
		var wire juicefsRuntimeControlResponse
		statusWire, err := json.Marshal(juicefsRuntimeControlResponse{ProtocolVersion: 1, RuntimeABI: juicefsRuntimeControlABI, RuntimeVersion: "test", SourceCommit: juicefsRuntimeSourceCommit, ClientGeneration: currentGeneration, ClientPID: 1, FilesystemUUID: p.FilesystemUUID, CheckpointLeaseID: p.CheckpointLeaseID, Nonce: request.Nonce, State: "aborted", Aborted: true,
			RecoveryAbort: &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}})
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(statusWire, &wire); err != nil {
			t.Fatal(err)
		}
		return wire, nil
	}
	got, err := juicefsRuntimeRecoverAbortStatus(p.OperationID)
	if err != nil || got["aborted"] != true {
		t.Fatalf("second-restart lost-ack status = %#v, %v", got, err)
	}
	journal, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil || journal.Phase != "aborted" || !juicefsRuntimeRecoverAbortMatches(p, journal.Abort) {
		t.Fatalf("status did not persist the original durable attestation: %#v %v", journal, err)
	}
}

func TestRuntimeRecoverAbortStatusRejectsReceiptForAnotherVolume(t *testing.T) {
	oldJournal, oldReceipts := juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot
	juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = t.TempDir(), t.TempDir()
	t.Cleanup(func() {
		juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = oldJournal, oldReceipts
	})
	p := runtimeAbortRequest()
	s := runtimeAbortEvidence(p).Checkpoint
	s.Phase, s.ClientReleased = "aborted", true
	s.Abort = &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}
	if err := juicefsSaveRuntimeCheckpoint(&s); err != nil {
		t.Fatal(err)
	}
	p.VolumeID = "vol_other"
	if err := juicefsSaveRuntimeRecoverAbortReceipt(&juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started"}); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsRuntimeRecoverAbortStatus(p.OperationID); err == nil {
		t.Fatal("status accepted another volume's aborted checkpoint")
	}
}

func TestRuntimeRecoverAbortStatusSerializesCheckpointUpdate(t *testing.T) {
	f, ops := newRuntimeCheckpointFixture(t)
	if _, err := juicefsCheckpointQuiesceRuntime(f.p, ops); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(juicefsAttachmentRoot, f.p.AttachmentID, "export"), 0700); err != nil {
		t.Fatal(err)
	}
	snapshot := runtimeCheckpointSnapshot(f)
	clone := runtimeCheckpointClone(snapshot)
	ops.control = func(_ juicefsConfig, req juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
		r := f.probe
		r.Nonce, r.CheckpointLeaseID, r.State, r.Sealed, r.Drained = req.Nonce, req.CheckpointLeaseID, "cloning", true, true
		switch req.Action {
		case "clone":
			r.Clone, _ = json.Marshal(clone.Result)
		case "publish":
			return runtimePublishResponse(t, f, req, runtimePublishResult(snapshot, clone)), nil
		case "release":
			r.State, r.Sealed, r.Drained = "released", false, false
		}
		return r, nil
	}
	oldOps := juicefsRuntimeCheckpointIO
	juicefsRuntimeCheckpointIO = ops
	t.Cleanup(func() { juicefsRuntimeCheckpointIO = oldOps })
	if err := juicefsRuntimeCheckpointCloneSnapshot(snapshot); err != nil {
		t.Fatal(err)
	}
	s, err := juicefsReadRuntimeCheckpoint(snapshot.CheckpointLeaseID)
	if err != nil || s.Clone == nil || s.Published == nil {
		t.Fatalf("producer checkpoint = %#v, %v", s, err)
	}
	p := runtimeAbortRequest()
	p.VolumeID, p.OrganizationID, p.NamespaceFingerprint, p.VolumeGeneration = s.VolumeID, s.OrganizationID, s.NamespaceFingerprint, s.VolumeGeneration
	p.CheckpointLeaseID, p.PreviousClientGeneration, p.ClientGeneration, p.FilesystemUUID = s.CheckpointLeaseID, s.ClientGeneration, "123e4567-e89b-12d3-a456-426614174003", f.config.FilesystemUUID
	wantClone, wantPublished := *s.Clone, *s.Published
	oldReceipts := juicefsRuntimeRecoverAbortStateRoot
	juicefsRuntimeRecoverAbortStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsRuntimeRecoverAbortStateRoot = oldReceipts })
	oldConfig, oldNamespace := juicefsRuntimeRecoverAbortStatusConfig, juicefsRuntimeRecoverAbortStatusNamespace
	oldProbe, oldNonce, oldControl := juicefsRuntimeRecoverAbortStatusProbe, juicefsRuntimeRecoverAbortStatusNonce, juicefsRuntimeRecoverAbortStatusControl
	t.Cleanup(func() {
		juicefsRuntimeRecoverAbortStatusConfig, juicefsRuntimeRecoverAbortStatusNamespace = oldConfig, oldNamespace
		juicefsRuntimeRecoverAbortStatusProbe, juicefsRuntimeRecoverAbortStatusNonce, juicefsRuntimeRecoverAbortStatusControl = oldProbe, oldNonce, oldControl
	})
	if err := juicefsSaveRuntimeRecoverAbortReceipt(&juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: true}); err != nil {
		t.Fatal(err)
	}
	juicefsRuntimeRecoverAbortStatusConfig = func() (juicefsConfig, error) { return juicefsConfig{FilesystemUUID: p.FilesystemUUID}, nil }
	juicefsRuntimeRecoverAbortStatusNamespace = func(juicefsConfig, string) error { return nil }
	juicefsRuntimeRecoverAbortStatusProbe = func(juicefsConfig) (juicefsRuntimeControlResponse, error) {
		return juicefsRuntimeControlResponse{ClientGeneration: p.ClientGeneration, FilesystemUUID: p.FilesystemUUID}, nil
	}
	juicefsRuntimeRecoverAbortStatusNonce = func() (string, error) { return strings.Repeat("e", 64), nil }
	statusEntered, allowStatus := make(chan struct{}), make(chan struct{})
	juicefsRuntimeRecoverAbortStatusControl = func(juicefsConfig, juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
		close(statusEntered)
		<-allowStatus
		return juicefsRuntimeControlResponse{State: "aborted", Aborted: true, RecoveryAbort: &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}}, nil
	}
	statusDone := make(chan error, 1)
	go func() {
		_, err := juicefsRuntimeRecoverAbortStatus(p.OperationID)
		statusDone <- err
	}()
	select {
	case <-statusEntered:
	case err := <-statusDone:
		t.Fatalf("status returned before reaching the paused runtime proof: %v", err)
	}
	// A paused status update must exclusively hold both locks. TryLock makes
	// this deterministic without leaving a blocked writer or a leaked status
	// goroutine on a failure path.
	abortUnlocked := juicefsRuntimeRecoverAbortMu.TryLock()
	if abortUnlocked {
		juicefsRuntimeRecoverAbortMu.Unlock()
	}
	checkpointUnlocked := juicefsRuntimeCheckpointMu.TryLock()
	if checkpointUnlocked {
		juicefsRuntimeCheckpointMu.Unlock()
	}
	close(allowStatus)
	if err := <-statusDone; err != nil {
		t.Fatalf("status = %v", err)
	}
	if abortUnlocked || checkpointUnlocked {
		t.Fatalf("status did not hold both abort/checkpoint locks: abortUnlocked=%t checkpointUnlocked=%t", abortUnlocked, checkpointUnlocked)
	}
	checkpoint, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil || !reflect.DeepEqual(checkpoint.Clone, &wantClone) || !reflect.DeepEqual(checkpoint.Published, &wantPublished) {
		t.Fatalf("status discarded producer clone/publication evidence: checkpoint=%#v err=%v", checkpoint, err)
	}
}

func TestRuntimeRecoverAbortReplayUsesLockedStatusWithoutDeadlock(t *testing.T) {
	if os.Getenv("PT_RUNTIME_ABORT_REPLAY_HELPER") == "1" {
		testRuntimeRecoverAbortReplayLocked(t)
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestRuntimeRecoverAbortReplayUsesLockedStatusWithoutDeadlock$")
	cmd.Env = append(os.Environ(), "PT_RUNTIME_ABORT_REPLAY_HELPER=1")
	output, err := cmd.CombinedOutput()
	if ctx.Err() == context.DeadlineExceeded {
		t.Fatalf("recover-abort replay deadlocked while resolving its existing receipt: %s", output)
	}
	if err != nil {
		t.Fatalf("recover-abort replay helper failed: %v: %s", err, output)
	}
}

func testRuntimeRecoverAbortReplayLocked(t *testing.T) {
	juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = t.TempDir(), t.TempDir()
	p := runtimeAbortRequest()
	s := runtimeAbortEvidence(p).Checkpoint
	s.Phase, s.ClientReleased = "aborted", true
	s.Abort = &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}
	if err := juicefsSaveRuntimeCheckpoint(&s); err != nil {
		t.Fatal(err)
	}
	if err := juicefsSaveRuntimeRecoverAbortReceipt(&juicefsRuntimeRecoverAbortReceipt{Request: p, State: "succeeded", Issued: true}); err != nil {
		t.Fatal(err)
	}
	got, err := juicefsRuntimeRecoverAbort(p)
	if err != nil || got["aborted"] != true {
		t.Fatalf("replay = %#v, %v", got, err)
	}
}

func TestRuntimeRecoverAbortResponseBindsEveryRuntimeField(t *testing.T) {
	p := runtimeAbortRequest()
	req := juicefsRuntimeControlRequest{ProtocolVersion: 1, Action: "recover_abort", Nonce: strings.Repeat("e", 64), TimeoutMS: 30000, ClientGeneration: p.ClientGeneration, PreviousClientGeneration: p.PreviousClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}
	resp := juicefsRuntimeControlResponse{ProtocolVersion: 1, RuntimeABI: juicefsRuntimeControlABI, RuntimeVersion: "test", SourceCommit: juicefsRuntimeSourceCommit, ClientGeneration: p.ClientGeneration, ClientPID: 1, FilesystemUUID: p.FilesystemUUID, CheckpointLeaseID: p.CheckpointLeaseID, Nonce: req.Nonce, State: "aborted", Aborted: true, RecoveryAbort: &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}}
	if err := juicefsValidateRuntimeResponse(juicefsConfig{FilesystemUUID: p.FilesystemUUID}, req, resp); err != nil {
		t.Fatal(err)
	}
	resp.RecoveryAbort.RecoveryLeaseID = "lease_other"
	if err := juicefsValidateRuntimeResponse(juicefsConfig{FilesystemUUID: p.FilesystemUUID}, req, resp); err == nil {
		t.Fatal("accepted mismatched abort attestation")
	}
}

func TestRuntimeRecoverAbortIsExplicitCommandNotCapability(t *testing.T) {
	src := srcOf(t, "main.go")
	if !strings.Contains(src, `case "volume.juicefs_runtime_recover_abort":`) {
		t.Fatal("missing explicit recover-abort command")
	}
	if strings.Contains(srcOf(t, "juicefs_runtime_recover_abort.go"), "publishJuiceFS") {
		t.Fatal("recover abort must not be scheduled automatically")
	}
}
