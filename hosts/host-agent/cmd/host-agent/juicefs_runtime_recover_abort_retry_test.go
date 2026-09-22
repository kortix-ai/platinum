package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func retryAssertIssuedUnchanged(t *testing.T, p juicefsRuntimeRecoverAbortRequest) {
	t.Helper()
	var s juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(p.RecoveryAbsence.RoundID, p.RecoveryAbsence.Attempt), &s); err != nil {
		t.Fatal(err)
	}
	e, ok := s.CheckpointAbortEffects[p.CheckpointLeaseID+"\x00"+p.PreviousClientGeneration]
	if !ok || e.Stage != "issued" || !juicefsRuntimeRecoverAbortRequestMatches(e.Request, p) {
		t.Fatalf("issued authority changed: %#v", e)
	}
}

// This changes only the durable historical boot identity and recomputes every
// stored v1 binding. Discovery must still succeed; the retry is refused later
// by the live /proc boot comparison, rather than by malformed fixture state.
func retrySetCoherentHistoricalBoot(t *testing.T, p *juicefsRuntimeRecoverAbortRequest) {
	t.Helper()
	var s juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(p.RecoveryAbsence.RoundID, p.RecoveryAbsence.Attempt), &s); err != nil {
		t.Fatal(err)
	}
	s.BootID = "different-historical-boot"
	s.PerHostProofDigest = juicefsRecoveryAbsencePerHostProofDigest(s.juicefsRecoveryAbsenceRequest, s.BootID, s.CurrentAgentGeneration, s.CurrentRootGeneration, s.CurrentClientGeneration, s.InventoryDigest)
	key := p.CheckpointLeaseID + "\x00" + p.PreviousClientGeneration
	e := s.CheckpointAbortEffects[key]
	fingerprint := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(s.CheckpointDeclarations[0])
	digest, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(s, fingerprint, p.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	p.RecoveryProofDigest = digest
	e.Request, e.PerHostProofDigest = *p, s.PerHostProofDigest
	s.CheckpointAbortEffects[key] = e
	if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(s.RoundID, s.Attempt), s); err != nil {
		t.Fatal(err)
	}
	// The issued receipt is not raw inventory, but it is part of the v1
	// authority binding and must carry the same recomputed request.
	if err := juicefsSaveRuntimeRecoverAbortReceipt(&juicefsRuntimeRecoverAbortReceipt{Request: *p, State: "started", Issued: true, CheckpointAbortEffectVersion: juicefsRecoveryAbsenceCheckpointAbortEffectVersion}); err != nil {
		t.Fatal(err)
	}
	if authority, found, err := juicefsRecoveryAbsenceCheckpointAbortStatusDiscover(p.OperationID); err != nil || !found || !juicefsRuntimeRecoverAbortRequestMatches(authority.Effect.Request, *p) {
		t.Fatalf("coherent boot authority discovery found=%t err=%v authority=%#v", found, err, authority)
	}
}

// retryIssuedAuthority is deliberately produced by the fresh-v1 fixture and
// then stopped at the issued boundary. It retains actual checkpoint Clone and
// Published evidence; tests do not manufacture phase-only checkpoint states.
func retryIssuedAuthority(t *testing.T) (juicefsRecoveryAbsenceState, juicefsRuntimeRecoverAbortRequest, *int) {
	t.Helper()
	s, p, bridgeCalls := freshAbortCallerFixture(t)
	if err := juicefsRuntimeRecoverAbortV1AdmitAndIssueLocked(p); err != nil {
		t.Fatal(err)
	}
	oldConfig, oldNamespace, oldProbe, oldNonce, oldControl, oldRetryControl := juicefsRuntimeRecoverAbortStatusConfig, juicefsRuntimeRecoverAbortStatusNamespace, juicefsRuntimeRecoverAbortStatusProbe, juicefsRuntimeRecoverAbortStatusNonce, juicefsRuntimeRecoverAbortStatusControl, juicefsRuntimeRecoverAbortRetryStatusControl
	juicefsRuntimeRecoverAbortStatusConfig = func() (juicefsConfig, error) { return juicefsConfig{FilesystemUUID: p.FilesystemUUID}, nil }
	juicefsRuntimeRecoverAbortStatusNamespace = func(juicefsConfig, string) error { return nil }
	juicefsRuntimeRecoverAbortStatusProbe = func(juicefsConfig) (juicefsRuntimeControlResponse, error) {
		return juicefsRuntimeControlResponse{FilesystemUUID: p.FilesystemUUID, ClientGeneration: p.ClientGeneration, RuntimeABI: juicefsRuntimeControlABI, ClientPID: 1}, nil
	}
	juicefsRuntimeRecoverAbortStatusNonce = func() (string, error) { return strings.Repeat("a", 64), nil }
	// This is a validated healthy pending result, not an attestation. It proves
	// only the unresolved issued boundary, so the explicit retry is what bridges.
	juicefsRuntimeRecoverAbortStatusControl = func(_ juicefsConfig, r juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
		return juicefsRuntimeControlResponse{ProtocolVersion: 1, RuntimeABI: juicefsRuntimeControlABI, RuntimeVersion: "test", SourceCommit: juicefsRuntimeSourceCommit, ClientGeneration: p.ClientGeneration, ClientPID: 1, FilesystemUUID: p.FilesystemUUID, CheckpointLeaseID: p.CheckpointLeaseID, Nonce: r.Nonce, State: "sealing", Sealed: true, RecoveryRequired: true}, nil
	}
	juicefsRuntimeRecoverAbortRetryStatusControl = juicefsRuntimeRecoverAbortStatusControl
	t.Cleanup(func() {
		juicefsRuntimeRecoverAbortStatusConfig, juicefsRuntimeRecoverAbortStatusNamespace, juicefsRuntimeRecoverAbortStatusProbe, juicefsRuntimeRecoverAbortStatusNonce, juicefsRuntimeRecoverAbortStatusControl = oldConfig, oldNamespace, oldProbe, oldNonce, oldControl
		juicefsRuntimeRecoverAbortRetryStatusControl = oldRetryControl
	})
	return s, p, bridgeCalls
}

func TestJuiceFSRuntimeRecoverAbortRetryBridgesIssuedSameWitnessOnce(t *testing.T) {
	_, p, calls := retryIssuedAuthority(t)
	got, err := juicefsRuntimeRecoverAbortRetry(p)
	if err != nil || got["aborted"] != true || *calls != 1 {
		t.Fatalf("retry=%#v err=%v bridge=%d", got, err, *calls)
	}
	r, err := juicefsReadRuntimeRecoverAbortReceipt(p.OperationID)
	if err != nil || r.State != "succeeded" || !r.Issued || r.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion {
		t.Fatalf("receipt=%#v err=%v", r, err)
	}
}

func TestJuiceFSRuntimeRecoverAbortRetryRepairsMissingIssuedReceiptThenBridges(t *testing.T) {
	_, p, calls := retryIssuedAuthority(t)
	if err := os.Remove(juicefsRuntimeRecoverAbortReceiptPath(p.OperationID)); err != nil {
		t.Fatal(err)
	}
	got, err := juicefsRuntimeRecoverAbortRetry(p)
	if err != nil || got["aborted"] != true || *calls != 1 {
		t.Fatalf("retry=%#v err=%v bridge=%d", got, err, *calls)
	}
	r, err := juicefsReadRuntimeRecoverAbortReceipt(p.OperationID)
	if err != nil || r.State != "succeeded" || !r.Issued {
		t.Fatalf("repaired receipt=%#v err=%v", r, err)
	}
}

func TestJuiceFSRuntimeRecoverAbortRetryReturnsExactStatusSuccessWithoutBridge(t *testing.T) {
	_, p, calls := retryIssuedAuthority(t)
	durableCheckpointAbort(t, p)
	got, err := juicefsRuntimeRecoverAbortRetry(p)
	if err != nil || got["aborted"] != true || *calls != 0 {
		t.Fatalf("retry=%#v err=%v bridge=%d", got, err, *calls)
	}
}

func TestJuiceFSRuntimeRecoverAbortRetryReturnsDurableSuccessAfterWitnessChanges(t *testing.T) {
	s, p, calls := retryIssuedAuthority(t)
	durableCheckpointAbort(t, p)
	changed := juicefsPublicRootGeneration(s.CurrentRootGeneration) + "\x000:999\x00fuse.juicefs"
	oldAbortMount, oldWitnessMount := juicefsRuntimeRecoverAbortMountGeneration, juicefsRootRecoveryWitnessMountGeneration
	juicefsRuntimeRecoverAbortMountGeneration = func(juicefsConfig) (string, error) { return changed, nil }
	juicefsRootRecoveryWitnessMountGeneration = func(juicefsConfig) (string, error) { return changed, nil }
	t.Cleanup(func() {
		juicefsRuntimeRecoverAbortMountGeneration, juicefsRootRecoveryWitnessMountGeneration = oldAbortMount, oldWitnessMount
	})
	got, err := juicefsRuntimeRecoverAbortRetry(p)
	if err != nil || got["aborted"] != true || *calls != 0 {
		t.Fatalf("durable retry=%#v err=%v bridge=%d", got, err, *calls)
	}
}

func TestJuiceFSRuntimeRecoverAbortRetryRejectsChangedRequestBeforeStatusOrBridge(t *testing.T) {
	_, p, calls := retryIssuedAuthority(t)
	p.VolumeGeneration = "changed-generation"
	if err := p.validated(); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsRuntimeRecoverAbortRetry(p); err == nil || *calls != 0 {
		t.Fatalf("changed request err=%v bridge=%d", err, *calls)
	}
}

func TestJuiceFSRuntimeRecoverAbortRetryPreservesUncertaintyOnChangedWitness(t *testing.T) {
	s, p, calls := retryIssuedAuthority(t)
	changed := juicefsPublicRootGeneration(s.CurrentRootGeneration) + "\x000:999\x00fuse.juicefs"
	oldAbortMount, oldWitnessMount := juicefsRuntimeRecoverAbortMountGeneration, juicefsRootRecoveryWitnessMountGeneration
	juicefsRuntimeRecoverAbortMountGeneration = func(juicefsConfig) (string, error) { return changed, nil }
	juicefsRootRecoveryWitnessMountGeneration = func(juicefsConfig) (string, error) { return changed, nil }
	t.Cleanup(func() {
		juicefsRuntimeRecoverAbortMountGeneration, juicefsRootRecoveryWitnessMountGeneration = oldAbortMount, oldWitnessMount
	})
	if _, err := juicefsRuntimeRecoverAbortRetry(p); err == nil || !juicefsIsPostEffectUncertain(err) || *calls != 0 {
		t.Fatalf("changed witness err=%v bridge=%d", err, *calls)
	}
}

func TestJuiceFSRuntimeRecoverAbortRetryLiveAuthorityRefusalsAreUncertain(t *testing.T) {
	for name, alter := range map[string]func(*testing.T, *juicefsRuntimeRecoverAbortRequest){
		"coherent changed boot": func(t *testing.T, p *juicefsRuntimeRecoverAbortRequest) {
			retrySetCoherentHistoricalBoot(t, p)
		},
		"changed agent": func(t *testing.T, _ *juicefsRuntimeRecoverAbortRequest) {
			old := juicefsAgentRecoveryGeneration
			juicefsAgentRecoveryGeneration = old + "-changed"
			t.Cleanup(func() { juicefsAgentRecoveryGeneration = old })
		},
		"changed client after strict status": func(t *testing.T, p *juicefsRuntimeRecoverAbortRequest) {
			old := juicefsRuntimeRecoverAbortClientProbe
			other := p.ClientGeneration[:35] + "0"
			if other == p.ClientGeneration {
				other = p.ClientGeneration[:35] + "1"
			}
			juicefsRuntimeRecoverAbortClientProbe = func(juicefsConfig) (juicefsRuntimeControlResponse, error) {
				return juicefsRuntimeControlResponse{ClientGeneration: other, FilesystemUUID: p.FilesystemUUID}, nil
			}
			t.Cleanup(func() { juicefsRuntimeRecoverAbortClientProbe = old })
		},
		"missing admission owner": func(t *testing.T, p *juicefsRuntimeRecoverAbortRequest) {
			if err := os.Remove(juicefsClosureAdmissionOwnerPath(p.RecoveryAbsence.admissionOwner())); err != nil {
				t.Fatal(err)
			}
		},
		"replaced admission owner": func(t *testing.T, p *juicefsRuntimeRecoverAbortRequest) {
			if err := writeJuiceFSJSON(juicefsClosureAdmissionOwnerPath(p.RecoveryAbsence.admissionOwner()), juicefsClosureAdmissionOwner{Owner: p.RecoveryAbsence.admissionOwner(), Token: "replacement-token"}); err != nil {
				t.Fatal(err)
			}
		},
		"physical presence": func(t *testing.T, _ *juicefsRuntimeRecoverAbortRequest) {
			old := juicefsClosureInventory
			juicefsClosureInventory = func(juicefsConfig) error { return errors.New("physical attachment remains") }
			t.Cleanup(func() { juicefsClosureInventory = old })
		},
	} {
		t.Run(name, func(t *testing.T) {
			_, p, calls := retryIssuedAuthority(t)
			strictCalls := 0
			oldStatus := juicefsRuntimeRecoverAbortRetryStatusControl
			juicefsRuntimeRecoverAbortRetryStatusControl = func(c juicefsConfig, r juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
				strictCalls++
				return oldStatus(c, r)
			}
			t.Cleanup(func() { juicefsRuntimeRecoverAbortRetryStatusControl = oldStatus })
			alter(t, &p)
			if _, err := juicefsRuntimeRecoverAbortRetry(p); err == nil || !juicefsIsPostEffectUncertain(err) || *calls != 0 || strictCalls != 1 {
				t.Fatalf("%s err=%v bridge=%d strictStatus=%d", name, err, *calls, strictCalls)
			}
			retryAssertIssuedUnchanged(t, p)
		})
	}
}

func TestJuiceFSRuntimeRecoverAbortRetryStrictStatusRejectsUncertainOutcomes(t *testing.T) {
	for name, alter := range map[string]func(*juicefsRuntimeControlResponse, *error){
		"control error": func(_ *juicefsRuntimeControlResponse, err *error) { *err = os.ErrDeadlineExceeded },
		"malformed":     func(r *juicefsRuntimeControlResponse, _ *error) { r.Nonce = "wrong" },
		"conflicting abort": func(r *juicefsRuntimeControlResponse, _ *error) {
			r.State, r.Aborted = "aborted", true
		},
		"ordinary open": func(r *juicefsRuntimeControlResponse, _ *error) {
			r.State, r.Sealed, r.RecoveryRequired = "open", false, false
		},
		"released": func(r *juicefsRuntimeControlResponse, _ *error) {
			r.State, r.Sealed, r.RecoveryRequired = "released", false, false
		},
		"contradictory drain": func(r *juicefsRuntimeControlResponse, _ *error) {
			r.Drained = true
		},
		"errno":   func(r *juicefsRuntimeControlResponse, _ *error) { r.Errno = 1 },
		"version": func(r *juicefsRuntimeControlResponse, _ *error) { r.ProtocolVersion = 2 },
		"source":  func(r *juicefsRuntimeControlResponse, _ *error) { r.SourceCommit = "other" },
		"lease":   func(r *juicefsRuntimeControlResponse, _ *error) { r.CheckpointLeaseID = "lease_other" },
	} {
		t.Run(name, func(t *testing.T) {
			_, p, calls := retryIssuedAuthority(t)
			old := juicefsRuntimeRecoverAbortRetryStatusControl
			juicefsRuntimeRecoverAbortRetryStatusControl = func(c juicefsConfig, request juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error) {
				r, err := old(c, request)
				alter(&r, &err)
				return r, err
			}
			t.Cleanup(func() { juicefsRuntimeRecoverAbortRetryStatusControl = old })
			if _, err := juicefsRuntimeRecoverAbortRetry(p); err == nil || !juicefsIsPostEffectUncertain(err) || *calls != 0 {
				t.Fatalf("strict status err=%v bridge=%d", err, *calls)
			}
		})
	}
}

func TestJuiceFSRuntimeRecoverAbortRetryStrictStatusBindsProbeGenerationAndPID(t *testing.T) {
	for name, alter := range map[string]func(juicefsRuntimeRecoverAbortRequest){
		"generation": func(p juicefsRuntimeRecoverAbortRequest) {
			other := p.ClientGeneration[:35] + "0"
			if other == p.ClientGeneration {
				other = p.ClientGeneration[:35] + "1"
			}
			juicefsRuntimeRecoverAbortStatusProbe = func(juicefsConfig) (juicefsRuntimeControlResponse, error) {
				return juicefsRuntimeControlResponse{FilesystemUUID: p.FilesystemUUID, ClientGeneration: other, RuntimeABI: juicefsRuntimeControlABI, ClientPID: 1}, nil
			}
		},
		"pid": func(_ juicefsRuntimeRecoverAbortRequest) {
			old := juicefsRuntimeRecoverAbortStatusProbe
			juicefsRuntimeRecoverAbortStatusProbe = func(c juicefsConfig) (juicefsRuntimeControlResponse, error) {
				r, err := old(c)
				r.ClientPID = 2
				return r, err
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			_, p, calls := retryIssuedAuthority(t)
			alter(p)
			if _, err := juicefsRuntimeRecoverAbortRetry(p); err == nil || !juicefsIsPostEffectUncertain(err) || *calls != 0 {
				t.Fatalf("strict %s err=%v bridge=%d", name, err, *calls)
			}
		})
	}
}

func TestJuiceFSRuntimeRecoverAbortRetryStrictStatusRejectsConfigAndProbeFailures(t *testing.T) {
	for name, install := range map[string]func(*testing.T){
		"config": func(t *testing.T) {
			old := juicefsRuntimeRecoverAbortConfig
			juicefsRuntimeRecoverAbortConfig = func() (juicefsConfig, error) { return juicefsConfig{}, os.ErrDeadlineExceeded }
			t.Cleanup(func() { juicefsRuntimeRecoverAbortConfig = old })
		},
		"probe": func(t *testing.T) {
			old := juicefsRuntimeRecoverAbortStatusProbe
			juicefsRuntimeRecoverAbortStatusProbe = func(juicefsConfig) (juicefsRuntimeControlResponse, error) {
				return juicefsRuntimeControlResponse{}, os.ErrDeadlineExceeded
			}
			t.Cleanup(func() { juicefsRuntimeRecoverAbortStatusProbe = old })
		},
	} {
		t.Run(name, func(t *testing.T) {
			_, p, calls := retryIssuedAuthority(t)
			install(t)
			if _, err := juicefsRuntimeRecoverAbortRetry(p); err == nil || !juicefsIsPostEffectUncertain(err) || *calls != 0 {
				t.Fatalf("strict %s err=%v bridge=%d", name, err, *calls)
			}
		})
	}
}

func TestJuiceFSRuntimeRecoverAbortRetryDiscoveryConflictIsUncertainWithoutBridge(t *testing.T) {
	_, p, calls := retryIssuedAuthority(t)
	writeGenericStatusReceipt(t, p.OperationID)
	if _, err := juicefsRuntimeRecoverAbortRetry(p); err == nil || !juicefsIsPostEffectUncertain(err) || *calls != 0 {
		t.Fatalf("conflicting discovery err=%v bridge=%d", err, *calls)
	}
}

func TestJuiceFSRuntimeRecoverAbortRetryRejectsNonIssuedAuthorityWithoutBridge(t *testing.T) {
	for name, prepare := range map[string]func(*testing.T) juicefsRuntimeRecoverAbortRequest{
		"admitted": func(t *testing.T) juicefsRuntimeRecoverAbortRequest {
			s, p := checkpointAbortStatusAdversarialFixture(t, "admitted")
			writeCheckpointAbortStatusAuthority(t, s)
			return p
		},
		"legacy": func(t *testing.T) juicefsRuntimeRecoverAbortRequest { return runtimeAbortRequest() },
	} {
		t.Run(name, func(t *testing.T) {
			p := prepare(t)
			oldBridge := juicefsRuntimeRecoverAbortBridge
			calls := 0
			juicefsRuntimeRecoverAbortBridge = func(juicefsConfig, juicefsRuntimeRecoverAbortRequest) (juicefsRuntimeControlResponse, error) {
				calls++
				return juicefsRuntimeControlResponse{}, nil
			}
			t.Cleanup(func() { juicefsRuntimeRecoverAbortBridge = oldBridge })
			if _, err := juicefsRuntimeRecoverAbortRetry(p); err == nil || calls != 0 {
				t.Fatalf("%s retry err=%v bridge=%d", name, err, calls)
			}
		})
	}
}

func TestJuiceFSRuntimeRecoverAbortRetryRepairsUnissuedReceiptThenBridges(t *testing.T) {
	_, p, calls := retryIssuedAuthority(t)
	if err := juicefsSaveRuntimeRecoverAbortReceipt(&juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: false, CheckpointAbortEffectVersion: juicefsRecoveryAbsenceCheckpointAbortEffectVersion}); err != nil {
		t.Fatal(err)
	}
	got, err := juicefsRuntimeRecoverAbortRetry(p)
	if err != nil || got["aborted"] != true || *calls != 1 {
		t.Fatalf("unissued receipt retry=%#v err=%v bridge=%d", got, err, *calls)
	}
	r, err := juicefsReadRuntimeRecoverAbortReceipt(p.OperationID)
	if err != nil || r.State != "succeeded" || !r.Issued {
		t.Fatalf("repaired receipt=%#v err=%v", r, err)
	}
}

func TestJuiceFSRuntimeRecoverAbortRetryPinsAdmissionOwnerThroughBridge(t *testing.T) {
	_, p, calls := retryIssuedAuthority(t)
	oldBridge := juicefsRuntimeRecoverAbortBridge
	juicefsRuntimeRecoverAbortBridge = func(c juicefsConfig, request juicefsRuntimeRecoverAbortRequest) (juicefsRuntimeControlResponse, error) {
		if err := juicefsReleaseClosureAdmissionOwner(request.RecoveryAbsence.admissionOwner(), request.RecoveryAbsence.admissionToken()); err == nil {
			t.Fatal("retry bridge observed an unpinned admission owner")
		}
		return oldBridge(c, request)
	}
	t.Cleanup(func() { juicefsRuntimeRecoverAbortBridge = oldBridge })
	if _, err := juicefsRuntimeRecoverAbortRetry(p); err != nil || *calls != 1 {
		t.Fatalf("retry err=%v bridge=%d", err, *calls)
	}
}

func TestJuiceFSRuntimeRecoverAbortRetryDispatchesThroughHostCommand(t *testing.T) {
	_, p, calls := retryIssuedAuthority(t)
	var completion map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/internal/hosts/"+hostID+"/commands/complete" {
			t.Fatalf("completion route %s %s", r.Method, r.URL.Path)
		}
		if err := json.NewDecoder(r.Body).Decode(&completion); err != nil {
			t.Fatal(err)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()
	oldURL := cpURL
	cpURL = server.URL
	t.Cleanup(func() { cpURL = oldURL })
	payload, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	handle(context.Background(), hostCommand{ID: "cmd_runtime_abort_retry", Op: "volume.juicefs_runtime_recover_abort_retry", Payload: payload})
	if *calls != 1 || completion["status"] != "done" {
		t.Fatalf("bridge=%d completion=%#v", *calls, completion)
	}
	result, _ := completion["result"].(map[string]any)
	if result["aborted"] != true {
		t.Fatalf("completion result=%#v", completion)
	}
}

func TestJuiceFSRuntimeRecoverAbortRetryCompletionPersistenceBoundaries(t *testing.T) {
	for _, boundary := range []string{"checkpoint", "succeeded", "succeeded-receipt"} {
		for _, afterWrite := range []bool{false, true} {
			t.Run(boundary+"-afterWrite="+map[bool]string{false: "false", true: "true"}[afterWrite], func(t *testing.T) {
				_, p, calls := retryIssuedAuthority(t)
				injected := freshAbortInstallWriteFault(t, p, boundary, afterWrite)
				if _, err := juicefsRuntimeRecoverAbortRetry(p); err == nil || !juicefsIsPostEffectUncertain(err) || !*injected || *calls != 1 {
					t.Fatalf("first retry err=%v injected=%t bridge=%d", err, *injected, *calls)
				}
				// Re-read durable state through the public retry entrypoint. A
				// completion write which did reach disk must reconcile to success
				// without another bridge; a pre-write checkpoint failure remains an
				// explicitly requested second retry and is never an automatic loop.
				got, err := juicefsRuntimeRecoverAbortRetry(p)
				if err != nil || got["aborted"] != true {
					t.Fatalf("replayed retry=%#v err=%v", got, err)
				}
				if boundary != "checkpoint" || afterWrite {
					if *calls != 1 {
						t.Fatalf("durable completion bridged twice: %d", *calls)
					}
				} else if *calls != 2 {
					t.Fatalf("pre-write checkpoint retry calls=%d", *calls)
				}
			})
		}
	}
}

func TestJuiceFSRuntimeRecoverAbortRetryIsDistinctExplicitDispatch(t *testing.T) {
	src := srcOf(t, "main.go")
	if !strings.Contains(src, `case "volume.juicefs_runtime_recover_abort_retry":`) || !strings.Contains(src, "juicefsRuntimeRecoverAbortRetry(p)") {
		t.Fatal("missing explicit runtime-abort retry dispatch")
	}
	if strings.Contains(srcOf(t, "juicefs_runtime_recover_abort.go"), "juicefsRuntimeRecoverAbortRetry(") {
		t.Fatal("ordinary fresh runtime-abort command must not invoke explicit retry")
	}
}
