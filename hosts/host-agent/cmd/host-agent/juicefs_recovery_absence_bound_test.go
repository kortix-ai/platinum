package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestJuiceFSRecoveryAbsenceTerminalProjectionBoundaryAndOneOver(t *testing.T) {
	base := juicefsRecoveryAbsenceState{}
	candidateFor := func(n int) juicefsRecoveryAbsenceState {
		candidate := base
		// This is a one-byte ASCII growth field, avoiding base64's four-byte
		// JSON encoding steps so the test covers the exact byte boundary.
		candidate.CurrentAgentGeneration = strings.Repeat("a", n)
		return candidate
	}
	size := func(n int) int {
		candidate := candidateFor(n)
		projected, err := juicefsRecoveryAbsenceTerminalProjection(candidate)
		if err != nil {
			t.Fatal(err)
		}
		encoded, err := json.Marshal(projected)
		if err != nil {
			t.Fatal(err)
		}
		terminalSize := len(encoded)
		// Admission reserves both monotonic endpoints. The cancellation form
		// retains the same raw proof bytes plus its own tombstone metadata.
		b, err := json.Marshal(candidate)
		if err != nil {
			t.Fatal(err)
		}
		var cancelled juicefsRecoveryAbsenceState
		if err := json.Unmarshal(b, &cancelled); err != nil {
			t.Fatal(err)
		}
		cancelled.State, cancelled.CancelledFrom = "cancelled", "proved"
		cancelled.CancelledAt, cancelled.UpdatedAt = projected.FrozenAt, projected.FrozenAt
		encoded, err = json.Marshal(cancelled)
		if err != nil {
			t.Fatal(err)
		}
		if len(encoded) > terminalSize {
			return len(encoded)
		}
		return terminalSize
	}
	fits := func(n int) bool {
		return size(n) <= juicefsRecoveryAbsenceMaxSerializedRecordBytes
	}
	lo, hi := 0, juicefsRecoveryAbsenceMaxSerializedRecordBytes
	for lo+1 < hi {
		mid := lo + (hi-lo)/2
		if fits(mid) {
			lo = mid
		} else {
			hi = mid
		}
	}
	if !fits(lo) || fits(hi) || size(lo) != juicefsRecoveryAbsenceMaxSerializedRecordBytes || size(hi) != juicefsRecoveryAbsenceMaxSerializedRecordBytes+1 {
		t.Fatalf("terminal projection boundary=%d/%d oneOver=%d/%d", lo, size(lo), hi, size(hi))
	}
	if err := juicefsRecoveryAbsenceTerminalProjectionFits(candidateFor(lo)); err != nil {
		t.Fatalf("production terminal bound rejected exact 1 MiB record: %v", err)
	}
	if err := juicefsRecoveryAbsenceTerminalProjectionFits(candidateFor(hi)); err == nil {
		t.Fatal("production terminal bound accepted 1 MiB+1 record")
	}
}

func TestJuiceFSRecoveryAbsenceTerminalProjectionRejectsCaptureLegalRawJSONGrowth(t *testing.T) {
	// Each raw source is under the 64 KiB capture cap. JSON's base64 encoding
	// nevertheless makes this terminal record exceed historical discovery's
	// 1 MiB bound, so prove must reject before persistence.
	baselines := map[string][]byte{}
	for i := 0; i < 16; i++ {
		baselines["quota_"+strings.Repeat("x", i)+".json"] = []byte(strings.Repeat("a", juicefsRecoveryAbsenceMaxQuotaBaselineBytes))
	}
	s := juicefsRecoveryAbsenceState{QuotaDeclarationBaselines: baselines}
	if err := juicefsRecoveryAbsenceTerminalProjectionFits(s); err == nil {
		t.Fatal("capture-legal raw quota baselines exceeded JSON record bound without rejection")
	}
}

func TestJuiceFSRecoveryAbsenceTerminalProjectionReservesEscapedBaselinesAndAllCheckpoints(t *testing.T) {
	p := testRecoveryAbsenceRequest("prove")
	s := juicefsRecoveryAbsenceState{
		juicefsRecoveryAbsenceRequest: p,
		CheckpointAbortEffectVersion:  juicefsRecoveryAbsenceCheckpointAbortEffectVersion,
		QuotaDeclarationBaselines:     map[string][]byte{"quoted.json": []byte("\"\\\n")},
		CheckpointDeclarations: []juicefsRecoveryAbsenceCheckpointDeclaration{
			{CheckpointLeaseID: "lease_one", ClientGeneration: "client_one", VolumeID: "vol_one", OrganizationID: "org_one", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "2"},
			{CheckpointLeaseID: "lease_two", ClientGeneration: "client_two", VolumeID: "vol_two", OrganizationID: "org_two", NamespaceFingerprint: strings.Repeat("b", 64), VolumeGeneration: "3"},
		},
		CurrentClientGeneration: "current_client",
	}
	projected, err := juicefsRecoveryAbsenceTerminalProjection(s)
	if err != nil {
		t.Fatal(err)
	}
	if string(projected.QuotaDeclarationBaselines["quoted.json"]) != "\"\\\n" || len(projected.CheckpointAbortEffects) != 2 {
		t.Fatalf("terminal projection lost captured growth fields: %#v", projected)
	}
	for _, effect := range projected.CheckpointAbortEffects {
		if effect.Stage != "succeeded" || len(effect.Request.OperationID) != 128 || len(effect.Request.RecoveryOperationID) != 128 || effect.Request.RecoveryAbsence == nil || effect.Request.RecoveryAbsence.Action != "freeze" || len(effect.Request.RecoveryAbsence.FrozenAggregateDigest) != 64 {
			t.Fatalf("terminal projection did not reserve max abort authority: %#v", effect)
		}
	}
	encoded, err := json.Marshal(projected)
	if err != nil || len(encoded) > juicefsRecoveryAbsenceMaxSerializedRecordBytes {
		t.Fatalf("small terminal projection encoded=%d err=%v", len(encoded), err)
	}
}

func TestJuiceFSRecoveryAbsenceTerminalProjectionLeavesLegacyEffectLedgerUntouched(t *testing.T) {
	s := juicefsRecoveryAbsenceState{CheckpointAbortEffectVersion: 0, CheckpointDeclarations: []juicefsRecoveryAbsenceCheckpointDeclaration{{CheckpointLeaseID: "lease_legacy", ClientGeneration: "client_legacy"}}}
	projected, err := juicefsRecoveryAbsenceTerminalProjection(s)
	if err != nil {
		t.Fatal(err)
	}
	if projected.CheckpointAbortEffectVersion != 0 || len(projected.CheckpointAbortEffects) != 0 || projected.State != "frozen" || len(projected.FrozenAggregateDigest) != 64 {
		t.Fatalf("legacy terminal projection acquired v1 authority: %#v", projected)
	}
}

func TestJuiceFSRecoveryAbsenceReserveRecordAccepts128thAndRejects129th(t *testing.T) {
	oldRoot := juicefsRecoveryAbsenceRoot
	juicefsRecoveryAbsenceRoot = t.TempDir()
	t.Cleanup(func() { juicefsRecoveryAbsenceRoot = oldRoot })
	for i := 0; i < juicefsRecoveryAbsenceMaxRecords-1; i++ {
		if err := os.WriteFile(filepath.Join(juicefsRecoveryAbsenceRoot, strings.Repeat("x", i+1)+".json"), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := juicefsRecoveryAbsenceReserveRecord(); err != nil {
		t.Fatalf("128th record was rejected: %v", err)
	}
	if err := os.WriteFile(filepath.Join(juicefsRecoveryAbsenceRoot, "record_128.json"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRecoveryAbsenceReserveRecord(); err == nil {
		t.Fatal("129th record was accepted")
	}
}
