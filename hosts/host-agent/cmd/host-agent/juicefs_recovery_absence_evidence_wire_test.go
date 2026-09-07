package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestJuiceFSRecoveryAbsenceEvidenceWireFixture emits the complete public
// prove receipt from the actual Go producer. It is opt-in so ordinary host
// tests never write an artifact. The CP consumer supplies its expected tuple
// independently; it must not derive identity from this response.
func TestJuiceFSRecoveryAbsenceEvidenceWireFixture(t *testing.T) {
	dir := os.Getenv("PT_JUICEFS_RECOVERY_ABSENCE_EVIDENCE_WIRE_DIR")
	if dir == "" {
		t.Skip("recovery absence evidence wire fixture requires an explicit artifact directory")
	}
	p := testRecoveryAbsenceRequest("prove")
	p.FrozenAggregateDigest = ""

	oldAttachment, oldBarrier, oldCheckpoint, oldAbort := juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot
	oldQuota, oldGit, oldGitWriter := juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsGitWriterManifestRoot
	oldRoot, oldOperations, oldIncident := juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot
	juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsGitWriterManifestRoot = t.TempDir(), t.TempDir(), t.TempDir()
	juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot = t.TempDir(), t.TempDir(), t.TempDir()
	t.Cleanup(func() {
		juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRuntimeRecoverAbortStateRoot = oldAttachment, oldBarrier, oldCheckpoint, oldAbort
		juicefsQuotaRecoveryStateRoot, juicefsGitQuotaRecoveryStateRoot, juicefsGitWriterManifestRoot = oldQuota, oldGit, oldGitWriter
		juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot = oldRoot, oldOperations, oldIncident
	})

	counts, entries, checkpoints, aborts, _, _, _, _, _, _, inventoryDigest, err := juicefsRecoveryAbsenceInventoryWithQuotaGitAndRootTransportDeclarations()
	if err != nil {
		t.Fatal(err)
	}
	bootID, agentGeneration, rootGeneration, clientGeneration := "boot-wire", "agent-wire", "root-wire", "client-wire"
	state := juicefsRecoveryAbsenceState{
		juicefsRecoveryAbsenceRequest: p, State: "proved", BootID: bootID,
		CurrentAgentGeneration: agentGeneration, CurrentRootGeneration: rootGeneration, CurrentClientGeneration: clientGeneration,
		InventoryDigest: inventoryDigest, InventoryCounts: counts, InventoryEntries: entries,
		CheckpointDeclarations: checkpoints, BaselineAbortReceipts: aborts,
		PerHostProofDigest: juicefsRecoveryAbsencePerHostProofDigest(p, bootID, agentGeneration, rootGeneration, clientGeneration, inventoryDigest),
	}
	receipt, err := juicefsRecoveryAbsenceCheckedReceipt(state, true)
	if err != nil {
		t.Fatal(err)
	}
	replayPath := filepath.Join(t.TempDir(), "replayed-absence.json")
	if err := writeJuiceFSJSON(replayPath, state); err != nil {
		t.Fatal(err)
	}
	var replayed juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(replayPath, &replayed); err != nil {
		t.Fatal(err)
	}
	replayReceipt, err := juicefsRecoveryAbsenceCheckedReceipt(replayed, true)
	if err != nil {
		t.Fatal(err)
	}
	optionalState := state
	optionalState.CheckpointDeclarations = []juicefsRecoveryAbsenceCheckpointDeclaration{juicefsRecoveryAbsenceEvidenceWireCheckpoint()}
	optionalReceipt, err := juicefsRecoveryAbsenceCheckedReceipt(optionalState, true)
	if err != nil {
		t.Fatal(err)
	}
	v1State := state
	v1State.QuotaDeclarationVersion, v1State.GitQuotaDeclarationVersion, v1State.RootTransportDeclarationVersion = 1, 1, 1
	v1State.QuotaDeclarations = []juicefsRecoveryAbsenceQuotaDeclaration{}
	v1State.GitQuotaDeclarations = []juicefsRecoveryAbsenceGitQuotaDeclaration{}
	v1State.RootTransportDeclarations = []juicefsRecoveryAbsenceRootTransportDeclaration{}
	v1State.QuotaDeclarationBaselines, v1State.GitQuotaDeclarationBaselines, v1State.RootTransportDeclarationBaselines = map[string][]byte{}, map[string][]byte{}, map[string][]byte{}
	v1Receipt, err := juicefsRecoveryAbsenceCheckedReceipt(v1State, true)
	if err != nil {
		t.Fatal(err)
	}
	artifact := struct {
		Sources            map[string]string             `json:"sources"`
		Request            juicefsRecoveryAbsenceRequest `json:"request"`
		Destination        map[string]string             `json:"authenticatedDestination"`
		Receipt            map[string]any                `json:"receipt"`
		PersistedReplay    map[string]any                `json:"persistedReplay"`
		OptionalCheckpoint map[string]any                `json:"optionalCheckpoint"`
		ProductionV1       map[string]any                `json:"productionV1"`
		ProofParts         []string                      `json:"proofParts"`
		InventoryDigest    string                        `json:"inventoryDigest"`
		PerHostProofDigest string                        `json:"perHostProofDigest"`
	}{
		Sources:            juicefsRecoveryAbsenceEvidenceWireSourceHashes(t),
		Request:            p,
		Destination:        map[string]string{"hostId": p.ExecutingHostID, "operationId": p.OperationID, "commandOp": "volume.juicefs_recovery_absence"},
		Receipt:            receipt,
		PersistedReplay:    replayReceipt,
		OptionalCheckpoint: optionalReceipt,
		ProductionV1:       v1Receipt,
		ProofParts:         []string{p.RoundID, p.FleetDigest, p.ParticipantDigest, p.ObligationDigest, p.OperationID, p.Attempt, bootID, agentGeneration, rootGeneration, clientGeneration, inventoryDigest},
		InventoryDigest:    inventoryDigest,
		PerHostProofDigest: state.PerHostProofDigest,
	}
	encoded, err := json.Marshal(artifact)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "go-juicefs-recovery-absence-evidence-wire.json"), encoded, 0o600); err != nil {
		t.Fatal(err)
	}
}

func juicefsRecoveryAbsenceEvidenceWireCheckpoint() juicefsRecoveryAbsenceCheckpointDeclaration {
	summary := juicefsRuntimeCloneSummary{Bytes: 3, Directories: 1, Files: 2}
	return juicefsRecoveryAbsenceCheckpointDeclaration{
		Protocol: "platinum-checkpoint-v1", CheckpointLeaseID: "checkpoint-lease-wire", VolumeID: "volume-wire", OrganizationID: "org-wire",
		NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "1", RootGeneration: "2", ClientGeneration: "3", LocalIdentityDigest: strings.Repeat("b", 64),
		Members:   []juicefsRecoveryAbsenceCheckpointMemberIdentity{{AttachmentID: "attachment-wire", QuiesceOperationID: "quiesce-wire"}},
		Clone:     &juicefsRuntimeCheckpointClone{SnapshotID: "snapshot-wire", OperationID: "clone-wire", SourceGeneration: 1, CompletedAt: time.Unix(1, 0).UTC(), Result: juicefsRuntimeCloneResult{Completed: true, SourcePath: "source", DestinationPath: "destination", SourceInode: 10, DestinationInode: 11, SourceSummary: summary, DestinationSummary: summary}},
		Published: &juicefsRuntimeCheckpointPublication{SnapshotID: "snapshot-wire", OperationID: "publish-wire", SourceGeneration: 1, CompletedAt: time.Unix(1, 0).UTC(), Result: juicefsRuntimePublishResult{Completed: true, SnapshotID: "snapshot-wire", OperationID: "publish-wire", SourceGeneration: 1, LogicalBytes: 3, Inodes: 3, FinalInode: 12, FinalSummary: summary, QuotaBytes: 1 << 30, InodeQuota: 10}},
		Abort:     &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: "3", ClientGeneration: "4", CheckpointLeaseID: "checkpoint-lease-wire", FilesystemUUID: "filesystem-wire", RecoveryOperationID: "abort-wire", RecoveryIncidentID: "incident-wire", RecoveryLeaseID: "lease-wire", RecoveryProofDigest: strings.Repeat("c", 64)},
	}
}

func juicefsRecoveryAbsenceEvidenceWireSourceHashes(t *testing.T) map[string]string {
	t.Helper()
	files := []string{"juicefs_recovery_absence.go", "juicefs_runtime_checkpoint.go", "juicefs_runtime_control.go", "juicefs_volumes.go"}
	hashes := make(map[string]string, len(files))
	for _, name := range files {
		data, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(data)
		hashes[name] = hex.EncodeToString(sum[:])
	}
	return hashes
}
