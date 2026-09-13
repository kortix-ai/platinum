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

// TestJuiceFSRuntimeRecoveryWireContract is an emitter, not a hand-written
// fixture. The CP wire test gives it the payload produced by the admin route;
// this test sends it through the production command decoder, creates actual
// probe/abort receipts in temporary journals, and writes their status results.
func TestJuiceFSRuntimeRecoveryWireContract(t *testing.T) {
	dir, raw := os.Getenv("PT_JUICEFS_RUNTIME_RECOVERY_WIRE_DIR"), os.Getenv("PT_JUICEFS_RUNTIME_RECOVERY_WIRE_PAYLOAD")
	if dir == "" || raw == "" {
		t.Skip("wire emitter requires an explicit artifact directory and CP payload")
	}
	var input struct {
		Probe json.RawMessage `json:"probe"`
		Abort json.RawMessage `json:"abort"`
	}
	if err := json.Unmarshal([]byte(raw), &input); err != nil || len(input.Probe) == 0 || len(input.Abort) == 0 {
		t.Fatal("runtime recovery wire input is malformed")
	}
	const wireRootGeneration = "77\x000:1\x00fuse.juicefs"
	// These are the same json.Unmarshal calls in main.go's two command cases.
	var probeRequest juicefsRuntimeRecoverProbeRequest
	var abortRequest juicefsRuntimeRecoverAbortRequest
	if err := json.Unmarshal(input.Probe, &probeRequest); err != nil || probeRequest.validated() != nil {
		t.Fatal("CP runtime probe payload is not accepted by the host decoder")
	}
	if err := json.Unmarshal(input.Abort, &abortRequest); err != nil || abortRequest.validated() != nil {
		t.Fatal("CP runtime abort payload is not accepted by the host decoder")
	}

	oldProbeRoot, oldAbortRoot, oldCheckpointRoot, oldIncidentRoot, oldWitnessRoot := juicefsRuntimeRecoverProbeStateRoot, juicefsRuntimeRecoverAbortStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRootRecoveryIncidentStateRoot, juicefsRootRecoveryCurrentWitnessStateRoot
	juicefsRuntimeRecoverProbeStateRoot, juicefsRuntimeRecoverAbortStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRootRecoveryIncidentStateRoot, juicefsRootRecoveryCurrentWitnessStateRoot = t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	oldProbeConfig, oldProbeClient := juicefsRuntimeRecoverProbeConfig, juicefsRuntimeRecoverProbeClient
	oldWitnessProbe, oldWitnessMount := juicefsRootRecoveryWitnessClientProbe, juicefsRootRecoveryWitnessMountGeneration
	oldStatusConfig, oldStatusNamespace := juicefsRuntimeRecoverAbortStatusConfig, juicefsRuntimeRecoverAbortStatusNamespace
	oldStatusProbe, oldStatusNonce, oldStatusControl := juicefsRuntimeRecoverAbortStatusProbe, juicefsRuntimeRecoverAbortStatusNonce, juicefsRuntimeRecoverAbortStatusControl
	juicefsRootMountState.Lock()
	oldGeneration, oldIncident, oldRecovering, oldFenced := juicefsRootMountState.generation, juicefsRootMountState.incidentID, juicefsRootMountState.recovering, juicefsRootMountState.fenced
	juicefsRootMountState.generation, juicefsRootMountState.incidentID, juicefsRootMountState.recovering, juicefsRootMountState.fenced = wireRootGeneration, abortRequest.RecoveryIncidentID, false, true
	juicefsRootMountState.Unlock()
	t.Cleanup(func() {
		juicefsRuntimeRecoverProbeStateRoot, juicefsRuntimeRecoverAbortStateRoot, juicefsRuntimeCheckpointStateRoot, juicefsRootRecoveryIncidentStateRoot, juicefsRootRecoveryCurrentWitnessStateRoot = oldProbeRoot, oldAbortRoot, oldCheckpointRoot, oldIncidentRoot, oldWitnessRoot
		juicefsRuntimeRecoverProbeConfig, juicefsRuntimeRecoverProbeClient = oldProbeConfig, oldProbeClient
		juicefsRootRecoveryWitnessClientProbe, juicefsRootRecoveryWitnessMountGeneration = oldWitnessProbe, oldWitnessMount
		juicefsRuntimeRecoverAbortStatusConfig, juicefsRuntimeRecoverAbortStatusNamespace = oldStatusConfig, oldStatusNamespace
		juicefsRuntimeRecoverAbortStatusProbe, juicefsRuntimeRecoverAbortStatusNonce, juicefsRuntimeRecoverAbortStatusControl = oldStatusProbe, oldStatusNonce, oldStatusControl
		juicefsRootMountState.Lock()
		juicefsRootMountState.generation, juicefsRootMountState.incidentID, juicefsRootMountState.recovering, juicefsRootMountState.fenced = oldGeneration, oldIncident, oldRecovering, oldFenced
		juicefsRootMountState.Unlock()
	})
	if err := writeJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(abortRequest.RecoveryIncidentID), juicefsRootRecoveryIncidentState{IncidentID: abortRequest.RecoveryIncidentID, PreviousRootGeneration: "66\x000:1\x00fuse.juicefs", RootGeneration: wireRootGeneration, AgentGeneration: "wire_agent", State: "required"}); err != nil {
		t.Fatal(err)
	}
	juicefsRuntimeRecoverProbeConfig = func() (juicefsConfig, error) { return juicefsConfig{FilesystemUUID: abortRequest.FilesystemUUID}, nil }
	juicefsRuntimeRecoverProbeClient = func(juicefsConfig) (juicefsRuntimeControlResponse, error) {
		return juicefsRuntimeControlResponse{ClientGeneration: abortRequest.ClientGeneration, FilesystemUUID: abortRequest.FilesystemUUID, RuntimeABI: juicefsRuntimeControlABI}, nil
	}
	juicefsRootRecoveryWitnessMountGeneration = func(juicefsConfig) (string, error) { return wireRootGeneration, nil }
	if _, err := juicefsRefreshRootRecoveryCurrentWitness(juicefsConfig{FilesystemUUID: abortRequest.FilesystemUUID}, abortRequest.RecoveryIncidentID, wireRootGeneration); err != nil {
		t.Fatalf("production current witness refresh failed before probe: %v", err)
	}
	probe, err := juicefsRuntimeRecoverProbe(probeRequest)
	if err != nil {
		t.Fatal(err)
	}

	evidence := runtimeAbortEvidence(abortRequest)
	if err := juicefsSaveRuntimeCheckpoint(&evidence.Checkpoint); err != nil {
		t.Fatal(err)
	}
	if err := juicefsSaveRuntimeRecoverAbortReceipt(&juicefsRuntimeRecoverAbortReceipt{Request: abortRequest, State: "started", Issued: true}); err != nil {
		t.Fatal(err)
	}
	currentGeneration := "123e4567-e89b-12d3-a456-426614174003"
	juicefsRuntimeRecoverAbortStatusConfig = func() (juicefsConfig, error) { return juicefsConfig{FilesystemUUID: abortRequest.FilesystemUUID}, nil }
	juicefsRuntimeRecoverAbortStatusNamespace = func(juicefsConfig, string) error { return nil }
	juicefsRuntimeRecoverAbortStatusProbe = func(juicefsConfig) (juicefsRuntimeControlResponse, error) {
		return juicefsRuntimeControlResponse{ClientGeneration: currentGeneration, FilesystemUUID: abortRequest.FilesystemUUID}, nil
	}
	juicefsRuntimeRecoverAbortStatusNonce = func() (string, error) { return strings.Repeat("e", 64), nil }
	juicefsRuntimeRecoverAbortStatusControl = func(_ juicefsConfig, request juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
		if request.Action != "status" || request.ClientGeneration != currentGeneration || request.CheckpointLeaseID != abortRequest.CheckpointLeaseID {
			t.Fatalf("second-restart status request lost current generation: %#v", request)
		}
		return juicefsRuntimeControlResponse{State: "aborted", Aborted: true, RecoveryAbort: &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: abortRequest.PreviousClientGeneration, ClientGeneration: abortRequest.ClientGeneration, CheckpointLeaseID: abortRequest.CheckpointLeaseID, FilesystemUUID: abortRequest.FilesystemUUID, RecoveryOperationID: abortRequest.RecoveryOperationID, RecoveryIncidentID: abortRequest.RecoveryIncidentID, RecoveryLeaseID: abortRequest.RecoveryLeaseID, RecoveryProofDigest: abortRequest.RecoveryProofDigest}}, nil
	}
	status, err := juicefsRuntimeRecoverAbortStatus(abortRequest.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	artifact := struct {
		Sources map[string]string `json:"sources"`
		Probe   map[string]any    `json:"probe"`
		Status  map[string]any    `json:"status"`
	}{Sources: runtimeRecoveryWireSourceHashes(t), Probe: probe, Status: status}
	encoded, err := json.Marshal(artifact)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil || os.WriteFile(filepath.Join(dir, "go-runtime-recovery-wire.json"), encoded, 0o600) != nil {
		t.Fatal("could not write runtime recovery wire artifact")
	}
}

func runtimeRecoveryWireSourceHashes(t *testing.T) map[string]string {
	t.Helper()
	files := []string{"main.go", "juicefs_runtime_recover_probe.go", "juicefs_runtime_recover_abort.go"}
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
