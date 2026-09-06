package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func testRecoveryAbsenceRequest(action string) juicefsRecoveryAbsenceRequest {
	return juicefsRecoveryAbsenceRequest{
		Action: action, OperationID: "absence-op", Attempt: "attempt-2", RoundID: "round-7",
		FleetDigest: "fleet-digest", ParticipantDigest: "participant-digest", ObligationDigest: "obligation-digest",
		FrozenAggregateDigest: strings.Repeat("a", 64), GlobalIncidentID: "global-incident", LocalIncidentID: "local-incident",
		SourceHostID: "host-a", RecoveryLeaseID: "lease-1", ExecutingHostID: "host-b",
		PreviousRootGeneration: "root-old", RootGeneration: "root-new", AgentGeneration: "agent-1",
		NamespaceFingerprint: "namespace-fingerprint", FilesystemUUID: "filesystem-uuid",
	}
}

func TestJuiceFSRecoveryAbsenceWirePreservesEachIdentity(t *testing.T) {
	p := testRecoveryAbsenceRequest("freeze")
	b, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]string
	if err := json.Unmarshal(b, &raw); err != nil {
		t.Fatal(err)
	}
	for key, want := range map[string]string{
		"action": "freeze", "operationId": "absence-op", "attempt": "attempt-2", "roundId": "round-7",
		"globalIncidentId": "global-incident", "localIncidentId": "local-incident", "sourceHostId": "host-a",
		"executingHostId": "host-b", "previousRootGeneration": "root-old", "rootGeneration": "root-new",
		"agentGeneration": "agent-1", "frozenAggregateDigest": strings.Repeat("a", 64),
	} {
		if raw[key] != want {
			t.Fatalf("wire %s = %q, want %q (%s)", key, raw[key], want, string(b))
		}
	}
}

func TestJuiceFSRecoveryAbsenceFreezeAndStatusRequireExactImmutableIntent(t *testing.T) {
	oldRoot := juicefsRecoveryAbsenceRoot
	juicefsRecoveryAbsenceRoot = t.TempDir()
	t.Cleanup(func() { juicefsRecoveryAbsenceRoot = oldRoot })
	p := testRecoveryAbsenceRequest("prove")
	s := juicefsRecoveryAbsenceState{juicefsRecoveryAbsenceRequest: p, State: "proved", BootID: "boot", CurrentAgentGeneration: "agent", CurrentRootGeneration: "root", CurrentClientGeneration: "client", InventoryDigest: "inventory", InventoryCounts: map[string]int{"operations": 1}, PerHostProofDigest: strings.Repeat("b", 64), UpdatedAt: time.Now().UTC()}
	if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(p.RoundID, p.Attempt), s); err != nil {
		t.Fatal(err)
	}
	frozen := p
	frozen.Action = "freeze"
	s.State, s.FrozenAggregateDigest = "frozen", frozen.FrozenAggregateDigest
	if err := writeJuiceFSJSON(juicefsRecoveryAbsencePath(p.RoundID, p.Attempt), s); err != nil {
		t.Fatal(err)
	}
	status, err := juicefsRecoveryAbsenceStatus(p.OperationID, p.RoundID, p.Attempt)
	if err != nil || status["liveAuthority"] != false || status["frozenAggregateDigest"] != frozen.FrozenAggregateDigest {
		t.Fatalf("historical frozen status = %#v, %v", status, err)
	}
	changed := frozen
	changed.LocalIncidentID = "other-local-incident"
	if _, err := juicefsRecoveryAbsence(changed); err == nil {
		t.Fatal("changed local incident replay unexpectedly accepted")
	}
}

func TestJuiceFSRecoveryAbsenceRejectsUnknownValidJSONJournal(t *testing.T) {
	if err := juicefsRecoveryAbsenceTypedJournal("operations", "operation-1", []byte(`{"operationId":"operation-1","kind":"quota","commandOp":"volume.juicefs_quota_repair","state":"invented"}`)); err == nil {
		t.Fatal("unknown but valid JSON operation state unexpectedly accepted")
	}
}
