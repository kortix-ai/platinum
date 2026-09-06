package main

import (
	"encoding/json"
	"os"
	"path/filepath"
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
	const hashB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	const hashC = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
	if raw := os.Getenv("PT_JUICEFS_TRANSPORT_CLOSURE_PAYLOAD"); raw != "" {
		var request juicefsTransportClosureRequest
		if err := json.Unmarshal([]byte(raw), &request); err != nil {
			t.Fatalf("CP payload did not decode through host request: %v", err)
		}
		if err := request.valid(); err != nil {
			t.Fatalf("CP payload failed host validation: %v", err)
		}
		if request.NamespaceFingerprint != hashA || request.RecoveryLeaseID != "lease_1" || request.Action != "prove" {
			t.Fatalf("CP payload lost source closure tuple: %#v", request)
		}
	}

	s := juicefsTransportClosureState{juicefsTransportClosureRequest: juicefsTransportClosureRequest{
		Action: "prove", ClosureID: "closure_1", FleetDigest: hashB, NamespaceFingerprint: hashA, FilesystemUUID: "123e4567-e89b-12d3-a456-426614174000",
		IncidentID: "incident_1", SourceHostID: "source_1", RecoveryLeaseID: "lease_1", PreviousRootGeneration: "1", RootGeneration: "2", AgentGeneration: "3",
		ExecutingHostID: "host_2", CurrentRootHostID: "host_2", BootID: "boot_1", LocalMountGeneration: "42", ProofDigest: hashC,
		PerHostProofDigest: hashB, DurableGlobalAdmissionFence: true, FullPhysicalEmptyInventory: true, OperationID: "closure_1_1_host_2_prove",
	}, State: "proved"}
	beat := juicefsTransportClosureBeat("boot_1", "3", "host_2", "123e4567-e89b-12d3-a456-426614174000", "42\x00ignored", &s, true)
	if beat["localMountGeneration"] != "42" || beat["activeFence"] != true || beat["sourceRootGeneration"] != "2" {
		t.Fatalf("production heartbeat builder lost closure facts: %#v", beat)
	}
	ack := juicefsRootRecoveryIncidentAckRequest{OperationID: "ack_1", IncidentID: s.IncidentID, PreviousRootGeneration: s.PreviousRootGeneration, RootGeneration: s.RootGeneration, AgentGeneration: s.AgentGeneration,
		QuotaRecoveryManifestComplete: false, RootTransportRecoveryManifestComplete: false, GitQuotaRecoveryManifestComplete: false,
		QuotaRecoveryDigest: hashA, RootTransportRecoveryDigest: hashA, GitQuotaRecoveryDigest: hashA, ClosureID: s.ClosureID, FleetDigest: s.FleetDigest, ClosureProofDigest: s.ProofDigest}
	if err := ack.validated(); err != nil {
		t.Fatalf("source ACK tuple invalid: %v", err)
	}

	dir := os.Getenv("PT_JUICEFS_TRANSPORT_CLOSURE_WIRE_DIR")
	if dir == "" {
		return
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	artifact := map[string]any{
		"heartbeat": map[string]any{"juicefsTransportClosureV": 1, "juicefsTransportClosure": beat},
		"receipt":   juicefsClosureReceiptMap(s.receipt(true)),
		"status":    map[string]any{"kind": "juicefs_transport_closure", "commandOp": "volume.juicefs_transport_closure", "operationId": s.OperationID, "state": "succeeded", "result": juicefsClosureReceiptMap(s.receipt(true))},
		"sourceAck": juicefsRootRecoveryIncidentAckResult(ack),
	}
	b, err := json.Marshal(artifact)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "go-closure-wire.json"), b, 0o600); err != nil {
		t.Fatal(err)
	}
}
