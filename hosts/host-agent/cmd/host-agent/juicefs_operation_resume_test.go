package main

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
)

func TestJuiceFSHistoricalTombstoneProofFailedAbsenceNeverCallsGenericReconstructor(t *testing.T) {
	f := newJuiceFSDeleteFixture(t)
	r := f.receipt()
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	old := juicefsStartedReceiptReconstructor
	called := false
	juicefsStartedReceiptReconstructor = func(juicefsOperationReceipt) (map[string]any, error) {
		called = true
		return nil, errors.New("generic reconstruction must not run")
	}
	t.Cleanup(func() { juicefsStartedReceiptReconstructor = old })
	status, err := juicefsOperationStatusWithResume(juicefsOperationStatusRequest{OperationID: r.OperationID, ResumeManual: true, HistoricalTombstoneProof: true, Kind: r.Kind, OrganizationID: r.OrganizationID, VolumeID: r.VolumeID, VolumeGeneration: json.RawMessage(`3`), NamespaceFingerprint: r.NamespaceFingerprint})
	if err != nil || called || status["state"] != "started" || f.deletes != 0 || f.flushes != 0 || f.removals != 0 {
		t.Fatalf("failed tombstone proof crossed generic mutation path: status=%#v err=%v called=%v fixture=%+v", status, err, called, f)
	}
}

func TestJuiceFSHistoricalTombstoneProofResumesNamespaceMutationFence(t *testing.T) {
	f := newJuiceFSDeleteFixture(t)
	f.exists, f.quota, f.recoveryFenced = false, false, true
	r := f.receipt()
	r.State, r.Resolution = "manual_required", "namespace_mutation"
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	status, err := juicefsOperationStatusWithResume(juicefsOperationStatusRequest{
		OperationID: r.OperationID, ResumeManual: true, HistoricalTombstoneProof: true, Kind: r.Kind,
		OrganizationID: r.OrganizationID, VolumeID: r.VolumeID, VolumeGeneration: json.RawMessage(`3`), NamespaceFingerprint: r.NamespaceFingerprint,
	})
	if err != nil || status["state"] != "succeeded" || f.preconditions != 0 || f.deletes != 0 || f.flushes != 0 || f.removals != 0 {
		t.Fatalf("namespace-mutation proof did not remain proof-only: status=%#v err=%v fixture=%+v", status, err, f)
	}
}

func TestJuiceFSManualStatusRequiresExplicitExactRecoveryIdentity(t *testing.T) {
	oldRoot, oldReconstructor := juicefsOperationStateRoot, juicefsStartedReceiptReconstructor
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot, juicefsStartedReceiptReconstructor = oldRoot, oldReconstructor })
	r := juicefsOperationReceipt{
		OperationID: "op_manual_detach", Kind: "detach", CommandOp: "volume.juicefs_detach", State: "manual_required",
		OrganizationID: "org_manual", VolumeID: "vol_manual", VolumeGeneration: "7", NamespaceFingerprint: strings.Repeat("a", 64),
		AttachmentID: "att_manual", AttachEpoch: 3,
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	attempts := 0
	juicefsStartedReceiptReconstructor = func(got juicefsOperationReceipt) (map[string]any, error) {
		attempts++
		if got.OperationID != r.OperationID || got.State != "manual_required" || got.AttachEpoch != r.AttachEpoch {
			t.Fatal("manual recovery replaced or reset the original receipt")
		}
		return map[string]any{"volumeId": r.VolumeID, "attachmentId": r.AttachmentID, "detached": true}, nil
	}
	if status, err := juicefsOperationStatusWithResume(juicefsOperationStatusRequest{OperationID: r.OperationID}); err != nil || status["state"] != "manual_required" || attempts != 0 {
		t.Fatalf("ordinary status reopened manual operation: %v %v", status, err)
	}
	p := juicefsOperationStatusRequest{
		OperationID: r.OperationID, ResumeManual: true, Kind: r.Kind, OrganizationID: r.OrganizationID, VolumeID: r.VolumeID,
		VolumeGeneration: json.RawMessage(`7`), NamespaceFingerprint: r.NamespaceFingerprint, AttachmentID: r.AttachmentID, AttachEpoch: r.AttachEpoch,
	}
	for name, mutate := range map[string]func(*juicefsOperationStatusRequest){
		"kind":         func(p *juicefsOperationStatusRequest) { p.Kind = "delete" },
		"organization": func(p *juicefsOperationStatusRequest) { p.OrganizationID = "org_other" },
		"volume":       func(p *juicefsOperationStatusRequest) { p.VolumeID = "vol_other" },
		"generation":   func(p *juicefsOperationStatusRequest) { p.VolumeGeneration = json.RawMessage(`8`) },
		"namespace":    func(p *juicefsOperationStatusRequest) { p.NamespaceFingerprint = strings.Repeat("b", 64) },
		"attachment":   func(p *juicefsOperationStatusRequest) { p.AttachmentID = "att_other" },
		"epoch":        func(p *juicefsOperationStatusRequest) { p.AttachEpoch++ },
		"lease":        func(p *juicefsOperationStatusRequest) { p.CheckpointLeaseID = "lease_other" },
		"quiesce":      func(p *juicefsOperationStatusRequest) { p.QuiesceOperationID = "op_other" },
		"snapshot":     func(p *juicefsOperationStatusRequest) { p.SnapshotID = "snapshot_other" },
	} {
		t.Run(name, func(t *testing.T) {
			mismatched := p
			mutate(&mismatched)
			if _, err := juicefsOperationStatusWithResume(mismatched); err == nil || attempts != 0 {
				t.Fatal("mismatched admin recovery crossed the receipt guard")
			}
		})
	}
	if status, err := juicefsOperationStatusWithResume(p); err != nil || status["state"] != "succeeded" || status["operationId"] != r.OperationID || attempts != 1 {
		t.Fatalf("exact manual recovery did not converge: %v %v attempts=%d", status, err, attempts)
	}
	if status, err := juicefsOperationStatusWithResume(p); err != nil || status["state"] != "succeeded" || attempts != 1 {
		t.Fatalf("successful recovery was mutated again: %v %v attempts=%d", status, err, attempts)
	}
}

func TestJuiceFSConservativeInitRetryReturnsOnlyExactDurableSuccess(t *testing.T) {
	oldRoot := juicefsOperationStateRoot
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot = oldRoot })
	r := juicefsOperationReceipt{
		OperationID: "op_conservative_retry", Kind: "root_recovery_conservative_init", CommandOp: "volume.juicefs_root_recovery_conservative_init",
		State: "succeeded", OrganizationID: "org_conservative", VolumeID: "vol_conservative", VolumeGeneration: "5",
		NamespaceFingerprint: strings.Repeat("c", 64), ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 9,
		QuotaRepairLeaseID: "lease_conservative", QuotaRepairIncidentID: "incident_conservative",
		PreviousRootGeneration: "1", RootGeneration: "2", AgentGeneration: "agent_conservative",
		Result: map[string]any{"resourceId": "vol_conservative", "initialized": true},
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	p := juicefsOperationStatusRequest{OperationID: r.OperationID, ResumeManual: true, RetryConservativeInit: true,
		Kind: r.Kind, OrganizationID: r.OrganizationID, VolumeID: r.VolumeID, VolumeGeneration: json.RawMessage(`5`),
		NamespaceFingerprint: r.NamespaceFingerprint, QuotaBytes: r.ProjectQuotaBytes, InodeQuota: r.ProjectInodeQuota,
		QuotaRepairLeaseID: r.QuotaRepairLeaseID, IncidentID: r.QuotaRepairIncidentID,
		PreviousRootGeneration: r.PreviousRootGeneration, RootGeneration: r.RootGeneration, AgentGeneration: r.AgentGeneration}
	if status, err := juicefsOperationStatusWithResume(p); err != nil || status["state"] != "succeeded" || status["operationId"] != r.OperationID {
		t.Fatalf("exact completed conservative retry did not remain idempotent: status=%#v err=%v", status, err)
	}
	for name, mutate := range map[string]func(*juicefsOperationStatusRequest){
		"incident":   func(got *juicefsOperationStatusRequest) { got.IncidentID = "incident_other" },
		"quota":      func(got *juicefsOperationStatusRequest) { got.QuotaBytes++ },
		"generation": func(got *juicefsOperationStatusRequest) { got.VolumeGeneration = json.RawMessage(`6`) },
	} {
		t.Run(name, func(t *testing.T) {
			wrong := p
			mutate(&wrong)
			if _, err := juicefsOperationStatusWithResume(wrong); err == nil {
				t.Fatal("mismatched conservative retry crossed receipt guard")
			}
		})
	}
}

func TestJuiceFSConservativeInitRetryWritesOnlyItsOriginalRequiredJournal(t *testing.T) {
	oldOps, oldQuota, oldIncident, oldReady := juicefsOperationStateRoot, juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot, juicefsConservativeInitHostReady
	base := t.TempDir()
	juicefsOperationStateRoot, juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot = base+"/ops", base+"/quota", base+"/incident"
	juicefsConservativeInitHostReady = func(juicefsRootRecoveryConservativeInitRequest) (juicefsConfig, error) { return juicefsConfig{}, nil }
	t.Cleanup(func() {
		juicefsOperationStateRoot, juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot, juicefsConservativeInitHostReady = oldOps, oldQuota, oldIncident, oldReady
	})
	r := juicefsOperationReceipt{OperationID: "op_conservative_started", Kind: "root_recovery_conservative_init", CommandOp: "volume.juicefs_root_recovery_conservative_init", State: "started",
		OrganizationID: "org_conservative", VolumeID: "vol_conservative", VolumeGeneration: "5", NamespaceFingerprint: strings.Repeat("c", 64),
		ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 9, QuotaRepairLeaseID: "lease_conservative", QuotaRepairIncidentID: "incident_conservative",
		PreviousRootGeneration: "1", RootGeneration: "2", AgentGeneration: "agent_conservative"}
	incident := juicefsRootRecoveryIncidentState{IncidentID: r.QuotaRepairIncidentID, State: "required", PreviousRootGeneration: r.PreviousRootGeneration, RootGeneration: r.RootGeneration, AgentGeneration: r.AgentGeneration}
	if err := writeJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(r.QuotaRepairIncidentID), incident); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	p := juicefsOperationStatusRequest{OperationID: r.OperationID, ResumeManual: true, RetryConservativeInit: true, Kind: r.Kind, OrganizationID: r.OrganizationID,
		VolumeID: r.VolumeID, VolumeGeneration: json.RawMessage(`5`), NamespaceFingerprint: r.NamespaceFingerprint, QuotaBytes: r.ProjectQuotaBytes, InodeQuota: r.ProjectInodeQuota,
		QuotaRepairLeaseID: r.QuotaRepairLeaseID, IncidentID: r.QuotaRepairIncidentID, PreviousRootGeneration: r.PreviousRootGeneration, RootGeneration: r.RootGeneration, AgentGeneration: r.AgentGeneration}
	status, err := juicefsOperationStatusWithResume(p)
	if err != nil || status["state"] != "succeeded" {
		t.Fatalf("started conservative retry did not converge: status=%#v err=%v", status, err)
	}
	state, err := juicefsReadQuotaRecoveryState(r.VolumeID)
	if err != nil || state.State != "required" || state.QuotaRepairLeaseID != r.QuotaRepairLeaseID || state.QuotaRepairIncidentID != r.QuotaRepairIncidentID {
		t.Fatalf("required journal was not exact: %#v err=%v", state, err)
	}
	if again, err := juicefsOperationStatusWithResume(p); err != nil || again["state"] != "succeeded" {
		t.Fatalf("completed retry was not idempotent: %#v %v", again, err)
	}

	// An unavailable host is never reinterpreted as a no-effect success; the
	// original receipt and absent journal remain fenced for a later retry.
	rUnavailable := r
	rUnavailable.OperationID, rUnavailable.VolumeID = "op_conservative_unavailable", "vol_conservative_unavailable"
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(rUnavailable.OperationID), rUnavailable); err != nil {
		t.Fatal(err)
	}
	juicefsConservativeInitHostReady = func(juicefsRootRecoveryConservativeInitRequest) (juicefsConfig, error) {
		return juicefsConfig{}, errors.New("unavailable")
	}
	pUnavailable := p
	pUnavailable.OperationID, pUnavailable.VolumeID = rUnavailable.OperationID, rUnavailable.VolumeID
	if status, err := juicefsOperationStatusWithResume(pUnavailable); err != nil || status["state"] != "manual_required" || status["resolution"] != "namespace_mutation" {
		t.Fatalf("unavailable retry unfenced receipt: %#v %v", status, err)
	}
	if _, err := juicefsReadQuotaRecoveryState(rUnavailable.VolumeID); !os.IsNotExist(err) {
		t.Fatalf("unavailable retry wrote a quota journal: %v", err)
	}
	retainedUnavailable, err := juicefsReadOperationReplayReceipt(rUnavailable.OperationID)
	if err != nil || retainedUnavailable.OperationID != rUnavailable.OperationID || retainedUnavailable.QuotaRepairLeaseID != rUnavailable.QuotaRepairLeaseID || retainedUnavailable.State != "manual_required" {
		t.Fatalf("unavailable retry changed original receipt identity: %#v %v", retainedUnavailable, err)
	}

	// A pre-existing different durable state is conflicting authority, not an
	// invitation to overwrite it with a resumed receipt.
	juicefsConservativeInitHostReady = func(juicefsRootRecoveryConservativeInitRequest) (juicefsConfig, error) { return juicefsConfig{}, nil }
	rConflict := r
	rConflict.OperationID, rConflict.VolumeID = "op_conservative_conflict", "vol_conservative_conflict"
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(rConflict.OperationID), rConflict); err != nil {
		t.Fatal(err)
	}
	conflict := juicefsQuotaRecoveryState{VolumeID: rConflict.VolumeID, OrganizationID: rConflict.OrganizationID, NamespaceFingerprint: rConflict.NamespaceFingerprint,
		VolumeGeneration: rConflict.VolumeGeneration, QuotaBytes: rConflict.ProjectQuotaBytes, InodeQuota: rConflict.ProjectInodeQuota,
		QuotaRepairLeaseID: "other_lease", QuotaRepairIncidentID: rConflict.QuotaRepairIncidentID, AgentGeneration: rConflict.AgentGeneration,
		PreviousRootGeneration: rConflict.PreviousRootGeneration, RootGeneration: rConflict.RootGeneration, State: "required"}
	if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(rConflict.VolumeID), conflict); err != nil {
		t.Fatal(err)
	}
	pConflict := p
	pConflict.OperationID, pConflict.VolumeID = rConflict.OperationID, rConflict.VolumeID
	if status, err := juicefsOperationStatusWithResume(pConflict); err != nil || status["state"] != "manual_required" || status["resolution"] != "namespace_mutation" {
		t.Fatalf("conflicting retry unfenced receipt: %#v %v", status, err)
	}
	gotConflict, err := juicefsReadQuotaRecoveryState(rConflict.VolumeID)
	if err != nil || gotConflict.QuotaRepairLeaseID != "other_lease" {
		t.Fatalf("conflicting journal was changed: %#v %v", gotConflict, err)
	}
}

func TestJuiceFSManualCheckpointResumeBindsOriginalQuiesceOperation(t *testing.T) {
	oldRoot, oldReconstructor := juicefsOperationStateRoot, juicefsStartedReceiptReconstructor
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot, juicefsStartedReceiptReconstructor = oldRoot, oldReconstructor })
	r := juicefsOperationReceipt{
		OperationID: "op_manual_checkpoint_resume", Kind: "checkpoint_resume", CommandOp: "volume.juicefs_checkpoint_resume", State: "manual_required",
		OrganizationID: "org_manual", VolumeID: "vol_manual", VolumeGeneration: "7", NamespaceFingerprint: strings.Repeat("a", 64),
		AttachmentID: "att_manual", AttachEpoch: 3, CheckpointLeaseID: "lease_manual", QuiesceOperationID: "op_original_quiesce",
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	attempts := 0
	juicefsStartedReceiptReconstructor = func(got juicefsOperationReceipt) (map[string]any, error) {
		attempts++
		if got.OperationID != r.OperationID || got.QuiesceOperationID != r.QuiesceOperationID || got.CheckpointLeaseID != r.CheckpointLeaseID {
			t.Fatal("checkpoint cleanup no longer owns its original quiesce operation")
		}
		return map[string]any{"resumed": true}, nil
	}
	p := juicefsOperationStatusRequest{
		OperationID: r.OperationID, ResumeManual: true, Kind: r.Kind, OrganizationID: r.OrganizationID, VolumeID: r.VolumeID,
		VolumeGeneration: json.RawMessage(`7`), NamespaceFingerprint: r.NamespaceFingerprint, AttachmentID: r.AttachmentID,
		AttachEpoch: r.AttachEpoch, CheckpointLeaseID: r.CheckpointLeaseID,
	}
	for _, quiesceOperationID := range []string{"", "op_wrong_quiesce"} {
		p.QuiesceOperationID = quiesceOperationID
		if _, err := juicefsOperationStatusWithResume(p); err == nil || attempts != 0 {
			t.Fatal("missing or mismatched original quiesce operation crossed the manual recovery guard")
		}
	}
	p.QuiesceOperationID = r.QuiesceOperationID
	if status, err := juicefsOperationStatusWithResume(p); err != nil || status["state"] != "succeeded" || attempts != 1 {
		t.Fatalf("exact checkpoint resume failed: %v %v attempts=%d", status, err, attempts)
	}
}

func TestJuiceFSManualStatusKeepsUnknownOutcomeFenced(t *testing.T) {
	oldRoot, oldReconstructor := juicefsOperationStateRoot, juicefsStartedReceiptReconstructor
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot, juicefsStartedReceiptReconstructor = oldRoot, oldReconstructor })
	r := juicefsOperationReceipt{
		OperationID: "op_manual_delete", Kind: "delete", CommandOp: "volume.juicefs_delete", State: "manual_required",
		OrganizationID: "org_manual", VolumeID: "vol_manual", VolumeGeneration: "2", NamespaceFingerprint: strings.Repeat("a", 64),
		Resolution: "namespace_mutation",
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	juicefsStartedReceiptReconstructor = func(juicefsOperationReceipt) (map[string]any, error) {
		return nil, errors.New("provider credential and path must remain private")
	}
	p := juicefsOperationStatusRequest{OperationID: r.OperationID, ResumeManual: true, Kind: r.Kind, OrganizationID: r.OrganizationID, VolumeID: r.VolumeID, VolumeGeneration: json.RawMessage(`"2"`), NamespaceFingerprint: r.NamespaceFingerprint}
	status, err := juicefsOperationStatusWithResume(p)
	if err != nil || status["state"] != "manual_required" || status["resolution"] != "namespace_mutation" {
		t.Fatalf("unknown cleanup effect lost its fence: %v %v", status, err)
	}
	encoded, _ := json.Marshal(status)
	if strings.Contains(string(encoded), "credential") || strings.Contains(string(encoded), "provider") {
		t.Fatal("manual recovery leaked its physical error")
	}
}

func TestJuiceFSManualQuotaQuiesceRetainsOriginalRepairLease(t *testing.T) {
	oldRoot, oldReconstructor := juicefsOperationStateRoot, juicefsStartedReceiptReconstructor
	juicefsOperationStateRoot = t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot, juicefsStartedReceiptReconstructor = oldRoot, oldReconstructor })
	r := juicefsOperationReceipt{
		OperationID: "op_original_quota_quiesce", Kind: "quiesce", CommandOp: "volume.juicefs_quiesce", State: "manual_required", Resolution: "attachment_transport",
		OrganizationID: "org_quota", VolumeID: "vol_quota", VolumeGeneration: "1", NamespaceFingerprint: strings.Repeat("a", 64),
		AttachmentID: "att_quota", AttachEpoch: 1, QuotaRepairLeaseID: "lease_original_quota",
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	proofs := 0
	juicefsStartedReceiptReconstructor = func(got juicefsOperationReceipt) (map[string]any, error) {
		proofs++
		if got.OperationID != r.OperationID || got.QuotaRepairLeaseID != r.QuotaRepairLeaseID || got.AttachEpoch != r.AttachEpoch {
			t.Fatal("quiesce recovery replaced its original lease or attachment epoch")
		}
		return map[string]any{"attachmentId": r.AttachmentID, "volumeId": r.VolumeID, "volumeGeneration": r.VolumeGeneration, "attachEpoch": r.AttachEpoch, "quiesced": true, "detached": true}, nil
	}
	p := juicefsOperationStatusRequest{OperationID: r.OperationID, Kind: r.Kind, ResumeManual: true, OrganizationID: r.OrganizationID,
		VolumeID: r.VolumeID, VolumeGeneration: json.RawMessage(`1`), NamespaceFingerprint: r.NamespaceFingerprint, AttachmentID: r.AttachmentID, AttachEpoch: r.AttachEpoch}
	for _, lease := range []string{"", "lease_new_global_epoch"} {
		p.QuotaRepairLeaseID = lease
		if _, err := juicefsOperationStatusWithResume(p); err == nil || proofs != 0 {
			t.Fatal("missing or replacement quota lease authorized old quiesce cleanup")
		}
	}
	p.QuotaRepairLeaseID = r.QuotaRepairLeaseID
	status, err := juicefsOperationStatusWithResume(p)
	if err != nil || status["state"] != "succeeded" || proofs != 1 {
		t.Fatalf("exact original quota quiesce did not converge: %+v %v", status, err)
	}
	completed, err := juicefsReadOperationReplayReceipt(r.OperationID)
	if err != nil || completed.QuotaRepairLeaseID != r.QuotaRepairLeaseID || completed.AttachEpoch != r.AttachEpoch {
		t.Fatal("quiesce completion transferred the original quota lease")
	}
}
