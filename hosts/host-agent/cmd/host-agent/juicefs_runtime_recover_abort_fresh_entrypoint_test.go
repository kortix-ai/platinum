package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// freshAbortCallerFixture keeps the actual checkpoint producer's Clone and
// Published receipts, then installs only the live-root seams needed to drive
// the public fresh-abort caller. It does not fabricate checkpoint outcomes.
func freshAbortCallerFixture(t *testing.T) (juicefsRecoveryAbsenceState, juicefsRuntimeRecoverAbortRequest, *int) {
	t.Helper()
	rawRoot := func(id string) string { return id + string([]byte{0}) + "0:1" + string([]byte{0}) + "fuse.juicefs" }
	s, _, p := checkpointAbortEffectProducerAuthorityWithRoot(t, rawRoot("66"))
	checkpoint, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	// The quiesce/clone/publish producer leaves its checkpoint receipts intact,
	// but fresh absence authority must be taken only after the old attachment
	// transport has actually left this fixture's private journal.
	attachmentID := s.CheckpointDeclarations[0].Members[0].AttachmentID
	if err := os.Remove(juicefsAttachmentStatePath(attachmentID)); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	if err := os.RemoveAll(filepath.Join(juicefsAttachmentRoot, attachmentID)); err != nil {
		t.Fatal(err)
	}
	p.RecoveryAbsence.PreviousRootGeneration = "66"
	p.RecoveryAbsence.RootGeneration = "77"
	p.RecoveryAbsence.AgentGeneration = "fresh-agent"
	oldAbsence, oldWitness, oldAdmission := juicefsRecoveryAbsenceRoot, juicefsRootRecoveryCurrentWitnessStateRoot, juicefsClosureAdmissionRoot
	juicefsRecoveryAbsenceRoot, juicefsRootRecoveryCurrentWitnessStateRoot, juicefsClosureAdmissionRoot = t.TempDir(), t.TempDir(), t.TempDir()
	t.Cleanup(func() {
		juicefsRecoveryAbsenceRoot, juicefsRootRecoveryCurrentWitnessStateRoot, juicefsClosureAdmissionRoot = oldAbsence, oldWitness, oldAdmission
	})
	oldHost := hostID
	hostID = p.RecoveryAbsence.ExecutingHostID
	t.Cleanup(func() { hostID = oldHost })
	oldConfig, oldNamespace, oldMount, oldClient := juicefsRuntimeRecoverAbortConfig, juicefsRuntimeRecoverAbortNamespace, juicefsRuntimeRecoverAbortMountGeneration, juicefsRuntimeRecoverAbortClientProbe
	currentRoot := rawRoot("88")
	juicefsRuntimeRecoverAbortConfig = func() (juicefsConfig, error) { return juicefsConfig{FilesystemUUID: p.FilesystemUUID}, nil }
	juicefsRuntimeRecoverAbortNamespace = func(juicefsConfig, string) error { return nil }
	juicefsRuntimeRecoverAbortMountGeneration = func(juicefsConfig) (string, error) { return currentRoot, nil }
	juicefsRuntimeRecoverAbortClientProbe = func(juicefsConfig) (juicefsRuntimeControlResponse, error) {
		return juicefsRuntimeControlResponse{ClientGeneration: p.ClientGeneration, FilesystemUUID: p.FilesystemUUID}, nil
	}
	t.Cleanup(func() {
		juicefsRuntimeRecoverAbortConfig, juicefsRuntimeRecoverAbortNamespace, juicefsRuntimeRecoverAbortMountGeneration, juicefsRuntimeRecoverAbortClientProbe = oldConfig, oldNamespace, oldMount, oldClient
	})
	// The producer fixture removed the old attachment journal above. Keep the
	// kernel/process inventory as a narrow explicit seam so this caller test is
	// not coupled to unrelated processes in the isolated VM runner.
	oldClosureInventory := juicefsClosureInventory
	juicefsClosureInventory = func(juicefsConfig) error { return nil }
	t.Cleanup(func() { juicefsClosureInventory = oldClosureInventory })
	oldWitnessProbe, oldWitnessMount := juicefsRootRecoveryWitnessClientProbe, juicefsRootRecoveryWitnessMountGeneration
	juicefsRootRecoveryWitnessClientProbe = func(juicefsConfig) (juicefsRuntimeControlResponse, error) {
		return juicefsRuntimeControlResponse{ClientGeneration: p.ClientGeneration, FilesystemUUID: p.FilesystemUUID, RuntimeABI: juicefsRuntimeControlABI}, nil
	}
	juicefsRootRecoveryWitnessMountGeneration = func(juicefsConfig) (string, error) { return currentRoot, nil }
	t.Cleanup(func() {
		juicefsRootRecoveryWitnessClientProbe, juicefsRootRecoveryWitnessMountGeneration = oldWitnessProbe, oldWitnessMount
	})
	boot, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		t.Fatal(err)
	}
	s.juicefsRecoveryAbsenceRequest = *p.RecoveryAbsence
	s.FrozenAggregateDigest = p.RecoveryAbsence.FrozenAggregateDigest
	s.BootID, s.CurrentAgentGeneration, s.CurrentRootGeneration = strings.TrimSpace(string(boot)), juicefsAgentRecoveryGeneration, currentRoot
	if err := writeJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(p.RecoveryIncidentID), juicefsRootRecoveryIncidentState{IncidentID: p.RecoveryIncidentID, PreviousRootGeneration: checkpoint.RootGeneration, RootGeneration: rawRoot("77"), AgentGeneration: p.RecoveryAbsence.AgentGeneration, State: "required"}); err != nil {
		t.Fatal(err)
	}
	counts, entries, declarations, baselines, digest, err := juicefsRecoveryAbsenceInventoryWithCheckpointDeclarationsAndAbortBaselines()
	if err != nil {
		t.Fatal(err)
	}
	s.InventoryCounts, s.InventoryEntries, s.InventoryDigest, s.CheckpointDeclarations, s.BaselineAbortReceipts = counts, entries, digest, declarations, baselines
	s.PerHostProofDigest = juicefsRecoveryAbsencePerHostProofDigest(s.juicefsRecoveryAbsenceRequest, s.BootID, s.CurrentAgentGeneration, s.CurrentRootGeneration, s.CurrentClientGeneration, s.InventoryDigest)
	fingerprint := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(s.CheckpointDeclarations[0])
	p.RecoveryProofDigest, err = juicefsRecoveryAbsenceCheckpointAbortEffectDigest(s, fingerprint, p.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.validated(); err != nil {
		t.Fatalf("fresh request is invalid: %v", err)
	}
	if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(s.RoundID, s.Attempt), s); err != nil {
		t.Fatal(err)
	}
	if current, currentErr := juicefsRecoveryAbsenceCheckpointAbortEffectCurrentInventory(); currentErr != nil || juicefsRecoveryAbsenceCheckpointAbortEffectComparator(s, current) != nil {
		t.Fatalf("fresh authority inventory=%#v err=%v comparator=%v", current, currentErr, juicefsRecoveryAbsenceCheckpointAbortEffectComparator(s, current))
	}
	if err := writeJuiceFSJSON(juicefsRootRecoveryCurrentWitnessPath(p.RecoveryIncidentID), juicefsRootRecoveryCurrentWitnessState{IncidentID: p.RecoveryIncidentID, PreviousRootGeneration: checkpoint.RootGeneration, RootGeneration: rawRoot("77"), AgentGeneration: p.RecoveryAbsence.AgentGeneration, CurrentRootGeneration: currentRoot, CurrentClientGeneration: p.ClientGeneration, FilesystemUUID: p.FilesystemUUID, RuntimeABI: juicefsRuntimeControlABI}); err != nil {
		t.Fatal(err)
	}
	juicefsRootMountState.Lock()
	oldGeneration, oldIncident, oldRecovering, oldFenced := juicefsRootMountState.generation, juicefsRootMountState.incidentID, juicefsRootMountState.recovering, juicefsRootMountState.fenced
	juicefsRootMountState.generation, juicefsRootMountState.incidentID, juicefsRootMountState.recovering, juicefsRootMountState.fenced = currentRoot, p.RecoveryIncidentID, false, true
	juicefsRootMountState.Unlock()
	t.Cleanup(func() {
		juicefsRootMountState.Lock()
		juicefsRootMountState.generation, juicefsRootMountState.incidentID, juicefsRootMountState.recovering, juicefsRootMountState.fenced = oldGeneration, oldIncident, oldRecovering, oldFenced
		juicefsRootMountState.Unlock()
	})
	if err := juicefsCloseClosureAdmissionOwner(p.RecoveryAbsence.admissionOwner(), p.RecoveryAbsence.admissionToken()); err != nil {
		t.Fatal(err)
	}
	incident := juicefsRootRecoveryIncidentState{IncidentID: p.RecoveryIncidentID, PreviousRootGeneration: checkpoint.RootGeneration, RootGeneration: rawRoot("77"), AgentGeneration: p.RecoveryAbsence.AgentGeneration, State: "required"}
	if _, err := juicefsCurrentRootRecoveryWitness(juicefsConfig{FilesystemUUID: p.FilesystemUUID}, incident); err != nil {
		t.Fatalf("fresh current witness: %v", err)
	}
	if err := juicefsRecoveryAbsenceCurrentInventoryMatches(s); err != nil {
		t.Fatalf("fresh authority changed after live setup: %v", err)
	}
	juicefsRootMountState.Lock()
	witnessErr := juicefsRecoveryAbsenceFinalWitnessLocked(juicefsConfig{FilesystemUUID: p.FilesystemUUID}, *p.RecoveryAbsence, s)
	juicefsRootMountState.Unlock()
	if witnessErr != nil {
		t.Fatalf("fresh final witness: %v", witnessErr)
	}
	oldBridge := juicefsRuntimeRecoverAbortBridge
	calls := 0
	juicefsRuntimeRecoverAbortBridge = func(juicefsConfig, juicefsRuntimeRecoverAbortRequest) (juicefsRuntimeControlResponse, error) {
		calls++
		return juicefsRuntimeControlResponse{RecoveryAbort: &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}}, nil
	}
	t.Cleanup(func() { juicefsRuntimeRecoverAbortBridge = oldBridge })
	return s, p, &calls
}

func TestJuiceFSRuntimeRecoverAbortV1FreshCallerPersistsAllStages(t *testing.T) {
	_, p, calls := freshAbortCallerFixture(t)
	got, err := juicefsRuntimeRecoverAbort(p)
	if err != nil || got["aborted"] != true || *calls != 1 {
		t.Fatalf("fresh abort=%#v err=%v calls=%d", got, err, *calls)
	}
	r, err := juicefsReadRuntimeRecoverAbortReceipt(p.OperationID)
	if err != nil || r.State != "succeeded" || !r.Issued || r.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion {
		t.Fatalf("receipt=%#v err=%v", r, err)
	}
	var durable juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(p.RecoveryAbsence.RoundID, p.RecoveryAbsence.Attempt), &durable); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRecoveryAbsenceCurrentInventoryMatches(durable); err != nil {
		t.Fatalf("v1 durable authority no longer matches its admitted progress: %v", err)
	}
	if err := juicefsValidateFrozenRecoveryAbsence(juicefsConfig{FilesystemUUID: p.FilesystemUUID}, p, true); err != nil {
		t.Fatalf("v1 durable authority no longer passes final validation: %v", err)
	}
	legacy := durable
	legacy.CheckpointAbortEffectVersion, legacy.CheckpointAbortEffects = 0, nil
	if err := juicefsRecoveryAbsenceCurrentInventoryMatches(legacy); err == nil {
		t.Fatal("legacy raw inventory selector accepted v1-mutated journals")
	}
	proved := legacy
	proved.State = "proved"
	if err := juicefsRecoveryAbsenceCurrentInventoryMatches(proved); err == nil {
		t.Fatal("proved raw inventory selector accepted v1-mutated journals")
	}
}

type freshAbortDurableBoundary struct {
	name       string
	boundary   string
	afterWrite bool
	stage      string
	receipt    *juicefsRuntimeRecoverAbortReceipt
	aborted    bool
	calls      int
	uncertain  bool
}

// freshAbortInstallWriteFault models the two durable outcomes a caller must
// handle: no write at all, and an atomic rename which survives even though the
// writer reports its final directory-sync error.  Production retains the
// ordinary writeJuiceFSJSON implementation; this is a test-only crash seam.
func freshAbortInstallWriteFault(t *testing.T, p juicefsRuntimeRecoverAbortRequest, boundary string, afterWrite bool) *bool {
	t.Helper()
	oldAbsence, oldReceipt, oldCheckpoint := juicefsRecoveryAbsenceWriteJSON, juicefsRuntimeRecoverAbortWriteJSON, juicefsRuntimeCheckpointWriteJSON
	injected := false
	fault := errors.New("simulated durable write failure")
	matchAbsence := func(v any) bool {
		s, ok := v.(juicefsRecoveryAbsenceState)
		if !ok {
			return false
		}
		e, ok := s.CheckpointAbortEffects[p.CheckpointLeaseID+"\x00"+p.PreviousClientGeneration]
		return ok && e.Request.OperationID == p.OperationID && e.Stage == boundary
	}
	matchReceipt := func(v any) bool {
		r, ok := v.(juicefsRuntimeRecoverAbortReceipt)
		if !ok {
			return false
		}
		switch boundary {
		case "unissued-receipt":
			return r.Request.OperationID == p.OperationID && r.State == "started" && !r.Issued
		case "issued-receipt":
			return r.Request.OperationID == p.OperationID && r.State == "started" && r.Issued
		case "succeeded-receipt":
			return r.Request.OperationID == p.OperationID && r.State == "succeeded" && r.Issued
		}
		return false
	}
	trip := func(write func(string, any) error, path string, v any, matches bool) error {
		if !matches || injected {
			return write(path, v)
		}
		injected = true
		if !afterWrite {
			return fault
		}
		if err := write(path, v); err != nil {
			return err
		}
		return fault
	}
	// Keep the stage predicate explicit: only the requested ledger transition
	// faults, never another state write in this fixture.
	juicefsRecoveryAbsenceWriteJSON = func(path string, v any) error {
		return trip(oldAbsence, path, v, (boundary == "admitted" || boundary == "issued" || boundary == "succeeded") && matchAbsence(v))
	}
	juicefsRuntimeRecoverAbortWriteJSON = func(path string, v any) error {
		return trip(oldReceipt, path, v, matchReceipt(v))
	}
	juicefsRuntimeCheckpointWriteJSON = func(path string, v any) error {
		s, ok := v.(juicefsRuntimeCheckpointState)
		return trip(oldCheckpoint, path, v, boundary == "checkpoint" && ok && s.CheckpointLeaseID == p.CheckpointLeaseID && s.Phase == "aborted")
	}
	t.Cleanup(func() {
		juicefsRecoveryAbsenceWriteJSON, juicefsRuntimeRecoverAbortWriteJSON, juicefsRuntimeCheckpointWriteJSON = oldAbsence, oldReceipt, oldCheckpoint
	})
	return &injected
}

func freshAbortAssertDurableBoundary(t *testing.T, p juicefsRuntimeRecoverAbortRequest, want freshAbortDurableBoundary) {
	t.Helper()
	var absence juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(p.RecoveryAbsence.RoundID, p.RecoveryAbsence.Attempt), &absence); err != nil {
		t.Fatal(err)
	}
	effect, found := absence.CheckpointAbortEffects[p.CheckpointLeaseID+"\x00"+p.PreviousClientGeneration]
	if want.stage == "" {
		if found {
			t.Fatalf("unexpected durable effect %#v", effect)
		}
	} else if !found || effect.Stage != want.stage {
		t.Fatalf("effect=%#v found=%v want stage %q", effect, found, want.stage)
	}
	receipt, receiptErr := juicefsReadRuntimeRecoverAbortReceipt(p.OperationID)
	if want.receipt == nil {
		if receiptErr == nil {
			t.Fatalf("unexpected durable receipt %#v", receipt)
		}
	} else if receiptErr != nil || receipt.State != want.receipt.State || receipt.Issued != want.receipt.Issued || receipt.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion {
		t.Fatalf("receipt=%#v err=%v want=%#v", receipt, receiptErr, *want.receipt)
	}
	checkpoint, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	if (checkpoint.Abort != nil) != want.aborted || (want.aborted && checkpoint.Phase != "aborted") {
		t.Fatalf("checkpoint phase=%q abort=%#v want aborted=%v", checkpoint.Phase, checkpoint.Abort, want.aborted)
	}
}

func freshAbortInstallStatusUnavailable(t *testing.T) {
	t.Helper()
	old := juicefsRuntimeRecoverAbortStatusConfig
	juicefsRuntimeRecoverAbortStatusConfig = func() (juicefsConfig, error) {
		return juicefsConfig{}, errors.New("simulated runtime status unavailable")
	}
	t.Cleanup(func() { juicefsRuntimeRecoverAbortStatusConfig = old })
}

func freshAbortAssertStatusResult(t *testing.T, result map[string]any, aborted bool) {
	t.Helper()
	state, _ := result["state"].(string)
	issued, _ := result["issued"].(bool)
	gotAborted, _ := result["aborted"].(bool)
	wantState := "started"
	if aborted {
		wantState = "succeeded"
	}
	if state != wantState || !issued || gotAborted != aborted {
		t.Fatalf("status result=%#v want state=%q issued=true aborted=%v", result, wantState, aborted)
	}
}

func TestJuiceFSRuntimeRecoverAbortV1FreshCallerDurableBoundaries(t *testing.T) {
	started := func(issued bool) *juicefsRuntimeRecoverAbortReceipt {
		return &juicefsRuntimeRecoverAbortReceipt{State: "started", Issued: issued}
	}
	succeeded := &juicefsRuntimeRecoverAbortReceipt{State: "succeeded", Issued: true}
	cases := []freshAbortDurableBoundary{
		{name: "admitted-before-write", boundary: "admitted", stage: "", calls: 0},
		{name: "admitted-after-write", boundary: "admitted", afterWrite: true, stage: "admitted", calls: 0},
		{name: "unissued-receipt-before-write", boundary: "unissued-receipt", stage: "admitted", calls: 0},
		{name: "unissued-receipt-after-write", boundary: "unissued-receipt", afterWrite: true, stage: "admitted", receipt: started(false), calls: 0},
		{name: "issued-effect-before-write", boundary: "issued", stage: "admitted", receipt: started(false), calls: 0, uncertain: true},
		{name: "issued-effect-after-write", boundary: "issued", afterWrite: true, stage: "issued", receipt: started(false), calls: 0, uncertain: true},
		{name: "issued-receipt-before-write", boundary: "issued-receipt", stage: "issued", receipt: started(false), calls: 0, uncertain: true},
		{name: "issued-receipt-after-write", boundary: "issued-receipt", afterWrite: true, stage: "issued", receipt: started(true), calls: 0, uncertain: true},
		{name: "checkpoint-before-write", boundary: "checkpoint", stage: "issued", receipt: started(true), calls: 1, uncertain: true},
		{name: "checkpoint-after-write", boundary: "checkpoint", afterWrite: true, stage: "issued", receipt: started(true), aborted: true, calls: 1, uncertain: true},
		{name: "succeeded-effect-before-write", boundary: "succeeded", stage: "issued", receipt: started(true), aborted: true, calls: 1, uncertain: true},
		{name: "succeeded-effect-after-write", boundary: "succeeded", afterWrite: true, stage: "succeeded", receipt: started(true), aborted: true, calls: 1, uncertain: true},
		{name: "succeeded-receipt-before-write", boundary: "succeeded-receipt", stage: "succeeded", receipt: started(true), aborted: true, calls: 1, uncertain: true},
		{name: "succeeded-receipt-after-write", boundary: "succeeded-receipt", afterWrite: true, stage: "succeeded", receipt: succeeded, aborted: true, calls: 1, uncertain: true},
	}
	for _, want := range cases {
		t.Run(want.name, func(t *testing.T) {
			_, p, calls := freshAbortCallerFixture(t)
			injected := freshAbortInstallWriteFault(t, p, want.boundary, want.afterWrite)
			freshAbortInstallStatusUnavailable(t)
			_, err := juicefsRuntimeRecoverAbort(p)
			if !*injected || err == nil || juicefsIsPostEffectUncertain(err) != want.uncertain || *calls != want.calls {
				t.Fatalf("injected=%v err=%v uncertain=%v calls=%d want uncertain=%v calls=%d", *injected, err, juicefsIsPostEffectUncertain(err), *calls, want.uncertain, want.calls)
			}
			freshAbortAssertDurableBoundary(t, p, want)
			if want.stage == "" || want.stage == "admitted" {
				result, replayErr := juicefsRuntimeRecoverAbort(p)
				if replayErr != nil || *calls != 1 {
					t.Fatalf("admitted replay result=%#v err=%v calls=%d", result, replayErr, *calls)
				}
				freshAbortAssertStatusResult(t, result, true)
			} else if want.stage == "issued" || want.stage == "succeeded" {
				before := *calls
				result, replayErr := juicefsRuntimeRecoverAbort(p)
				if replayErr != nil {
					t.Fatalf("issued replay err=%v", replayErr)
				}
				if *calls != before {
					t.Fatalf("issued replay err=%v calls=%d want no additional call after %d", replayErr, *calls, before)
				}
				freshAbortAssertStatusResult(t, result, want.aborted)
			}
		})
	}
}

func TestJuiceFSRuntimeRecoverAbortV1FreshCallerLostResponseDoesNotRecall(t *testing.T) {
	_, p, calls := freshAbortCallerFixture(t)
	oldBridge := juicefsRuntimeRecoverAbortBridge
	juicefsRuntimeRecoverAbortBridge = func(juicefsConfig, juicefsRuntimeRecoverAbortRequest) (juicefsRuntimeControlResponse, error) {
		*calls++
		return juicefsRuntimeControlResponse{}, errors.New("simulated lost runtime response")
	}
	t.Cleanup(func() { juicefsRuntimeRecoverAbortBridge = oldBridge })
	freshAbortInstallStatusUnavailable(t)
	_, err := juicefsRuntimeRecoverAbort(p)
	if !juicefsIsPostEffectUncertain(err) || *calls != 1 {
		t.Fatalf("lost response err=%v uncertain=%v calls=%d", err, juicefsIsPostEffectUncertain(err), *calls)
	}
	freshAbortAssertDurableBoundary(t, p, freshAbortDurableBoundary{stage: "issued", receipt: &juicefsRuntimeRecoverAbortReceipt{State: "started", Issued: true}})
	result, replayErr := juicefsRuntimeRecoverAbort(p)
	if replayErr != nil {
		t.Fatalf("lost response replay err=%v", replayErr)
	}
	if *calls != 1 {
		t.Fatalf("lost response replay err=%v calls=%d", replayErr, *calls)
	}
	freshAbortAssertStatusResult(t, result, false)
}
