package main

import (
	"os"
	"reflect"
	"strings"
	"testing"
)

// checkpointAbortFreshAuthority starts with the producer's real Clone/Published
// declaration, but with no abort effect or receipt.
func checkpointAbortFreshAuthority(t *testing.T) (juicefsRecoveryAbsenceState, juicefsRuntimeRecoverAbortRequest) {
	t.Helper()
	s, p, _ := freshAbortCallerFixture(t)
	if err := juicefsValidateFrozenRecoveryAbsence(juicefsConfig{FilesystemUUID: p.FilesystemUUID}, p, true); err != nil {
		t.Fatalf("fresh authority did not pass stored/live validation: %v", err)
	}
	return s, p
}

func checkpointAbortNoPrivateCalls(t *testing.T) (*int, *int) {
	t.Helper()
	oldBridge, oldStatus := juicefsRuntimeRecoverAbortBridge, juicefsRuntimeRecoverAbortStatusControl
	bridgeCalls, statusCalls := 0, 0
	juicefsRuntimeRecoverAbortBridge = func(juicefsConfig, juicefsRuntimeRecoverAbortRequest) (juicefsRuntimeControlResponse, error) {
		bridgeCalls++
		return juicefsRuntimeControlResponse{}, nil
	}
	juicefsRuntimeRecoverAbortStatusControl = func(juicefsConfig, juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
		statusCalls++
		return juicefsRuntimeControlResponse{}, nil
	}
	t.Cleanup(func() {
		juicefsRuntimeRecoverAbortBridge, juicefsRuntimeRecoverAbortStatusControl = oldBridge, oldStatus
	})
	return &bridgeCalls, &statusCalls
}
func checkpointAbortNoFreshReceipt(t *testing.T, p juicefsRuntimeRecoverAbortRequest) {
	t.Helper()
	if _, err := os.Stat(juicefsRuntimeRecoverAbortReceiptPath(p.OperationID)); !os.IsNotExist(err) {
		t.Fatalf("unexpected fresh abort receipt: %v", err)
	}
}

func checkpointAbortIssuedFreshReceipt(t *testing.T, p juicefsRuntimeRecoverAbortRequest) {
	t.Helper()
	r, err := juicefsReadRuntimeRecoverAbortReceipt(p.OperationID)
	if err != nil || !juicefsRuntimeRecoverAbortRequestMatches(r.Request, p) || r.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion || r.State != "started" || !r.Issued {
		t.Fatalf("issued fresh abort receipt=%#v err=%v", r, err)
	}
}
func checkpointAbortAuthorityBytes(t *testing.T, s juicefsRecoveryAbsenceState) []byte {
	t.Helper()
	b, err := os.ReadFile(juicefsRecoveryAbsencePath(s.RoundID, s.Attempt))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestJuiceFSRuntimeRecoverAbortV1ExistingEffectRejectsFullRequestMismatchBeforeRepair(t *testing.T) {
	s, p := checkpointAbortStatusAdversarialFixture(t, "issued")
	writeCheckpointAbortStatusAuthority(t, s)
	before := checkpointAbortAuthorityBytes(t, s)
	statusCalls := checkpointAbortStatusRuntime(t, p, nil)
	oldBridge := juicefsRuntimeRecoverAbortBridge
	bridgeCalls := 0
	juicefsRuntimeRecoverAbortBridge = func(juicefsConfig, juicefsRuntimeRecoverAbortRequest) (juicefsRuntimeControlResponse, error) {
		bridgeCalls++
		return juicefsRuntimeControlResponse{}, nil
	}
	t.Cleanup(func() { juicefsRuntimeRecoverAbortBridge = oldBridge })
	wrong := p
	wrong.RecoveryAbsence = nil
	if _, err := juicefsRuntimeRecoverAbort(wrong); err == nil {
		t.Fatal("issued effect accepted request with omitted recovery absence")
	}
	if bridgeCalls != 0 || *statusCalls != 0 {
		t.Fatalf("mismatch reached private/status repair: bridge=%d status=%d", bridgeCalls, *statusCalls)
	}
	checkpointAbortNoFreshReceipt(t, p)
	if got := checkpointAbortAuthorityBytes(t, s); string(got) != string(before) {
		t.Fatal("mismatch changed durable effect authority")
	}
}

func TestJuiceFSRuntimeRecoverAbortV1AdmittedEffectRejectsEveryFullRequestMismatchBeforeAdmission(t *testing.T) {
	for name, alter := range map[string]func(*juicefsRuntimeRecoverAbortRequest){
		"volume": func(q *juicefsRuntimeRecoverAbortRequest) { q.VolumeID = "volume-other" }, "organization": func(q *juicefsRuntimeRecoverAbortRequest) { q.OrganizationID = "organization-other" },
		"namespace": func(q *juicefsRuntimeRecoverAbortRequest) {
			q.NamespaceFingerprint = strings.Repeat("c", 64)
			q.RecoveryAbsence.NamespaceFingerprint = q.NamespaceFingerprint
		}, "generation": func(q *juicefsRuntimeRecoverAbortRequest) { q.VolumeGeneration = "2" }, "checkpoint": func(q *juicefsRuntimeRecoverAbortRequest) { q.CheckpointLeaseID = "checkpoint-other" },
		"current client": func(q *juicefsRuntimeRecoverAbortRequest) {
			q.ClientGeneration = "123e4567-e89b-12d3-a456-426614174088"
		}, "previous client": func(q *juicefsRuntimeRecoverAbortRequest) {
			q.PreviousClientGeneration = "123e4567-e89b-12d3-a456-426614174077"
		},
		"filesystem": func(q *juicefsRuntimeRecoverAbortRequest) {
			q.FilesystemUUID = "123e4567-e89b-12d3-a456-426614174066"
			q.RecoveryAbsence.FilesystemUUID = q.FilesystemUUID
		}, "recovery operation": func(q *juicefsRuntimeRecoverAbortRequest) { q.RecoveryOperationID = "op_effect_other" },
		"incident": func(q *juicefsRuntimeRecoverAbortRequest) {
			q.RecoveryIncidentID = "incident-other"
			q.RecoveryAbsence.LocalIncidentID = q.RecoveryIncidentID
		}, "lease": func(q *juicefsRuntimeRecoverAbortRequest) {
			q.RecoveryLeaseID = "lease-other"
			q.RecoveryAbsence.RecoveryLeaseID = q.RecoveryLeaseID
		},
		"proof": func(q *juicefsRuntimeRecoverAbortRequest) { q.RecoveryProofDigest = strings.Repeat("d", 64) }, "absence tuple": func(q *juicefsRuntimeRecoverAbortRequest) { q.RecoveryAbsence.Attempt = "attempt-other" },
	} {
		t.Run(name, func(t *testing.T) {
			s, p := checkpointAbortStatusAdversarialFixture(t, "admitted")
			writeCheckpointAbortStatusAuthority(t, s)
			before := checkpointAbortAuthorityBytes(t, s)
			oldBridge := juicefsRuntimeRecoverAbortBridge
			bridgeCalls := 0
			juicefsRuntimeRecoverAbortBridge = func(juicefsConfig, juicefsRuntimeRecoverAbortRequest) (juicefsRuntimeControlResponse, error) {
				bridgeCalls++
				return juicefsRuntimeControlResponse{}, nil
			}
			t.Cleanup(func() { juicefsRuntimeRecoverAbortBridge = oldBridge })
			wrong := p
			absence := *p.RecoveryAbsence
			wrong.RecoveryAbsence = &absence
			alter(&wrong)
			if err := wrong.validated(); err != nil {
				t.Fatalf("test mismatch was not syntactically valid: %v", err)
			}
			if _, err := juicefsRuntimeRecoverAbort(wrong); err == nil {
				t.Fatal("admitted effect accepted mismatched full request")
			}
			if bridgeCalls != 0 {
				t.Fatalf("mismatch reached private abort: %d", bridgeCalls)
			}
			checkpointAbortNoFreshReceipt(t, p)
			if got := checkpointAbortAuthorityBytes(t, s); string(got) != string(before) {
				t.Fatal("mismatch admitted or rewrote durable effect")
			}
		})
	}
}

func TestJuiceFSRuntimeRecoverAbortV1FreshAdmissionRejectsEveryOperationCollision(t *testing.T) {
	for name, write := range map[string]func(t *testing.T, p juicefsRuntimeRecoverAbortRequest){
		"generic": func(t *testing.T, p juicefsRuntimeRecoverAbortRequest) { writeGenericStatusReceipt(t, p.OperationID) },
		"probe": func(t *testing.T, p juicefsRuntimeRecoverAbortRequest) {
			probe := juicefsRuntimeRecoverProbeRequest{OperationID: p.OperationID}
			if err := probe.validated(); err != nil {
				t.Fatal(err)
			}
			if err := writeJuiceFSJSON(juicefsRuntimeRecoverProbePath(p.OperationID), juicefsRuntimeRecoverProbeReceipt{Request: probe, Result: map[string]any{"operationId": p.OperationID}}); err != nil {
				t.Fatal(err)
			}
		},
		"quota handoff": func(t *testing.T, p juicefsRuntimeRecoverAbortRequest) {
			q := quotaHandoffFixture(t)
			q.OperationID = p.OperationID
			if err := q.validated(); err != nil {
				t.Fatal(err)
			}
			if err := writeJuiceFSJSON(juicefsQuotaHandoffOperationPath(p.OperationID), juicefsQuotaHandoffJournal{Request: q}); err != nil {
				t.Fatal(err)
			}
		},
		"abort": func(t *testing.T, p juicefsRuntimeRecoverAbortRequest) {
			if err := juicefsSaveRuntimeRecoverAbortReceipt(&juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started"}); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			oldProbe := juicefsRuntimeRecoverProbeStateRoot
			juicefsRuntimeRecoverProbeStateRoot = t.TempDir()
			t.Cleanup(func() { juicefsRuntimeRecoverProbeStateRoot = oldProbe })
			s, p := checkpointAbortFreshAuthority(t)
			before := checkpointAbortAuthorityBytes(t, s)
			bridgeCalls, statusCalls := checkpointAbortNoPrivateCalls(t)
			write(t, p)
			if _, err := juicefsRuntimeRecoverAbort(p); err == nil {
				t.Fatal("fresh v1 admission accepted colliding operation")
			}
			if *bridgeCalls != 0 || *statusCalls != 0 {
				t.Fatalf("collision reached private runtime: bridge=%d status=%d", *bridgeCalls, *statusCalls)
			}
			if got := checkpointAbortAuthorityBytes(t, s); string(got) != string(before) {
				t.Fatal("collision reached v1 admission")
			}
		})
	}
}

func TestJuiceFSRuntimeRecoverAbortV1FreshAuthorityMissingOrUnknownOwnerFailsClosed(t *testing.T) {
	for _, unknown := range []bool{false, true} {
		t.Run(map[bool]string{false: "missing", true: "unknown version"}[unknown], func(t *testing.T) {
			s, p := checkpointAbortFreshAuthority(t)
			bridgeCalls, statusCalls := checkpointAbortNoPrivateCalls(t)
			if unknown {
				s.CheckpointAbortEffectVersion = 99
				if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(s.RoundID, s.Attempt), s); err != nil {
					t.Fatal(err)
				}
			} else if err := os.Remove(juicefsRecoveryAbsencePath(s.RoundID, s.Attempt)); err != nil {
				t.Fatal(err)
			}
			if _, err := juicefsRuntimeRecoverAbort(p); err == nil {
				t.Fatal("missing or unknown v1 owner was treated as legacy authority")
			}
			if *bridgeCalls != 0 || *statusCalls != 0 {
				t.Fatalf("bad owner reached private runtime: bridge=%d status=%d", *bridgeCalls, *statusCalls)
			}
			checkpointAbortNoFreshReceipt(t, p)
		})
	}
}

func TestJuiceFSOperationStatusWithResumeExplicitAbortKindRoutesWithGateOff(t *testing.T) {
	s, p := checkpointAbortStatusAdversarialFixture(t, "succeeded")
	writeCheckpointAbortStatusAuthority(t, s)
	durableCheckpointAbort(t, p)
	oldGate := juicefsCheckpointAbortStatusAutomaticDiscovery
	juicefsCheckpointAbortStatusAutomaticDiscovery = false
	t.Cleanup(func() { juicefsCheckpointAbortStatusAutomaticDiscovery = oldGate })
	got, err := juicefsOperationStatusWithResume(juicefsOperationStatusRequest{OperationID: p.OperationID, Kind: "juicefs_runtime_recover_abort"})
	if err != nil || got["aborted"] != true || got["state"] != "succeeded" {
		t.Fatalf("explicit abort status did not route with gate off: %#v err=%v", got, err)
	}
}

func TestJuiceFSRecoveryAbsenceCurrentInventoryVersionSelectorsFailClosed(t *testing.T) {
	s, _ := checkpointAbortFreshAuthority(t)
	if err := juicefsRecoveryAbsenceCurrentInventoryMatches(s); err != nil {
		t.Fatalf("exact frozen v1 authority was not accepted: %v", err)
	}
	legacy := s
	legacy.CheckpointAbortEffectVersion, legacy.CheckpointAbortEffects = 0, nil
	legacy.InventoryDigest = "not-the-current-raw-digest"
	if err := juicefsRecoveryAbsenceCurrentInventoryMatches(legacy); err == nil {
		t.Fatal("legacy v0 accepted a changed raw inventory")
	}
	proved := legacy
	proved.State = "proved"
	if err := juicefsRecoveryAbsenceCurrentInventoryMatches(proved); err == nil {
		t.Fatal("proved authority accepted a changed raw inventory")
	}
	unknown := s
	unknown.CheckpointAbortEffectVersion = 99
	if err := juicefsRecoveryAbsenceCurrentInventoryMatches(unknown); err == nil {
		t.Fatal("unknown effect version did not fail closed")
	}
}

func TestJuiceFSRecoveryAbsenceLiveIncidentRejectsMalformedRawRoots(t *testing.T) {
	raw := func(id, device, fstype string) string { return id + "\x00" + device + "\x00" + fstype }
	p := testRecoveryAbsenceRequest("freeze")
	p.PreviousRootGeneration, p.RootGeneration = "66", "77"
	incident := juicefsRootRecoveryIncidentState{IncidentID: p.LocalIncidentID, State: "required", AgentGeneration: p.AgentGeneration, PreviousRootGeneration: raw("66", "0:1", "fuse.juicefs"), RootGeneration: raw("77", "0:1", "fuse.juicefs")}
	if !juicefsRecoveryAbsenceLiveIncidentMatches(p, incident) {
		t.Fatal("valid public/raw root tuple rejected")
	}
	for name, alter := range map[string]func(*juicefsRecoveryAbsenceRequest, *juicefsRootRecoveryIncidentState){
		"previous": func(q *juicefsRecoveryAbsenceRequest, i *juicefsRootRecoveryIncidentState) {
			q.PreviousRootGeneration, i.PreviousRootGeneration = "0", "\x00bad"
		},
		"current": func(q *juicefsRecoveryAbsenceRequest, i *juicefsRootRecoveryIncidentState) {
			q.RootGeneration, i.RootGeneration = "0", "\x00bad"
		},
	} {
		t.Run(name, func(t *testing.T) {
			request := p
			bad := incident
			alter(&request, &bad)
			if err := request.valid(); err != nil {
				t.Fatalf("zero-id request was not syntactically valid: %v", err)
			}
			if juicefsRecoveryAbsenceLiveIncidentMatches(request, bad) {
				t.Fatal("malformed raw root projected as authority")
			}
		})
	}
}

func TestJuiceFSRuntimeRecoverAbortV1FreshCallerRejectsSamePublicMountWithChangedRawTuple(t *testing.T) {
	s, p, calls := freshAbortCallerFixture(t)
	before, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	mountID := juicefsPublicRootGeneration(s.CurrentRootGeneration)
	changed := mountID + "\x000:999\x00fuse.juicefs"
	if juicefsPublicRootGeneration(changed) != juicefsPublicRootGeneration(s.CurrentRootGeneration) {
		t.Fatal("test raw mount did not retain public mount id")
	}
	oldAbortMount, oldWitnessMount := juicefsRuntimeRecoverAbortMountGeneration, juicefsRootRecoveryWitnessMountGeneration
	juicefsRuntimeRecoverAbortMountGeneration = func(juicefsConfig) (string, error) { return changed, nil }
	juicefsRootRecoveryWitnessMountGeneration = func(juicefsConfig) (string, error) { return changed, nil }
	t.Cleanup(func() {
		juicefsRuntimeRecoverAbortMountGeneration, juicefsRootRecoveryWitnessMountGeneration = oldAbortMount, oldWitnessMount
	})
	if _, err := juicefsRuntimeRecoverAbort(p); err == nil {
		t.Fatal("same public mount id with changed raw tuple was accepted")
	}
	if *calls != 0 {
		t.Fatalf("raw mount mismatch reached private abort: %d", *calls)
	}
	checkpointAbortNoFreshReceipt(t, p)
	after, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(before.Clone, after.Clone) || !reflect.DeepEqual(before.Published, after.Published) {
		t.Fatal("raw mount mismatch changed Clone/Published evidence")
	}
	if len(s.CheckpointAbortEffects) != 0 {
		t.Fatal("fixture started with an effect")
	}
	var stored juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(s.RoundID, s.Attempt), &stored); err != nil {
		t.Fatal(err)
	}
	if len(stored.CheckpointAbortEffects) != 0 {
		t.Fatal("raw mount mismatch admitted an effect")
	}
}

func TestJuiceFSRuntimeRecoverAbortV1FreshCallerMismatchedAckIsUncertainAfterIssue(t *testing.T) {
	s, p, _ := freshAbortCallerFixture(t)
	before, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	calls := 0
	oldBridge := juicefsRuntimeRecoverAbortBridge
	juicefsRuntimeRecoverAbortBridge = func(juicefsConfig, juicefsRuntimeRecoverAbortRequest) (juicefsRuntimeControlResponse, error) {
		calls++
		return juicefsRuntimeControlResponse{RecoveryAbort: &juicefsRuntimeRecoveryAbort{
			PreviousClientGeneration: p.PreviousClientGeneration,
			ClientGeneration:         p.ClientGeneration,
			CheckpointLeaseID:        p.CheckpointLeaseID,
			FilesystemUUID:           p.FilesystemUUID,
			RecoveryOperationID:      p.RecoveryOperationID,
			RecoveryIncidentID:       p.RecoveryIncidentID,
			RecoveryLeaseID:          p.RecoveryLeaseID,
			RecoveryProofDigest:      strings.Repeat("e", 64),
		}}, nil
	}
	t.Cleanup(func() { juicefsRuntimeRecoverAbortBridge = oldBridge })
	if _, err := juicefsRuntimeRecoverAbort(p); err == nil || !juicefsIsPostEffectUncertain(err) {
		t.Fatalf("mismatched acknowledgement err=%v", err)
	}
	if calls != 1 {
		t.Fatalf("bridge calls=%d", calls)
	}
	var stored juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(s.RoundID, s.Attempt), &stored); err != nil {
		t.Fatal(err)
	}
	if stored.CheckpointAbortEffects[p.CheckpointLeaseID+"\x00"+p.PreviousClientGeneration].Stage != "issued" {
		t.Fatal("issued watermark was not retained")
	}
	checkpointAbortIssuedFreshReceipt(t, p)
	after, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	if after.Abort != nil || after.Phase == "aborted" || !reflect.DeepEqual(before.Clone, after.Clone) || !reflect.DeepEqual(before.Published, after.Published) {
		t.Fatal("mismatched acknowledgement rewrote checkpoint outcome")
	}
}

func TestJuiceFSRuntimeRecoverAbortV1FreshCallerFinalWitnessChangeAfterIssuedIsUncertain(t *testing.T) {
	s, p, calls := freshAbortCallerFixture(t)
	before, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	oldWrite, oldMount, oldWitnessMount := juicefsRuntimeRecoverAbortWriteJSON, juicefsRuntimeRecoverAbortMountGeneration, juicefsRootRecoveryWitnessMountGeneration
	triggered := false
	changed := juicefsPublicRootGeneration(s.CurrentRootGeneration) + "\x000:999\x00fuse.juicefs"
	juicefsRuntimeRecoverAbortWriteJSON = func(path string, v any) error {
		if err := oldWrite(path, v); err != nil {
			return err
		}
		if r, ok := v.(juicefsRuntimeRecoverAbortReceipt); ok && r.Request.OperationID == p.OperationID && r.Issued {
			triggered = true
			juicefsRuntimeRecoverAbortMountGeneration = func(juicefsConfig) (string, error) { return changed, nil }
			juicefsRootRecoveryWitnessMountGeneration = func(juicefsConfig) (string, error) { return changed, nil }
		}
		return nil
	}
	t.Cleanup(func() {
		juicefsRuntimeRecoverAbortWriteJSON, juicefsRuntimeRecoverAbortMountGeneration, juicefsRootRecoveryWitnessMountGeneration = oldWrite, oldMount, oldWitnessMount
	})
	if _, err := juicefsRuntimeRecoverAbort(p); err == nil || !juicefsIsPostEffectUncertain(err) {
		t.Fatalf("post-issued witness change err=%v", err)
	}
	if !triggered || *calls != 0 {
		t.Fatalf("triggered=%t bridge=%d", triggered, *calls)
	}
	var stored juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(s.RoundID, s.Attempt), &stored); err != nil {
		t.Fatal(err)
	}
	if stored.CheckpointAbortEffects[p.CheckpointLeaseID+"\x00"+p.PreviousClientGeneration].Stage != "issued" {
		t.Fatal("issued watermark was not retained")
	}
	checkpointAbortIssuedFreshReceipt(t, p)
	after, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		t.Fatal(err)
	}
	if after.Abort != nil || after.Phase == "aborted" || !reflect.DeepEqual(before.Clone, after.Clone) || !reflect.DeepEqual(before.Published, after.Published) {
		t.Fatal("final witness failure rewrote checkpoint outcome")
	}
}
