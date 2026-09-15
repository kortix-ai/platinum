package main

import (
	"encoding/json"
	"strings"
	"testing"
)

func runtimeCloneResponse(t *testing.T, source, destination string) juicefsRuntimeControlResponse {
	t.Helper()
	clone, err := json.Marshal(juicefsRuntimeCloneResult{Completed: true, SourcePath: source, DestinationPath: destination,
		SourceInode: 11, DestinationInode: 12,
		SourceSummary:      juicefsRuntimeCloneSummary{Bytes: 4096, Directories: 1, Files: 0},
		DestinationSummary: juicefsRuntimeCloneSummary{Bytes: 4096, Directories: 1, Files: 0}})
	if err != nil {
		t.Fatal(err)
	}
	return juicefsRuntimeControlResponse{ProtocolVersion: 1, RuntimeABI: juicefsRuntimeControlABI, RuntimeVersion: "1.4.1", SourceCommit: juicefsRuntimeSourceCommit,
		ClientGeneration: "123e4567-e89b-12d3-a456-426614174000", ClientPID: 42, FilesystemUUID: "123e4567-e89b-12d3-a456-426614174001",
		CheckpointLeaseID: "lease_runtime", Nonce: strings.Repeat("a", 64), State: "cloning", Sealed: true, Drained: true, Clone: clone}
}

func TestJuiceFSRuntimeCloneAcknowledgementBindsExactPathsAndSummary(t *testing.T) {
	source, destination := "orgs/org/volumes/vol/live", "orgs/org/volumes/vol/versions/.staging-lease_runtime"
	request := juicefsRuntimeControlRequest{Action: "clone", Nonce: strings.Repeat("a", 64), ClientGeneration: "123e4567-e89b-12d3-a456-426614174000", CheckpointLeaseID: "lease_runtime", SourcePath: source, DestinationPath: destination}
	config := juicefsConfig{FilesystemUUID: "123e4567-e89b-12d3-a456-426614174001"}
	response := runtimeCloneResponse(t, source, destination)
	if err := juicefsValidateRuntimeResponse(config, request, response); err != nil {
		t.Fatal(err)
	}
	response.Nonce = strings.Repeat("b", 64)
	if err := juicefsValidateRuntimeResponse(config, request, response); err == nil {
		t.Fatal("accepted stale clone acknowledgement nonce")
	}
	response = runtimeCloneResponse(t, source, destination)
	var clone juicefsRuntimeCloneResult
	if err := json.Unmarshal(response.Clone, &clone); err != nil {
		t.Fatal(err)
	}
	clone.DestinationSummary.Files = 1
	response.Clone, _ = json.Marshal(clone)
	if err := juicefsValidateRuntimeResponse(config, request, response); err == nil {
		t.Fatal("accepted source/destination summary mismatch")
	}
	response = runtimeCloneResponse(t, source, destination)
	response.RecoveryRequired = true
	if err := juicefsValidateRuntimeResponse(config, request, response); err == nil {
		t.Fatal("accepted clone reuse while runtime requires recovery")
	}
}

func TestJuiceFSRuntimeRecoveryStatusValidatorAllowsOnlyRecoveryRequiredSealing(t *testing.T) {
	config := juicefsConfig{FilesystemUUID: "123e4567-e89b-12d3-a456-426614174001"}
	request := juicefsRuntimeControlRequest{Action: "status", Nonce: strings.Repeat("a", 64), ClientGeneration: "123e4567-e89b-12d3-a456-426614174000", CheckpointLeaseID: "lease_runtime"}
	response := juicefsRuntimeControlResponse{ProtocolVersion: 1, RuntimeABI: juicefsRuntimeControlABI, RuntimeVersion: "1.4.1", SourceCommit: juicefsRuntimeSourceCommit,
		ClientGeneration: request.ClientGeneration, ClientPID: 42, FilesystemUUID: config.FilesystemUUID, CheckpointLeaseID: request.CheckpointLeaseID, Nonce: request.Nonce,
		State: "sealing", Sealed: true, RecoveryRequired: true}
	wire, err := json.Marshal(response)
	if err != nil {
		t.Fatal(err)
	}
	var decoded juicefsRuntimeControlResponse
	if err := json.Unmarshal(wire, &decoded); err != nil {
		t.Fatal(err)
	}
	response = decoded
	if err := juicefsValidateRuntimeRecoveryStatusResponse(config, request, response); err != nil {
		t.Fatalf("strict recovery status rejected real pending shape: %v", err)
	}
	if err := juicefsValidateRuntimeResponse(config, request, response); err == nil {
		t.Fatal("ordinary status validator accepted recovery-required response")
	}
	response.State, response.Sealed, response.RecoveryRequired = "open", false, false
	if err := juicefsValidateRuntimeRecoveryStatusResponse(config, request, response); err == nil {
		t.Fatal("strict recovery status accepted ordinary open response")
	}
}

func TestJuiceFSRecoveryStatusTransportRefusesNonStatusBeforeControl(t *testing.T) {
	_, err := juicefsCallRuntimeRecoveryStatus(juicefsConfig{}, juicefsRuntimeControlRequest{Action: "recover_abort"})
	if err == nil {
		t.Fatal("recovery status transport accepted a mutating action")
	}
}
