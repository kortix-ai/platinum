package main

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// The producer makes real Clone and Published evidence. Historical status
// tests may add Abort progress but never fabricate a phase-only checkpoint.
func checkpointAbortStatusAdversarialFixture(t *testing.T, stage string) (juicefsRecoveryAbsenceState, juicefsRuntimeRecoverAbortRequest) {
	t.Helper()
	s, _, p := checkpointAbortEffectProducerAuthority(t)
	s.BootID, s.CurrentAgentGeneration, s.CurrentRootGeneration = "historical-boot", "historical-agent", "historical-root"
	s.PerHostProofDigest = juicefsRecoveryAbsencePerHostProofDigest(s.juicefsRecoveryAbsenceRequest, s.BootID, s.CurrentAgentGeneration, s.CurrentRootGeneration, s.CurrentClientGeneration, s.InventoryDigest)
	fp := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(s.CheckpointDeclarations[0])
	d, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(s, fp, p.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	p.RecoveryProofDigest, p.RecoveryAbsence = d, &s.juicefsRecoveryAbsenceRequest
	s.CheckpointAbortEffects[p.CheckpointLeaseID+"\x00"+p.PreviousClientGeneration] = juicefsRecoveryAbsenceAbortEffect{Request: p, CheckpointFingerprint: fp, FrozenAggregateDigest: s.FrozenAggregateDigest, PerHostProofDigest: s.PerHostProofDigest, Stage: stage}
	return s, p
}

func writeCheckpointAbortStatusAuthority(t *testing.T, s juicefsRecoveryAbsenceState) {
	t.Helper()
	old := juicefsRecoveryAbsenceRoot
	juicefsRecoveryAbsenceRoot = t.TempDir()
	t.Cleanup(func() { juicefsRecoveryAbsenceRoot = old })
	if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(s.RoundID, s.Attempt), s); err != nil {
		t.Fatal(err)
	}
}

func checkpointAbortStatusRuntime(t *testing.T, p juicefsRuntimeRecoverAbortRequest, hook func()) *int {
	t.Helper()
	oldControl := juicefsRuntimeRecoverAbortStatusControl
	oldConfig, oldNamespace, oldProbe, oldNonce := juicefsRuntimeRecoverAbortStatusConfig, juicefsRuntimeRecoverAbortStatusNamespace, juicefsRuntimeRecoverAbortStatusProbe, juicefsRuntimeRecoverAbortStatusNonce
	calls := 0
	juicefsRuntimeRecoverAbortStatusConfig = func() (juicefsConfig, error) { return juicefsConfig{FilesystemUUID: p.FilesystemUUID}, nil }
	juicefsRuntimeRecoverAbortStatusNamespace = func(juicefsConfig, string) error { return nil }
	juicefsRuntimeRecoverAbortStatusProbe = func(juicefsConfig) (juicefsRuntimeControlResponse, error) {
		return juicefsRuntimeControlResponse{FilesystemUUID: p.FilesystemUUID, ClientGeneration: p.ClientGeneration}, nil
	}
	juicefsRuntimeRecoverAbortStatusNonce = func() (string, error) { return strings.Repeat("a", 64), nil }
	juicefsRuntimeRecoverAbortStatusControl = func(_ juicefsConfig, r juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
		calls++
		if r.Action != "status" {
			t.Fatalf("status made private mutation: %#v", r)
		}
		if hook != nil {
			hook()
		}
		return juicefsRuntimeControlResponse{State: "aborted", Aborted: true, RecoveryAbort: &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}}, nil
	}
	t.Cleanup(func() {
		juicefsRuntimeRecoverAbortStatusControl, juicefsRuntimeRecoverAbortStatusConfig, juicefsRuntimeRecoverAbortStatusNamespace, juicefsRuntimeRecoverAbortStatusProbe, juicefsRuntimeRecoverAbortStatusNonce = oldControl, oldConfig, oldNamespace, oldProbe, oldNonce
	})
	return &calls
}

func durableCheckpointAbort(t *testing.T, p juicefsRuntimeRecoverAbortRequest) {
	t.Helper()
	s, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	s.Phase, s.ClientReleased = "aborted", true
	s.Abort = &juicefsRuntimeRecoveryAbort{PreviousClientGeneration: p.PreviousClientGeneration, ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, FilesystemUUID: p.FilesystemUUID, RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest}
	if err := juicefsSaveRuntimeCheckpoint(&s); err != nil {
		t.Fatal(err)
	}
}

func writeGenericStatusReceipt(t *testing.T, id string) {
	t.Helper()
	if err := writeJuiceFSJSON(juicefsOperationReceiptPath(id), juicefsOperationReceipt{OperationID: id, Kind: "test", CommandOp: "volume.juicefs_create", State: "succeeded", Result: map[string]any{"ok": true}}); err != nil {
		t.Fatal(err)
	}
}

func TestJuiceFSCheckpointAbortStatusMissingEffectNeverDowngradesV1Receipt(t *testing.T) {
	s, p := checkpointAbortStatusAdversarialFixture(t, "issued")
	s.CheckpointAbortEffects = map[string]juicefsRecoveryAbsenceAbortEffect{}
	writeCheckpointAbortStatusAuthority(t, s)
	if err := juicefsSaveRuntimeRecoverAbortReceipt(&juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: true, CheckpointAbortEffectVersion: 1}); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsRuntimeRecoverAbortStatus(p.OperationID); err == nil {
		t.Fatal("deleted v1 effect downgraded to legacy authority")
	}
}

func TestJuiceFSCheckpointAbortStatusUnmarkedReceiptMissingV1OwnerRejects(t *testing.T) {
	_, p := checkpointAbortStatusAdversarialFixture(t, "issued")
	p.RecoveryAbsence = &juicefsRecoveryAbsenceRequest{Action: "freeze", RoundID: "missing-round", Attempt: "missing-attempt", OperationID: "absence-op", FleetDigest: "fleet", ParticipantDigest: "participant", ObligationDigest: "obligation", FrozenAggregateDigest: strings.Repeat("a", 64), GlobalIncidentID: "global", LocalIncidentID: p.RecoveryIncidentID, SourceHostID: "host", RecoveryLeaseID: p.RecoveryLeaseID, ExecutingHostID: "host", PreviousRootGeneration: "old", RootGeneration: "new", AgentGeneration: "agent", NamespaceFingerprint: p.NamespaceFingerprint, FilesystemUUID: p.FilesystemUUID}
	if err := juicefsSaveRuntimeRecoverAbortReceipt(&juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsRuntimeRecoverAbortStatus(p.OperationID); err == nil {
		t.Fatal("unmarked receipt with missing v1 owner was treated as legacy")
	}
}

func TestJuiceFSCheckpointAbortStatusRejectsDuplicateOwnerAndGenericCollision(t *testing.T) {
	t.Run("duplicate matching owner", func(t *testing.T) {
		s, p := checkpointAbortStatusAdversarialFixture(t, "issued")
		writeCheckpointAbortStatusAuthority(t, s)
		other := s
		other.RoundID, other.Attempt = "round-other", "attempt-other"
		other.juicefsRecoveryAbsenceRequest.RoundID, other.juicefsRecoveryAbsenceRequest.Attempt = other.RoundID, other.Attempt
		for k, e := range other.CheckpointAbortEffects {
			e.Request.RecoveryAbsence = &other.juicefsRecoveryAbsenceRequest
			other.CheckpointAbortEffects[k] = e
		}
		if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(other.RoundID, other.Attempt), other); err != nil {
			t.Fatal(err)
		}
		if _, _, err := juicefsRuntimeRecoverAbortStatusForOperation(p.OperationID); err == nil {
			t.Fatalf("duplicate owner err=%v", err)
		}
	})
	t.Run("generic and effect same operation", func(t *testing.T) {
		s, p := checkpointAbortStatusAdversarialFixture(t, "admitted")
		writeCheckpointAbortStatusAuthority(t, s)
		writeGenericStatusReceipt(t, p.OperationID)
		if _, err := juicefsRuntimeRecoverAbortStatus(p.OperationID); err == nil {
			t.Fatal("generic receipt collided with effect but explicit abort status succeeded")
		}
	})
}

func TestJuiceFSCheckpointAbortStatusRejectsSymlinkMalformedAndPathMismatch(t *testing.T) {
	for name, alter := range map[string]func(t *testing.T, s juicefsRecoveryAbsenceState){
		"symlink": func(t *testing.T, s juicefsRecoveryAbsenceState) {
			if err := os.Symlink(juicefsRecoveryAbsencePath(s.RoundID, s.Attempt), filepath.Join(juicefsRecoveryAbsenceRoot, "link.json")); err != nil {
				t.Fatal(err)
			}
		},
		"malformed": func(t *testing.T, _ juicefsRecoveryAbsenceState) {
			if err := os.WriteFile(filepath.Join(juicefsRecoveryAbsenceRoot, "bad.json"), []byte("{"), 0o600); err != nil {
				t.Fatal(err)
			}
		},
		"path mismatch": func(t *testing.T, s juicefsRecoveryAbsenceState) {
			s.Attempt = "wrong-attempt"
			if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath("round-7", "attempt-2"), s); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			s, p := checkpointAbortStatusAdversarialFixture(t, "issued")
			writeCheckpointAbortStatusAuthority(t, s)
			alter(t, s)
			if _, err := juicefsRuntimeRecoverAbortStatus(p.OperationID); err == nil {
				t.Fatal("unsafe discovery record accepted")
			}
		})
	}
}

func TestJuiceFSOperationStatusGateOffKeepsValidGenericButExplicitAbortFailsClosed(t *testing.T) {
	s, p := checkpointAbortStatusAdversarialFixture(t, "issued")
	writeCheckpointAbortStatusAuthority(t, s)
	if err := os.WriteFile(filepath.Join(juicefsRecoveryAbsenceRoot, "bad.json"), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	writeGenericStatusReceipt(t, "op_unrelated_generic")
	old := juicefsCheckpointAbortStatusAutomaticDiscovery
	juicefsCheckpointAbortStatusAutomaticDiscovery = false
	t.Cleanup(func() { juicefsCheckpointAbortStatusAutomaticDiscovery = old })
	if got, err := juicefsOperationStatus("op_unrelated_generic"); err != nil || got["state"] != "succeeded" {
		t.Fatalf("gate-off generic=%#v err=%v", got, err)
	}
	if _, err := juicefsRuntimeRecoverAbortStatus(p.OperationID); err == nil {
		t.Fatal("explicit abort ignored malformed unrelated absence record")
	}
}

func TestJuiceFSOperationStatusGateOffRejectsExactAbortAndGenericCollision(t *testing.T) {
	s, p := checkpointAbortStatusAdversarialFixture(t, "issued")
	writeCheckpointAbortStatusAuthority(t, s)
	writeGenericStatusReceipt(t, p.OperationID)
	if err := os.WriteFile(juicefsRuntimeRecoverAbortReceiptPath(p.OperationID), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	old := juicefsCheckpointAbortStatusAutomaticDiscovery
	juicefsCheckpointAbortStatusAutomaticDiscovery = false
	t.Cleanup(func() { juicefsCheckpointAbortStatusAutomaticDiscovery = old })
	if _, err := juicefsOperationStatus(p.OperationID); err == nil {
		t.Fatal("exact malformed abort receipt fell through to generic status")
	}
}

func TestJuiceFSCheckpointAbortStatusHistoricalSuccessRetainsClonePublishedAndFailsAfterDeletion(t *testing.T) {
	s, p := checkpointAbortStatusAdversarialFixture(t, "issued")
	before := s.CheckpointDeclarations[0]
	writeCheckpointAbortStatusAuthority(t, s)
	durableCheckpointAbort(t, p) // historical boot/root are deliberately not consulted.
	calls := checkpointAbortStatusRuntime(t, p, nil)
	old := juicefsCheckpointAbortStatusAutomaticDiscovery
	juicefsCheckpointAbortStatusAutomaticDiscovery = true
	t.Cleanup(func() { juicefsCheckpointAbortStatusAutomaticDiscovery = old })
	got, err := juicefsOperationStatus(p.OperationID)
	if err != nil || got["aborted"] != true || got["state"] != "succeeded" || *calls != 0 {
		t.Fatalf("historical success=%#v err=%v calls=%d", got, err, *calls)
	}
	checkpoint, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(checkpoint.Clone, before.Clone) || !reflect.DeepEqual(checkpoint.Published, before.Published) {
		t.Fatal("historical reconciliation changed retained clone/published evidence")
	}
	// A valid aborted checkpoint is still not historical proof if it erased the
	// immutable producer outcomes; status must retain both Clone and Published.
	checkpoint.Clone, checkpoint.Published = nil, nil
	if err := juicefsSaveRuntimeCheckpoint(&checkpoint); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsRuntimeRecoverAbortStatus(p.OperationID); err == nil {
		t.Fatal("historical status accepted an aborted checkpoint with erased clone/publication outcomes")
	}
	if err := os.Remove(juicefsRuntimeCheckpointPath(p.CheckpointLeaseID)); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsRuntimeRecoverAbortStatus(p.OperationID); err == nil {
		t.Fatal("historical status accepted deleted checkpoint")
	}
}

func TestJuiceFSCheckpointAbortStatusIssuedReceiptPromotionAndObservedRegression(t *testing.T) {
	t.Run("started unissued receipt becomes issued status-only", func(t *testing.T) {
		s, p := checkpointAbortStatusAdversarialFixture(t, "issued")
		writeCheckpointAbortStatusAuthority(t, s)
		if err := juicefsSaveRuntimeRecoverAbortReceipt(&juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: false, CheckpointAbortEffectVersion: 1}); err != nil {
			t.Fatal(err)
		}
		calls := checkpointAbortStatusRuntime(t, p, nil)
		juicefsRuntimeRecoverAbortStatusControl = func(juicefsConfig, juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
			(*calls)++
			return juicefsRuntimeControlResponse{}, errors.New("unavailable")
		}
		if got, err := juicefsRuntimeRecoverAbortStatus(p.OperationID); err != nil || got["issued"] != true || got["aborted"] != false || *calls != 1 {
			t.Fatalf("issued reconciliation=%#v err=%v calls=%d", got, err, *calls)
		}
	})
	t.Run("owner cannot regress during runtime status", func(t *testing.T) {
		s, p := checkpointAbortStatusAdversarialFixture(t, "issued")
		writeCheckpointAbortStatusAuthority(t, s)
		calls := checkpointAbortStatusRuntime(t, p, func() {
			var current juicefsRecoveryAbsenceState
			if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(s.RoundID, s.Attempt), &current); err != nil {
				t.Fatal(err)
			}
			for k, e := range current.CheckpointAbortEffects {
				e.Stage = "admitted"
				current.CheckpointAbortEffects[k] = e
			}
			if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(s.RoundID, s.Attempt), current); err != nil {
				t.Fatal(err)
			}
		})
		if _, err := juicefsRuntimeRecoverAbortStatus(p.OperationID); err == nil || *calls != 1 {
			t.Fatalf("status accepted observed stage regression calls=%d err=%v", *calls, err)
		}
	})
}
