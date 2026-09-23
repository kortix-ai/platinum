package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSupplementaryClosureAckParserRetainsFalseManifestAndAggregate(t *testing.T) {
	var ack juicefsRootRecoveryIncidentAckRequest
	err := json.Unmarshal([]byte(`{"operationId":"ack_1","incidentId":"incident_1","previousRootGeneration":"1","rootGeneration":"2","agentGeneration":"3","quotaRecoveryManifestComplete":false,"rootTransportRecoveryManifestComplete":false,"gitQuotaRecoveryManifestComplete":false,"quotaRecoveryCount":0,"rootTransportRecoveryCount":0,"gitQuotaRecoveryCount":0,"quotaRecoveryDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","rootTransportRecoveryDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","gitQuotaRecoveryDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","closureId":"closure_1","fleetDigest":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","closureProofDigest":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"}`), &ack)
	if err != nil {
		t.Fatal(err)
	}
	if ack.RootTransportRecoveryManifestComplete || ack.RootTransportRecoveryCount != 0 || ack.ClosureID != "closure_1" || ack.FleetDigest == "" || ack.ClosureProofDigest == "" {
		t.Fatalf("supplementary closure tuple was discarded: %#v", ack)
	}
}

func TestJuiceFSTransportClosureIdentityBindsEveryAuthorityField(t *testing.T) {
	p := juicefsTransportClosureRequest{ClosureID: "closure_1", FleetDigest: "fleet_1", NamespaceFingerprint: "namespace_1", FilesystemUUID: "fs_1", IncidentID: "incident_1", SourceHostID: "source_1", RecoveryLeaseID: "lease_1", PreviousRootGeneration: "1", RootGeneration: "2", AgentGeneration: "agent_1", ProofDigest: "aggregate_1"}
	if !p.identity().matches(p) {
		t.Fatal("identity did not match itself")
	}
	for _, mutate := range []func(*juicefsTransportClosureRequest){
		func(x *juicefsTransportClosureRequest) { x.SourceHostID = "forged_source" }, func(x *juicefsTransportClosureRequest) { x.RecoveryLeaseID = "forged_lease" }, func(x *juicefsTransportClosureRequest) { x.FilesystemUUID = "forged_fs" }, func(x *juicefsTransportClosureRequest) { x.RootGeneration = "3" },
	} {
		q := p
		mutate(&q)
		if p.identity().matches(q) {
			t.Fatal("forged immutable identity accepted")
		}
	}
}

func TestJuiceFSTransportClosureReceiptCarriesAggregateAndPerHostProofSeparately(t *testing.T) {
	s := juicefsTransportClosureState{juicefsTransportClosureRequest: juicefsTransportClosureRequest{ClosureID: "closure_1", FleetDigest: "fleet_1", IncidentID: "incident_1", SourceHostID: "source_1", RecoveryLeaseID: "lease_1", PreviousRootGeneration: "1", RootGeneration: "2", AgentGeneration: "agent_1", FilesystemUUID: "fs_1", ProofDigest: "aggregate_1", PerHostProofDigest: "host_1", BootID: "boot_1", ExecutingHostID: "host_2", CurrentRootHostID: "host_2", LocalMountGeneration: "42", DurableGlobalAdmissionFence: true, FullPhysicalEmptyInventory: true}, State: "proved"}
	m := juicefsClosureReceiptMap(s.receipt(true))
	for _, k := range []string{"sourceIncidentId", "sourceHostId", "sourceRecoveryLeaseId", "sourcePreviousRootGeneration", "sourceRootGeneration", "sourceAgentGeneration", "filesystemUuid", "closureProofDigest", "perHostProofDigest", "bootId", "agentId", "localMountGeneration", "durableGlobalAdmissionFence", "fullPhysicalEmptyInventory", "activeFence"} {
		if _, ok := m[k]; !ok {
			t.Fatalf("receipt omitted %s", k)
		}
	}
	if m["closureProofDigest"] == m["perHostProofDigest"] {
		t.Fatal("aggregate proof was conflated with host proof")
	}
}

func withJuiceFSTransportClosureStatusFixture(t *testing.T) (juicefsConfig, string) {
	t.Helper()
	c := closureHistoricalConfig(t)
	if mountRoot := os.Getenv("PT_JUICEFS_TRANSPORT_CLOSURE_WIRE_MOUNT_ROOT"); mountRoot != "" {
		c.MountRoot = mountRoot
	}
	fingerprint, err := juicefsConfigFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	bootstrapFingerprint, err := juicefsBootstrapFingerprint(c)
	if err != nil {
		t.Fatal(err)
	}
	oldState, oldAdmission, oldHost := juicefsTransportClosureStateRoot, juicefsClosureAdmissionRoot, hostID
	oldConfig, oldBootstrap, oldGeneration, oldInventory, oldBoot := juicefsTransportClosureConfig, juicefsTransportClosureBootstrapIdentity, juicefsTransportClosureRootGeneration, juicefsClosureInventory, juicefsTransportClosureBootID
	juicefsTransportClosureStateRoot, juicefsClosureAdmissionRoot, hostID = t.TempDir(), t.TempDir(), "host_2"
	juicefsTransportClosureConfig = func() (juicefsConfig, error) { return c, nil }
	juicefsTransportClosureBootstrapIdentity = func() (juicefsBootstrapIdentity, error) {
		return juicefsBootstrapIdentity{Name: c.FilesystemName, UUID: c.FilesystemUUID, ConfigFingerprint: bootstrapFingerprint}, nil
	}
	juicefsTransportClosureRootGeneration = func(juicefsConfig) (string, error) { return "7", nil }
	juicefsTransportClosureBootID = func() (string, error) { return "550e8400-e29b-41d4-a716-446655440000", nil }
	juicefsClosureInventory = func(juicefsConfig) error { return nil }
	juicefsTransportClosureActive = nil
	juicefsClosureAdmission.Lock()
	juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins = false, 0, nil
	juicefsClosureAdmission.owners, juicefsClosureAdmission.pending, juicefsClosureAdmission.unresolved = nil, nil, nil
	juicefsClosureAdmission.activity, juicefsClosureAdmission.retirementUncertain, juicefsClosureAdmission.initializedRoot = nil, nil, ""
	juicefsClosureAdmission.Unlock()
	t.Cleanup(func() {
		juicefsTransportClosureStateRoot, juicefsClosureAdmissionRoot, hostID = oldState, oldAdmission, oldHost
		juicefsTransportClosureConfig, juicefsTransportClosureBootstrapIdentity, juicefsTransportClosureRootGeneration, juicefsClosureInventory, juicefsTransportClosureBootID = oldConfig, oldBootstrap, oldGeneration, oldInventory, oldBoot
		juicefsTransportClosureActive = nil
		juicefsClosureAdmission.Lock()
		juicefsClosureAdmission.closed, juicefsClosureAdmission.active, juicefsClosureAdmission.pins = false, 0, nil
		juicefsClosureAdmission.owners, juicefsClosureAdmission.pending, juicefsClosureAdmission.unresolved = nil, nil, nil
		juicefsClosureAdmission.activity, juicefsClosureAdmission.retirementUncertain, juicefsClosureAdmission.initializedRoot = nil, nil, ""
		juicefsClosureAdmission.Unlock()
	})
	return c, fingerprint
}

func TestJuiceFSTransportClosureCapabilityIsIndependentOfClosureReadiness(t *testing.T) {
	c, _ := withJuiceFSTransportClosureStatusFixture(t)
	t.Setenv("PT_JUICEFS_ENVIRONMENT", "development")
	t.Setenv("PT_JUICEFS_VOLUMES_ENABLED", "1")
	body := func() map[string]any { b := map[string]any{}; addJuiceFSVolumeCapability(b); return b }
	assertCapability := func(name string, state *juicefsTransportClosureState, wantV int, wantState any) {
		juicefsTransportClosureMu.Lock()
		juicefsTransportClosureActive = state
		juicefsTransportClosureMu.Unlock()
		got := body()
		if got["juicefsTransportClosureV"] != wantV {
			t.Fatalf("%s capability=%#v", name, got)
		}
		if wantV == 0 {
			if got["juicefsTransportClosure"] != nil {
				t.Fatalf("%s retained a closure witness: %#v", name, got)
			}
			return
		}
		witness, ok := got["juicefsTransportClosure"].(map[string]any)
		if !ok || witness["filesystemUuid"] != c.FilesystemUUID || witness["state"] != wantState {
			t.Fatalf("%s witness=%#v", name, got)
		}
	}
	assertCapability("inactive", nil, 1, nil)
	proved := &juicefsTransportClosureState{juicefsTransportClosureRequest: juicefsTransportClosureRequest{ClosureID: "closure_1", FleetDigest: strings.Repeat("a", 64), FilesystemUUID: c.FilesystemUUID, PreviousRootGeneration: "1", RootGeneration: "2", AgentGeneration: "3"}, State: "proved"}
	assertCapability("proved", proved, 1, "proved")
	released := *proved
	released.State = "released"
	assertCapability("released", &released, 1, "released")
	t.Setenv("PT_JUICEFS_VOLUMES_ENABLED", "0")
	assertCapability("disabled", nil, 0, nil)
	t.Setenv("PT_JUICEFS_VOLUMES_ENABLED", "1")
	t.Setenv("PT_JUICEFS_ENVIRONMENT", "invalid")
	assertCapability("invalid-environment", nil, 0, nil)
	t.Setenv("PT_JUICEFS_ENVIRONMENT", "development")
	oldBootstrap := juicefsTransportClosureBootstrapIdentity
	juicefsTransportClosureBootstrapIdentity = func() (juicefsBootstrapIdentity, error) { return juicefsBootstrapIdentity{UUID: "wrong"}, nil }
	t.Cleanup(func() { juicefsTransportClosureBootstrapIdentity = oldBootstrap })
	assertCapability("invalid", nil, 0, nil)
	juicefsTransportClosureBootstrapIdentity = oldBootstrap
	for name, mutate := range map[string]func(*juicefsTransportClosureState){
		"bad closure id":       func(s *juicefsTransportClosureState) { s.ClosureID = "bad:id" },
		"bad fleet digest":     func(s *juicefsTransportClosureState) { s.FleetDigest = "not-a-digest" },
		"bad root generation":  func(s *juicefsTransportClosureState) { s.RootGeneration = "root-two" },
		"bad agent generation": func(s *juicefsTransportClosureState) { s.AgentGeneration = "agent-three" },
	} {
		malformed := *proved
		mutate(&malformed)
		assertCapability(name, &malformed, 0, nil)
	}
	oldBoot := juicefsTransportClosureBootID
	juicefsTransportClosureBootID = func() (string, error) { return "bad:boot", nil }
	assertCapability("bad boot", nil, 0, nil)
	juicefsTransportClosureBootID = oldBoot
	oldHost := hostID
	hostID = "bad:host"
	assertCapability("bad host", nil, 0, nil)
	hostID = oldHost
	oldAgent := juicefsAgentRecoveryGeneration
	juicefsAgentRecoveryGeneration = "bad:agent"
	assertCapability("bad agent", nil, 0, nil)
	juicefsAgentRecoveryGeneration = oldAgent
	oldGeneration := juicefsTransportClosureRootGeneration
	juicefsTransportClosureRootGeneration = func(juicefsConfig) (string, error) { return "", os.ErrNotExist }
	assertCapability("missing mount", nil, 0, nil)
	juicefsTransportClosureRootGeneration = oldGeneration
	for name, identity := range map[string]juicefsBootstrapIdentity{
		"bootstrap name": {Name: "wrong", UUID: c.FilesystemUUID},
		"bootstrap uuid": {Name: c.FilesystemName, UUID: "550e8400-e29b-41d4-a716-446655440001"},
		"bootstrap fp":   {Name: c.FilesystemName, UUID: c.FilesystemUUID, ConfigFingerprint: strings.Repeat("f", 64)},
	} {
		juicefsTransportClosureBootstrapIdentity = func() (juicefsBootstrapIdentity, error) { return identity, nil }
		assertCapability(name, nil, 0, nil)
	}
	juicefsTransportClosureBootstrapIdentity = oldBootstrap
	oldAdmissionRoot := juicefsClosureAdmissionRoot
	badRoot := filepath.Join(t.TempDir(), "not-a-directory")
	if err := os.WriteFile(badRoot, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	juicefsClosureAdmissionRoot = badRoot
	assertCapability("fence inspection", nil, 0, nil)
	juicefsClosureAdmissionRoot = oldAdmissionRoot
	// A root-client recovery fence denies mount readiness independently of this
	// protocol capability. An inactive closure carrier must still report v1,
	// without manufacturing a closure fence or durable admission owner.
	juicefsRootMountState.Lock()
	oldRecovering, oldFenced := juicefsRootMountState.recovering, juicefsRootMountState.fenced
	juicefsRootMountState.recovering, juicefsRootMountState.fenced = false, true
	juicefsRootMountState.Unlock()
	t.Cleanup(func() {
		juicefsRootMountState.Lock()
		juicefsRootMountState.recovering, juicefsRootMountState.fenced = oldRecovering, oldFenced
		juicefsRootMountState.Unlock()
	})
	if !juicefsRootMountFenced() {
		t.Fatal("root recovery fence did not deny readiness")
	}
	got := body()
	if got["juicefsTransportClosureV"] != 1 || got["juicefsTransportClosure"].(map[string]any)["activeFence"] != false {
		t.Fatalf("root-fenced inactive capability became closure-ready: %#v", got)
	}
	if _, err := juicefsClosureAdmissionReadOwner("closure_closure_1"); err == nil {
		t.Fatal("capability advertisement created a closure owner")
	}
}

func TestJuiceFSTransportClosureStartedStatusRemeasuresStoredExactIntent(t *testing.T) {
	c, fingerprint := withJuiceFSTransportClosureStatusFixture(t)
	s := juicefsTransportClosureState{juicefsTransportClosureRequest: juicefsTransportClosureRequest{Action: "prove", ClosureID: "closure_status_started", FleetDigest: "fleet_status", NamespaceFingerprint: fingerprint, FilesystemUUID: c.FilesystemUUID, IncidentID: "incident_status", SourceHostID: "source_1", RecoveryLeaseID: "lease_status", PreviousRootGeneration: "1", RootGeneration: "2", AgentGeneration: "3", OperationID: "closure_status_started_1_executor_1_prove"}, State: "started"}
	if err := writeJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, s.ClosureID), s); err != nil {
		t.Fatal(err)
	}
	if err := juicefsCloseClosureAdmissionOwner(s.admissionOwner(), s.admissionToken()); err != nil {
		t.Fatal(err)
	}
	p := juicefsOperationStatusRequest{Kind: "juicefs_transport_closure", CommandOp: "volume.juicefs_transport_closure", Action: "prove", OriginalOperationID: s.OperationID, ClosureID: s.ClosureID, FleetDigest: s.FleetDigest, NamespaceFingerprint: s.NamespaceFingerprint, FilesystemUUID: s.FilesystemUUID, OriginalIncidentID: s.IncidentID, SourceHostID: s.SourceHostID, RecoveryLeaseID: s.RecoveryLeaseID, PreviousRootGeneration: s.PreviousRootGeneration, RootGeneration: s.RootGeneration, AgentGeneration: s.AgentGeneration}
	status, err := juicefsOperationStatusWithResume(p)
	if err != nil || status["state"] != "succeeded" || status["operationId"] != s.OperationID {
		t.Fatalf("started exact status did not remeasure into its original receipt: %#v, %v", status, err)
	}
	var after juicefsTransportClosureState
	if err := readJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, s.ClosureID), &after); err != nil || after.State != "proved" || after.OperationID != s.OperationID || after.IncidentID != s.IncidentID {
		t.Fatalf("started intent was not preserved through remeasure: %#v, %v", after, err)
	}
	wrong := p
	wrong.OriginalIncidentID = "other_incident"
	if _, err := juicefsOperationStatusWithResume(wrong); err == nil {
		t.Fatal("wrong exact tuple crossed started/proved status guard")
	}
}

func TestJuiceFSTransportClosureReleasedStatusCleansOnlyItsOwner(t *testing.T) {
	c, fingerprint := withJuiceFSTransportClosureStatusFixture(t)
	s := juicefsTransportClosureState{juicefsTransportClosureRequest: juicefsTransportClosureRequest{Action: "prove", ClosureID: "closure_status_released", FleetDigest: "fleet_status", NamespaceFingerprint: fingerprint, FilesystemUUID: c.FilesystemUUID, IncidentID: "incident_status", SourceHostID: "source_1", RecoveryLeaseID: "lease_status", PreviousRootGeneration: "1", RootGeneration: "2", AgentGeneration: "3", OperationID: "closure_status_released_1_executor_1_release", ProofDigest: "aggregate_status", DurableGlobalAdmissionFence: true}, State: "released", FrozenAggregateDigest: "aggregate_status"}
	other := s
	other.ClosureID, other.IncidentID, other.OperationID = "closure_other", "incident_other", "closure_other_1"
	if err := writeJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, s.ClosureID), s); err != nil {
		t.Fatal(err)
	}
	if err := juicefsCloseClosureAdmissionOwner(s.admissionOwner(), s.admissionToken()); err != nil {
		t.Fatal(err)
	}
	if err := juicefsCloseClosureAdmissionOwner(other.admissionOwner(), other.admissionToken()); err != nil {
		t.Fatal(err)
	}
	juicefsTransportClosureActive = &other
	p := juicefsOperationStatusRequest{Kind: "juicefs_transport_closure", CommandOp: "volume.juicefs_transport_closure", Action: "release", OriginalOperationID: s.OperationID, ClosureID: s.ClosureID, FleetDigest: s.FleetDigest, ClosureProofDigest: s.ProofDigest, NamespaceFingerprint: s.NamespaceFingerprint, FilesystemUUID: s.FilesystemUUID, OriginalIncidentID: s.IncidentID, SourceHostID: s.SourceHostID, RecoveryLeaseID: s.RecoveryLeaseID, PreviousRootGeneration: s.PreviousRootGeneration, RootGeneration: s.RootGeneration, AgentGeneration: s.AgentGeneration}
	for _, mutate := range []func(*juicefsOperationStatusRequest){
		func(q *juicefsOperationStatusRequest) { q.ClosureProofDigest = "" },
		func(q *juicefsOperationStatusRequest) { q.ClosureProofDigest = "wrong_aggregate" },
	} {
		wrong := p
		mutate(&wrong)
		if _, err := juicefsOperationStatusWithResume(wrong); err == nil {
			t.Fatal("wrong/omitted release aggregate crossed owner cleanup")
		}
		if owner, err := juicefsClosureAdmissionReadOwner(s.admissionOwner()); err != nil || owner.Token != s.admissionToken() {
			t.Fatalf("wrong release aggregate changed owned admission marker: %#v, %v", owner, err)
		}
	}
	status, err := juicefsOperationStatusWithResume(p)
	if err != nil || status["state"] != "succeeded" || status["result"].(map[string]any)["durableGlobalAdmissionFence"] != false {
		t.Fatalf("released status claimed completion before exact owner cleanup: %#v, %v", status, err)
	}
	if juicefsTransportClosureActive == nil || juicefsTransportClosureActive.ClosureID != other.ClosureID {
		t.Fatal("released status cleared an unrelated volatile closure")
	}
	if owner, err := juicefsClosureAdmissionReadOwner(other.admissionOwner()); err != nil || owner.Token != other.admissionToken() {
		t.Fatalf("released status removed an unrelated durable owner: %#v, %v", owner, err)
	}
}

func TestJuiceFSTransportClosureReproofHistoryRetainsEveryDurableGeneration(t *testing.T) {
	first := juicefsTransportClosureState{juicefsTransportClosureRequest: juicefsTransportClosureRequest{BootID: "boot_1", ExecutingHostID: "host_1", CurrentRootHostID: "host_1", LocalMountGeneration: "1", PerHostProofDigest: "proof_1"}, ProofGeneration: 1, AgentID: "agent_1"}
	second := juicefsTransportClosureState{juicefsTransportClosureRequest: juicefsTransportClosureRequest{BootID: "boot_2", ExecutingHostID: "host_1", CurrentRootHostID: "host_1", LocalMountGeneration: "2", PerHostProofDigest: "proof_2"}, ProofGeneration: 2, ProofHistory: append(first.ProofHistory, first.proofGeneration())}
	if len(second.ProofHistory) != 1 || second.ProofHistory[0].Generation != 1 || second.ProofHistory[0].BootID != "boot_1" || second.ProofHistory[0].AgentID != "agent_1" {
		t.Fatalf("restart reproof discarded prior durable witness: %#v", second.ProofHistory)
	}
}

func TestJuiceFSTransportClosureSupersedePersistsAcrossRestartAndRetiresOldCommands(t *testing.T) {
	oldState, oldFence := juicefsTransportClosureStateRoot, juicefsClosureAdmissionRoot
	juicefsTransportClosureStateRoot, juicefsClosureAdmissionRoot = t.TempDir(), t.TempDir()
	juicefsTransportClosureActive = nil
	juicefsClosureAdmission.closed = true
	t.Cleanup(func() {
		juicefsTransportClosureStateRoot, juicefsClosureAdmissionRoot = oldState, oldFence
		juicefsTransportClosureActive = nil
		juicefsClosureAdmission.closed = false
	})
	p := juicefsTransportClosureRequest{Action: "freeze", ClosureID: "closure_1", FleetDigest: "fleet_1", NamespaceFingerprint: "namespace_1", FilesystemUUID: "fs_1", IncidentID: "incident_1", SourceHostID: "source_1", RecoveryLeaseID: "lease_1", PreviousRootGeneration: "1", RootGeneration: "2", AgentGeneration: "3", OperationID: "freeze_1", ProofDigest: "aggregate_1"}
	s := juicefsTransportClosureState{juicefsTransportClosureRequest: p, State: "proved", ProofGeneration: 1, AgentID: "agent_1"}
	s.DurableGlobalAdmissionFence, s.FullPhysicalEmptyInventory = true, true
	s.Action, s.ProofDigest = "prove", ""
	if err := writeJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, p.ClosureID), s); err != nil {
		t.Fatal(err)
	}
	// A restart before freeze loses the live pointer: stale aggregate freeze is refused.
	if _, err := juicefsTransportClosure(p); err == nil {
		t.Fatal("stale freeze accepted after restart")
	}
	juicefsTransportClosureActive = &s
	if _, err := juicefsTransportClosure(p); err != nil {
		t.Fatal(err)
	}
	juicefsTransportClosureActive = nil // restart after durable freeze
	if _, err := juicefsTransportClosure(p); err != nil {
		t.Fatalf("frozen aggregate was not replayable: %v", err)
	}
	supersede := p
	supersede.Action, supersede.OperationID = "supersede", "supersede_1"
	first, err := juicefsTransportClosure(supersede)
	if err != nil {
		t.Fatalf("pre-ACK supersede failed: %v", err)
	}
	if first["closureProofDigest"] != "aggregate_1" || first["activeFence"] != true {
		t.Fatalf("supersede receipt lost authenticated retired aggregate: %#v", first)
	}
	juicefsTransportClosureActive = nil // process restart before CP sees the reply
	replayed, err := juicefsTransportClosure(supersede)
	if err != nil {
		t.Fatalf("lost supersede ACK was not exactly replayable after restart: %v", err)
	}
	if replayed["closureProofDigest"] != "aggregate_1" || replayed["activeFence"] != true {
		t.Fatalf("supersede replay changed retired aggregate/fence: %#v", replayed)
	}
	var after juicefsTransportClosureState
	if err := readJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, p.ClosureID), &after); err != nil {
		t.Fatal(err)
	}
	if after.FrozenAggregateDigest != "" || after.SupersedeOperationID != "supersede_1" || after.SupersedeAggregateDigest != "aggregate_1" || len(after.SupersededAggregates) != 1 {
		t.Fatalf("supersede journal did not durably retire the old aggregate: %#v", after)
	}

	// Model the fresh measured attempt from the same persisted journal.  The old
	// aggregate remains historical evidence, but neither old freeze nor release
	// can target the new active fence.
	after.Action, after.OperationID, after.ProofDigest = "prove", "closure_1_2_host_1_prove", ""
	if err := writeJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, p.ClosureID), after); err != nil {
		t.Fatal(err)
	}
	juicefsTransportClosureActive = &after
	oldFreeze := p
	oldFreeze.Action, oldFreeze.OperationID = "freeze", "late_freeze_1"
	if _, err := juicefsTransportClosure(oldFreeze); err == nil {
		t.Fatal("delayed old aggregate freeze replaced new attempt")
	}
	newFreeze := p
	newFreeze.Action, newFreeze.OperationID, newFreeze.ProofDigest = "freeze", "freeze_2", "aggregate_2"
	if _, err := juicefsTransportClosure(newFreeze); err != nil {
		t.Fatalf("fresh attempt freeze failed: %v", err)
	}
	oldRelease := p
	oldRelease.Action, oldRelease.OperationID = "release", "late_release_1"
	if _, err := juicefsTransportClosure(oldRelease); err == nil {
		t.Fatal("delayed old aggregate release reopened superseded fence")
	}
	var final juicefsTransportClosureState
	if err := readJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, p.ClosureID), &final); err != nil {
		t.Fatal(err)
	}
	if final.FrozenAggregateDigest != "aggregate_2" || final.State != "proved" {
		t.Fatalf("old command mutated new attempt: %#v", final)
	}
}

func TestJuiceFSTransportClosureBindsAndTombstones(t *testing.T) {
	oldState, oldFence := juicefsTransportClosureStateRoot, juicefsClosureAdmissionRoot
	juicefsTransportClosureStateRoot, juicefsClosureAdmissionRoot = t.TempDir(), t.TempDir()
	juicefsTransportClosureActive = nil
	juicefsClosureAdmission.Lock()
	juicefsClosureAdmission.closed, juicefsClosureAdmission.active = false, 0
	juicefsClosureAdmission.Unlock()
	t.Cleanup(func() {
		juicefsTransportClosureStateRoot, juicefsClosureAdmissionRoot = oldState, oldFence
		juicefsTransportClosureActive = nil
		juicefsClosureAdmission.Lock()
		juicefsClosureAdmission.closed, juicefsClosureAdmission.active = false, 0
		juicefsClosureAdmission.Unlock()
	})
	p := juicefsTransportClosureRequest{Action: "prove", ClosureID: "closure_1", FleetDigest: "digest_1", NamespaceFingerprint: "namespace_1", FilesystemUUID: "fs_1", IncidentID: "incident_1", SourceHostID: "host_1", RecoveryLeaseID: "lease_1", PreviousRootGeneration: "1", RootGeneration: "2", AgentGeneration: "agent_1", ExecutingHostID: "host_1", BootID: "boot_1", CurrentRootHostID: "host_1", ProofDigest: "proof_1", DurableGlobalAdmissionFence: true, FullPhysicalEmptyInventory: true, OperationID: "op_1"}
	if _, e := juicefsTransportClosure(p); e == nil {
		t.Fatal("unsafe closure proof was admitted")
	}
	if _, e := os.Stat(juicefsStatePath(juicefsTransportClosureStateRoot, p.ClosureID)); !os.IsNotExist(e) {
		t.Fatalf("rejected preflight wrote a closure intent: %v", e)
	}
	if _, e := os.Stat(filepath.Join(juicefsClosureAdmissionRoot, "closed")); !os.IsNotExist(e) {
		t.Fatalf("rejected preflight closed admission: %v", e)
	}
	// Supply a real frozen durable state so the release/tombstone assertions
	// exercise their reachable path without admitting an invalid proof.
	s := juicefsTransportClosureState{juicefsTransportClosureRequest: p, State: "proved", FrozenAggregateDigest: p.ProofDigest}
	if err := writeJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, p.ClosureID), s); err != nil {
		t.Fatal(err)
	}
	if err := juicefsCloseClosureAdmissionOwner(p.admissionOwner(), p.admissionToken()); err != nil {
		t.Fatal(err)
	}
	p.Action = "release"
	p.OperationID = "op_2"
	if _, e := juicefsTransportClosure(p); e != nil {
		t.Fatal(e)
	}
	if beat := juicefsTransportClosureForBeat(); beat["activeFence"] != false {
		t.Fatalf("late closure remained active: %#v", beat)
	}
	p.Action = "prove"
	p.OperationID = "op_3"
	if _, e := juicefsTransportClosure(p); e == nil {
		t.Fatal("late prove reopened a released closure")
	}
}

// This is the Go half of the executable CP↔host wire contract.  The CP test
// serializes its real command payload into PT_JUICEFS_TRANSPORT_CLOSURE_PAYLOAD;
// this test decodes it through the production request type and validator.  If
// asked for artifacts it serializes the production heartbeat, receipt, status
// envelope, and source ACK result for the CP's real Zod/receipt validators.
func TestJuiceFSTransportClosureWireContract(t *testing.T) {
	const hashA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	if bootstrapDir := os.Getenv("PT_JUICEFS_TRANSPORT_CLOSURE_WIRE_BOOTSTRAP_DIR"); bootstrapDir != "" {
		c := closureHistoricalConfig(t)
		mountRoot := os.Getenv("PT_JUICEFS_TRANSPORT_CLOSURE_WIRE_MOUNT_ROOT")
		if mountRoot == "" {
			t.Fatal("wire bootstrap requires shared MountRoot")
		}
		c.MountRoot = mountRoot
		fingerprint, err := juicefsConfigFingerprint(c)
		if err != nil {
			t.Fatal(err)
		}
		b, err := json.Marshal(map[string]string{"namespaceFingerprint": fingerprint, "filesystemUuid": c.FilesystemUUID})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(bootstrapDir, "go-closure-bootstrap.json"), b, 0o600); err != nil {
			t.Fatal(err)
		}
		return
	}
	if raw := os.Getenv("PT_JUICEFS_TRANSPORT_CLOSURE_PAYLOAD"); raw != "" {
		var request juicefsTransportClosureRequest
		if err := json.Unmarshal([]byte(raw), &request); err != nil {
			t.Fatalf("CP payload did not decode through host request: %v", err)
		}
		if rejectionDir := os.Getenv("PT_JUICEFS_TRANSPORT_CLOSURE_WIRE_REJECTION_DIR"); rejectionDir != "" {
			err := request.valid()
			if err == nil || err.Error() != "invalid JuiceFS transport closure identity" || request.ClosureID != "closure:colon" {
				t.Fatalf("colon closure ID was not rejected as invalid identity: request=%#v err=%v", request, err)
			}
			if err := os.MkdirAll(rejectionDir, 0o700); err != nil {
				t.Fatal(err)
			}
			b, err := json.Marshal(map[string]string{"outcome": "invalid_identity", "closureId": request.ClosureID, "error": err.Error()})
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(rejectionDir, "go-closure-rejection.json"), b, 0o600); err != nil {
				t.Fatal(err)
			}
			return
		}
		if err := request.valid(); err != nil {
			t.Fatalf("CP payload failed host validation: %v", err)
		}
		if request.NamespaceFingerprint == "" || request.FilesystemUUID == "" || request.RecoveryLeaseID != "lease_1" || request.Action != "prove" {
			t.Fatalf("CP payload lost source closure tuple: %#v", request)
		}
	}
	statusRaw, releaseRaw := os.Getenv("PT_JUICEFS_TRANSPORT_CLOSURE_STATUS_PAYLOAD"), os.Getenv("PT_JUICEFS_TRANSPORT_CLOSURE_RELEASE_STATUS_PAYLOAD")
	if statusRaw == "" || releaseRaw == "" {
		t.Skip("requires CP-generated prove and release status payload fixtures")
	}
	// These are CP producer bytes, decoded through the production status type
	// and dispatcher against a matching durable journal. A receipt-unavailable
	// assertion would let the old originalIncidentId mapping bug false-green.
	_, fingerprint := withJuiceFSTransportClosureStatusFixture(t)
	// The producer must observe the same real boot ID that the proof handler
	// records; a fixture-only boot value would not exercise that binding.
	juicefsTransportClosureBootID = func() (string, error) {
		b, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
		return strings.TrimSpace(string(b)), err
	}
	var status juicefsOperationStatusRequest
	if err := json.Unmarshal([]byte(statusRaw), &status); err != nil {
		t.Fatalf("CP prove status payload did not decode: %v", err)
	}
	if status.NamespaceFingerprint != fingerprint {
		t.Fatalf("CP status namespace differs from native shared-MountRoot fingerprint: %q != %q", status.NamespaceFingerprint, fingerprint)
	}
	proveState := juicefsTransportClosureState{juicefsTransportClosureRequest: juicefsTransportClosureRequest{Action: "prove", ClosureID: status.ClosureID, FleetDigest: status.FleetDigest, NamespaceFingerprint: status.NamespaceFingerprint, FilesystemUUID: status.FilesystemUUID, IncidentID: status.OriginalIncidentID, SourceHostID: status.SourceHostID, RecoveryLeaseID: status.RecoveryLeaseID, PreviousRootGeneration: status.PreviousRootGeneration, RootGeneration: status.RootGeneration, AgentGeneration: status.AgentGeneration, OperationID: status.OriginalOperationID}, State: "started"}
	if err := writeJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, proveState.ClosureID), proveState); err != nil {
		t.Fatal(err)
	}
	if err := juicefsCloseClosureAdmissionOwner(proveState.admissionOwner(), proveState.admissionToken()); err != nil {
		t.Fatal(err)
	}
	got, err := juicefsOperationStatusWithResume(status)
	if err != nil || got["state"] != "succeeded" || got["result"].(map[string]any)["originalIncidentId"] != proveState.IncidentID {
		t.Fatalf("CP prove status did not dispatch with originalIncidentId: %#v, %v", got, err)
	}
	startedStatus := got
	var proved juicefsTransportClosureState
	if err := readJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, proveState.ClosureID), &proved); err != nil || proved.State != "proved" || proved.OperationID != proveState.OperationID {
		t.Fatalf("CP status did not remeasure the stored started operation: %#v, %v", proved, err)
	}
	var conflicting map[string]any
	if err := json.Unmarshal([]byte(statusRaw), &conflicting); err != nil {
		t.Fatal(err)
	}
	conflicting["incidentId"] = "different_incident"
	b, err := json.Marshal(conflicting)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &status); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsOperationStatusWithResume(status); err == nil || !strings.Contains(err.Error(), "aliases conflict") {
		t.Fatalf("conflicting closure incident aliases crossed status dispatcher: %v", err)
	}
	var wrongNamespace map[string]any
	if err := json.Unmarshal([]byte(statusRaw), &wrongNamespace); err != nil {
		t.Fatal(err)
	}
	wrongNamespace["namespaceFingerprint"] = strings.Repeat("f", 64)
	b, err = json.Marshal(wrongNamespace)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &status); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsOperationStatusWithResume(status); err == nil {
		t.Fatal("wrong namespace status crossed durable closure identity")
	}
	if err := readJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, proveState.ClosureID), &proved); err != nil || proved.State != "proved" || proved.NamespaceFingerprint != proveState.NamespaceFingerprint {
		t.Fatalf("wrong namespace status changed durable closure proof: %#v, %v", proved, err)
	}
	var release juicefsOperationStatusRequest
	if err := json.Unmarshal([]byte(releaseRaw), &release); err != nil {
		t.Fatalf("CP release status payload did not decode: %v", err)
	}
	releaseState := proved
	releaseState.State, releaseState.OperationID, releaseState.ProofDigest, releaseState.FrozenAggregateDigest = "released", release.OriginalOperationID, release.ClosureProofDigest, release.ClosureProofDigest
	if err := writeJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, releaseState.ClosureID), releaseState); err != nil {
		t.Fatal(err)
	}
	if err := juicefsCloseClosureAdmissionOwner(releaseState.admissionOwner(), releaseState.admissionToken()); err != nil {
		t.Fatal(err)
	}
	got, err = juicefsOperationStatusWithResume(release)
	if err != nil || got["state"] != "succeeded" || got["operationId"] != release.OriginalOperationID || got["result"].(map[string]any)["durableGlobalAdmissionFence"] != false {
		t.Fatalf("CP release status did not finish exact owner cleanup: %#v, %v", got, err)
	}
	if _, err := juicefsClosureAdmissionReadOwner(releaseState.admissionOwner()); err == nil {
		t.Fatal("CP release status left its owned admission marker behind")
	}
	releaseStatus := got

	// CP computes the aggregate after collecting each host's fresh per-host
	// measurement. Keep that aggregate synthetic, but retain every native
	// identity/observation from the status-driven proof above.
	s := proved
	s.ProofDigest = hashA
	beat := juicefsTransportClosureBeat(s.BootID, s.AgentID, s.CurrentRootHostID, s.FilesystemUUID, s.LocalMountGeneration+"\x00ignored", &s, true)
	if beat["localMountGeneration"] != s.LocalMountGeneration || beat["activeFence"] != true || beat["sourceRootGeneration"] != s.RootGeneration {
		t.Fatalf("production heartbeat builder lost closure facts: %#v", beat)
	}
	ack := juicefsRootRecoveryIncidentAckRequest{OperationID: "ack_1", IncidentID: s.IncidentID, PreviousRootGeneration: s.PreviousRootGeneration, RootGeneration: s.RootGeneration, AgentGeneration: s.AgentGeneration,
		QuotaRecoveryManifestComplete: false, RootTransportRecoveryManifestComplete: false, GitQuotaRecoveryManifestComplete: false,
		QuotaRecoveryDigest: hashA, RootTransportRecoveryDigest: hashA, GitQuotaRecoveryDigest: hashA, ClosureID: s.ClosureID, FleetDigest: s.FleetDigest, ClosureProofDigest: s.ProofDigest}
	if err := ack.validated(); err != nil {
		t.Fatalf("source ACK tuple invalid: %v", err)
	}
	// Exercise the production heartbeat producer, not a hand-written v1 map.
	// These states intentionally vary only capability facts or the existing
	// observation; none invokes transport-closure admission.
	t.Setenv("PT_JUICEFS_ENVIRONMENT", "development")
	t.Setenv("PT_JUICEFS_VOLUMES_ENABLED", "1")
	capabilityBody := func(active *juicefsTransportClosureState, closed bool) map[string]any {
		if closed {
			if err := os.WriteFile(filepath.Join(juicefsClosureAdmissionRoot, "closed"), []byte("test"), 0o600); err != nil {
				t.Fatal(err)
			}
		} else if err := os.Remove(filepath.Join(juicefsClosureAdmissionRoot, "closed")); err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		juicefsTransportClosureMu.Lock()
		juicefsTransportClosureActive = active
		juicefsTransportClosureMu.Unlock()
		out := map[string]any{}
		addJuiceFSVolumeCapability(out)
		return out
	}
	capabilities := map[string]any{
		"inactive": capabilityBody(nil, false),
		"proved":   capabilityBody(&s, true),
	}
	releasedCapability := s
	releasedCapability.State = "released"
	capabilities["released"] = capabilityBody(&releasedCapability, false)
	t.Setenv("PT_JUICEFS_VOLUMES_ENABLED", "0")
	capabilities["disabled"] = capabilityBody(nil, false)
	t.Setenv("PT_JUICEFS_VOLUMES_ENABLED", "1")
	t.Setenv("PT_JUICEFS_ENVIRONMENT", "invalid")
	capabilities["invalidEnvironment"] = capabilityBody(nil, false)
	t.Setenv("PT_JUICEFS_ENVIRONMENT", "development")
	oldBootstrap := juicefsTransportClosureBootstrapIdentity
	juicefsTransportClosureBootstrapIdentity = func() (juicefsBootstrapIdentity, error) { return juicefsBootstrapIdentity{UUID: "wrong"}, nil }
	capabilities["invalid"] = capabilityBody(nil, false)
	juicefsTransportClosureBootstrapIdentity = oldBootstrap
	provedCapability := capabilities["proved"].(map[string]any)
	provedWitness := provedCapability["juicefsTransportClosure"].(map[string]any)
	if provedWitness["bootId"] != s.BootID || provedWitness["agentId"] != s.AgentID || provedWitness["localMountGeneration"] != s.LocalMountGeneration {
		t.Fatalf("capability heartbeat drifted from measured closure proof: heartbeat=%#v proof=%#v", provedWitness, s)
	}

	dir := os.Getenv("PT_JUICEFS_TRANSPORT_CLOSURE_WIRE_DIR")
	if dir == "" {
		return
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	artifact := map[string]any{
		"heartbeat":     capabilities["proved"],
		"capabilities":  capabilities,
		"receipt":       juicefsClosureReceiptMap(s.receipt(true)),
		"status":        map[string]any{"kind": "juicefs_transport_closure", "commandOp": "volume.juicefs_transport_closure", "operationId": s.OperationID, "state": "succeeded", "result": juicefsClosureReceiptMap(s.receipt(true))},
		"startedStatus": startedStatus,
		"releaseStatus": releaseStatus,
		"sourceAck":     juicefsRootRecoveryIncidentAckResult(ack),
	}
	b, err = json.Marshal(artifact)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "go-closure-wire.json"), b, 0o600); err != nil {
		t.Fatal(err)
	}
}

// The durable admission fence is armed before several fallible prove steps and
// nothing else in the agent ever removes its marker, so a prove that failed
// after arming used to fence juicefsClosureAdmissionBegin — every VM start and
// every bootstrap/join — for the life of the machine, across reboots. These
// tests pin which failures hand that drain back and which must still hold it.
//
// hostID is "host_2" while SourceHostID is "source_1", so the source-only
// incident, historical-retirement and local-journal steps stay out of the way.
func closureAbandonmentRequest(c juicefsConfig, fingerprint, closureID, operationID string) juicefsTransportClosureRequest {
	return juicefsTransportClosureRequest{Action: "prove", ClosureID: closureID, FleetDigest: "fleet_abandon", NamespaceFingerprint: fingerprint, FilesystemUUID: c.FilesystemUUID, IncidentID: "incident_abandon", SourceHostID: "source_1", RecoveryLeaseID: "lease_abandon", PreviousRootGeneration: "1", RootGeneration: "2", AgentGeneration: "3", OperationID: operationID}
}

func closureFenceHeld(t *testing.T, p juicefsTransportClosureRequest) bool {
	t.Helper()
	if _, err := os.Stat(filepath.Join(juicefsClosureAdmissionRoot, "closed")); err != nil {
		return false
	}
	owner, err := juicefsClosureAdmissionReadOwner(p.admissionOwner())
	return err == nil && owner.Token == p.admissionToken()
}

func closureIntent(t *testing.T, closureID string) juicefsTransportClosureState {
	t.Helper()
	var s juicefsTransportClosureState
	if err := readJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, closureID), &s); err != nil {
		t.Fatalf("closure journal unreadable: %v", err)
	}
	return s
}

func closureAdmissionOpen(t *testing.T) bool {
	t.Helper()
	leave, err := juicefsClosureAdmissionBegin()
	if err != nil {
		return false
	}
	leave()
	return true
}

func TestJuiceFSClosureTerminalProveFailureReturnsItsOwnFence(t *testing.T) {
	c, fingerprint := withJuiceFSTransportClosureStatusFixture(t)
	// The pre-fence preflight passes and arms the drain; the post-fence one
	// sees a namespace the immutable request tuple can never match again, so
	// no exact retry of it will ever prove anything.
	calls := 0
	juicefsTransportClosureConfig = func() (juicefsConfig, error) {
		if calls++; calls == 1 {
			return c, nil
		}
		drifted := c
		drifted.FilesystemUUID = "550e8400-e29b-41d4-a716-446655440099"
		return drifted, nil
	}
	p := closureAbandonmentRequest(c, fingerprint, "closure_terminal", "closure_terminal_1_host_2_prove")
	if _, err := juicefsTransportClosure(p); err == nil || !strings.Contains(err.Error(), "source namespace does not match host") {
		t.Fatalf("post-fence namespace drift was not the terminal failure: %v", err)
	}
	if intent := closureIntent(t, p.ClosureID); intent.State != "abandoned" || intent.AbandonedReason == "" || intent.OperationID != p.OperationID {
		t.Fatalf("terminal prove failure left no abandoned retry target: %#v", intent)
	}
	if closureFenceHeld(t, p) {
		t.Fatal("terminal prove failure kept a fence no attempt will ever consume")
	}
	if !closureAdmissionOpen(t) {
		t.Fatal("terminal prove failure left the host unable to start sandboxes")
	}
	// Replaying the abandoned attempt is not a retry: it must not re-arm.
	if _, err := juicefsTransportClosure(p); err == nil || !strings.Contains(err.Error(), "was abandoned") {
		t.Fatalf("abandoned attempt was replayed as a live prove: %v", err)
	}
	if closureFenceHeld(t, p) || !closureAdmissionOpen(t) {
		t.Fatal("replaying an abandoned attempt re-armed the global drain")
	}
}

func TestJuiceFSClosureRetryableProveFailureKeepsFenceForExactRetry(t *testing.T) {
	c, fingerprint := withJuiceFSTransportClosureStatusFixture(t)
	empty := false
	juicefsClosureInventory = func(juicefsConfig) error {
		if empty {
			return nil
		}
		return errors.New("JuiceFS closure physical inventory is not empty")
	}
	p := closureAbandonmentRequest(c, fingerprint, "closure_retryable", "closure_retryable_1_host_2_prove")
	if _, err := juicefsTransportClosure(p); err == nil {
		t.Fatal("a non-empty physical inventory proved a closure")
	}
	// A transport that has not drained yet is exactly what the fence exists
	// for. The attempt is still live, so the drain stays held for its retry.
	if !closureFenceHeld(t, p) {
		t.Fatal("a retryable prove failure gave up a drain that is still owed")
	}
	if closureAdmissionOpen(t) {
		t.Fatal("a retryable prove failure reopened admission mid-closure")
	}
	if intent := closureIntent(t, p.ClosureID); intent.State != "started" || intent.StartedAttempts != 1 || intent.OperationID != p.OperationID {
		t.Fatalf("in-flight intent is not the exact retry target: %#v", intent)
	}
	empty = true
	if _, err := juicefsTransportClosure(p); err != nil {
		t.Fatalf("exact retry of the held intent failed: %v", err)
	}
	if proved := closureIntent(t, p.ClosureID); proved.State != "proved" || proved.OperationID != p.OperationID {
		t.Fatalf("exact retry did not commit into its original receipt: %#v", proved)
	}
	if !closureFenceHeld(t, p) {
		t.Fatal("a proved closure gave up its drain before release")
	}
}

func TestJuiceFSClosureExhaustedProveBudgetAbandonsAndReopensAdmission(t *testing.T) {
	c, fingerprint := withJuiceFSTransportClosureStatusFixture(t)
	juicefsClosureInventory = func(juicefsConfig) error {
		return errors.New("JuiceFS closure physical inventory is not empty")
	}
	p := closureAbandonmentRequest(c, fingerprint, "closure_budget", "closure_budget_1_host_2_prove")
	for attempt := 1; attempt <= juicefsClosureProveAbandonAfterAttempts; attempt++ {
		if _, err := juicefsTransportClosure(p); err == nil {
			t.Fatalf("attempt %d proved an unprovable closure", attempt)
		}
		if !closureFenceHeld(t, p) {
			t.Fatalf("attempt %d released a drain that is still within its budget", attempt)
		}
		if intent := closureIntent(t, p.ClosureID); intent.State != "started" || intent.StartedAttempts != attempt {
			t.Fatalf("attempt %d did not durably record its entry: %#v", attempt, intent)
		}
	}
	if _, err := juicefsTransportClosure(p); err == nil || !strings.Contains(err.Error(), "exhausted its prove budget") {
		t.Fatalf("an intent that never converges was retried past its budget: %v", err)
	}
	if intent := closureIntent(t, p.ClosureID); intent.State != "abandoned" || intent.AbandonedReason == "" {
		t.Fatalf("exhausted intent was not durably abandoned: %#v", intent)
	}
	if closureFenceHeld(t, p) || !closureAdmissionOpen(t) {
		t.Fatal("an abandoned closure kept the host fenced against every sandbox start")
	}
	// Abandonment retires an attempt, never the closure: a fresh CP attempt
	// carries a new operation ID and may arm the drain again.
	next := p
	next.OperationID = "closure_budget_2_host_2_prove"
	if _, err := juicefsTransportClosure(next); err == nil {
		t.Fatal("a fresh attempt proved an unprovable closure")
	}
	if !closureFenceHeld(t, next) {
		t.Fatal("a fresh attempt could not re-arm the drain after abandonment")
	}
	if intent := closureIntent(t, next.ClosureID); intent.State != "started" || intent.StartedAttempts != 1 || intent.OperationID != next.OperationID {
		t.Fatalf("fresh attempt did not start a new intent: %#v", intent)
	}
}

// The incident file on disk stores the RAW root generation (generation, mount
// device and fstype, NUL-separated); the closure payload carries the public
// one. Reducing only the payload compared a composite to a bare number, so the
// source host could never prove a closure — every attempt on the Development
// rig failed here after its runtime client was already correct.
func TestJuiceFSClosureSourceIncidentAcceptsRawLocalRootGeneration(t *testing.T) {
	raw := "66\x000:73\x00fuse.juicefs"
	if got := juicefsPublicRootGeneration(raw); got != "66" {
		t.Fatalf("public reduction of a raw generation = %q, want 66", got)
	}
	if juicefsPublicRootGeneration(raw) != juicefsPublicRootGeneration("66") {
		t.Fatal("a raw local generation must compare equal to its public payload form")
	}
	// The pre-fix comparison, pinned so it cannot come back.
	if raw == juicefsPublicRootGeneration("66") {
		t.Fatal("raw and public forms must not be compared directly")
	}
}
