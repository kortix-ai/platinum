package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// leaveJuiceFSWriterScratch models SIGKILL after writeJuiceFSJSON has synced
// its unique temp file but before its atomic rename.  It deliberately uses
// the same CreateTemp pattern rather than inventing a permissive .tmp name.
func leaveJuiceFSWriterScratch(t *testing.T, target string) string {
	t.Helper()
	f, err := os.CreateTemp(filepath.Dir(target), filepath.Base(target)+".*.tmp")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.Write([]byte("{interrupted-before-rename")); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	return f.Name()
}

func TestJuiceFSClosureLocalJournalsAcceptsOnlyTerminalAttachmentWithIndependentAbsence(t *testing.T) {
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
	state := juicefsAttachmentState{Meta: juicefsAttachmentMeta{AttachmentID: "att_terminal", VolumeID: "vol_terminal", OrganizationID: "org_terminal", SandboxID: "sbx_terminal", MountPath: "/data", Mode: "rw", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "1", AttachEpoch: 1, OperationID: "op_terminal"}, Generation: 1, RecoveryState: "detached"}
	if err := writeJuiceFSJSON(juicefsAttachmentStatePath(state.Meta.AttachmentID), state); err != nil {
		t.Fatal(err)
	}
	if err := juicefsClosureAttachmentJournals(); err != nil {
		t.Fatalf("terminal receipt with independently absent transport was rejected: %v", err)
	}
	scratch := leaveJuiceFSWriterScratch(t, juicefsAttachmentStatePath(state.Meta.AttachmentID))
	if err := juicefsClosureAttachmentJournals(); err != nil {
		t.Fatalf("SIGKILL writer scratch blocked terminal attachment evidence: %v", err)
	}
	if _, err := os.Stat(scratch); err != nil {
		t.Fatalf("closure deleted non-authoritative writer scratch: %v", err)
	}
	juicefsClosureSandboxAbsent = func(string) bool { return false }
	if err := juicefsClosureAttachmentJournals(); err == nil {
		t.Fatal("terminal receipt without independent guest-absence proof was accepted")
	}
	juicefsClosureSandboxAbsent = func(string) bool { return true }
	state.RecoveryState = "replay_required"
	if err := writeJuiceFSJSON(juicefsAttachmentStatePath(state.Meta.AttachmentID), state); err != nil {
		t.Fatal(err)
	}
	if err := juicefsClosureAttachmentJournals(); err == nil {
		t.Fatal("nonterminal attachment recovery journal was accepted")
	}
	if err := os.WriteFile(filepath.Join(juicefsAttachmentRoot, "att_corrupt.json"), []byte("not-json"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := juicefsClosureAttachmentJournals(); err == nil {
		t.Fatal("corrupt attachment journal was accepted")
	}
}

func closureCheckpointBarrierFixture(t *testing.T) juicefsCheckpointQuiesceState {
	t.Helper()
	oldBarriers, oldOperations, oldDeletions, oldAttachments := juicefsCheckpointQuiesceStateRoot, juicefsOperationStateRoot, juicefsSandboxDeletionStateRoot, juicefsAttachmentRoot
	oldGone, oldScopes, oldMount, oldAbsent := juicefsAttachmentScopeGone, juicefsAttachmentScopes, juicefsAttachmentExportMountState, juicefsCheckpointDeletedSandboxAbsent
	juicefsCheckpointQuiesceStateRoot, juicefsOperationStateRoot, juicefsSandboxDeletionStateRoot, juicefsAttachmentRoot = t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	juicefsAttachmentScopeGone = func(string) (bool, sharedVolumeSystemdScopeState, error) {
		return true, sharedVolumeSystemdScopeState{}, nil
	}
	juicefsAttachmentScopes = func(string) ([]string, error) { return nil, nil }
	juicefsAttachmentExportMountState = func(string) (string, string, bool, error) { return "", "", false, nil }
	juicefsCheckpointDeletedSandboxAbsent = func(string) bool { return true }
	t.Cleanup(func() {
		juicefsCheckpointQuiesceStateRoot, juicefsOperationStateRoot, juicefsSandboxDeletionStateRoot, juicefsAttachmentRoot = oldBarriers, oldOperations, oldDeletions, oldAttachments
		juicefsAttachmentScopeGone, juicefsAttachmentScopes, juicefsAttachmentExportMountState, juicefsCheckpointDeletedSandboxAbsent = oldGone, oldScopes, oldMount, oldAbsent
	})
	state := juicefsCheckpointQuiesceState{
		OperationID: "op_checkpoint_quiesce", ResumeOperationID: "op_checkpoint_resume", CheckpointLeaseID: "lease_checkpoint",
		AttachmentID: "att_checkpoint", VolumeID: "vol_checkpoint", OrganizationID: "org_checkpoint", SandboxID: "sbx_checkpoint",
		MountPath: "/mnt/shared", Subpath: "", Mode: "rw", NamespaceFingerprint: strings.Repeat("a", 64), VolumeGeneration: "7",
		AttachEpoch: 3, State: "resumed", GuestDeleted: true, UpdatedAt: time.Now().UTC(),
	}
	receipt := juicefsOperationReceipt{
		OperationID: state.ResumeOperationID, Kind: "checkpoint_resume", CommandOp: "volume.juicefs_checkpoint_resume", State: "succeeded",
		VolumeID: state.VolumeID, OrganizationID: state.OrganizationID, AttachmentID: state.AttachmentID, SandboxID: state.SandboxID,
		MountPath: state.MountPath, Subpath: state.Subpath, Mode: state.Mode, NamespaceFingerprint: state.NamespaceFingerprint,
		VolumeGeneration: state.VolumeGeneration, AttachEpoch: state.AttachEpoch, CheckpointLeaseID: state.CheckpointLeaseID, QuiesceOperationID: state.OperationID,
		Result: map[string]any{"resumed": true, "attachmentAbsent": true, "attachmentId": state.AttachmentID, "volumeId": state.VolumeID, "volumeGeneration": state.VolumeGeneration, "attachEpoch": state.AttachEpoch, "checkpointLeaseId": state.CheckpointLeaseID},
	}
	if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(state.AttachmentID), state); err != nil {
		t.Fatal(err)
	}
	if err := juicefsWriteOperationReceipt(receipt); err != nil {
		t.Fatal(err)
	}
	if err := juicefsRecordCheckpointSandboxDeletion("cmd_checkpoint_delete", state.SandboxID); err != nil {
		t.Fatal(err)
	}
	return state
}

func TestJuiceFSClosureCheckpointJournalsAcceptsOnlyStableDeletedGuestResumeEvidence(t *testing.T) {
	state := closureCheckpointBarrierFixture(t)
	scratch := leaveJuiceFSWriterScratch(t, juicefsCheckpointQuiesceStatePath(state.AttachmentID))
	if err := juicefsClosureCheckpointJournals(); err != nil {
		t.Fatalf("exact deleted-guest resume barrier was rejected: %v", err)
	}
	if _, err := os.Stat(scratch); err != nil {
		t.Fatalf("closure deleted checkpoint writer scratch: %v", err)
	}
	if _, err := os.Stat(juicefsCheckpointQuiesceStatePath(state.AttachmentID)); err != nil {
		t.Fatal("closure removed checkpoint barrier evidence", err)
	}
	if _, err := os.Stat(juicefsOperationReceiptPath(state.ResumeOperationID)); err != nil {
		t.Fatal("closure removed checkpoint resume receipt", err)
	}
}

func TestJuiceFSClosureLocalJournalsIgnoreOnlyRecognizedWriterScratch(t *testing.T) {
	oldAttachments, oldCheckpoints, oldQuota, oldRoot, oldOperations, oldIncidents := juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot
	juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot = t.TempDir(), t.TempDir()
	juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot = t.TempDir(), t.TempDir(), t.TempDir(), t.TempDir()
	t.Cleanup(func() {
		juicefsAttachmentRoot, juicefsCheckpointQuiesceStateRoot, juicefsQuotaRecoveryStateRoot, juicefsRootRecoveryStateRoot, juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot = oldAttachments, oldCheckpoints, oldQuota, oldRoot, oldOperations, oldIncidents
	})
	p := juicefsTransportClosureRequest{IncidentID: "incident_scratch", PreviousRootGeneration: "1", RootGeneration: "2", AgentGeneration: "agent_scratch"}
	if err := writeJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(p.IncidentID), juicefsRootRecoveryIncidentState{IncidentID: p.IncidentID, PreviousRootGeneration: p.PreviousRootGeneration, RootGeneration: p.RootGeneration, AgentGeneration: p.AgentGeneration, State: "required", UpdatedAt: time.Now().UTC()}); err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{
		juicefsStatePath(juicefsQuotaRecoveryStateRoot, "vol_scratch"),
		juicefsStatePath(juicefsRootRecoveryStateRoot, "root_scratch"),
		juicefsOperationReceiptPath("op_scratch"),
		juicefsRootRecoveryIncidentStatePath("incident_other"),
	} {
		scratch := leaveJuiceFSWriterScratch(t, target)
		if _, err := os.Stat(scratch); err != nil {
			t.Fatal(err)
		}
	}
	if err := juicefsClosureLocalJournals(p); err != nil {
		t.Fatalf("recognized uncommitted writer scratch blocked local closure journals: %v", err)
	}
	if err := os.WriteFile(juicefsOperationReceiptPath("op_corrupt"), []byte("{committed-corrupt"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := juicefsClosureLocalJournals(p); err == nil {
		t.Fatal("malformed committed operation record was accepted as scratch")
	}
	if err := os.Remove(juicefsOperationReceiptPath("op_corrupt")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(juicefsOperationStateRoot, "op_scratch.json.foreign.tmp"), []byte("foreign"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := juicefsClosureLocalJournals(p); err == nil {
		t.Fatal("unknown temporary name was accepted as writer scratch")
	}
	if err := os.Remove(filepath.Join(juicefsOperationStateRoot, "op_scratch.json.foreign.tmp")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/nonexistent", filepath.Join(juicefsOperationStateRoot, "op_symlink.json.1.tmp")); err != nil {
		t.Fatal(err)
	}
	if err := juicefsClosureLocalJournals(p); err == nil {
		t.Fatal("symlink with a writer-scratch name was accepted")
	}
}

func TestJuiceFSClosureCheckpointJournalsRejectsIncompleteOrDriftingEvidence(t *testing.T) {
	for name, alter := range map[string]func(t *testing.T, state juicefsCheckpointQuiesceState){
		"missing tombstone": func(t *testing.T, state juicefsCheckpointQuiesceState) {
			if err := os.Remove(juicefsStatePath(juicefsSandboxDeletionStateRoot, state.SandboxID)); err != nil {
				t.Fatal(err)
			}
		},
		"nonterminal receipt": func(t *testing.T, state juicefsCheckpointQuiesceState) {
			receipt, err := juicefsReadOperationReplayReceipt(state.ResumeOperationID)
			if err != nil {
				t.Fatal(err)
			}
			receipt.State, receipt.Result, receipt.Resolution = "manual_required", nil, "attachment_transport"
			if err := writeJuiceFSJSON(juicefsOperationReceiptPath(receipt.OperationID), receipt); err != nil {
				t.Fatal(err)
			}
		},
		"missing attachment absence": func(t *testing.T, state juicefsCheckpointQuiesceState) {
			receipt, err := juicefsReadOperationReplayReceipt(state.ResumeOperationID)
			if err != nil {
				t.Fatal(err)
			}
			receipt.Result["attachmentAbsent"] = false
			if err := writeJuiceFSJSON(juicefsOperationReceiptPath(receipt.OperationID), receipt); err != nil {
				t.Fatal(err)
			}
		},
		"wrong original quiesce": func(t *testing.T, state juicefsCheckpointQuiesceState) {
			receipt, err := juicefsReadOperationReplayReceipt(state.ResumeOperationID)
			if err != nil {
				t.Fatal(err)
			}
			receipt.QuiesceOperationID = "op_other_quiesce"
			if err := writeJuiceFSJSON(juicefsOperationReceiptPath(receipt.OperationID), receipt); err != nil {
				t.Fatal(err)
			}
		},
		"wrong checkpoint lease": func(t *testing.T, state juicefsCheckpointQuiesceState) {
			receipt, err := juicefsReadOperationReplayReceipt(state.ResumeOperationID)
			if err != nil {
				t.Fatal(err)
			}
			receipt.CheckpointLeaseID = "lease_other_checkpoint"
			if err := writeJuiceFSJSON(juicefsOperationReceiptPath(receipt.OperationID), receipt); err != nil {
				t.Fatal(err)
			}
		},
		"unknown protocol": func(t *testing.T, state juicefsCheckpointQuiesceState) {
			state.Protocol = "future_checkpoint_protocol"
			if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(state.AttachmentID), state); err != nil {
				t.Fatal(err)
			}
		},
		"freezing barrier": func(t *testing.T, state juicefsCheckpointQuiesceState) {
			state.State = "freezing"
			if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(state.AttachmentID), state); err != nil {
				t.Fatal(err)
			}
		},
		"live guest": func(t *testing.T, _ juicefsCheckpointQuiesceState) {
			juicefsCheckpointDeletedSandboxAbsent = func(string) bool { return false }
		},
		"late quiesce": func(t *testing.T, state juicefsCheckpointQuiesceState) {
			calls := 0
			juicefsAttachmentExportMountState = func(string) (string, string, bool, error) {
				calls++
				if calls == 1 {
					state.State = "freezing"
					if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(state.AttachmentID), state); err != nil {
						t.Fatal(err)
					}
				}
				return "", "", false, nil
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			state := closureCheckpointBarrierFixture(t)
			alter(t, state)
			if err := juicefsClosureCheckpointJournals(); err == nil {
				t.Fatal("unsafe checkpoint evidence was accepted")
			}
		})
	}
}
