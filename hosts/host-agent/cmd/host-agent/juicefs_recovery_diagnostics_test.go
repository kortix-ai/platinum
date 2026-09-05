package main

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestJuiceFSManualDeleteLogsOnlyBoundedRecoveryPhase(t *testing.T) {
	f := newJuiceFSDeleteFixture(t)
	r := f.receipt()
	r.State = "manual_required"
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	secretCause := "provider-private-value /private/tenant/path"
	juicefsDeleteRuntimeOperations.fences = func(juicefsConfig, juicefsVolumeRequest) error { return errors.New(secretCause) }
	oldLog := juicefsLogManualRecoveryFailure
	t.Cleanup(func() { juicefsLogManualRecoveryFailure = oldLog })
	logged := ""
	juicefsLogManualRecoveryFailure = func(operationID, kind, phase string) {
		if operationID != r.OperationID || kind != "delete" {
			t.Fatal("diagnostic lost its exact operation identity")
		}
		logged = phase
	}
	p := juicefsOperationStatusRequest{OperationID: r.OperationID, ResumeManual: true, Kind: r.Kind, OrganizationID: r.OrganizationID, VolumeID: r.VolumeID, VolumeGeneration: json.RawMessage(`3`), NamespaceFingerprint: r.NamespaceFingerprint, DeleteLeaseID: r.OperationID}
	status, err := juicefsOperationStatusWithResume(p)
	if err != nil || status["state"] != "manual_required" || logged != "delete_writer_fences" {
		t.Fatalf("manual recovery did not expose its bounded phase: %v %v %q", status, err, logged)
	}
	encoded, _ := json.Marshal(status)
	if strings.Contains(string(encoded), secretCause) || strings.Contains(logged, "private") {
		t.Fatal("recovery diagnostics exposed a provider error or path")
	}
}

func TestJuiceFSRecoveryPhaseErrorsKeepClassificationWithoutLeakingCause(t *testing.T) {
	err := &juicefsRecoveryPhaseError{phase: "delete_directory_remove", cause: juicefsPostEffectUncertain("volume delete directory removal", errors.New("private provider stderr"))}
	if !juicefsIsPostEffectUncertain(err) || juicefsRecoveryFailurePhase(err) != "delete_directory_remove" {
		t.Fatal("phase wrapping lost typed post-effect uncertainty")
	}
	if strings.Contains(err.Error(), "private") {
		t.Fatal("bounded wrapper exposed its inner error")
	}
	err.phase = "private_unexpected_phase"
	if juicefsRecoveryFailurePhase(err) != "post_effect_evidence" {
		t.Fatal("unknown phase escaped the finite diagnostic vocabulary")
	}
}
