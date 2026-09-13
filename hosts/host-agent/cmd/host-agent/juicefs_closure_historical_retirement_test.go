package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func closureHistoricalConfig(t *testing.T) juicefsConfig {
	t.Helper()
	return juicefsConfig{MetaURL: "postgres://juicefs@metadata.example.test/juicefs_dev?sslmode=verify-ca&sslrootcert=/etc/platinum/juicefs-meta-ca.pem&max_open_conns=1&max_idle_conns=0&max_life_time=60", MetaTLSCAHash: strings.Repeat("a", 64), Endpoint: "https://s3.example.test", Region: "fr-par", Bucket: "platinum-test", Prefix: "platinum-test", StorageProjectID: "12345678-1234-1234-1234-123456789abc", MountRoot: t.TempDir(), CacheSizeMiB: 1024, FreeSpaceRatio: "0.10", FilesystemName: "platinum-test", FilesystemUUID: "550e8400-e29b-41d4-a716-446655440000"}
}

func withClosureHistoricalFixture(t *testing.T) (juicefsConfig, juicefsTransportClosureRequest, juicefsClosureBootstrapSuccess) {
	t.Helper()
	c := closureHistoricalConfig(t)
	bootstrapFP, err := juicefsBootstrapFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	configFP, err := juicefsConfigFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	oldOperations, oldBootstrapPath, oldClosureRoot := juicefsOperationStateRoot, juicefsBootstrapCommandPath, juicefsTransportClosureStateRoot
	oldConfig, oldGeneration, oldInventory := juicefsClosureHistoricalConfig, juicefsClosureHistoricalRootGeneration, juicefsClosureInventory
	bootstrapPath := filepath.Join(t.TempDir(), "bootstrap-command.json")
	juicefsOperationStateRoot = t.TempDir()
	juicefsTransportClosureStateRoot = t.TempDir()
	juicefsBootstrapCommandPath = func() string { return bootstrapPath }
	juicefsClosureHistoricalConfig = func() (juicefsConfig, error) { return c, nil }
	juicefsClosureHistoricalRootGeneration = func(juicefsConfig) (string, error) { return "root-generation-1", nil }
	juicefsClosureInventory = func(juicefsConfig) error { return nil }
	t.Cleanup(func() {
		juicefsOperationStateRoot, juicefsBootstrapCommandPath, juicefsTransportClosureStateRoot = oldOperations, oldBootstrapPath, oldClosureRoot
		juicefsClosureHistoricalConfig, juicefsClosureHistoricalRootGeneration, juicefsClosureInventory = oldConfig, oldGeneration, oldInventory
	})
	current := juicefsOperationReceipt{OperationID: "jfop_current_bootstrap", Kind: "bootstrap", State: "succeeded", CommandOp: "volume.juicefs_bootstrap", LeaseID: "lease_current", BootstrapFingerprint: bootstrapFP, Result: map[string]any{"filesystemUuid": c.FilesystemUUID, "bootstrapConfigFingerprint": bootstrapFP, "configFingerprint": configFP}, UpdatedAt: time.Now().UTC()}
	if err := juicefsWriteOperationReceipt(current); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsBootstrapCommandPath(), juicefsBootstrapCommandState{OperationID: current.OperationID, LeaseID: current.LeaseID, Fingerprint: bootstrapFP, UUID: c.FilesystemUUID, State: "ready", UpdatedAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	p := juicefsTransportClosureRequest{ClosureID: "closure_1", IncidentID: "incident_1", SourceHostID: "host_1", RecoveryLeaseID: "lease_1", NamespaceFingerprint: configFP, FilesystemUUID: c.FilesystemUUID, PreviousRootGeneration: "1", RootGeneration: "2", AgentGeneration: "agent_1", DurableGlobalAdmissionFence: true, FullPhysicalEmptyInventory: true}
	if err := writeJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, p.ClosureID), juicefsTransportClosureState{juicefsTransportClosureRequest: p, State: "proved"}); err != nil {
		t.Fatal(err)
	}
	successor, err := juicefsClosureCurrentBootstrapSuccess(c, p)
	if err != nil {
		t.Fatal(err)
	}
	return c, p, successor
}

func TestJuiceFSClosureHistoricalRetirementPreservesOldRootIdentityAndBlocksReplay(t *testing.T) {
	c, p, _ := withClosureHistoricalFixture(t)
	oldBootstrap := juicefsOperationReceipt{OperationID: "jfop_old_bootstrap", Kind: "bootstrap", State: "started", CommandOp: "volume.juicefs_bootstrap", LeaseID: "lease_old", BootstrapFingerprint: strings.Repeat("b", 64), UpdatedAt: time.Now().UTC()}
	oldJoin := juicefsOperationReceipt{OperationID: "jfop_old_join", Kind: "join", State: "manual_required", Resolution: "bootstrap_identity", CommandOp: "volume.juicefs_join", FilesystemUUID: "123e4567-e89b-12d3-a456-426614174111", BootstrapFingerprint: strings.Repeat("c", 64), ConfigFingerprint: strings.Repeat("d", 64), UpdatedAt: time.Now().UTC()}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(oldBootstrap.OperationID), oldBootstrap); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(oldJoin.OperationID), oldJoin); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRetireClosureHistoricalExecutors(c, p); err != nil {
		t.Fatal(err)
	}
	for _, want := range []juicefsOperationReceipt{oldBootstrap, oldJoin} {
		got, err := juicefsReadOperationReplayReceipt(want.OperationID)
		if err != nil || got.State != "superseded" || got.Result != nil || got.Supersession == nil || got.Supersession.PriorState != want.State || got.Supersession.PriorResolution != want.Resolution || !juicefsClosureSupersessionOwnProofValid(got.Supersession) {
			t.Fatalf("historical receipt was not exactly retired: %#v, %v", got, err)
		}
		payload, _ := json.Marshal(map[string]any{"operationId": want.OperationID, "filesystemUuid": want.FilesystemUUID, "leaseId": want.LeaseID, "bootstrapFingerprint": want.BootstrapFingerprint, "configFingerprint": want.ConfigFingerprint})
		if _, handled, err := juicefsRecoverReceiptReplay(want.CommandOp, payload); !handled || err == nil {
			t.Fatalf("superseded executor replay fell through: handled=%v err=%v", handled, err)
		}
		status, err := juicefsOperationStatus(want.OperationID)
		if err != nil || status["state"] != "superseded" || status["result"] != nil || status["resolution"] != "closure_historical_executor" {
			t.Fatalf("superseded status was success-shaped: %#v, %v", status, err)
		}
	}
	if err := juicefsRetireClosureHistoricalExecutors(c, p); err != nil {
		t.Fatalf("exact retirement retry failed: %v", err)
	}
}

func TestJuiceFSClosureHistoricalRetirementRecognizesOnlyTerminalDeleteProgress(t *testing.T) {
	writeDelete := func(t *testing.T, p juicefsTransportClosureRequest, parentState, progressStage string) juicefsOperationReceipt {
		t.Helper()
		receipt := juicefsOperationReceipt{
			OperationID: "op_delete_progress", Kind: "delete", CommandOp: "volume.juicefs_delete", State: parentState,
			VolumeID: "vol_delete_progress", OrganizationID: "org_delete_progress", NamespaceFingerprint: p.NamespaceFingerprint,
			VolumeGeneration: "1", ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 1,
		}
		if parentState == "succeeded" {
			receipt.Result = map[string]any{"deleted": true, "volumeId": receipt.VolumeID, "volumeGeneration": receipt.VolumeGeneration}
		}
		if err := writeJuiceFSJSON(juicefsOperationReceiptPath(receipt.OperationID), receipt); err != nil {
			t.Fatal(err)
		}
		progress := juicefsDeleteProgressFor(juicefsVolumeRequest{
			OperationID: receipt.OperationID, DeleteLeaseID: receipt.OperationID, VolumeID: receipt.VolumeID, OrganizationID: receipt.OrganizationID,
			NamespaceFingerprint: receipt.NamespaceFingerprint, VolumeGeneration: receipt.VolumeGeneration, QuotaBytes: receipt.ProjectQuotaBytes, InodeQuota: receipt.ProjectInodeQuota,
		})
		progress.Stage = progressStage
		if err := writeJuiceFSJSON(juicefsDeleteProgressPath(receipt.OperationID), progress); err != nil {
			t.Fatal(err)
		}
		return receipt
	}

	t.Run("completed parent is ignored without mutation", func(t *testing.T) {
		c, p, _ := withClosureHistoricalFixture(t)
		receipt := writeDelete(t, p, "succeeded", "complete")
		progressPath := juicefsDeleteProgressPath(receipt.OperationID)
		before, err := os.ReadFile(progressPath)
		if err != nil {
			t.Fatal(err)
		}
		if err := juicefsRetireClosureHistoricalExecutors(c, p); err != nil {
			t.Fatalf("terminal delete progress blocked closure: %v", err)
		}
		after, err := os.ReadFile(progressPath)
		if err != nil || string(after) != string(before) {
			t.Fatalf("closure mutated terminal delete progress: %q, %v", after, err)
		}
	})

	t.Run("empty directory has no authority", func(t *testing.T) {
		c, p, _ := withClosureHistoricalFixture(t)
		if err := os.Mkdir(filepath.Join(juicefsOperationStateRoot, "delete-progress"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := juicefsRetireClosureHistoricalExecutors(c, p); err != nil {
			t.Fatalf("empty delete progress directory blocked closure: %v", err)
		}
	})

	t.Run("unresolved parent remains blocked", func(t *testing.T) {
		c, p, _ := withClosureHistoricalFixture(t)
		receipt := writeDelete(t, p, "started", "complete")
		if err := juicefsRetireClosureHistoricalExecutors(c, p); err == nil {
			t.Fatalf("unresolved delete parent %q was accepted", receipt.OperationID)
		}
	})

	t.Run("nonterminal progress remains blocked", func(t *testing.T) {
		c, p, _ := withClosureHistoricalFixture(t)
		writeDelete(t, p, "succeeded", "quota_removed")
		if err := juicefsRetireClosureHistoricalExecutors(c, p); err == nil {
			t.Fatal("nonterminal delete progress was accepted")
		}
	})

	t.Run("unknown and symlinked directories remain blocked", func(t *testing.T) {
		c, p, _ := withClosureHistoricalFixture(t)
		if err := os.Mkdir(filepath.Join(juicefsOperationStateRoot, "unknown-progress"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := juicefsRetireClosureHistoricalExecutors(c, p); err == nil {
			t.Fatal("unknown operation subdirectory was accepted")
		}
		if err := os.Remove(filepath.Join(juicefsOperationStateRoot, "unknown-progress")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(t.TempDir(), filepath.Join(juicefsOperationStateRoot, "delete-progress")); err != nil {
			t.Fatal(err)
		}
		if err := juicefsRetireClosureHistoricalExecutors(c, p); err == nil {
			t.Fatal("symlinked delete progress directory was accepted")
		}
	})
}

func TestJuiceFSClosureHistoricalRetirementSkipsOnlyProvenRetainedNoFreezeQuiesce(t *testing.T) {
	c, p, _ := withClosureHistoricalFixture(t)
	oldBarriers, oldAttachments, oldScopes, oldMount, oldConfig, oldRoot := juicefsCheckpointQuiesceStateRoot, juicefsAttachmentRoot, juicefsAttachmentScopes, juicefsAttachmentExportMountState, juicefsClosureCanonicalConfig, juicefsClosureRootGeneration
	juicefsCheckpointQuiesceStateRoot, juicefsAttachmentRoot = t.TempDir(), t.TempDir()
	juicefsAttachmentScopes = func(string) ([]string, error) { return nil, nil }
	juicefsAttachmentExportMountState = func(string) (string, string, bool, error) { return "", "", false, nil }
	juicefsClosureCanonicalConfig = func() (juicefsConfig, error) { return c, nil }
	juicefsClosureRootGeneration = func(juicefsConfig) (string, error) { return "root-generation-1", nil }
	t.Cleanup(func() {
		juicefsCheckpointQuiesceStateRoot, juicefsAttachmentRoot, juicefsAttachmentScopes, juicefsAttachmentExportMountState, juicefsClosureCanonicalConfig, juicefsClosureRootGeneration = oldBarriers, oldAttachments, oldScopes, oldMount, oldConfig, oldRoot
	})
	state := juicefsCheckpointQuiesceState{OperationID: "op_retire_quiesce", ResumeOperationID: "op_retire_resume", CheckpointLeaseID: "lease_retire", AttachmentID: "att_retire", VolumeID: "vol_retire", OrganizationID: "org_retire", SandboxID: "sbx_retire", MountPath: "/mnt/retire", Mode: "rw", NamespaceFingerprint: p.NamespaceFingerprint, VolumeGeneration: "1", AttachEpoch: 1, State: "resumed", NoFreeze: true, RetainedCancellation: true, UpdatedAt: time.Now().UTC()}
	original := juicefsOperationReceipt{OperationID: state.OperationID, Kind: "checkpoint_quiesce", CommandOp: "volume.juicefs_checkpoint_quiesce", State: "manual_required", Resolution: "attachment_transport", VolumeID: state.VolumeID, OrganizationID: state.OrganizationID, AttachmentID: state.AttachmentID, SandboxID: state.SandboxID, MountPath: state.MountPath, Mode: state.Mode, NamespaceFingerprint: state.NamespaceFingerprint, VolumeGeneration: state.VolumeGeneration, AttachEpoch: state.AttachEpoch, CheckpointLeaseID: state.CheckpointLeaseID}
	resume := juicefsOperationReceipt{OperationID: state.ResumeOperationID, Kind: "checkpoint_resume", CommandOp: "volume.juicefs_checkpoint_resume", State: "succeeded", RetainedCheckpointCancellation: true, VolumeID: state.VolumeID, OrganizationID: state.OrganizationID, AttachmentID: state.AttachmentID, SandboxID: state.SandboxID, MountPath: state.MountPath, Mode: state.Mode, NamespaceFingerprint: state.NamespaceFingerprint, VolumeGeneration: state.VolumeGeneration, AttachEpoch: state.AttachEpoch, CheckpointLeaseID: state.CheckpointLeaseID, QuiesceOperationID: state.OperationID, Result: map[string]any{"resumed": true, "checkpointCancelled": true, "guestTransportAbsent": true, "attachmentId": state.AttachmentID, "volumeId": state.VolumeID, "volumeGeneration": state.VolumeGeneration, "attachEpoch": state.AttachEpoch, "checkpointLeaseId": state.CheckpointLeaseID}}
	detach := juicefsOperationReceipt{OperationID: "op_retire_detach", Kind: "detach", CommandOp: "volume.juicefs_detach", State: "succeeded", VolumeID: state.VolumeID, OrganizationID: state.OrganizationID, AttachmentID: state.AttachmentID, SandboxID: state.SandboxID, MountPath: state.MountPath, NamespaceFingerprint: state.NamespaceFingerprint, VolumeGeneration: state.VolumeGeneration, AttachEpoch: state.AttachEpoch, Result: map[string]any{"detached": true, "attachmentId": state.AttachmentID, "volumeId": state.VolumeID, "volumeGeneration": state.VolumeGeneration, "attachEpoch": state.AttachEpoch}}
	if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(state.AttachmentID), state); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(original.OperationID), original); err != nil {
		t.Fatal(err)
	}
	for _, receipt := range []juicefsOperationReceipt{resume, detach} {
		if err := juicefsWriteOperationReceipt(receipt); err != nil {
			t.Fatal(err)
		}
	}
	deleteReceipt := juicefsOperationReceipt{OperationID: "op_retire_delete", Kind: "delete", CommandOp: "volume.juicefs_delete", State: "succeeded", VolumeID: "vol_retire_delete", OrganizationID: "org_retire_delete", NamespaceFingerprint: p.NamespaceFingerprint, VolumeGeneration: "1", ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 1, Result: map[string]any{"deleted": true, "volumeId": "vol_retire_delete", "volumeGeneration": "1"}}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(deleteReceipt.OperationID), deleteReceipt); err != nil {
		t.Fatal(err)
	}
	deleteProgress := juicefsDeleteProgressFor(juicefsVolumeRequest{OperationID: deleteReceipt.OperationID, DeleteLeaseID: deleteReceipt.OperationID, VolumeID: deleteReceipt.VolumeID, OrganizationID: deleteReceipt.OrganizationID, NamespaceFingerprint: deleteReceipt.NamespaceFingerprint, VolumeGeneration: deleteReceipt.VolumeGeneration, QuotaBytes: deleteReceipt.ProjectQuotaBytes, InodeQuota: deleteReceipt.ProjectInodeQuota})
	deleteProgress.Stage = "complete"
	if err := writeJuiceFSJSON(juicefsDeleteProgressPath(deleteReceipt.OperationID), deleteProgress); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRetireClosureHistoricalExecutors(c, p); err != nil {
		t.Fatalf("proven retained manual quiesce was treated as unsupported: %v", err)
	}
	got, err := juicefsReadOperationReplayReceipt(original.OperationID)
	if err != nil || got.State != "manual_required" {
		t.Fatalf("reader-side retained exclusion mutated original receipt: %#v, %v", got, err)
	}
	other := juicefsOperationReceipt{OperationID: "op_retire_other", Kind: "unknown", CommandOp: "volume.juicefs_unknown", State: "started"}
	// This is deliberately an unresolved journal, not a completion receipt.
	// Completion receipt writes only admit succeeded operations with a result.
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(other.OperationID), other); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRetireClosureHistoricalExecutors(c, p); err == nil {
		t.Fatal("unrelated unresolved operation was hidden by retained cancellation")
	}
	if err := os.Remove(juicefsOperationReceiptPath(other.OperationID)); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(detach.OperationID), detach); err != nil {
		t.Fatal(err)
	}
	detach.OperationID = "op_retire_detach_2"
	if err := juicefsWriteOperationReceipt(detach); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRetireClosureHistoricalExecutors(c, p); err == nil {
		t.Fatal("ambiguous retained detach evidence was accepted")
	}
}

func TestJuiceFSClosureCurrentBootstrapRequiresCanonicalBootstrapFingerprint(t *testing.T) {
	c, p, _ := withClosureHistoricalFixture(t)
	var journal juicefsBootstrapCommandState
	if err := readJuiceFSJSON(juicefsBootstrapCommandPath(), &journal); err != nil {
		t.Fatal(err)
	}
	journal.Fingerprint = strings.Repeat("f", 64)
	if err := writeJuiceFSJSON(juicefsBootstrapCommandPath(), journal); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsClosureCurrentBootstrapSuccess(c, p); err == nil {
		t.Fatal("tampered bootstrap journal fingerprint was accepted")
	}
	journal.Fingerprint, journal.UpdatedAt = strings.Repeat("f", 64), time.Now().UTC()
	if err := writeJuiceFSJSON(juicefsBootstrapCommandPath(), journal); err != nil {
		t.Fatal(err)
	}
	var receipt juicefsOperationReceipt
	if err := readJuiceFSJSON(juicefsOperationReceiptPath(journal.OperationID), &receipt); err != nil {
		t.Fatal(err)
	}
	receipt.BootstrapFingerprint = journal.Fingerprint
	receipt.Result["bootstrapConfigFingerprint"] = journal.Fingerprint
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(journal.OperationID), receipt); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsClosureCurrentBootstrapSuccess(c, p); err == nil {
		t.Fatal("matching but noncanonical bootstrap fingerprints were accepted")
	}
}

func TestJuiceFSClosureHistoricalRetirementKeepsPriorProofAcrossFutureClosureAndResyncsLostReply(t *testing.T) {
	c, p, _ := withClosureHistoricalFixture(t)
	old := juicefsOperationReceipt{OperationID: "jfop_old_bootstrap", Kind: "bootstrap", State: "started", CommandOp: "volume.juicefs_bootstrap", LeaseID: "lease_old", BootstrapFingerprint: strings.Repeat("b", 64), UpdatedAt: time.Now().UTC()}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(old.OperationID), old); err != nil {
		t.Fatal(err)
	}
	oldWrite := juicefsClosureHistoricalWriteJSON
	wrote := false
	juicefsClosureHistoricalWriteJSON = func(path string, value any) error {
		if err := writeJuiceFSJSON(path, value); err != nil {
			return err
		}
		wrote = true
		return errors.New("dir fsync lost after rename")
	}
	t.Cleanup(func() { juicefsClosureHistoricalWriteJSON = oldWrite })
	if err := juicefsRetireClosureHistoricalExecutors(c, p); err == nil || !wrote {
		t.Fatalf("rename-success failure was not surfaced: %v", err)
	}
	retired, err := juicefsReadOperationReplayReceipt(old.OperationID)
	if err != nil || retired.State != "superseded" {
		t.Fatalf("post-rename receipt was not visible: %#v, %v", retired, err)
	}
	juicefsClosureHistoricalWriteJSON = oldWrite
	// A later closure must validate the stored proof that justified retirement,
	// not demand that it be rebound to the new closure tuple.
	future := p
	future.ClosureID, future.IncidentID, future.RecoveryLeaseID = "closure_2", "incident_2", "lease_2"
	if err := writeJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, future.ClosureID), juicefsTransportClosureState{juicefsTransportClosureRequest: future, State: "proved"}); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRetireClosureHistoricalExecutors(c, future); err != nil {
		t.Fatalf("future closure could not resync prior retirement: %v", err)
	}
}

func TestJuiceFSClosureHistoricalRetirementRequiresPhysicalProofBeforeWrite(t *testing.T) {
	c, p, _ := withClosureHistoricalFixture(t)
	old := juicefsOperationReceipt{OperationID: "jfop_old_bootstrap", Kind: "bootstrap", State: "started", CommandOp: "volume.juicefs_bootstrap", LeaseID: "lease_old", BootstrapFingerprint: strings.Repeat("b", 64), UpdatedAt: time.Now().UTC()}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(old.OperationID), old); err != nil {
		t.Fatal(err)
	}
	oldInventory := juicefsClosureInventory
	juicefsClosureInventory = func(juicefsConfig) error { return errors.New("physical inventory not empty") }
	t.Cleanup(func() { juicefsClosureInventory = oldInventory })
	if err := juicefsRetireClosureHistoricalExecutors(c, p); err == nil {
		t.Fatal("retirement proceeded before physical proof")
	}
	got, err := juicefsReadOperationReplayReceipt(old.OperationID)
	if err != nil || got.State != "started" {
		t.Fatalf("failed proof mutated original receipt: %#v, %v", got, err)
	}
}

func TestJuiceFSTransportClosureProveDoesNotRetireBeforePhysicalInventory(t *testing.T) {
	c, p, _ := withClosureHistoricalFixture(t)
	oldHost, oldConfig, oldIdentity, oldGeneration, oldInventory := hostID, juicefsTransportClosureConfig, juicefsTransportClosureBootstrapIdentity, juicefsTransportClosureRootGeneration, juicefsClosureInventory
	oldIncidents := juicefsRootRecoveryIncidentStateRoot
	hostID, juicefsRootRecoveryIncidentStateRoot = p.SourceHostID, t.TempDir()
	juicefsTransportClosureConfig = func() (juicefsConfig, error) { return c, nil }
	juicefsTransportClosureBootstrapIdentity = func() (juicefsBootstrapIdentity, error) { return juicefsBootstrapIdentity{UUID: c.FilesystemUUID}, nil }
	juicefsTransportClosureRootGeneration = func(juicefsConfig) (string, error) { return "root-generation-1", nil }
	juicefsClosureInventory = func(juicefsConfig) error { return errors.New("physical inventory remains") }
	t.Cleanup(func() {
		hostID, juicefsTransportClosureConfig, juicefsTransportClosureBootstrapIdentity, juicefsTransportClosureRootGeneration, juicefsClosureInventory, juicefsRootRecoveryIncidentStateRoot = oldHost, oldConfig, oldIdentity, oldGeneration, oldInventory, oldIncidents
	})
	if err := writeJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(p.IncidentID), juicefsRootRecoveryIncidentState{IncidentID: p.IncidentID, PreviousRootGeneration: p.PreviousRootGeneration, RootGeneration: p.RootGeneration, AgentGeneration: p.AgentGeneration, State: "required", UpdatedAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	old := juicefsOperationReceipt{OperationID: "jfop_old_bootstrap", Kind: "bootstrap", State: "started", CommandOp: "volume.juicefs_bootstrap", LeaseID: "lease_old", BootstrapFingerprint: strings.Repeat("b", 64), UpdatedAt: time.Now().UTC()}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(old.OperationID), old); err != nil {
		t.Fatal(err)
	}
	p.Action, p.FleetDigest, p.OperationID = "prove", strings.Repeat("c", 64), "closure_prove_1"
	if _, err := juicefsTransportClosure(p); err == nil {
		t.Fatal("prove accepted failed physical inventory")
	}
	got, err := juicefsReadOperationReplayReceipt(old.OperationID)
	if err != nil || got.State != "started" {
		t.Fatalf("real prove mutated before inventory: %#v, %v", got, err)
	}
}

func TestJuiceFSTransportClosureProveResyncsRetirementAfterLaterJournalFailure(t *testing.T) {
	c, p, _ := withClosureHistoricalFixture(t)
	oldHost, oldConfig, oldIdentity, oldGeneration, oldInventory, oldCheck := hostID, juicefsTransportClosureConfig, juicefsTransportClosureBootstrapIdentity, juicefsTransportClosureRootGeneration, juicefsClosureInventory, juicefsClosureLocalJournalCheck
	oldIncidents, oldAdmissionRoot := juicefsRootRecoveryIncidentStateRoot, juicefsClosureAdmissionRoot
	hostID, juicefsRootRecoveryIncidentStateRoot, juicefsClosureAdmissionRoot = p.SourceHostID, t.TempDir(), t.TempDir()
	juicefsTransportClosureConfig = func() (juicefsConfig, error) { return c, nil }
	juicefsTransportClosureBootstrapIdentity = func() (juicefsBootstrapIdentity, error) { return juicefsBootstrapIdentity{UUID: c.FilesystemUUID}, nil }
	juicefsTransportClosureRootGeneration = func(juicefsConfig) (string, error) { return "root-generation-1", nil }
	juicefsClosureInventory = func(juicefsConfig) error { return nil }
	juicefsClosureLocalJournalCheck = func(juicefsTransportClosureRequest) error { return errors.New("later local journal validation failed") }
	juicefsClosureAdmission.Lock()
	oldClosed, oldActive := juicefsClosureAdmission.closed, juicefsClosureAdmission.active
	juicefsClosureAdmission.closed, juicefsClosureAdmission.active = false, 0
	juicefsClosureAdmission.Unlock()
	t.Cleanup(func() {
		hostID, juicefsTransportClosureConfig, juicefsTransportClosureBootstrapIdentity, juicefsTransportClosureRootGeneration, juicefsClosureInventory, juicefsClosureLocalJournalCheck = oldHost, oldConfig, oldIdentity, oldGeneration, oldInventory, oldCheck
		juicefsRootRecoveryIncidentStateRoot, juicefsClosureAdmissionRoot = oldIncidents, oldAdmissionRoot
		juicefsClosureAdmission.Lock()
		juicefsClosureAdmission.closed, juicefsClosureAdmission.active = oldClosed, oldActive
		juicefsClosureAdmission.Unlock()
	})
	p.Action, p.FleetDigest, p.OperationID = "prove", strings.Repeat("c", 64), "closure_prove_1"
	if err := writeJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, p.ClosureID), juicefsTransportClosureState{juicefsTransportClosureRequest: p, State: "started"}); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(p.IncidentID), juicefsRootRecoveryIncidentState{IncidentID: p.IncidentID, PreviousRootGeneration: p.PreviousRootGeneration, RootGeneration: p.RootGeneration, AgentGeneration: p.AgentGeneration, State: "required", UpdatedAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	old := juicefsOperationReceipt{OperationID: "jfop_old_bootstrap", Kind: "bootstrap", State: "started", CommandOp: "volume.juicefs_bootstrap", LeaseID: "lease_old", BootstrapFingerprint: strings.Repeat("b", 64), UpdatedAt: time.Now().UTC()}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(old.OperationID), old); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsTransportClosure(p); err == nil {
		t.Fatal("later journal failure did not stop proof")
	}
	got, err := juicefsReadOperationReplayReceipt(old.OperationID)
	if err != nil || got.State != "superseded" {
		t.Fatalf("first retirement was not durable before later failure: %#v, %v", got, err)
	}
	juicefsTransportClosureActive = nil // restart loses only volatile proof pointer
	juicefsClosureLocalJournalCheck = func(juicefsTransportClosureRequest) error { return nil }
	tampered := got
	tampered.Supersession = &juicefsOperationSupersession{}
	*tampered.Supersession = *got.Supersession
	tampered.Supersession.ProofDigest = strings.Repeat("f", 64)
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(old.OperationID), tampered); err != nil {
		t.Fatal(err)
	}
	tamperedBytes, err := os.ReadFile(juicefsOperationReceiptPath(old.OperationID))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsTransportClosure(p); err == nil {
		t.Fatal("digest-tampered partial retirement completed")
	}
	afterReject, err := os.ReadFile(juicefsOperationReceiptPath(old.OperationID))
	if err != nil || string(afterReject) != string(tamperedBytes) {
		t.Fatalf("rejected partial retry rewrote receipt: %v", err)
	}
	var closure juicefsTransportClosureState
	if err := readJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, p.ClosureID), &closure); err != nil || closure.State != "started" {
		t.Fatalf("rejected partial retry completed closure: %#v, %v", closure, err)
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(old.OperationID), got); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsTransportClosure(p); err != nil {
		t.Fatalf("exact started retry could not resync retirement: %v", err)
	}
}

func TestJuiceFSClosureHistoricalRetirementRejectsCurrentOwnerAndUnknownKind(t *testing.T) {
	c, p, _ := withClosureHistoricalFixture(t)
	current, err := juicefsReadOperationReplayReceipt("jfop_current_bootstrap")
	if err != nil {
		t.Fatal(err)
	}
	current.State, current.Result = "started", nil
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(current.OperationID), current); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRetireClosureHistoricalExecutors(c, p); err == nil {
		t.Fatal("current bootstrap owner was retired")
	}
	current.State, current.Result = "succeeded", map[string]any{"filesystemUuid": c.FilesystemUUID, "bootstrapConfigFingerprint": current.BootstrapFingerprint, "configFingerprint": p.NamespaceFingerprint}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(current.OperationID), current); err != nil {
		t.Fatal(err)
	}
	unknown := juicefsOperationReceipt{OperationID: "jfop_unknown", Kind: "delete", State: "started", CommandOp: "volume.juicefs_delete", UpdatedAt: time.Now().UTC()}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(unknown.OperationID), unknown); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRetireClosureHistoricalExecutors(c, p); err == nil || !strings.Contains(err.Error(), "unsupported") {
		t.Fatalf("unknown unresolved kind was accepted: %v", err)
	}
}

func TestJuiceFSClosureHistoricalExecutorExclusionRefusesRetirementWhileCommandActive(t *testing.T) {
	c, p, _ := withClosureHistoricalFixture(t)
	unlock := juicefsClosureHistoricalExecutorLock("volume.juicefs_join")
	defer unlock()
	if err := juicefsRetireClosureHistoricalExecutors(c, p); err == nil || !strings.Contains(err.Error(), "executor is active") {
		t.Fatalf("active executor did not block retirement: %v", err)
	}
}

func TestJuiceFSClosureHistoricalRetirementRequiresExactTerminalAttachment(t *testing.T) {
	c, p, _ := withClosureHistoricalFixture(t)
	oldRoot, oldScopes, oldGone, oldMount, oldAbsent := juicefsAttachmentRoot, juicefsAttachmentScopes, juicefsAttachmentScopeGone, juicefsAttachmentExportMountState, juicefsClosureSandboxAbsent
	juicefsAttachmentRoot = t.TempDir()
	juicefsAttachmentScopes = func(string) ([]string, error) { return nil, nil }
	juicefsAttachmentScopeGone = func(string) (bool, sharedVolumeSystemdScopeState, error) {
		return true, sharedVolumeSystemdScopeState{}, nil
	}
	juicefsAttachmentExportMountState = func(string) (string, string, bool, error) { return "", "", false, nil }
	juicefsClosureSandboxAbsent = func(string) bool { return true }
	t.Cleanup(func() {
		juicefsAttachmentRoot, juicefsAttachmentScopes, juicefsAttachmentScopeGone, juicefsAttachmentExportMountState, juicefsClosureSandboxAbsent = oldRoot, oldScopes, oldGone, oldMount, oldAbsent
	})
	r := juicefsOperationReceipt{OperationID: "jfop_old_attach", Kind: "attach", State: "started", CommandOp: "volume.juicefs_attach", AttachmentID: "att_terminal", VolumeID: "vol_terminal", OrganizationID: "org_terminal", SandboxID: "sbx_terminal", MountPath: "/data", Mode: "rw", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "1", AttachEpoch: 1, UpdatedAt: time.Now().UTC()}
	state := juicefsAttachmentState{Meta: juicefsAttachmentMeta{AttachmentID: r.AttachmentID, VolumeID: r.VolumeID, OrganizationID: r.OrganizationID, SandboxID: r.SandboxID, MountPath: r.MountPath, Mode: r.Mode, NamespaceFingerprint: r.NamespaceFingerprint, VolumeGeneration: r.VolumeGeneration, AttachEpoch: r.AttachEpoch, OperationID: r.OperationID}, Generation: 1, RecoveryState: "detached"}
	if err := writeJuiceFSJSON(juicefsAttachmentStatePath(r.AttachmentID), state); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRetireClosureHistoricalExecutors(c, p); err != nil {
		t.Fatal(err)
	}
	got, err := juicefsReadOperationReplayReceipt(r.OperationID)
	if err != nil || got.State != "superseded" {
		t.Fatalf("terminal attachment was not retired: %#v, %v", got, err)
	}
	// Recreate the original incomplete receipt and demonstrate that a live
	// guest witness remains a blocker rather than being inferred absent.
	r.OperationID = "jfop_live_attach"
	state.Meta.OperationID = r.OperationID
	if err := writeJuiceFSJSON(juicefsAttachmentStatePath(r.AttachmentID), state); err != nil {
		t.Fatal(err)
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	juicefsClosureSandboxAbsent = func(string) bool { return false }
	if err := juicefsRetireClosureHistoricalExecutors(c, p); err == nil {
		t.Fatal("live attachment was retired")
	}
}

func TestJuiceFSClosureExcludesOnlyAbsentDifferentNamespaceConservativeInit(t *testing.T) {
	c, p, _ := withClosureHistoricalFixture(t)
	oldQuotaRoot, oldConfig, oldGeneration, oldInventory := juicefsQuotaRecoveryStateRoot, juicefsClosureCanonicalConfig, juicefsClosureRootGeneration, juicefsClosureInventory
	juicefsQuotaRecoveryStateRoot = t.TempDir()
	juicefsClosureCanonicalConfig = func() (juicefsConfig, error) { return c, nil }
	juicefsClosureRootGeneration = func(juicefsConfig) (string, error) { return "root-generation-1", nil }
	juicefsClosureInventory = func(juicefsConfig) error { return nil }
	juicefsClosureAdmission.Lock()
	oldClosed := juicefsClosureAdmission.closed
	juicefsClosureAdmission.closed = true
	juicefsClosureAdmission.Unlock()
	t.Cleanup(func() {
		juicefsQuotaRecoveryStateRoot, juicefsClosureCanonicalConfig, juicefsClosureRootGeneration, juicefsClosureInventory = oldQuotaRoot, oldConfig, oldGeneration, oldInventory
		juicefsClosureAdmission.Lock()
		juicefsClosureAdmission.closed = oldClosed
		juicefsClosureAdmission.Unlock()
	})
	init := juicefsRootRecoveryConservativeInitRequest{
		OperationID: "jfop_old_conservative", IncidentID: "incident_old", PreviousRootGeneration: "1", RootGeneration: "2", AgentGeneration: "agent_old",
		VolumeID: "vol_old", OrganizationID: "org_old", NamespaceFingerprint: strings.Repeat("f", 64), VolumeGeneration: "1",
		QuotaBytes: 1 << 30, InodeQuota: 1, QuotaRepairLeaseID: "lease_old",
	}
	payload, err := json.Marshal(init)
	if err != nil {
		t.Fatal(err)
	}
	if err := juicefsPersistOperationIntent("volume.juicefs_root_recovery_conservative_init", payload); err != nil {
		t.Fatal(err)
	}
	r, err := juicefsReadOperationReplayReceipt(init.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	if !juicefsClosureExcludeUnrelatedConservativeInit(p, r) {
		t.Fatal("absent, different-namespace conservative init remained a blocker")
	}
	if after, err := juicefsReadOperationReplayReceipt(r.OperationID); err != nil || after.State != "started" || after.NamespaceFingerprint != r.NamespaceFingerprint {
		t.Fatalf("reader exclusion mutated historical receipt: %#v, %v", after, err)
	}
	if err := writeJuiceFSJSON(juicefsQuotaRecoveryStatePath(r.VolumeID), map[string]any{"present": true}); err != nil {
		t.Fatal(err)
	}
	if juicefsClosureExcludeUnrelatedConservativeInit(p, r) {
		t.Fatal("present quota journal was excluded")
	}
	if err := os.Remove(juicefsQuotaRecoveryStatePath(r.VolumeID)); err != nil {
		t.Fatal(err)
	}
	r.NamespaceFingerprint = p.NamespaceFingerprint
	if juicefsClosureExcludeUnrelatedConservativeInit(p, r) {
		t.Fatal("same-namespace conservative init was excluded")
	}
	r.NamespaceFingerprint = strings.Repeat("f", 64)
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	for name, mutate := range map[string]func(*juicefsOperationReceipt){
		"missing incident":     func(x *juicefsOperationReceipt) { x.QuotaRepairIncidentID = "" },
		"missing lease":        func(x *juicefsOperationReceipt) { x.QuotaRepairLeaseID = "" },
		"missing root epoch":   func(x *juicefsOperationReceipt) { x.PreviousRootGeneration = "" },
		"invalid volume quota": func(x *juicefsOperationReceipt) { x.ProjectQuotaBytes = 0 },
	} {
		t.Run(name, func(t *testing.T) {
			bad := r
			mutate(&bad)
			if err := writeJuiceFSJSON(juicefsOperationReceiptPath(bad.OperationID), bad); err != nil {
				t.Fatal(err)
			}
			if juicefsClosureExcludeUnrelatedConservativeInit(p, bad) {
				t.Fatal("malformed conservative tuple was excluded")
			}
		})
	}
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(r.OperationID), r); err != nil {
		t.Fatal(err)
	}
	payload, err = json.Marshal(map[string]any{"volumeId": r.VolumeID, "operationId": r.OperationID})
	if err != nil {
		t.Fatal(err)
	}
	unlock := juicefsQuotaCommandExecutionLock("volume.juicefs_root_recovery_conservative_init", payload)
	if juicefsClosureExcludeUnrelatedConservativeInit(p, r) {
		unlock()
		t.Fatal("active exact quota executor was excluded")
	}
	unlock()
}

func TestJuiceFSTransportClosureProveExcludesOnlyValidatedAbsentForeignConservativeInit(t *testing.T) {
	c, p, _ := withClosureHistoricalFixture(t)
	oldHost, oldConfig, oldIdentity, oldGeneration, oldInventory := hostID, juicefsTransportClosureConfig, juicefsTransportClosureBootstrapIdentity, juicefsTransportClosureRootGeneration, juicefsClosureInventory
	oldAttachments, oldCheckpoints, oldQuota, oldRoot, oldIncidents := juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot
	oldAdmissionRoot, oldCanonical, oldClosureGeneration, oldCheck, oldActive := juicefsClosureAdmissionRoot, juicefsClosureCanonicalConfig, juicefsClosureRootGeneration, juicefsClosureLocalJournalCheck, juicefsTransportClosureActive
	juicefsClosureAdmission.Lock()
	oldClosed, oldAdmissionActive := juicefsClosureAdmission.closed, juicefsClosureAdmission.active
	juicefsClosureAdmission.closed, juicefsClosureAdmission.active = false, 0
	juicefsClosureAdmission.Unlock()
	hostID = p.SourceHostID
	juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot = t.TempDir(), t.TempDir()
	juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot = t.TempDir(), t.TempDir(), t.TempDir()
	juicefsClosureAdmissionRoot = t.TempDir()
	juicefsTransportClosureActive = nil
	juicefsTransportClosureConfig = func() (juicefsConfig, error) { return c, nil }
	juicefsTransportClosureBootstrapIdentity = func() (juicefsBootstrapIdentity, error) { return juicefsBootstrapIdentity{UUID: c.FilesystemUUID}, nil }
	juicefsTransportClosureRootGeneration = func(juicefsConfig) (string, error) { return "root-generation-1", nil }
	juicefsClosureCanonicalConfig = func() (juicefsConfig, error) { return c, nil }
	juicefsClosureRootGeneration = func(juicefsConfig) (string, error) { return "root-generation-1", nil }
	juicefsClosureInventory = func(juicefsConfig) error { return nil }
	juicefsClosureLocalJournalCheck = juicefsClosureLocalJournals
	t.Cleanup(func() {
		hostID, juicefsTransportClosureConfig, juicefsTransportClosureBootstrapIdentity, juicefsTransportClosureRootGeneration, juicefsClosureInventory = oldHost, oldConfig, oldIdentity, oldGeneration, oldInventory
		juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot, juicefsRootRecoveryIncidentStateRoot = oldAttachments, oldCheckpoints, oldQuota, oldRoot, oldIncidents
		juicefsClosureAdmissionRoot, juicefsClosureCanonicalConfig, juicefsClosureRootGeneration, juicefsClosureLocalJournalCheck, juicefsTransportClosureActive = oldAdmissionRoot, oldCanonical, oldClosureGeneration, oldCheck, oldActive
		juicefsClosureAdmission.Lock()
		juicefsClosureAdmission.closed, juicefsClosureAdmission.active = oldClosed, oldAdmissionActive
		juicefsClosureAdmission.Unlock()
	})
	if err := writeJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(p.IncidentID), juicefsRootRecoveryIncidentState{IncidentID: p.IncidentID, PreviousRootGeneration: p.PreviousRootGeneration, RootGeneration: p.RootGeneration, AgentGeneration: p.AgentGeneration, State: "required", UpdatedAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	init := juicefsRootRecoveryConservativeInitRequest{
		OperationID: "jfop_old_conservative", IncidentID: "incident_old", PreviousRootGeneration: "1", RootGeneration: "2", AgentGeneration: "agent_old",
		VolumeID: "vol_old", OrganizationID: "org_old", NamespaceFingerprint: strings.Repeat("f", 64), VolumeGeneration: "1",
		QuotaBytes: 1 << 30, InodeQuota: 1, QuotaRepairLeaseID: "lease_old",
	}
	payload, err := json.Marshal(init)
	if err != nil {
		t.Fatal(err)
	}
	if err := juicefsPersistOperationIntent("volume.juicefs_root_recovery_conservative_init", payload); err != nil {
		t.Fatal(err)
	}
	scratch := leaveJuiceFSWriterScratch(t, juicefsOperationReceiptPath(init.OperationID))
	p.Action, p.FleetDigest, p.OperationID = "prove", strings.Repeat("c", 64), "closure_prove_1"
	if err := writeJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, p.ClosureID), juicefsTransportClosureState{juicefsTransportClosureRequest: p, State: "started", UpdatedAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsTransportClosure(p); err != nil {
		t.Fatalf("real closure prove did not exclude the validated unrelated conservative init: %v", err)
	}
	got, err := juicefsReadOperationReplayReceipt(init.OperationID)
	if err != nil || got.State != "started" || got.Result != nil {
		t.Fatalf("closure exclusion changed original conservative receipt: %#v, %v", got, err)
	}
	var closure juicefsTransportClosureState
	if err := readJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, p.ClosureID), &closure); err != nil || closure.State != "proved" {
		t.Fatalf("real closure prove did not finish: %#v, %v", closure, err)
	}
	if _, err := os.Stat(scratch); err != nil {
		t.Fatalf("retirement scan deleted non-authoritative writer scratch: %v", err)
	}
}
