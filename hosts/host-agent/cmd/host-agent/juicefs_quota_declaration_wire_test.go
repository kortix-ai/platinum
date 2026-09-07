package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestJuiceFSQuotaDeclarationWireFixture emits the host half of the CP quota
// declaration contract. Every declaration and digest comes from production
// capture/receipt helpers; this test never copies a serialized declaration.
func TestJuiceFSQuotaDeclarationWireFixture(t *testing.T) {
	dir := os.Getenv("PT_JUICEFS_QUOTA_DECLARATION_WIRE_DIR")
	if dir == "" {
		t.Skip("quota declaration wire fixture requires an explicit artifact directory")
	}

	nonempty := juicefsQuotaDeclarationWireProof(t, juicefsRecoveryAbsenceRequest{
		Action: "prove", OperationID: "operation_quota_wire", Attempt: "1", RoundID: "round_quota_wire",
		FleetDigest: strings.Repeat("b", 64), ParticipantDigest: strings.Repeat("c", 64), ObligationDigest: strings.Repeat("d", 64),
		GlobalIncidentID: "global_quota_wire", LocalIncidentID: "incident_quota_wire", SourceHostID: "host_quota_wire", RecoveryLeaseID: "lease_quota_wire", ExecutingHostID: "host_quota_wire",
		PreviousRootGeneration: "66", RootGeneration: "77", AgentGeneration: "1234567890123456789", NamespaceFingerprint: strings.Repeat("a", 64), FilesystemUUID: "123e4567-e89b-12d3-a456-426614174000",
	}, "boot_quota_wire", "1234567890123456789", "77", "client_quota_wire", &juicefsQuotaRecoveryState{
		VolumeID: "vol_quota_wire", OrganizationID: "org_quota_wire", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "2", QuotaBytes: 1 << 30, InodeQuota: 100,
		QuotaRepairIncidentID: "incident_quota_wire", AgentGeneration: "1234567890123456789", PreviousRootGeneration: "66", RootGeneration: "77", State: "required",
	})
	empty := juicefsQuotaDeclarationWireProof(t, juicefsRecoveryAbsenceRequest{
		Action: "prove", OperationID: "operation_quota_wire", Attempt: "1", RoundID: "round_quota_wire",
		FleetDigest: strings.Repeat("b", 64), ParticipantDigest: strings.Repeat("c", 64), ObligationDigest: strings.Repeat("d", 64),
		GlobalIncidentID: "global_quota_wire", LocalIncidentID: "incident_quota_empty_wire", SourceHostID: "host_quota_wire", RecoveryLeaseID: "lease_quota_wire", ExecutingHostID: "host_quota_wire",
		PreviousRootGeneration: "66", RootGeneration: "77", AgentGeneration: "1234567890123456789", NamespaceFingerprint: strings.Repeat("a", 64), FilesystemUUID: "123e4567-e89b-12d3-a456-426614174000",
	}, "boot_quota_wire", "0", "0", "client_quota_wire", nil)

	artifact := struct {
		Sources  map[string]string                        `json:"sources"`
		Nonempty juicefsQuotaDeclarationWireArtifactProof `json:"nonempty"`
		Empty    juicefsQuotaDeclarationWireArtifactProof `json:"empty"`
	}{Sources: juicefsQuotaDeclarationWireSourceHashes(t), Nonempty: nonempty, Empty: empty}
	encoded, err := json.Marshal(artifact)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "go-quota-declaration-wire.json"), encoded, 0o600); err != nil {
		t.Fatal(err)
	}
}

type juicefsQuotaDeclarationWireArtifactProof struct {
	Context                       map[string]string `json:"context"`
	QuotaDeclarationSchemaVersion any               `json:"quotaDeclarationSchemaVersion"`
	InventoryCounts               any               `json:"inventoryCounts"`
	InventoryEntries              any               `json:"inventoryEntries"`
	InventoryDigest               string            `json:"inventoryDigest"`
	Declarations                  any               `json:"declarations"`
	ProofParts                    []string          `json:"proofParts"`
	PerHostProofDigest            string            `json:"perHostProofDigest"`
}

func juicefsQuotaDeclarationWireProof(t *testing.T, p juicefsRecoveryAbsenceRequest, bootID, agentGeneration, rootGeneration, clientGeneration string, quota *juicefsQuotaRecoveryState) juicefsQuotaDeclarationWireArtifactProof {
	t.Helper()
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
	if quota != nil {
		if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(quota.VolumeID), *quota); err != nil {
			t.Fatal(err)
		}
	}
	counts, entries, checkpoints, aborts, declarations, baselines, inventoryDigest, err := juicefsRecoveryAbsenceInventoryWithQuotaDeclarations()
	if err != nil {
		t.Fatal(err)
	}
	state := juicefsRecoveryAbsenceState{
		juicefsRecoveryAbsenceRequest: p, State: "proved", BootID: bootID, CurrentAgentGeneration: agentGeneration, CurrentRootGeneration: rootGeneration, CurrentClientGeneration: clientGeneration,
		InventoryCounts: counts, InventoryEntries: entries, InventoryDigest: inventoryDigest, CheckpointDeclarations: checkpoints, BaselineAbortReceipts: aborts,
		QuotaDeclarationVersion: 1, QuotaDeclarations: declarations, QuotaDeclarationBaselines: baselines,
	}
	state.PerHostProofDigest = juicefsRecoveryAbsencePerHostProofDigest(p, bootID, agentGeneration, rootGeneration, clientGeneration, inventoryDigest)
	receipt, err := juicefsRecoveryAbsenceCheckedReceipt(state, false)
	if err != nil {
		t.Fatal(err)
	}
	parts := []string{p.RoundID, p.FleetDigest, p.ParticipantDigest, p.ObligationDigest, p.OperationID, p.Attempt, bootID, agentGeneration, rootGeneration, clientGeneration, inventoryDigest}
	return juicefsQuotaDeclarationWireArtifactProof{
		Context:                       map[string]string{"executingHostId": p.ExecutingHostID, "localIncidentId": p.LocalIncidentID},
		QuotaDeclarationSchemaVersion: receipt["quotaDeclarationSchemaVersion"], InventoryCounts: receipt["inventoryCounts"], InventoryEntries: receipt["inventoryEntries"], InventoryDigest: inventoryDigest,
		Declarations: receipt["quotaDeclarations"], ProofParts: parts, PerHostProofDigest: state.PerHostProofDigest,
	}
}

func juicefsQuotaDeclarationWireSourceHashes(t *testing.T) map[string]string {
	t.Helper()
	files := []string{"juicefs_recovery_absence.go", "juicefs_recovery_absence_quota_declaration.go"}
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
