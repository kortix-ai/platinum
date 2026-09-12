package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func checkpointAbortStatusFixture(t *testing.T, stage string) (juicefsRecoveryAbsenceState, juicefsRuntimeRecoverAbortRequest) {
	t.Helper()
	s, declaration, p := checkpointAbortEffectProducerAuthority(t)
	oldRoot := juicefsRecoveryAbsenceRoot
	juicefsRecoveryAbsenceRoot = t.TempDir()
	t.Cleanup(func() { juicefsRecoveryAbsenceRoot = oldRoot })
	s.PerHostProofDigest = juicefsRecoveryAbsencePerHostProofDigest(s.juicefsRecoveryAbsenceRequest, s.BootID, s.CurrentAgentGeneration, s.CurrentRootGeneration, s.CurrentClientGeneration, s.InventoryDigest)
	fingerprint := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(declaration)
	digest, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(s, fingerprint, p.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	p.RecoveryProofDigest = digest
	key := p.CheckpointLeaseID + "\x00" + p.PreviousClientGeneration
	s.CheckpointAbortEffects[key] = juicefsRecoveryAbsenceAbortEffect{Request: p, CheckpointFingerprint: fingerprint, FrozenAggregateDigest: s.FrozenAggregateDigest, PerHostProofDigest: s.PerHostProofDigest, Stage: stage}
	if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(s.RoundID, s.Attempt), s); err != nil {
		t.Fatal(err)
	}
	return s, p
}

func TestCheckpointAbortStatusReconstructsOnlyExistingEffectBoundaries(t *testing.T) {
	for _, tc := range []struct {
		name, stage string
		issued      bool
	}{
		{name: "admitted missing receipt", stage: "admitted", issued: false},
		{name: "issued missing receipt remains status only", stage: "issued", issued: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, p := checkpointAbortStatusFixture(t, tc.stage)
			status, found, err := juicefsRuntimeRecoverAbortStatusForOperation(p.OperationID)
			if err != nil || !found || status["state"] != "started" || status["issued"] != tc.issued || status["aborted"] != false {
				t.Fatalf("status=%#v found=%v err=%v", status, found, err)
			}
			r, err := juicefsReadRuntimeRecoverAbortReceipt(p.OperationID)
			if err != nil || r.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion || r.Issued != tc.issued || r.State != "started" {
				t.Fatalf("reconstructed receipt=%#v err=%v", r, err)
			}
		})
	}
}

func TestCheckpointAbortStatusPromotesOnlyExactCheckpointAbort(t *testing.T) {
	s, p := checkpointAbortStatusFixture(t, "issued")
	checkpoint, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	checkpoint.Phase, checkpoint.ClientReleased = "aborted", true
	checkpoint.Abort = &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}
	if err := juicefsSaveRuntimeCheckpoint(&checkpoint); err != nil {
		t.Fatal(err)
	}
	status, found, err := juicefsRuntimeRecoverAbortStatusForOperation(p.OperationID)
	if err != nil || !found || status["state"] != "succeeded" || status["aborted"] != true {
		t.Fatalf("status=%#v found=%v err=%v", status, found, err)
	}
	var persisted juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(s.RoundID, s.Attempt), &persisted); err != nil {
		t.Fatal(err)
	}
	effect := persisted.CheckpointAbortEffects[p.CheckpointLeaseID+"\x00"+p.PreviousClientGeneration]
	if effect.Stage != "succeeded" {
		t.Fatalf("effect did not advance after exact checkpoint proof: %#v", effect)
	}
}

func TestCheckpointAbortStatusMarksExactUnmarkedReceiptAsV1(t *testing.T) {
	for _, tc := range []struct {
		name, stage string
		issued      bool
	}{{name: "admitted", stage: "admitted", issued: false}, {name: "issued", stage: "issued", issued: true}} {
		t.Run(tc.name, func(t *testing.T) {
			_, p := checkpointAbortStatusFixture(t, tc.stage)
			old := juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: tc.issued}
			if err := juicefsSaveRuntimeRecoverAbortReceipt(&old); err != nil {
				t.Fatal(err)
			}
			status, found, err := juicefsRuntimeRecoverAbortStatusForOperation(p.OperationID)
			if err != nil || !found || status["state"] != "started" || status["issued"] != tc.issued {
				t.Fatalf("status=%#v found=%v err=%v", status, found, err)
			}
			current, err := juicefsReadRuntimeRecoverAbortReceipt(p.OperationID)
			if err != nil || current.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion {
				t.Fatalf("unmarked exact v1 receipt was not normalized: %#v %v", current, err)
			}
		})
	}
}

func TestCheckpointAbortStatusRejectsV1ReceiptWhoseEffectWasDeleted(t *testing.T) {
	s, p := checkpointAbortStatusFixture(t, "issued")
	r := juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: true, CheckpointAbortEffectVersion: juicefsRecoveryAbsenceCheckpointAbortEffectVersion}
	if err := juicefsSaveRuntimeRecoverAbortReceipt(&r); err != nil {
		t.Fatal(err)
	}
	s.CheckpointAbortEffects = map[string]juicefsRecoveryAbsenceAbortEffect{}
	if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(s.RoundID, s.Attempt), s); err != nil {
		t.Fatal(err)
	}
	if _, _, err := juicefsRuntimeRecoverAbortStatusForOperation(p.OperationID); err == nil {
		t.Fatal("v1 receipt with deleted effect downgraded to legacy status")
	}
}

func TestCheckpointAbortStatusRejectsUnissuedSucceededV1ReceiptBeforeCheckpointWrite(t *testing.T) {
	_, p := checkpointAbortStatusFixture(t, "issued")
	before, err := os.ReadFile(juicefsRuntimeCheckpointPath(p.CheckpointLeaseID))
	if err != nil {
		t.Fatal(err)
	}
	r := juicefsRuntimeRecoverAbortReceipt{Request: p, State: "succeeded", Issued: false, CheckpointAbortEffectVersion: juicefsRecoveryAbsenceCheckpointAbortEffectVersion}
	if err := juicefsSaveRuntimeRecoverAbortReceipt(&r); err != nil {
		t.Fatal(err)
	}
	if _, _, err := juicefsRuntimeRecoverAbortStatusForOperation(p.OperationID); err == nil {
		t.Fatal("unissued succeeded v1 receipt was accepted")
	}
	after, err := os.ReadFile(juicefsRuntimeCheckpointPath(p.CheckpointLeaseID))
	if err != nil || string(after) != string(before) {
		t.Fatalf("invalid v1 receipt changed checkpoint: err=%v", err)
	}
}

func TestCheckpointAbortStatusAdmittedValidatesRetainedCheckpointBeforeReceipt(t *testing.T) {
	_, p := checkpointAbortStatusFixture(t, "admitted")
	checkpoint, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil || checkpoint.Published == nil {
		t.Fatalf("checkpoint=%#v err=%v", checkpoint, err)
	}
	checkpoint.Published.SnapshotID = "rewritten-status-outcome"
	if err := juicefsSaveRuntimeCheckpoint(&checkpoint); err != nil {
		t.Fatal(err)
	}
	if _, _, err := juicefsRuntimeRecoverAbortStatusForOperation(p.OperationID); err == nil {
		t.Fatal("admitted status accepted changed checkpoint outcome")
	}
	if _, err := os.Lstat(juicefsRuntimeRecoverAbortReceiptPath(p.OperationID)); !os.IsNotExist(err) {
		t.Fatalf("changed admitted checkpoint reconstructed receipt: %v", err)
	}
}

func TestCheckpointAbortStatusSucceededEffectWithoutProofStaysUnresolved(t *testing.T) {
	_, p := checkpointAbortStatusFixture(t, "succeeded")
	if _, _, err := juicefsRuntimeRecoverAbortStatusForOperation(p.OperationID); err == nil {
		t.Fatal("succeeded effect without checkpoint/runtime proof was accepted")
	}
	if _, err := os.Lstat(juicefsRuntimeRecoverAbortReceiptPath(p.OperationID)); !os.IsNotExist(err) {
		t.Fatalf("unproven succeeded effect reconstructed receipt: %v", err)
	}
}

func TestCheckpointAbortStatusLegacyOwnerRequiresExactFrozenTuple(t *testing.T) {
	for _, tc := range []struct {
		name, state     string
		changeAggregate bool
		wantErr         bool
	}{
		{name: "frozen v0 owner", state: "frozen"},
		{name: "started owner", state: "started", wantErr: true},
		{name: "proved owner", state: "proved", wantErr: true},
		{name: "wrong aggregate", state: "frozen", changeAggregate: true, wantErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			oldAbsence, oldAbort := juicefsRecoveryAbsenceRoot, juicefsRuntimeRecoverAbortStateRoot
			juicefsRecoveryAbsenceRoot, juicefsRuntimeRecoverAbortStateRoot = t.TempDir(), t.TempDir()
			t.Cleanup(func() { juicefsRecoveryAbsenceRoot, juicefsRuntimeRecoverAbortStateRoot = oldAbsence, oldAbort })
			p := runtimeAbortRequest()
			a := testRecoveryAbsenceRequest("freeze")
			a.LocalIncidentID, a.RecoveryLeaseID, a.FilesystemUUID, a.NamespaceFingerprint = p.RecoveryIncidentID, p.RecoveryLeaseID, p.FilesystemUUID, p.NamespaceFingerprint
			s := juicefsRecoveryAbsenceState{juicefsRecoveryAbsenceRequest: a, State: tc.state}
			if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(a.RoundID, a.Attempt), s); err != nil {
				t.Fatal(err)
			}
			owner := a
			if tc.changeAggregate {
				owner.FrozenAggregateDigest = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
			}
			p.RecoveryAbsence = &owner
			if err := juicefsSaveRuntimeRecoverAbortReceipt(&juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started"}); err != nil {
				t.Fatal(err)
			}
			_, found, err := juicefsRecoveryAbsenceCheckpointAbortStatusDiscover(p.OperationID)
			if (err != nil) != tc.wantErr || found {
				t.Fatalf("found=%v err=%v", found, err)
			}
		})
	}
}

func TestCheckpointAbortStatusGateOnChecksProbeAndQuotaCollisionsFirst(t *testing.T) {
	for _, tc := range []struct {
		name string
		path func(string) string
	}{
		{name: "probe", path: juicefsRuntimeRecoverProbePath},
		{name: "quota handoff", path: juicefsQuotaHandoffOperationPath},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, p := checkpointAbortStatusFixture(t, "admitted")
			oldProbe, oldQuota, oldGate := juicefsRuntimeRecoverProbeStateRoot, juicefsQuotaRecoveryStateRoot, juicefsCheckpointAbortStatusAutomaticDiscovery
			juicefsRuntimeRecoverProbeStateRoot, juicefsQuotaRecoveryStateRoot, juicefsCheckpointAbortStatusAutomaticDiscovery = t.TempDir(), t.TempDir(), true
			t.Cleanup(func() {
				juicefsRuntimeRecoverProbeStateRoot, juicefsQuotaRecoveryStateRoot, juicefsCheckpointAbortStatusAutomaticDiscovery = oldProbe, oldQuota, oldGate
			})
			if err := writeJuiceFSJSON(tc.path(p.OperationID), map[string]string{"collision": "present"}); err != nil {
				t.Fatal(err)
			}
			if _, err := juicefsOperationStatus(p.OperationID); err == nil {
				t.Fatal("gate-on status returned a mixed-kind receipt before effect collision validation")
			}
		})
	}
}

func TestCheckpointAbortStatusAutomaticDiscoveryIsOptIn(t *testing.T) {
	oldAbsence, oldOperations, oldAbort, oldGate := juicefsRecoveryAbsenceRoot, juicefsOperationStateRoot, juicefsRuntimeRecoverAbortStateRoot, juicefsCheckpointAbortStatusAutomaticDiscovery
	juicefsRecoveryAbsenceRoot, juicefsOperationStateRoot, juicefsRuntimeRecoverAbortStateRoot = t.TempDir(), t.TempDir(), t.TempDir()
	juicefsCheckpointAbortStatusAutomaticDiscovery = false
	t.Cleanup(func() {
		juicefsRecoveryAbsenceRoot, juicefsOperationStateRoot, juicefsRuntimeRecoverAbortStateRoot, juicefsCheckpointAbortStatusAutomaticDiscovery = oldAbsence, oldOperations, oldAbort, oldGate
	})
	if err := os.WriteFile(filepath.Join(juicefsRecoveryAbsenceRoot, "malformed.json"), []byte("not-json"), 0600); err != nil {
		t.Fatal(err)
	}
	r := juicefsOperationReceipt{OperationID: "op_generic_status", Kind: "volume", CommandOp: "volume.juicefs_usage", State: "succeeded", Result: map[string]any{"ok": true}}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	if status, err := juicefsOperationStatus(r.OperationID); err != nil || status["state"] != "succeeded" {
		t.Fatalf("gate-off generic status=%#v err=%v", status, err)
	}
	juicefsCheckpointAbortStatusAutomaticDiscovery = true
	if _, err := juicefsOperationStatus(r.OperationID); err == nil {
		t.Fatal("gate-on generic status accepted malformed absence record")
	}
	if err := os.Remove(filepath.Join(juicefsRecoveryAbsenceRoot, "malformed.json")); err != nil {
		t.Fatal(err)
	}
	juicefsCheckpointAbortStatusAutomaticDiscovery = false
	if err := os.WriteFile(juicefsRuntimeRecoverAbortReceiptPath(r.OperationID), []byte("malformed"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsOperationStatus(r.OperationID); err == nil {
		t.Fatal("gate-off generic status accepted malformed exact abort receipt")
	}
}

func TestCheckpointAbortStatusAcceptsPriorV1BaselineWithItsOwner(t *testing.T) {
	a, p := checkpointAbortStatusFixture(t, "succeeded")
	checkpoint, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	checkpoint.Phase, checkpoint.ClientReleased = "aborted", true
	checkpoint.Abort = &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}
	if err := juicefsSaveRuntimeCheckpoint(&checkpoint); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "succeeded", Issued: true, CheckpointAbortEffectVersion: juicefsRecoveryAbsenceCheckpointAbortEffectVersion})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(juicefsRuntimeRecoverAbortReceiptPath(p.OperationID), raw, 0600); err != nil {
		t.Fatal(err)
	}
	counts, entries, declarations, baselines, digest, err := juicefsRecoveryAbsenceInventoryWithCheckpointDeclarationsAndAbortBaselines()
	if err != nil || len(baselines) != 1 {
		t.Fatalf("later inventory counts=%#v baselines=%#v err=%v", counts, baselines, err)
	}
	b := a
	b.RoundID, b.Attempt, b.OperationID = "round-later", "attempt-later", "absence-later"
	b.FrozenAggregateDigest = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
	b.InventoryCounts, b.InventoryEntries, b.InventoryDigest, b.CheckpointDeclarations, b.BaselineAbortReceipts = counts, entries, digest, declarations, baselines
	b.CheckpointAbortEffects = map[string]juicefsRecoveryAbsenceAbortEffect{}
	b.PerHostProofDigest = juicefsRecoveryAbsencePerHostProofDigest(b.juicefsRecoveryAbsenceRequest, b.BootID, b.CurrentAgentGeneration, b.CurrentRootGeneration, b.CurrentClientGeneration, b.InventoryDigest)
	if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(b.RoundID, b.Attempt), b); err != nil {
		t.Fatal(err)
	}
	if _, found, err := juicefsRecoveryAbsenceCheckpointAbortStatusDiscover(p.OperationID); err != nil || !found {
		t.Fatalf("prior v1 baseline invalidated its original effect: found=%v err=%v", found, err)
	}
}

func TestCheckpointAbortStatusPriorAdmittedV1BaselineBoundaries(t *testing.T) {
	for _, tc := range []struct {
		name, receiptState string
		issued, abort      bool
		wantErr            bool
	}{
		{name: "started unissued remains pending", receiptState: "started"},
		{name: "started issued requires watermark", receiptState: "started", issued: true, wantErr: true},
		{name: "succeeded requires watermark", receiptState: "succeeded", issued: true, abort: true, wantErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, p := checkpointAbortStatusFixture(t, "admitted")
			if tc.abort {
				checkpoint, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
				if err != nil {
					t.Fatal(err)
				}
				checkpoint.Phase, checkpoint.ClientReleased = "aborted", true
				checkpoint.Abort = &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}
				if err := juicefsSaveRuntimeCheckpoint(&checkpoint); err != nil {
					t.Fatal(err)
				}
			}
			raw, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: tc.receiptState, Issued: tc.issued, CheckpointAbortEffectVersion: juicefsRecoveryAbsenceCheckpointAbortEffectVersion})
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(juicefsRuntimeRecoverAbortReceiptPath(p.OperationID), raw, 0600); err != nil {
				t.Fatal(err)
			}
			counts, entries, declarations, baselines, digest, err := juicefsRecoveryAbsenceInventoryWithCheckpointDeclarationsAndAbortBaselines()
			if err != nil || len(baselines) != 1 {
				t.Fatalf("later inventory counts=%#v baselines=%#v err=%v", counts, baselines, err)
			}
			b := a
			b.RoundID, b.Attempt, b.OperationID = "round-pending", "attempt-pending", "absence-pending"
			b.FrozenAggregateDigest = "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
			b.InventoryCounts, b.InventoryEntries, b.InventoryDigest, b.CheckpointDeclarations, b.BaselineAbortReceipts = counts, entries, digest, declarations, baselines
			b.CheckpointAbortEffects = map[string]juicefsRecoveryAbsenceAbortEffect{}
			b.PerHostProofDigest = juicefsRecoveryAbsencePerHostProofDigest(b.juicefsRecoveryAbsenceRequest, b.BootID, b.CurrentAgentGeneration, b.CurrentRootGeneration, b.CurrentClientGeneration, b.InventoryDigest)
			if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(b.RoundID, b.Attempt), b); err != nil {
				t.Fatal(err)
			}
			_, found, err := juicefsRecoveryAbsenceCheckpointAbortStatusDiscover(p.OperationID)
			if (err != nil) != tc.wantErr || (!tc.wantErr && !found) {
				t.Fatalf("found=%v err=%v", found, err)
			}
		})
	}
}

func TestCheckpointAbortStatusStoredBaselineSuccessNeedsExactAbortAndIssuedV1Receipt(t *testing.T) {
	a, p := checkpointAbortStatusFixture(t, "succeeded")
	checkpoint, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	checkpoint.Phase, checkpoint.ClientReleased = "aborted", true
	checkpoint.Abort = &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}
	if err := juicefsSaveRuntimeCheckpoint(&checkpoint); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "succeeded", Issued: true, CheckpointAbortEffectVersion: juicefsRecoveryAbsenceCheckpointAbortEffectVersion})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(juicefsRuntimeRecoverAbortReceiptPath(p.OperationID), raw, 0600); err != nil {
		t.Fatal(err)
	}
	counts, entries, declarations, baselines, digest, err := juicefsRecoveryAbsenceInventoryWithCheckpointDeclarationsAndAbortBaselines()
	if err != nil {
		t.Fatal(err)
	}
	b := a
	b.RoundID, b.Attempt, b.OperationID = "round-proof", "attempt-proof", "absence-proof"
	b.FrozenAggregateDigest = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"
	b.InventoryCounts, b.InventoryEntries, b.InventoryDigest, b.CheckpointDeclarations, b.BaselineAbortReceipts = counts, entries, digest, declarations, baselines
	b.CheckpointAbortEffects = map[string]juicefsRecoveryAbsenceAbortEffect{}
	b.PerHostProofDigest = juicefsRecoveryAbsencePerHostProofDigest(b.juicefsRecoveryAbsenceRequest, b.BootID, b.CurrentAgentGeneration, b.CurrentRootGeneration, b.CurrentClientGeneration, b.InventoryDigest)
	validate := func(s juicefsRecoveryAbsenceState) error {
		visits := juicefsCheckpointAbortStatusMaxVisits
		_, _, _, err := juicefsRecoveryAbsenceCheckpointAbortStatusValidateStored(s, map[string]juicefsRecoveryAbsenceState{a.RoundID + "\x00" + a.Attempt: a, s.RoundID + "\x00" + s.Attempt: s}, map[string]bool{}, map[string]juicefsCheckpointAbortStatusStoredValidation{}, &visits)
		return err
	}
	if err := validate(b); err != nil {
		t.Fatalf("exact v1 baseline rejected: %v", err)
	}
	withoutAbort := b
	withoutAbort.CheckpointDeclarations = append([]juicefsRecoveryAbsenceCheckpointDeclaration(nil), b.CheckpointDeclarations...)
	withoutAbort.CheckpointDeclarations[0].Abort = nil
	current := checkpointAbortEffectCurrent(withoutAbort, withoutAbort.CheckpointDeclarations, map[string][]byte{p.OperationID: raw})
	withoutAbort.InventoryCounts, withoutAbort.InventoryEntries, withoutAbort.InventoryDigest = current.InventoryCounts, current.InventoryEntries, current.InventoryDigest
	withoutAbort.PerHostProofDigest = juicefsRecoveryAbsencePerHostProofDigest(withoutAbort.juicefsRecoveryAbsenceRequest, withoutAbort.BootID, withoutAbort.CurrentAgentGeneration, withoutAbort.CurrentRootGeneration, withoutAbort.CurrentClientGeneration, withoutAbort.InventoryDigest)
	if err := validate(withoutAbort); err == nil {
		t.Fatal("succeeded stored baseline without exact abort was accepted")
	}
	unissued := b
	unissued.BaselineAbortReceipts = append([]juicefsRecoveryAbsenceAbortBaseline(nil), b.BaselineAbortReceipts...)
	unissuedRaw, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "succeeded", Issued: false, CheckpointAbortEffectVersion: juicefsRecoveryAbsenceCheckpointAbortEffectVersion})
	if err != nil {
		t.Fatal(err)
	}
	unissued.BaselineAbortReceipts[0].Raw, unissued.BaselineAbortReceipts[0].Issued, unissued.BaselineAbortReceipts[0].Fingerprint = unissuedRaw, false, juicefsRecoveryAbsenceDeclarationFingerprint(unissuedRaw)
	current = checkpointAbortEffectCurrent(unissued, unissued.CheckpointDeclarations, map[string][]byte{p.OperationID: unissuedRaw})
	unissued.InventoryCounts, unissued.InventoryEntries, unissued.InventoryDigest = current.InventoryCounts, current.InventoryEntries, current.InventoryDigest
	unissued.PerHostProofDigest = juicefsRecoveryAbsencePerHostProofDigest(unissued.juicefsRecoveryAbsenceRequest, unissued.BootID, unissued.CurrentAgentGeneration, unissued.CurrentRootGeneration, unissued.CurrentClientGeneration, unissued.InventoryDigest)
	if err := validate(unissued); err == nil {
		t.Fatal("unissued v1 succeeded stored baseline was accepted")
	}
}
