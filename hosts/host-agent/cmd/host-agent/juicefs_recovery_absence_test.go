package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
)

func testRecoveryAbsenceRequest(action string) juicefsRecoveryAbsenceRequest {
	return juicefsRecoveryAbsenceRequest{
		Action: action, OperationID: "absence-op", Attempt: "attempt-2", RoundID: "round-7",
		FleetDigest: "fleet-digest", ParticipantDigest: "participant-digest", ObligationDigest: "obligation-digest",
		FrozenAggregateDigest: strings.Repeat("a", 64), GlobalIncidentID: "global-incident", LocalIncidentID: "local-incident",
		SourceHostID: "host-a", RecoveryLeaseID: "lease-1", ExecutingHostID: "host-b",
		PreviousRootGeneration: "root-old", RootGeneration: "root-new", AgentGeneration: "agent-1",
		NamespaceFingerprint: "namespace-fingerprint", FilesystemUUID: "filesystem-uuid",
	}
}

func TestJuiceFSRecoveryAbsenceWirePreservesEachIdentity(t *testing.T) {
	p := testRecoveryAbsenceRequest("freeze")
	b, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]string
	if err := json.Unmarshal(b, &raw); err != nil {
		t.Fatal(err)
	}
	for key, want := range map[string]string{
		"action": "freeze", "operationId": "absence-op", "attempt": "attempt-2", "roundId": "round-7",
		"globalIncidentId": "global-incident", "localIncidentId": "local-incident", "sourceHostId": "host-a",
		"executingHostId": "host-b", "previousRootGeneration": "root-old", "rootGeneration": "root-new",
		"agentGeneration": "agent-1", "frozenAggregateDigest": strings.Repeat("a", 64),
	} {
		if raw[key] != want {
			t.Fatalf("wire %s = %q, want %q (%s)", key, raw[key], want, string(b))
		}
	}
}

func TestCheckpointAbortEffectDigestIsCanonicalAndVersioned(t *testing.T) {
	s := juicefsRecoveryAbsenceState{juicefsRecoveryAbsenceRequest: juicefsRecoveryAbsenceRequest{FrozenAggregateDigest: strings.Repeat("a", 64)}, CheckpointAbortEffectVersion: juicefsRecoveryAbsenceCheckpointAbortEffectVersion, PerHostProofDigest: strings.Repeat("b", 64)}
	got, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(s, strings.Repeat("c", 64), "op-effect")
	if err != nil {
		t.Fatal(err)
	}
	want := sha256.Sum256([]byte(`["platinum-checkpoint-abort-effect-v1","` + strings.Repeat("a", 64) + `","` + strings.Repeat("b", 64) + `","` + strings.Repeat("c", 64) + `","op-effect"]`))
	if got != hex.EncodeToString(want[:]) {
		t.Fatalf("digest=%q want=%x", got, want)
	}
	s.CheckpointAbortEffectVersion = 0
	if _, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(s, strings.Repeat("c", 64), "op-effect"); err == nil {
		t.Fatal("legacy absence record gained new effect authority")
	}
}

func TestCheckpointAbortEffectComparatorRetainsOutcomes(t *testing.T) {
	authority, before, p := checkpointAbortEffectProducerAuthority(t)
	after := before
	published := *before.Published
	after.Published = &published
	after.Abort = &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}
	key := before.CheckpointLeaseID + "\x00" + before.ClientGeneration
	fingerprint := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(before)
	digest, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(authority, fingerprint, p.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	p.RecoveryProofDigest = digest
	authority.CheckpointAbortEffects[key] = juicefsRecoveryAbsenceAbortEffect{Request: p, CheckpointFingerprint: fingerprint, FrozenAggregateDigest: authority.FrozenAggregateDigest, PerHostProofDigest: authority.PerHostProofDigest, Stage: "issued"}
	after.Abort.RecoveryProofDigest = digest
	receiptRaw, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: true})
	if err != nil {
		t.Fatal(err)
	}
	receipts := map[string][]byte{p.OperationID: receiptRaw}
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{after}, receipts)); err != nil {
		t.Fatalf("exact admitted abort rejected: %v", err)
	}
	authority.CheckpointAbortEffects[key] = juicefsRecoveryAbsenceAbortEffect{Request: p, CheckpointFingerprint: fingerprint, FrozenAggregateDigest: authority.FrozenAggregateDigest, PerHostProofDigest: authority.PerHostProofDigest, Stage: "succeeded"}
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{after}, receipts)); err != nil {
		t.Fatalf("exact succeeded effect abort rejected: %v", err)
	}
	authority.CheckpointAbortEffects[key] = juicefsRecoveryAbsenceAbortEffect{Request: p, CheckpointFingerprint: fingerprint, FrozenAggregateDigest: authority.FrozenAggregateDigest, PerHostProofDigest: authority.PerHostProofDigest, Stage: "issued"}
	after.Published.SnapshotID = "rewritten"
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{after}, receipts)); err == nil {
		t.Fatal("rewritten publication accepted")
	}
	after = before
	authority.CheckpointAbortEffects[key] = juicefsRecoveryAbsenceAbortEffect{Request: p, CheckpointFingerprint: fingerprint, FrozenAggregateDigest: authority.FrozenAggregateDigest, PerHostProofDigest: authority.PerHostProofDigest, Stage: "admitted"}
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{after}, map[string][]byte{})); err != nil {
		t.Fatalf("pre-abort admitted effect rejected: %v", err)
	}
	foreign := authority.CheckpointAbortEffects[key]
	foreign.Request.CheckpointLeaseID = "another-lease"
	authority.CheckpointAbortEffects["another-lease\x00"+p.PreviousClientGeneration] = foreign
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{after}, map[string][]byte{})); err == nil {
		t.Fatal("foreign pre-abort effect accepted")
	}
	// A receipt cannot advance an admitted attempt to issued without the
	// corresponding durable effect watermark.
	authority.CheckpointAbortEffects = map[string]juicefsRecoveryAbsenceAbortEffect{key: {Request: p, CheckpointFingerprint: fingerprint, FrozenAggregateDigest: authority.FrozenAggregateDigest, PerHostProofDigest: authority.PerHostProofDigest, Stage: "admitted"}}
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, receipts)); err == nil {
		t.Fatal("admitted effect accepted an issued receipt")
	}
	authority.CheckpointAbortEffects[key] = juicefsRecoveryAbsenceAbortEffect{Request: p, CheckpointFingerprint: fingerprint, FrozenAggregateDigest: authority.FrozenAggregateDigest, PerHostProofDigest: authority.PerHostProofDigest, Stage: "succeeded"}
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, map[string][]byte{})); err == nil {
		t.Fatal("succeeded effect without abort proof accepted")
	}
}

func checkpointAbortEffectProducerAuthority(t *testing.T) (juicefsRecoveryAbsenceState, juicefsRecoveryAbsenceCheckpointDeclaration, juicefsRuntimeRecoverAbortRequest) {
	return checkpointAbortEffectProducerAuthorityWithRoot(t, "root_generation")
}

// checkpointAbortEffectProducerAuthorityWithRoot keeps the normal producer
// fixture unchanged while allowing callers that exercise public root identity
// validation to provide the mount-generation value before quiesce persists the
// checkpoint. It must never rewrite a produced checkpoint declaration later.
func checkpointAbortEffectProducerAuthorityWithRoot(t *testing.T, rootGeneration string) (juicefsRecoveryAbsenceState, juicefsRecoveryAbsenceCheckpointDeclaration, juicefsRuntimeRecoverAbortRequest) {
	t.Helper()
	f, ops := newRuntimeCheckpointFixture(t)
	var attachment juicefsAttachmentState
	if err := readJuiceFSJSON(juicefsAttachmentStatePath(f.p.AttachmentID), &attachment); err != nil {
		t.Fatal(err)
	}
	attachment.RootMountGeneration = rootGeneration
	if err := writeJuiceFSJSON(juicefsAttachmentStatePath(f.p.AttachmentID), attachment); err != nil {
		t.Fatal(err)
	}
	originalConfig := ops.config
	ops.config = func(p juicefsVolumeRequest) (juicefsConfig, string, juicefsRuntimeControlResponse, error) {
		c, _, probe, err := originalConfig(p)
		return c, rootGeneration, probe, err
	}
	if _, err := juicefsCheckpointQuiesceRuntime(f.p, ops); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(juicefsAttachmentRoot, f.p.AttachmentID, "export"), 0700); err != nil {
		t.Fatal(err)
	}
	snapshot, clone := runtimeCheckpointSnapshot(f), runtimeCheckpointClone(runtimeCheckpointSnapshot(f))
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
	oldAbort, oldQuota, oldGitQuota := juicefsRuntimeRecoverAbortStateRoot, juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot
	oldGitWriters, oldRootRecovery, oldOperations, oldIncidents := juicefsGitWriterManifestRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot
	juicefsRuntimeRecoverAbortStateRoot, juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot = t.TempDir(), t.TempDir(), t.TempDir()
	juicefsGitWriterManifestRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot = t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	t.Cleanup(func() {
		juicefsRuntimeRecoverAbortStateRoot, juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot = oldAbort, oldQuota, oldGitQuota
		juicefsGitWriterManifestRoot, juicefsRootRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot, juicefsOperationStateRoot = oldGitWriters, oldRootRecovery, oldIncidents, oldOperations
	})
	counts, entries, declarations, digest, err := juicefsRecoveryAbsenceInventoryWithCheckpointDeclarations()
	if err != nil || len(declarations) != 1 {
		t.Fatalf("producer inventory: counts=%#v declarations=%#v err=%v", counts, declarations, err)
	}
	before := declarations[0]
	p := runtimeAbortRequest()
	p.OperationID, p.RecoveryOperationID = "op_effect_abort", "op_effect_abort"
	p.VolumeID, p.OrganizationID, p.NamespaceFingerprint, p.VolumeGeneration, p.CheckpointLeaseID = before.VolumeID, before.OrganizationID, before.NamespaceFingerprint, before.VolumeGeneration, before.CheckpointLeaseID
	p.PreviousClientGeneration, p.ClientGeneration, p.FilesystemUUID = before.ClientGeneration, "123e4567-e89b-12d3-a456-426614174099", f.config.FilesystemUUID
	a := testRecoveryAbsenceRequest("freeze")
	a.OperationID, a.LocalIncidentID, a.RecoveryLeaseID, a.FilesystemUUID, a.NamespaceFingerprint = "absence_effect", p.RecoveryIncidentID, p.RecoveryLeaseID, p.FilesystemUUID, p.NamespaceFingerprint
	p.RecoveryAbsence = &a
	return juicefsRecoveryAbsenceState{juicefsRecoveryAbsenceRequest: a, State: "frozen", CurrentClientGeneration: p.ClientGeneration, CheckpointAbortEffectVersion: juicefsRecoveryAbsenceCheckpointAbortEffectVersion, PerHostProofDigest: strings.Repeat("b", 64), InventoryCounts: counts, InventoryEntries: entries, InventoryDigest: digest, CheckpointDeclarations: declarations, CheckpointAbortEffects: map[string]juicefsRecoveryAbsenceAbortEffect{}}, before, p
}

func checkpointAbortEffectCurrent(authority juicefsRecoveryAbsenceState, declarations []juicefsRecoveryAbsenceCheckpointDeclaration, receipts map[string][]byte) juicefsRecoveryAbsenceCheckpointAbortEffectCurrent {
	entries := make([]string, 0, len(authority.InventoryEntries)+len(receipts))
	for _, entry := range authority.InventoryEntries {
		if !strings.HasPrefix(entry, "runtime_checkpoints/") && !strings.HasPrefix(entry, "runtime_aborts/") {
			entries = append(entries, entry)
		}
	}
	for _, d := range declarations {
		entries = append(entries, "runtime_checkpoints/"+d.CheckpointLeaseID+".json/"+juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(d))
	}
	for id, raw := range receipts {
		entries = append(entries, "runtime_aborts/"+id+".json/"+juicefsRecoveryAbsenceDeclarationFingerprint(raw))
	}
	sort.Strings(entries)
	counts := map[string]int{}
	for _, entry := range entries {
		counts[strings.Split(entry, "/")[0]]++
	}
	h := sha256.Sum256([]byte(strings.Join(entries, "\n")))
	return juicefsRecoveryAbsenceCheckpointAbortEffectCurrent{CheckpointDeclarations: declarations, AbortReceipts: receipts, InventoryCounts: counts, InventoryEntries: entries, InventoryDigest: hex.EncodeToString(h[:])}
}

func TestCheckpointAbortBaselineRawBytesSurviveStateRoundTrip(t *testing.T) {
	raw := []byte("{ \n \t\"request\":{}, \"state\":\"started\", \"issued\":false }")
	s := juicefsRecoveryAbsenceState{BaselineAbortReceipts: []juicefsRecoveryAbsenceAbortBaseline{{OperationID: "op", Raw: raw}}}
	oldRoot := juicefsRecoveryAbsenceRoot
	juicefsRecoveryAbsenceRoot = t.TempDir()
	t.Cleanup(func() { juicefsRecoveryAbsenceRoot = oldRoot })
	path := juicefsRecoveryAbsencePath("round", "attempt")
	if err := writeJuiceFSJSON(path, s); err != nil {
		t.Fatal(err)
	}
	var got juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(path, &got); err != nil {
		t.Fatal(err)
	}
	if len(got.BaselineAbortReceipts) != 1 || string(got.BaselineAbortReceipts[0].Raw) != string(raw) {
		t.Fatalf("baseline raw bytes changed across state round-trip: %#v", got.BaselineAbortReceipts)
	}
}

func TestCheckpointAbortComparatorRequiresBaselineReceiptBijection(t *testing.T) {
	authority, before, p := checkpointAbortEffectProducerAuthority(t)
	raw, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: true})
	if err != nil {
		t.Fatal(err)
	}
	fingerprint := juicefsRecoveryAbsenceDeclarationFingerprint(raw)
	authority.BaselineAbortReceipts = []juicefsRecoveryAbsenceAbortBaseline{{OperationID: p.OperationID, Raw: raw, Request: p, State: "started", Issued: true, Fingerprint: fingerprint}}
	// Baseline receipt bytes are part of the original complete inventory proof.
	baselineCurrent := checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, map[string][]byte{p.OperationID: raw})
	authority.InventoryCounts, authority.InventoryEntries, authority.InventoryDigest = baselineCurrent.InventoryCounts, baselineCurrent.InventoryEntries, baselineCurrent.InventoryDigest
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, baselineCurrent); err != nil {
		t.Fatalf("exact baseline rejected: %v", err)
	}
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, map[string][]byte{})); err == nil {
		t.Fatal("missing frozen baseline receipt accepted")
	}
	foreign, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: false})
	if err != nil {
		t.Fatal(err)
	}
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, map[string][]byte{p.OperationID: foreign})); err == nil {
		t.Fatal("baseline issued watermark rollback accepted")
	}
}

func TestCheckpointAbortComparatorBaselineStatusRepairRequiresExactAbort(t *testing.T) {
	authority, before, p := checkpointAbortEffectProducerAuthority(t)
	baselineRaw, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: true})
	if err != nil {
		t.Fatal(err)
	}
	authority.BaselineAbortReceipts = []juicefsRecoveryAbsenceAbortBaseline{{OperationID: p.OperationID, Raw: baselineRaw, Request: p, State: "started", Issued: true, Fingerprint: juicefsRecoveryAbsenceDeclarationFingerprint(baselineRaw)}}
	frozen := checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, map[string][]byte{p.OperationID: baselineRaw})
	authority.InventoryCounts, authority.InventoryEntries, authority.InventoryDigest = frozen.InventoryCounts, frozen.InventoryEntries, frozen.InventoryDigest
	succeededRaw, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "succeeded", Issued: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, map[string][]byte{p.OperationID: succeededRaw})); err == nil {
		t.Fatal("baseline started-to-succeeded repair without abort accepted")
	}
	after := before
	after.Abort = &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{after}, map[string][]byte{p.OperationID: succeededRaw})); err != nil {
		t.Fatalf("exact historical baseline status repair rejected: %v", err)
	}
}

func TestCheckpointAbortComparatorAlreadySucceededBaselineRequiresExactAbort(t *testing.T) {
	for name, issued := range map[string]bool{"issued": true, "legacy unissued": false} {
		t.Run(name, func(t *testing.T) {
			authority, before, p := checkpointAbortEffectProducerAuthority(t)
			after := before
			after.Abort = &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}
			raw, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "succeeded", Issued: issued})
			if err != nil {
				t.Fatal(err)
			}
			authority.CheckpointDeclarations = []juicefsRecoveryAbsenceCheckpointDeclaration{after}
			authority.BaselineAbortReceipts = []juicefsRecoveryAbsenceAbortBaseline{{OperationID: p.OperationID, Raw: raw, Request: p, State: "succeeded", Issued: issued, Fingerprint: juicefsRecoveryAbsenceDeclarationFingerprint(raw)}}
			frozen := checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{after}, map[string][]byte{p.OperationID: raw})
			authority.InventoryCounts, authority.InventoryEntries, authority.InventoryDigest = frozen.InventoryCounts, frozen.InventoryEntries, frozen.InventoryDigest
			if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, frozen); err != nil {
				t.Fatalf("exact already-succeeded baseline rejected: %v", err)
			}
			if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, map[string][]byte{p.OperationID: raw})); err == nil {
				t.Fatal("already-succeeded baseline without abort accepted")
			}
			mismatched := after
			mismatchedAbort := *after.Abort
			mismatchedAbort.RecoveryProofDigest = strings.Repeat("c", 64)
			mismatched.Abort = &mismatchedAbort
			if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{mismatched}, map[string][]byte{p.OperationID: raw})); err == nil {
				t.Fatal("already-succeeded baseline with mismatched abort accepted")
			}
		})
	}
}

func TestCheckpointAbortComparatorRejectsSucceededBaselineWithoutAnyAbortProof(t *testing.T) {
	authority, before, p := checkpointAbortEffectProducerAuthority(t)
	raw, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "succeeded", Issued: true})
	if err != nil {
		t.Fatal(err)
	}
	// The frozen inventory itself is internally consistent and has no Abort;
	// this isolates the success-proof rule from the immutable-outcome check.
	authority.BaselineAbortReceipts = []juicefsRecoveryAbsenceAbortBaseline{{OperationID: p.OperationID, Raw: raw, Request: p, State: "succeeded", Issued: true, Fingerprint: juicefsRecoveryAbsenceDeclarationFingerprint(raw)}}
	frozen := checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, map[string][]byte{p.OperationID: raw})
	authority.InventoryCounts, authority.InventoryEntries, authority.InventoryDigest = frozen.InventoryCounts, frozen.InventoryEntries, frozen.InventoryDigest
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, frozen); err == nil {
		t.Fatal("already-succeeded baseline without any frozen or current abort proof accepted")
	}
}

func TestCheckpointAbortComparatorRejectsUnissuedSucceededNewReceipt(t *testing.T) {
	authority, before, p := checkpointAbortEffectProducerAuthority(t)
	fingerprint := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(before)
	digest, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(authority, fingerprint, p.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	p.RecoveryProofDigest = digest
	key := before.CheckpointLeaseID + "\x00" + before.ClientGeneration
	authority.CheckpointAbortEffects[key] = juicefsRecoveryAbsenceAbortEffect{Request: p, CheckpointFingerprint: fingerprint, FrozenAggregateDigest: authority.FrozenAggregateDigest, PerHostProofDigest: authority.PerHostProofDigest, Stage: "issued"}
	after := before
	after.Abort = &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}
	raw, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "succeeded", Issued: false})
	if err != nil {
		t.Fatal(err)
	}
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{after}, map[string][]byte{p.OperationID: raw})); err == nil {
		t.Fatal("unissued succeeded new effect receipt accepted")
	}
}

func TestCheckpointAbortComparatorRejectsSucceededNewReceiptWithoutEffectAbort(t *testing.T) {
	authority, before, p := checkpointAbortEffectProducerAuthority(t)
	fingerprint := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(before)
	digest, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(authority, fingerprint, p.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	p.RecoveryProofDigest = digest
	key := before.CheckpointLeaseID + "\x00" + before.ClientGeneration
	receipt, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "succeeded", Issued: true})
	if err != nil {
		t.Fatal(err)
	}
	for _, stage := range []string{"admitted", "issued", "succeeded"} {
		t.Run(stage, func(t *testing.T) {
			a := authority
			a.CheckpointAbortEffects = map[string]juicefsRecoveryAbsenceAbortEffect{key: {Request: p, CheckpointFingerprint: fingerprint, FrozenAggregateDigest: authority.FrozenAggregateDigest, PerHostProofDigest: authority.PerHostProofDigest, Stage: stage}}
			if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(a, checkpointAbortEffectCurrent(a, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, map[string][]byte{p.OperationID: receipt})); err == nil {
				t.Fatalf("succeeded receipt without exact %s effect abort accepted", stage)
			}
		})
	}
}

func TestCheckpointAbortComparatorRejectsBaselineResourceAndLedgerAliases(t *testing.T) {
	authority, before, p := checkpointAbortEffectProducerAuthority(t)
	baseline := func(t *testing.T, request juicefsRuntimeRecoverAbortRequest) juicefsRecoveryAbsenceState {
		t.Helper()
		raw, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: request, State: "started", Issued: true})
		if err != nil {
			t.Fatal(err)
		}
		a := authority
		a.BaselineAbortReceipts = []juicefsRecoveryAbsenceAbortBaseline{{OperationID: request.OperationID, Raw: raw, Request: request, State: "started", Issued: true, Fingerprint: juicefsRecoveryAbsenceDeclarationFingerprint(raw)}}
		current := checkpointAbortEffectCurrent(a, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, map[string][]byte{request.OperationID: raw})
		a.InventoryCounts, a.InventoryEntries, a.InventoryDigest = current.InventoryCounts, current.InventoryEntries, current.InventoryDigest
		return a
	}
	t.Run("baseline resource mismatch", func(t *testing.T) {
		foreign := p
		foreign.VolumeID = "vol_foreign"
		a := baseline(t, foreign)
		if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(a, checkpointAbortEffectCurrent(a, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, map[string][]byte{a.BaselineAbortReceipts[0].OperationID: a.BaselineAbortReceipts[0].Raw})); err == nil {
			t.Fatal("baseline with foreign volume accepted")
		}
	})
	t.Run("baseline and effect share operation", func(t *testing.T) {
		fingerprint := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(before)
		digest, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(authority, fingerprint, p.OperationID)
		if err != nil {
			t.Fatal(err)
		}
		p.RecoveryProofDigest = digest
		a := baseline(t, p)
		key := before.CheckpointLeaseID + "\x00" + before.ClientGeneration
		a.CheckpointAbortEffects = map[string]juicefsRecoveryAbsenceAbortEffect{key: {Request: p, CheckpointFingerprint: fingerprint, FrozenAggregateDigest: a.FrozenAggregateDigest, PerHostProofDigest: a.PerHostProofDigest, Stage: "admitted"}}
		if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(a, checkpointAbortEffectCurrent(a, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, map[string][]byte{p.OperationID: a.BaselineAbortReceipts[0].Raw})); err == nil {
			t.Fatal("baseline and effect operation alias accepted")
		}
	})
	t.Run("baseline and effect compete for checkpoint", func(t *testing.T) {
		fingerprint := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(before)
		other := p
		other.OperationID, other.RecoveryOperationID = "op_competing_abort", "op_competing_abort"
		digest, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(authority, fingerprint, other.OperationID)
		if err != nil {
			t.Fatal(err)
		}
		other.RecoveryProofDigest = digest
		a := baseline(t, p)
		key := before.CheckpointLeaseID + "\x00" + before.ClientGeneration
		a.CheckpointAbortEffects = map[string]juicefsRecoveryAbsenceAbortEffect{key: {Request: other, CheckpointFingerprint: fingerprint, FrozenAggregateDigest: a.FrozenAggregateDigest, PerHostProofDigest: a.PerHostProofDigest, Stage: "admitted"}}
		if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(a, checkpointAbortEffectCurrent(a, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, map[string][]byte{p.OperationID: a.BaselineAbortReceipts[0].Raw})); err == nil {
			t.Fatal("baseline and effect checkpoint competition accepted")
		}
	})
}

func TestCheckpointAbortComparatorRejectsInventoryFilenameHashAlias(t *testing.T) {
	entries := []string{"operations/op.json/" + strings.Repeat("a", 64), "operations/op.json/" + strings.Repeat("b", 64)}
	h := sha256.Sum256([]byte(strings.Join(entries, "\n")))
	if err := juicefsRecoveryAbsenceValidateInventory(map[string]int{"operations": 2}, entries, hex.EncodeToString(h[:])); err == nil {
		t.Fatal("same inventory journal filename with two hashes accepted")
	}
}

func TestCheckpointAbortComparatorRejectsForeignEffectAndInventoryAliases(t *testing.T) {
	authority, before, p := checkpointAbortEffectProducerAuthority(t)
	fingerprint := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(before)
	digest, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(authority, fingerprint, p.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	p.RecoveryProofDigest = digest
	key := before.CheckpointLeaseID + "\x00" + before.ClientGeneration
	good := juicefsRecoveryAbsenceAbortEffect{Request: p, CheckpointFingerprint: fingerprint, FrozenAggregateDigest: authority.FrozenAggregateDigest, PerHostProofDigest: authority.PerHostProofDigest, Stage: "admitted"}
	authority.CheckpointAbortEffects[key] = good
	for name, mutate := range map[string]func(*juicefsRecoveryAbsenceState, *juicefsRecoveryAbsenceCheckpointAbortEffectCurrent){
		"effect current client": func(a *juicefsRecoveryAbsenceState, _ *juicefsRecoveryAbsenceCheckpointAbortEffectCurrent) {
			e := a.CheckpointAbortEffects[key]
			e.Request.ClientGeneration = "123e4567-e89b-12d3-a456-426614174098"
			a.CheckpointAbortEffects[key] = e
		},
		"effect aggregate": func(a *juicefsRecoveryAbsenceState, _ *juicefsRecoveryAbsenceCheckpointAbortEffectCurrent) {
			e := a.CheckpointAbortEffects[key]
			e.FrozenAggregateDigest = strings.Repeat("c", 64)
			a.CheckpointAbortEffects[key] = e
		},
		"effect per-host proof": func(a *juicefsRecoveryAbsenceState, _ *juicefsRecoveryAbsenceCheckpointAbortEffectCurrent) {
			e := a.CheckpointAbortEffects[key]
			e.PerHostProofDigest = strings.Repeat("d", 64)
			a.CheckpointAbortEffects[key] = e
		},
		"duplicate operation alias": func(a *juicefsRecoveryAbsenceState, _ *juicefsRecoveryAbsenceCheckpointAbortEffectCurrent) {
			a.CheckpointAbortEffects["alias\x00"+before.ClientGeneration] = a.CheckpointAbortEffects[key]
		},
		"unrelated inventory removal": func(_ *juicefsRecoveryAbsenceState, c *juicefsRecoveryAbsenceCheckpointAbortEffectCurrent) {
			for i, entry := range c.InventoryEntries {
				if !strings.HasPrefix(entry, "runtime_") {
					c.InventoryEntries = append(c.InventoryEntries[:i], c.InventoryEntries[i+1:]...)
					break
				}
			}
			c.InventoryCounts = map[string]int{}
			for _, entry := range c.InventoryEntries {
				c.InventoryCounts[strings.Split(entry, "/")[0]]++
			}
			h := sha256.Sum256([]byte(strings.Join(c.InventoryEntries, "\n")))
			c.InventoryDigest = hex.EncodeToString(h[:])
		},
		"frozen inventory digest": func(a *juicefsRecoveryAbsenceState, _ *juicefsRecoveryAbsenceCheckpointAbortEffectCurrent) {
			a.InventoryDigest = strings.Repeat("e", 64)
		},
	} {
		t.Run(name, func(t *testing.T) {
			a := authority
			a.CheckpointAbortEffects = map[string]juicefsRecoveryAbsenceAbortEffect{}
			for k, v := range authority.CheckpointAbortEffects {
				a.CheckpointAbortEffects[k] = v
			}
			c := checkpointAbortEffectCurrent(a, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, map[string][]byte{})
			mutate(&a, &c)
			if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(a, c); err == nil {
				t.Fatal("foreign effect or inventory alias accepted")
			}
		})
	}
	unknown, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "invented", Issued: false})
	if err != nil {
		t.Fatal(err)
	}
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, map[string][]byte{p.OperationID: unknown})); err == nil {
		t.Fatal("unknown current receipt state accepted")
	}
	extra := p
	extra.OperationID, extra.RecoveryOperationID = "op_extra_abort", "op_extra_abort"
	extra.RecoveryProofDigest = strings.Repeat("f", 64)
	extraRaw, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: extra, State: "started", Issued: false})
	if err != nil {
		t.Fatal(err)
	}
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority, checkpointAbortEffectCurrent(authority, []juicefsRecoveryAbsenceCheckpointDeclaration{before}, map[string][]byte{extra.OperationID: extraRaw})); err == nil {
		t.Fatal("extra valid receipt without baseline or effect accepted")
	}
}

func TestCheckpointAbortInventoryCapturesBaselineFromExactInventoryBytes(t *testing.T) {
	_, before, p := checkpointAbortEffectProducerAuthority(t)
	body, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: false})
	if err != nil {
		t.Fatal(err)
	}
	raw := append([]byte("\n \t"), body...)
	if err := os.WriteFile(filepath.Join(juicefsRuntimeRecoverAbortStateRoot, p.OperationID+".json"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	counts, entries, declarations, baselines, digest, err := juicefsRecoveryAbsenceInventoryWithCheckpointDeclarationsAndAbortBaselines()
	if err != nil || counts["runtime_aborts"] != 1 || len(declarations) != 1 || len(baselines) != 1 || string(baselines[0].Raw) != string(raw) || baselines[0].Fingerprint != juicefsRecoveryAbsenceDeclarationFingerprint(raw) {
		t.Fatalf("baseline capture did not retain exact inventory bytes: counts=%#v declarations=%#v baselines=%#v digest=%q err=%v", counts, declarations, baselines, digest, err)
	}
	if declarations[0].CheckpointLeaseID != before.CheckpointLeaseID || !containsRecoveryAbsenceEntry(entries, "runtime_aborts/"+p.OperationID+".json/"+baselines[0].Fingerprint) {
		t.Fatalf("baseline capture did not bind producer declaration/inventory: declarations=%#v entries=%#v", declarations, entries)
	}
}

func TestCheckpointAbortEffectTransitionPersistsOnlyMonotonicDurableStages(t *testing.T) {
	authority, before, p := checkpointAbortEffectProducerAuthority(t)
	fingerprint := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(before)
	digest, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(authority, fingerprint, p.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	p.RecoveryProofDigest = digest
	oldRoot := juicefsRecoveryAbsenceRoot
	juicefsRecoveryAbsenceRoot = t.TempDir()
	t.Cleanup(func() { juicefsRecoveryAbsenceRoot = oldRoot })
	path := juicefsRecoveryAbsencePath(p.RecoveryAbsence.RoundID, p.RecoveryAbsence.Attempt)
	if err := writeJuiceFSJSON(path, authority); err != nil {
		t.Fatal(err)
	}
	admitted, err := juicefsRecoveryAbsenceCheckpointAbortEffectTransition(p, "admitted")
	if err != nil {
		t.Fatalf("admit transition: %v", err)
	}
	key := before.CheckpointLeaseID + "\x00" + before.ClientGeneration
	if admitted.CheckpointAbortEffects[key].Stage != "admitted" {
		t.Fatalf("admitted state = %#v", admitted.CheckpointAbortEffects)
	}
	if _, err := juicefsRecoveryAbsenceCheckpointAbortEffectTransition(p, "succeeded"); err == nil {
		t.Fatal("effect transition skipped issued durable watermark")
	}
	other := p
	other.OperationID, other.RecoveryOperationID = "op_effect_alias", "op_effect_alias"
	otherDigest, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(admitted, fingerprint, other.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	other.RecoveryProofDigest = otherDigest
	if _, err := juicefsRecoveryAbsenceCheckpointAbortEffectTransition(other, "admitted"); err == nil {
		t.Fatal("competing operation for durable checkpoint effect accepted")
	}
	// The unissued receipt is written before the issued high-watermark.
	unissuedRaw, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: false})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(juicefsRuntimeRecoverAbortStateRoot, p.OperationID+".json"), unissuedRaw, 0600); err != nil {
		t.Fatal(err)
	}
	issued, err := juicefsRecoveryAbsenceCheckpointAbortEffectTransition(p, "issued")
	if err != nil || issued.CheckpointAbortEffects[key].Stage != "issued" {
		t.Fatalf("issued transition = %#v, %v", issued.CheckpointAbortEffects, err)
	}
	if _, err := juicefsRecoveryAbsenceCheckpointAbortEffectTransition(p, "admitted"); err == nil {
		t.Fatal("effect stage regressed from issued to admitted")
	}
	// Complete the durable checkpoint proof before the succeeded ledger stage.
	checkpoint, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	checkpoint.Phase, checkpoint.ClientReleased = "aborted", true
	checkpoint.Abort = &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}
	if err := juicefsSaveRuntimeCheckpoint(&checkpoint); err != nil {
		t.Fatal(err)
	}
	issuedRaw, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(juicefsRuntimeRecoverAbortStateRoot, p.OperationID+".json"), issuedRaw, 0600); err != nil {
		t.Fatal(err)
	}
	succeeded, err := juicefsRecoveryAbsenceCheckpointAbortEffectTransition(p, "succeeded")
	if err != nil || succeeded.CheckpointAbortEffects[key].Stage != "succeeded" {
		t.Fatalf("succeeded transition = %#v, %v", succeeded.CheckpointAbortEffects, err)
	}
}

func TestCheckpointAbortEffectTransitionPreservesLegacyAndWriteSeamStages(t *testing.T) {
	authority, before, p := checkpointAbortEffectProducerAuthority(t)
	fingerprint := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(before)
	digest, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(authority, fingerprint, p.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	p.RecoveryProofDigest = digest
	oldRoot, oldWrite := juicefsRecoveryAbsenceRoot, juicefsRecoveryAbsenceWriteJSON
	juicefsRecoveryAbsenceRoot = t.TempDir()
	t.Cleanup(func() { juicefsRecoveryAbsenceRoot, juicefsRecoveryAbsenceWriteJSON = oldRoot, oldWrite })
	path := juicefsRecoveryAbsencePath(p.RecoveryAbsence.RoundID, p.RecoveryAbsence.Attempt)
	legacy := authority
	legacy.CheckpointAbortEffectVersion, legacy.CheckpointAbortEffects = 0, nil
	if err := writeJuiceFSJSON(path, legacy); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsRecoveryAbsenceCheckpointAbortEffectTransition(p, "admitted"); err == nil {
		t.Fatal("version-zero authority gained effect admission")
	}
	var reread juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(path, &reread); err != nil || reread.CheckpointAbortEffectVersion != 0 || reread.CheckpointAbortEffects != nil {
		t.Fatalf("legacy authority was upgraded: %#v %v", reread, err)
	}
	if err := writeJuiceFSJSON(path, authority); err != nil {
		t.Fatal(err)
	}
	// This is a write-seam simulation, not a filesystem fsync fault injection:
	// the pre-write error must leave the prior durable map untouched.
	juicefsRecoveryAbsenceWriteJSON = func(string, any) error { return errors.New("injected pre-write failure") }
	if _, err := juicefsRecoveryAbsenceCheckpointAbortEffectTransition(p, "admitted"); err == nil {
		t.Fatal("pre-write transition unexpectedly succeeded")
	}
	if err := readJuiceFSJSON(path, &reread); err != nil || len(reread.CheckpointAbortEffects) != 0 {
		t.Fatalf("pre-write failure changed durable effect map: %#v %v", reread.CheckpointAbortEffects, err)
	}
	juicefsRecoveryAbsenceWriteJSON = writeJuiceFSJSON
	if _, err := juicefsRecoveryAbsenceCheckpointAbortEffectTransition(p, "admitted"); err != nil {
		t.Fatalf("durable admitted setup: %v", err)
	}
	unissuedRaw, err := json.Marshal(juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: false})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(juicefsRuntimeRecoverAbortStateRoot, p.OperationID+".json"), unissuedRaw, 0600); err != nil {
		t.Fatal(err)
	}
	// Simulate an error reported after writeJuiceFSJSON has completed its rename
	// and directory sync attempt. The helper must reload the issued watermark.
	juicefsRecoveryAbsenceWriteJSON = func(path string, v any) error {
		if err := writeJuiceFSJSON(path, v); err != nil {
			return err
		}
		return errors.New("injected post-write seam failure")
	}
	durable, err := juicefsRecoveryAbsenceCheckpointAbortEffectTransition(p, "issued")
	key := before.CheckpointLeaseID + "\x00" + before.ClientGeneration
	if err == nil || durable.CheckpointAbortEffects[key].Stage != "issued" {
		t.Fatalf("post-write error lost durable issued stage: state=%#v err=%v", durable.CheckpointAbortEffects, err)
	}
	if err := readJuiceFSJSON(path, &reread); err != nil || reread.CheckpointAbortEffects[key].Stage != "issued" {
		t.Fatalf("post-rename durable stage did not survive reload: %#v %v", reread.CheckpointAbortEffects, err)
	}
	if _, err := juicefsRecoveryAbsenceCheckpointAbortEffectTransition(p, "admitted"); err == nil {
		t.Fatal("post-write issued stage accepted admitted regression")
	}
}

func TestJuiceFSRecoveryAbsenceFreezeAndStatusRequireExactImmutableIntent(t *testing.T) {
	oldRoot := juicefsRecoveryAbsenceRoot
	juicefsRecoveryAbsenceRoot = t.TempDir()
	t.Cleanup(func() { juicefsRecoveryAbsenceRoot = oldRoot })
	p := testRecoveryAbsenceRequest("prove")
	s := juicefsRecoveryAbsenceState{juicefsRecoveryAbsenceRequest: p, State: "proved", BootID: "boot", CurrentAgentGeneration: "agent", CurrentRootGeneration: "root", CurrentClientGeneration: "client", InventoryDigest: "inventory", InventoryCounts: map[string]int{"operations": 1}, PerHostProofDigest: strings.Repeat("b", 64), UpdatedAt: time.Now().UTC()}
	if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(p.RoundID, p.Attempt), s); err != nil {
		t.Fatal(err)
	}
	frozen := p
	frozen.Action = "freeze"
	s.State, s.FrozenAggregateDigest = "frozen", frozen.FrozenAggregateDigest
	if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(p.RoundID, p.Attempt), s); err != nil {
		t.Fatal(err)
	}
	status, err := juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt)
	if err != nil || status["liveAuthority"] != false || status["frozenAggregateDigest"] != frozen.FrozenAggregateDigest {
		t.Fatalf("historical frozen status = %#v, %v", status, err)
	}
	changed := frozen
	changed.LocalIncidentID = "other-local-incident"
	if _, err := juicefsRecoveryAbsence(changed); err == nil {
		t.Fatal("changed local incident replay unexpectedly accepted")
	}
}

func TestJuiceFSRecoveryAbsenceRejectsUnknownValidJSONJournal(t *testing.T) {
	if err := juicefsRecoveryAbsenceTypedJournal("operations", "operation-1", []byte(`{"operationId":"operation-1","kind":"quota","commandOp":"volume.juicefs_quota_repair","state":"invented"}`)); err == nil {
		t.Fatal("unknown but valid JSON operation state unexpectedly accepted")
	}
}

func TestJuiceFSRecoveryAbsenceRejectsUnsupportedProducerState(t *testing.T) {
	if err := juicefsRecoveryAbsenceTypedJournal("root_recovery", "root-1", []byte(`{"previousRootGeneration":"one","rootGeneration":"two","state":"invented"}`)); err == nil {
		t.Fatal("unsupported root-recovery producer state accepted")
	}
}

func TestJuiceFSRecoveryAbsenceCheckpointDeclarationBindsCloneAndPublication(t *testing.T) {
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
	state, err := juicefsReadRuntimeCheckpoint(snapshot.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	original, _ := json.Marshal(state)
	b, _ := json.Marshal(state)
	declaration, err := juicefsRecoveryAbsenceRuntimeCheckpointDeclaration(b, snapshot.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	encodedDeclaration, _ := json.Marshal(declaration)
	if declaration.Clone == nil || declaration.Published == nil || len(declaration.Members) != 1 || declaration.Members[0].QuiesceOperationID != f.p.OperationID || declaration.LocalIdentityDigest == "" || strings.Contains(string(encodedDeclaration), "clientPid") || strings.Contains(string(encodedDeclaration), "\"nonce\"") {
		t.Fatalf("semantic declaration discarded producer evidence: %#v", declaration)
	}
	wantEntryHash := sha256.Sum256(encodedDeclaration)
	if got := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(declaration); got != hex.EncodeToString(wantEntryHash[:]) {
		t.Fatalf("emitted declaration hash=%q, want inventory entry hash=%x", got, wantEntryHash)
	}
	oldAbort, oldQuota, oldGitQuota := juicefsRuntimeRecoverAbortStateRoot, juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot
	oldGitWriters, oldRootRecovery, oldOperations, oldIncidents := juicefsGitWriterManifestRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot
	juicefsRuntimeRecoverAbortStateRoot, juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot = t.TempDir(), t.TempDir(), t.TempDir()
	juicefsGitWriterManifestRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot = t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	t.Cleanup(func() {
		juicefsRuntimeRecoverAbortStateRoot, juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot = oldAbort, oldQuota, oldGitQuota
		juicefsGitWriterManifestRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot = oldGitWriters, oldRootRecovery, oldOperations, oldIncidents
	})
	counts, entries, declarations, _, err := juicefsRecoveryAbsenceInventoryWithCheckpointDeclarations()
	if err != nil || counts["runtime_checkpoints"] != 1 || len(declarations) != 1 {
		t.Fatalf("semantic inventory = counts=%#v declarations=%#v err=%v", counts, declarations, err)
	}
	inventoryDeclaration, _ := json.Marshal(declarations[0])
	inventoryHash := sha256.Sum256(inventoryDeclaration)
	wantEntry := "runtime_checkpoints/" + snapshot.CheckpointLeaseID + ".json/" + hex.EncodeToString(inventoryHash[:])
	found := false
	for _, entry := range entries {
		found = found || entry == wantEntry
	}
	if !found || strings.Contains(string(inventoryDeclaration), "clientPid") || strings.Contains(string(inventoryDeclaration), "\"nonce\"") {
		t.Fatalf("inventory omitted semantic declaration wire binding: entries=%#v declaration=%s", entries, inventoryDeclaration)
	}
	receipt := juicefsRecoveryAbsenceReceipt(juicefsRecoveryAbsenceState{CheckpointDeclarations: declarations}, false)
	if receipt["checkpointDeclarationSchemaVersion"] != 1 {
		t.Fatalf("receipt semantic declaration schema=%#v", receipt)
	}
	receiptDeclarations, ok := receipt["checkpointDeclarations"].([]juicefsRecoveryAbsenceCheckpointDeclaration)
	if !ok || len(receiptDeclarations) != 1 || juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(receiptDeclarations[0]) != hex.EncodeToString(inventoryHash[:]) {
		t.Fatalf("receipt checkpoint declarations do not match inventory wire: %#v", receipt["checkpointDeclarations"])
	}
	pidChanged := state
	pidChanged.ClientPID++
	pidBody, _ := json.Marshal(pidChanged)
	pidDigest, err := juicefsRecoveryAbsenceCheckpointDeclarationFingerprint(pidBody)
	if err != nil || pidDigest == juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(declaration) {
		t.Fatalf("local PID rewrite retained checkpoint declaration digest: %q %v", pidDigest, err)
	}
	for name, mutate := range map[string]func(*juicefsRuntimeCheckpointState){
		"clone summary":           func(s *juicefsRuntimeCheckpointState) { s.Clone.Result.SourceSummary.Files++ },
		"published final summary": func(s *juicefsRuntimeCheckpointState) { s.Published.Result.FinalSummary.Files++ },
		"published accounting":    func(s *juicefsRuntimeCheckpointState) { s.Published.Result.LogicalBytes++ },
		"published identity":      func(s *juicefsRuntimeCheckpointState) { s.Published.Result.OperationID = "other" },
	} {
		t.Run(name, func(t *testing.T) {
			var altered juicefsRuntimeCheckpointState
			if err := json.Unmarshal(original, &altered); err != nil {
				t.Fatal(err)
			}
			mutate(&altered)
			body, _ := json.Marshal(altered)
			if _, err := juicefsRecoveryAbsenceRuntimeCheckpointDeclaration(body, snapshot.CheckpointLeaseID); err == nil {
				t.Fatal("accepted malformed nested checkpoint evidence")
			}
		})
	}
	for name, mutate := range map[string]func(*juicefsRuntimeCheckpointState){
		"released without client release": func(s *juicefsRuntimeCheckpointState) { s.Phase, s.ClientReleased = "released", false },
		"aborted without client release": func(s *juicefsRuntimeCheckpointState) {
			s.Phase, s.ClientReleased = "aborted", false
			s.Abort = &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: s.ClientGeneration, ClientGeneration: "123e4567-e89b-12d3-a456-426614174099", CheckpointLeaseID: s.CheckpointLeaseID, FilesystemUUID: f.config.FilesystemUUID, RecoveryOperationID: "op_recovery_abort", RecoveryIncidentID: "incident_runtime_abort", RecoveryLeaseID: "lease_recovery_abort", RecoveryProofDigest: strings.Repeat("b", 64)}
		},
	} {
		t.Run(name, func(t *testing.T) {
			var altered juicefsRuntimeCheckpointState
			if err := json.Unmarshal(original, &altered); err != nil {
				t.Fatal(err)
			}
			mutate(&altered)
			body, _ := json.Marshal(altered)
			if _, err := juicefsRecoveryAbsenceRuntimeCheckpointDeclaration(body, snapshot.CheckpointLeaseID); err == nil {
				t.Fatal("accepted an impossible producer terminal state")
			}
		})
	}
	resume := f.p
	resume.OperationID, resume.QuiesceOperationID = "op_resume", f.p.OperationID
	if _, err := juicefsCheckpointResumeRuntimeV2(resume, ops); err != nil {
		t.Fatal(err)
	}
	releasing, err := juicefsReadRuntimeCheckpoint(snapshot.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	releasing.Phase = "releasing"
	if body, err := json.Marshal(releasing); err != nil {
		t.Fatal(err)
	} else if _, err := juicefsRecoveryAbsenceRuntimeCheckpointDeclaration(body, snapshot.CheckpointLeaseID); err != nil {
		t.Fatalf("releasing retry with an already released client was rejected: %v", err)
	}
	good, err := juicefsRecoveryAbsenceCheckpointDeclarationFingerprint(b)
	if err != nil {
		t.Fatal(err)
	}
	state.Phase = "aborted"
	state.ClientReleased = true
	state.Abort = &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: state.ClientGeneration, ClientGeneration: "123e4567-e89b-12d3-a456-426614174099", CheckpointLeaseID: state.CheckpointLeaseID, FilesystemUUID: f.config.FilesystemUUID, RecoveryOperationID: "op_recovery_abort", RecoveryIncidentID: "incident_runtime_abort", RecoveryLeaseID: "lease_recovery_abort", RecoveryProofDigest: strings.Repeat("b", 64)}
	b, _ = json.Marshal(state)
	abortedDigest, err := juicefsRecoveryAbsenceCheckpointDeclarationFingerprint(b)
	if err != nil || abortedDigest == good {
		t.Fatalf("new abort evidence did not conservatively change declaration: %v", err)
	}
	withoutPublication := state
	withoutPublication.Published = nil
	if body, err := json.Marshal(withoutPublication); err != nil {
		t.Fatal(err)
	} else if got, err := juicefsRecoveryAbsenceCheckpointDeclarationFingerprint(body); err != nil || got == abortedDigest {
		t.Fatalf("removing observed publication retained frozen declaration: digest=%q err=%v", got, err)
	}
	changedPublication := state
	changedPublication.Published = &juicefsRuntimeCheckpointPublication{SnapshotID: state.Published.SnapshotID, OperationID: state.Published.OperationID, SourceGeneration: state.Published.SourceGeneration, CompletedAt: state.Published.CompletedAt, Result: state.Published.Result}
	changedPublication.Published.Result.QuotaBytes += 1 << 30
	if body, err := json.Marshal(changedPublication); err != nil {
		t.Fatal(err)
	} else if got, err := juicefsRecoveryAbsenceCheckpointDeclarationFingerprint(body); err != nil || got == abortedDigest {
		t.Fatalf("changing observed publication retained frozen declaration: digest=%q err=%v", got, err)
	}
	state.Clone.Result.DestinationInode = 9
	b, _ = json.Marshal(state)
	if got, _ := juicefsRecoveryAbsenceCheckpointDeclarationFingerprint(b); got == abortedDigest {
		t.Fatal("changed clone inode accepted")
	}
	state.Clone.Result.DestinationInode = 2
	state.Published.Result.Completed = false
	b, _ = json.Marshal(state)
	if _, err := juicefsRecoveryAbsenceCheckpointDeclarationFingerprint(b); err == nil {
		t.Fatal("incomplete publication accepted")
	}
	state.Published.Result.Completed = true
	state.Published.OperationID = "other"
	b, _ = json.Marshal(state)
	if _, err := juicefsRecoveryAbsenceCheckpointDeclarationFingerprint(b); err == nil {
		t.Fatal("mismatched publication operation accepted")
	}
	state.Published = nil
	state.Phase, state.ClientReleased, state.Abort = "cloned", false, nil
	b, _ = json.Marshal(state)
	if _, err := juicefsRecoveryAbsenceCheckpointDeclarationFingerprint(b); err != nil {
		t.Fatal(err)
	}
	state.Clone = nil
	state.Published = &juicefsRuntimeCheckpointPublication{SnapshotID: snapshot.SnapshotID, OperationID: snapshot.OperationID, SourceGeneration: snapshot.SourceGeneration, CompletedAt: time.Now().UTC(), Result: runtimePublishResult(snapshot, clone)}
	b, _ = json.Marshal(state)
	if _, err := juicefsRecoveryAbsenceCheckpointDeclarationFingerprint(b); err == nil {
		t.Fatal("publication without clone accepted")
	}
}

func TestJuiceFSRecoveryAbsenceRejectsRemountAfterInventoryBeforeAuthorityUse(t *testing.T) {
	oldAttachment, oldBarrier, oldCheckpoint, oldAbort := juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot
	oldQuota, oldGit, oldGitWriter, oldTransport, oldOperations, oldIncident := juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsGitWriterManifestRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot
	oldWitnessRoot, oldWitnessProbe, oldWitnessMount := juicefsRootRecoveryCurrentWitnessStateRoot, juicefsRootRecoveryWitnessClientProbe, juicefsRootRecoveryWitnessMountGeneration
	oldAdmissionRoot := juicefsClosureAdmissionRoot
	juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsGitWriterManifestRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot = t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	juicefsRootRecoveryCurrentWitnessStateRoot, juicefsClosureAdmissionRoot = t.TempDir(), t.TempDir()
	juicefsClosureAdmission.Lock()
	oldClosed, oldActive, oldPins := juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins
	juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins = false, 0, nil
	juicefsClosureAdmission.Unlock()
	t.Cleanup(func() {
		juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = oldAttachment, oldBarrier, oldCheckpoint, oldAbort
		juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsGitWriterManifestRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot = oldQuota, oldGit, oldGitWriter, oldTransport, oldOperations, oldIncident
		juicefsRootRecoveryCurrentWitnessStateRoot, juicefsRootRecoveryWitnessClientProbe, juicefsRootRecoveryWitnessMountGeneration = oldWitnessRoot, oldWitnessProbe, oldWitnessMount
		juicefsClosureAdmissionRoot = oldAdmissionRoot
		juicefsClosureAdmission.Lock()
		juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins = oldClosed, oldActive, oldPins
		juicefsClosureAdmission.Unlock()
	})

	const incidentID = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
	const previousRoot = "66\x000:1\x00fuse.juicefs"
	const historicalRoot = "66"
	const currentRoot = "77\x000:2\x00fuse.juicefs"
	const remountedRoot = "78\x000:3\x00fuse.juicefs"
	const client = "123e4567-e89b-12d3-a456-426614174001"
	const filesystemUUID = "123e4567-e89b-12d3-a456-426614174002"
	p := testRecoveryAbsenceRequest("prove")
	p.LocalIncidentID, p.PreviousRootGeneration, p.RootGeneration, p.AgentGeneration, p.FilesystemUUID = incidentID, previousRoot, historicalRoot, "agent-1", filesystemUUID
	if err := writeJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(incidentID), juicefsRootRecoveryIncidentState{IncidentID: incidentID, PreviousRootGeneration: "66", RootGeneration: historicalRoot, AgentGeneration: p.AgentGeneration, State: "required"}); err != nil {
		t.Fatal(err)
	}
	juicefsRootMountState.Lock()
	oldGeneration, oldIncident, oldRecovering, oldFenced := juicefsRootMountState.generation, juicefsRootMountState.incidentID, juicefsRootMountState.recovering, juicefsRootMountState.fenced
	juicefsRootMountState.generation, juicefsRootMountState.incidentID, juicefsRootMountState.recovering, juicefsRootMountState.fenced = currentRoot, incidentID, false, true
	juicefsRootMountState.Unlock()
	t.Cleanup(func() {
		juicefsRootMountState.Lock()
		juicefsRootMountState.generation, juicefsRootMountState.incidentID, juicefsRootMountState.recovering, juicefsRootMountState.fenced = oldGeneration, oldIncident, oldRecovering, oldFenced
		juicefsRootMountState.Unlock()
	})
	mount := currentRoot
	juicefsRootRecoveryWitnessClientProbe = func(juicefsConfig) (juicefsRuntimeControlResponse, error) {
		return juicefsRuntimeControlResponse{ClientGeneration: client, FilesystemUUID: filesystemUUID, RuntimeABI: juicefsRuntimeControlABI}, nil
	}
	juicefsRootRecoveryWitnessMountGeneration = func(juicefsConfig) (string, error) { return mount, nil }
	c := juicefsConfig{FilesystemUUID: filesystemUUID}
	if _, err := juicefsRefreshRootRecoveryCurrentWitness(c, incidentID, currentRoot); err != nil {
		t.Fatalf("current witness setup: %v", err)
	}
	if err := juicefsCloseClosureAdmissionOwner(p.admissionOwner(), p.admissionToken()); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := juicefsRecoveryAbsenceInventory(); err != nil {
		t.Fatalf("actual empty recovery inventory: %v", err)
	}
	// The inventory is complete, but a remount immediately afterwards makes the
	// frozen current witness stale. No absence authority may reach an abort.
	mount = remountedRoot
	s := juicefsRecoveryAbsenceState{juicefsRecoveryAbsenceRequest: p, State: "proved", CurrentRootGeneration: currentRoot, CurrentClientGeneration: client}
	juicefsRootMountState.Lock()
	err := juicefsRecoveryAbsenceFinalWitnessLocked(c, p, s)
	juicefsRootMountState.Unlock()
	if err == nil {
		t.Fatal("remount after inventory retained recovery absence authority")
	}
	if owner, err := juicefsClosureAdmissionReadOwner(p.admissionOwner()); err != nil || owner.Token != p.admissionToken() {
		t.Fatalf("failed final witness check released owner: %#v, %v", owner, err)
	}
	if entries, err := os.ReadDir(juicefsRuntimeRecoverAbortStateRoot); err != nil || len(entries) != 0 {
		t.Fatalf("failed final witness check wrote runtime abort evidence: entries=%#v err=%v", entries, err)
	}
}

func TestJuiceFSRecoveryAbsenceProveDrainsWithoutBlockingFreezeRootOrder(t *testing.T) {
	oldAbsenceRoot, oldAdmissionRoot, oldPreflight, oldHook := juicefsRecoveryAbsenceRoot, juicefsClosureAdmissionRoot, juicefsRecoveryAbsencePreflightCheck, juicefsClosureAdmissionAfterMemoryClose
	juicefsRecoveryAbsenceRoot, juicefsClosureAdmissionRoot = t.TempDir(), t.TempDir()
	juicefsRecoveryAbsencePreflightCheck = func(juicefsRecoveryAbsenceRequest) (juicefsConfig, error) { return juicefsConfig{}, nil }
	juicefsClosureAdmission.Lock()
	oldClosed, oldActive, oldPins := juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins
	juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins = false, 0, nil
	juicefsClosureAdmission.Unlock()
	t.Cleanup(func() {
		juicefsRecoveryAbsenceRoot, juicefsClosureAdmissionRoot, juicefsRecoveryAbsencePreflightCheck, juicefsClosureAdmissionAfterMemoryClose = oldAbsenceRoot, oldAdmissionRoot, oldPreflight, oldHook
		juicefsClosureAdmission.Lock()
		juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins = oldClosed, oldActive, oldPins
		juicefsClosureAdmission.Unlock()
	})
	leave, err := juicefsClosureAdmissionBegin()
	if err != nil {
		t.Fatal(err)
	}
	enteredClose := make(chan struct{})
	juicefsClosureAdmissionAfterMemoryClose = func() { close(enteredClose) }
	prove := testRecoveryAbsenceRequest("prove")
	proveDone := make(chan error, 1)
	go func() {
		_, err := juicefsRecoveryAbsence(prove)
		proveDone <- err
	}()
	select {
	case <-enteredClose:
	case <-time.After(time.Second):
		t.Fatal("prove did not reach the admission drain")
	}
	freeze := prove
	freeze.Action = "freeze"
	freezeDone := make(chan error, 1)
	go func() {
		_, err := juicefsRecoveryAbsence(freeze)
		freezeDone <- err
	}()
	// Freeze holds root then needs absence. It must reach the durable started
	// state before the admitted operation leaves; the old prove-held absenceMu
	// blocked here, forming the root/absence drain cycle.
	select {
	case err := <-freezeDone:
		if err == nil {
			t.Fatal("freeze accepted an unproved absence authority")
		}
	case <-time.After(time.Second):
		t.Fatal("freeze blocked behind prove admission drain")
	}
	leave()
	select {
	case err := <-proveDone:
		if err == nil {
			t.Fatal("prove unexpectedly passed without a complete inventory fixture")
		}
	case <-time.After(time.Second):
		t.Fatal("prove did not finish after admitted operation left")
	}
}
