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

// TestJuiceFSRootTransportDeclarationWireFixture emits an opt-in artifact from
// the production Go capture/parser/receipt path. A Bun consumer can validate
// the exact artifact without compiling or running a host agent on its own.
func TestJuiceFSRootTransportDeclarationWireFixture(t *testing.T) {
	dir := os.Getenv("PT_JUICEFS_ROOT_TRANSPORT_DECLARATION_WIRE_DIR")
	if dir == "" {
		t.Skip("root transport declaration wire fixture requires an explicit artifact directory")
	}
	request := func(incident string) juicefsRecoveryAbsenceRequest {
		return juicefsRecoveryAbsenceRequest{Action: "prove", OperationID: "operation_root_transport_wire", Attempt: "1", RoundID: "round_root_transport_wire", FleetDigest: strings.Repeat("b", 64), ParticipantDigest: strings.Repeat("c", 64), ObligationDigest: strings.Repeat("d", 64), GlobalIncidentID: "global_root_transport_wire", LocalIncidentID: incident, SourceHostID: "host_root_transport_wire", RecoveryLeaseID: "lease_root_transport_wire", ExecutingHostID: "host_root_transport_wire", PreviousRootGeneration: "66", RootGeneration: "77", AgentGeneration: "1234567890123456789", NamespaceFingerprint: strings.Repeat("a", 64), FilesystemUUID: "123e4567-e89b-12d3-a456-426614174000"}
	}
	nonempty := juicefsRootTransportDeclarationWireProof(t, request("incident_root_transport_wire"), "boot_root_transport_wire", "1234567890123456789", "77", "client_root_transport_wire", &juicefsRootRecoveryState{IncidentID: "incident_root_transport_wire", AttachmentID: "attachment_root_transport_wire", VolumeID: "volume_root_transport_wire", OrganizationID: "org_root_transport_wire", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "2", AgentGeneration: "1234567890123456789", PreviousRootGeneration: "66", RootGeneration: "77", AttachEpoch: 4, State: "transport_required"})
	empty := juicefsRootTransportDeclarationWireProof(t, request("incident_root_transport_empty_wire"), "boot_root_transport_wire", "0", "0", "client_root_transport_wire", nil)
	artifact := struct {
		Sources  map[string]string                                `json:"sources"`
		Nonempty juicefsRootTransportDeclarationWireArtifactProof `json:"nonempty"`
		Empty    juicefsRootTransportDeclarationWireArtifactProof `json:"empty"`
	}{Sources: juicefsRootTransportDeclarationWireSourceHashes(t), Nonempty: nonempty, Empty: empty}
	encoded, err := json.Marshal(artifact)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "go-root-transport-declaration-wire.json"), encoded, 0o600); err != nil {
		t.Fatal(err)
	}
}

type juicefsRootTransportDeclarationWireArtifactProof struct {
	Context                               map[string]string `json:"context"`
	RootTransportDeclarationSchemaVersion any               `json:"rootTransportDeclarationSchemaVersion"`
	InventoryCounts                       any               `json:"inventoryCounts"`
	InventoryEntries                      any               `json:"inventoryEntries"`
	InventoryDigest                       string            `json:"inventoryDigest"`
	Declarations                          any               `json:"declarations"`
	ProofParts                            []string          `json:"proofParts"`
	PerHostProofDigest                    string            `json:"perHostProofDigest"`
}

func juicefsRootTransportDeclarationWireProof(t *testing.T, p juicefsRecoveryAbsenceRequest, bootID, agentGeneration, rootGeneration, clientGeneration string, root *juicefsRootRecoveryState) juicefsRootTransportDeclarationWireArtifactProof {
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
	if root != nil {
		if err := writeJuiceFSJSON(juicefsRootRecoveryStatePath(root.AttachmentID), *root); err != nil {
			t.Fatal(err)
		}
	}
	counts, entries, checkpoints, aborts, quotas, quotaBaselines, gitQuotas, gitBaselines, declarations, baselines, digest, err := juicefsRecoveryAbsenceInventoryWithQuotaGitAndRootTransportDeclarations()
	if err != nil {
		t.Fatal(err)
	}
	state := juicefsRecoveryAbsenceState{juicefsRecoveryAbsenceRequest: p, State: "proved", BootID: bootID, CurrentAgentGeneration: agentGeneration, CurrentRootGeneration: rootGeneration, CurrentClientGeneration: clientGeneration, InventoryCounts: counts, InventoryEntries: entries, InventoryDigest: digest, CheckpointDeclarations: checkpoints, BaselineAbortReceipts: aborts, QuotaDeclarationVersion: 1, QuotaDeclarations: quotas, QuotaDeclarationBaselines: quotaBaselines, GitQuotaDeclarationVersion: 1, GitQuotaDeclarations: gitQuotas, GitQuotaDeclarationBaselines: gitBaselines, RootTransportDeclarationVersion: 1, RootTransportDeclarations: declarations, RootTransportDeclarationBaselines: baselines}
	state.PerHostProofDigest = juicefsRecoveryAbsencePerHostProofDigest(p, bootID, agentGeneration, rootGeneration, clientGeneration, digest)
	receipt, err := juicefsRecoveryAbsenceCheckedReceipt(state, false)
	if err != nil {
		t.Fatal(err)
	}
	return juicefsRootTransportDeclarationWireArtifactProof{Context: map[string]string{"executingHostId": p.ExecutingHostID, "localIncidentId": p.LocalIncidentID}, RootTransportDeclarationSchemaVersion: receipt["rootTransportDeclarationSchemaVersion"], InventoryCounts: receipt["inventoryCounts"], InventoryEntries: receipt["inventoryEntries"], InventoryDigest: digest, Declarations: receipt["rootTransportDeclarations"], ProofParts: []string{p.RoundID, p.FleetDigest, p.ParticipantDigest, p.ObligationDigest, p.OperationID, p.Attempt, bootID, agentGeneration, rootGeneration, clientGeneration, digest}, PerHostProofDigest: state.PerHostProofDigest}
}

func juicefsRootTransportDeclarationWireSourceHashes(t *testing.T) map[string]string {
	t.Helper()
	files := []string{"juicefs_recovery_absence.go", "juicefs_recovery_absence_root_transport_declaration.go"}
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
