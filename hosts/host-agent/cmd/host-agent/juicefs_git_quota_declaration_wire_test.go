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

// TestJuiceFSGitQuotaDeclarationWireFixture emits the Go half of the Git
// declaration contract. Its declarations and receipt come from production
// inventory/parser helpers, rather than hand-copied wire JSON.
func TestJuiceFSGitQuotaDeclarationWireFixture(t *testing.T) {
	dir := os.Getenv("PT_JUICEFS_GIT_QUOTA_DECLARATION_WIRE_DIR")
	if dir == "" {
		t.Skip("Git quota declaration wire fixture requires an explicit artifact directory")
	}
	request := func(incident string) juicefsRecoveryAbsenceRequest {
		return juicefsRecoveryAbsenceRequest{Action: "prove", OperationID: "operation_git_quota_wire", Attempt: "1", RoundID: "round_git_quota_wire", FleetDigest: strings.Repeat("b", 64), ParticipantDigest: strings.Repeat("c", 64), ObligationDigest: strings.Repeat("d", 64), GlobalIncidentID: "global_git_quota_wire", LocalIncidentID: incident, SourceHostID: "host_git_quota_wire", RecoveryLeaseID: "lease_git_quota_wire", ExecutingHostID: "host_git_quota_wire", PreviousRootGeneration: "66", RootGeneration: "77", AgentGeneration: "1234567890123456789", NamespaceFingerprint: strings.Repeat("a", 64), FilesystemUUID: "123e4567-e89b-12d3-a456-426614174000"}
	}
	nonempty := juicefsGitQuotaDeclarationWireProof(t, request("incident_git_quota_wire"), "boot_git_quota_wire", "1234567890123456789", "77", "client_git_quota_wire", &juicefsGitQuotaRecoveryState{ProjectID: "project_git_quota_wire", OrganizationID: "org_git_quota_wire", NamespaceFingerprint: strings.Repeat("a", 64), ProjectQuotaBytes: 2 << 30, ProjectInodeQuota: 100, QuotaRepairIncidentID: "incident_git_quota_wire", AgentGeneration: "1234567890123456789", PreviousRootGeneration: "66", RootGeneration: "77", State: "required"})
	empty := juicefsGitQuotaDeclarationWireProof(t, request("incident_git_quota_empty_wire"), "boot_git_quota_wire", "0", "0", "client_git_quota_wire", nil)
	artifact := struct {
		Sources  map[string]string                           `json:"sources"`
		Nonempty juicefsGitQuotaDeclarationWireArtifactProof `json:"nonempty"`
		Empty    juicefsGitQuotaDeclarationWireArtifactProof `json:"empty"`
	}{Sources: juicefsGitQuotaDeclarationWireSourceHashes(t), Nonempty: nonempty, Empty: empty}
	encoded, err := json.Marshal(artifact)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "go-git-quota-declaration-wire.json"), encoded, 0o600); err != nil {
		t.Fatal(err)
	}
}

type juicefsGitQuotaDeclarationWireArtifactProof struct {
	Context                          map[string]string `json:"context"`
	GitQuotaDeclarationSchemaVersion any               `json:"gitQuotaDeclarationSchemaVersion"`
	InventoryCounts                  any               `json:"inventoryCounts"`
	InventoryEntries                 any               `json:"inventoryEntries"`
	InventoryDigest                  string            `json:"inventoryDigest"`
	Declarations                     any               `json:"declarations"`
	ProofParts                       []string          `json:"proofParts"`
	PerHostProofDigest               string            `json:"perHostProofDigest"`
}

func juicefsGitQuotaDeclarationWireProof(t *testing.T, p juicefsRecoveryAbsenceRequest, bootID, agentGeneration, rootGeneration, clientGeneration string, git *juicefsGitQuotaRecoveryState) juicefsGitQuotaDeclarationWireArtifactProof {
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
	if git != nil {
		if err := writeJuiceFSJSON(juicefsGitQuotaRecoveryStatePath(git.ProjectID), *git); err != nil {
			t.Fatal(err)
		}
	}
	counts, entries, checkpoints, aborts, volumeDeclarations, volumeBaselines, declarations, baselines, digest, err := juicefsRecoveryAbsenceInventoryWithQuotaAndGitDeclarations()
	if err != nil {
		t.Fatal(err)
	}
	state := juicefsRecoveryAbsenceState{juicefsRecoveryAbsenceRequest: p, State: "proved", BootID: bootID, CurrentAgentGeneration: agentGeneration, CurrentRootGeneration: rootGeneration, CurrentClientGeneration: clientGeneration, InventoryCounts: counts, InventoryEntries: entries, InventoryDigest: digest, CheckpointDeclarations: checkpoints, BaselineAbortReceipts: aborts, QuotaDeclarationVersion: 1, QuotaDeclarations: volumeDeclarations, QuotaDeclarationBaselines: volumeBaselines, GitQuotaDeclarationVersion: 1, GitQuotaDeclarations: declarations, GitQuotaDeclarationBaselines: baselines}
	state.PerHostProofDigest = juicefsRecoveryAbsencePerHostProofDigest(p, bootID, agentGeneration, rootGeneration, clientGeneration, digest)
	receipt, err := juicefsRecoveryAbsenceCheckedReceipt(state, false)
	if err != nil {
		t.Fatal(err)
	}
	return juicefsGitQuotaDeclarationWireArtifactProof{Context: map[string]string{"executingHostId": p.ExecutingHostID, "localIncidentId": p.LocalIncidentID}, GitQuotaDeclarationSchemaVersion: receipt["gitQuotaDeclarationSchemaVersion"], InventoryCounts: receipt["inventoryCounts"], InventoryEntries: receipt["inventoryEntries"], InventoryDigest: digest, Declarations: receipt["gitQuotaDeclarations"], ProofParts: []string{p.RoundID, p.FleetDigest, p.ParticipantDigest, p.ObligationDigest, p.OperationID, p.Attempt, bootID, agentGeneration, rootGeneration, clientGeneration, digest}, PerHostProofDigest: state.PerHostProofDigest}
}

func juicefsGitQuotaDeclarationWireSourceHashes(t *testing.T) map[string]string {
	t.Helper()
	files := []string{"juicefs_recovery_absence.go", "juicefs_recovery_absence_git_quota_declaration.go"}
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
