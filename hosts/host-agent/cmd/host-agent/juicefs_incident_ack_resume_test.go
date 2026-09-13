package main

import (
	"bytes"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func juicefsManualAckFixture(t *testing.T) (juicefsOperationStatusRequest, juicefsRootRecoveryIncidentState) {
	t.Helper()
	oldOperations, oldIncidents := juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot
	juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot = t.TempDir(), t.TempDir()
	t.Cleanup(func() { juicefsOperationStateRoot, juicefsRootRecoveryIncidentStateRoot = oldOperations, oldIncidents })
	payload, _ := json.Marshal(map[string]any{
		"operationId": "lease_original-incident-ack", "kind": "root_recovery_incident_ack", "resumeManual": true,
		"incidentId": "incident_original", "previousRootGeneration": "41", "rootGeneration": "42", "agentGeneration": "agent_original",
		"quotaRecoveryManifestComplete": false, "rootTransportRecoveryManifestComplete": true, "gitQuotaRecoveryManifestComplete": false,
		"quotaRecoveryCount": 1, "rootTransportRecoveryCount": 0, "gitQuotaRecoveryCount": 2,
		"quotaRecoveryDigest": strings.Repeat("a", 64), "rootTransportRecoveryDigest": strings.Repeat("b", 64), "gitQuotaRecoveryDigest": strings.Repeat("c", 64),
	})
	var p juicefsOperationStatusRequest
	if err := json.Unmarshal(payload, &p); err != nil {
		t.Fatal(err)
	}
	if err := juicefsPersistOperationIntent("volume.juicefs_root_recovery_incident_ack", payload); err != nil {
		t.Fatal(err)
	}
	r, err := juicefsReadOperationReplayReceipt(p.OperationID)
	if err != nil {
		t.Fatal(err)
	}
	if err := juicefsMarkOperationManualRequired(r); err != nil {
		t.Fatal(err)
	}
	state := juicefsRootRecoveryIncidentState{
		IncidentID: p.IncidentID, PreviousRootGeneration: "41\x00private-superblock", RootGeneration: "42\x00private-superblock", AgentGeneration: p.AgentGeneration,
		QuotaRecoveryManifestComplete: *p.QuotaRecoveryManifestComplete, RootTransportRecoveryManifestComplete: *p.RootTransportRecoveryManifestComplete, GitQuotaRecoveryManifestComplete: *p.GitQuotaRecoveryManifestComplete,
		QuotaRecoveryCount: *p.QuotaRecoveryCount, RootTransportRecoveryCount: *p.RootTransportRecoveryCount, GitQuotaRecoveryCount: *p.GitQuotaRecoveryCount,
		QuotaRecoveryDigest: p.QuotaRecoveryDigest, RootTransportRecoveryDigest: p.RootTransportRecoveryDigest, GitQuotaRecoveryDigest: p.GitQuotaRecoveryDigest,
		State: "acknowledged", AckOperationID: p.OperationID,
	}
	if err := writeJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(p.IncidentID), state); err != nil {
		t.Fatal(err)
	}
	return p, state
}

func TestJuiceFSManualIncidentAckOnlyReconstructsExactAcknowledgedState(t *testing.T) {
	p, _ := juicefsManualAckFixture(t)
	juicefsRootMountState.Lock()
	oldFenced := juicefsRootMountState.fenced
	juicefsRootMountState.fenced = true
	juicefsRootMountState.Unlock()
	t.Cleanup(func() {
		juicefsRootMountState.Lock()
		juicefsRootMountState.fenced = oldFenced
		juicefsRootMountState.Unlock()
	})
	before, err := os.ReadFile(juicefsRootRecoveryIncidentStatePath(p.IncidentID))
	if err != nil {
		t.Fatal(err)
	}
	if status, err := juicefsOperationStatus(p.OperationID); err != nil || status["state"] != "manual_required" {
		t.Fatalf("ordinary status reopened manual ACK: %+v %v", status, err)
	}
	status, err := juicefsOperationStatusWithResume(p)
	if err != nil || status["state"] != "succeeded" || status["operationId"] != p.OperationID || status["kind"] != p.Kind {
		t.Fatalf("manual ACK did not reconstruct exact original receipt: %+v %v", status, err)
	}
	result, ok := status["result"].(map[string]any)
	if !ok || result["acknowledged"] != true || result["incidentId"] != p.IncidentID || result["rootGeneration"] != p.RootGeneration || result["quotaRecoveryDigest"] != p.QuotaRecoveryDigest {
		t.Fatalf("reconstructed ACK lost exact parent evidence: %+v", status)
	}
	after, _ := os.ReadFile(juicefsRootRecoveryIncidentStatePath(p.IncidentID))
	if !bytes.Equal(before, after) || !juicefsRootMountFenced() {
		t.Fatal("status proof mutated incident acknowledgement or unfenced the host")
	}
	completed, _ := os.ReadFile(juicefsOperationReceiptPath(p.OperationID))
	if _, err := juicefsOperationStatusWithResume(p); err != nil {
		t.Fatal(err)
	}
	again, _ := os.ReadFile(juicefsOperationReceiptPath(p.OperationID))
	if !bytes.Equal(completed, again) {
		t.Fatal("repeated exact status rewrote an immutable completion receipt")
	}
}

func TestJuiceFSManualIncidentAckRequiresEveryOriginalManifestField(t *testing.T) {
	p, _ := juicefsManualAckFixture(t)
	for name, mutate := range map[string]func(map[string]any){
		"operation":      func(m map[string]any) { m["operationId"] = "other-incident-ack" },
		"incident":       func(m map[string]any) { m["incidentId"] = "incident_other" },
		"previous":       func(m map[string]any) { m["previousRootGeneration"] = "40" },
		"root":           func(m map[string]any) { m["rootGeneration"] = "43" },
		"agent":          func(m map[string]any) { m["agentGeneration"] = "agent_other" },
		"quota complete": func(m map[string]any) { m["quotaRecoveryManifestComplete"] = true },
		"root complete":  func(m map[string]any) { m["rootTransportRecoveryManifestComplete"] = false },
		"git complete":   func(m map[string]any) { m["gitQuotaRecoveryManifestComplete"] = true },
		"quota count":    func(m map[string]any) { m["quotaRecoveryCount"] = 2 },
		"root count":     func(m map[string]any) { m["rootTransportRecoveryCount"] = 1 },
		"git count":      func(m map[string]any) { m["gitQuotaRecoveryCount"] = 3 },
		"quota digest":   func(m map[string]any) { m["quotaRecoveryDigest"] = strings.Repeat("d", 64) },
		"root digest":    func(m map[string]any) { m["rootTransportRecoveryDigest"] = strings.Repeat("d", 64) },
		"git digest":     func(m map[string]any) { m["gitQuotaRecoveryDigest"] = strings.Repeat("d", 64) },
		"volume":         func(m map[string]any) { m["volumeId"] = "vol_wrong" },
		"organization":   func(m map[string]any) { m["organizationId"] = "org_wrong" },
		"missing false":  func(m map[string]any) { delete(m, "quotaRecoveryManifestComplete") },
		"missing zero":   func(m map[string]any) { delete(m, "rootTransportRecoveryCount") },
		"unsafe counter": func(m map[string]any) { m["quotaRecoveryCount"] = int64(juicefsMetricsMaxCounter) + 1 },
	} {
		t.Run(name, func(t *testing.T) {
			encoded, _ := json.Marshal(p)
			var payload map[string]any
			if err := json.Unmarshal(encoded, &payload); err != nil {
				t.Fatal(err)
			}
			delete(payload, "volumeGeneration") // omitted in the actual filesystem-scoped envelope
			mutate(payload)
			encoded, _ = json.Marshal(payload)
			var wrong juicefsOperationStatusRequest
			if err := json.Unmarshal(encoded, &wrong); err != nil {
				t.Fatal(err)
			}
			if _, err := juicefsOperationStatusWithResume(wrong); err == nil {
				t.Fatal("mismatched manual ACK crossed immutable authority guard")
			}
			r, err := juicefsReadOperationReplayReceipt(p.OperationID)
			if err != nil || r.State != "manual_required" {
				t.Fatal("mismatched manual ACK changed original receipt")
			}
		})
	}
}

func TestJuiceFSManualIncidentAckCannotAcknowledgeRequiredOrMismatchedIncident(t *testing.T) {
	for name, mutate := range map[string]func(*juicefsRootRecoveryIncidentState){
		"required":  func(s *juicefsRootRecoveryIncidentState) { s.State = "required"; s.AckOperationID = "" },
		"unknown":   func(s *juicefsRootRecoveryIncidentState) { s.State = "unknown" },
		"operation": func(s *juicefsRootRecoveryIncidentState) { s.AckOperationID = "ack_other" },
		"incident":  func(s *juicefsRootRecoveryIncidentState) { s.IncidentID = "incident_other" },
		"previous":  func(s *juicefsRootRecoveryIncidentState) { s.PreviousRootGeneration = "40\x00other" },
		"root":      func(s *juicefsRootRecoveryIncidentState) { s.RootGeneration = "43\x00other" },
		"agent":     func(s *juicefsRootRecoveryIncidentState) { s.AgentGeneration = "agent_other" },
		"quota complete": func(s *juicefsRootRecoveryIncidentState) {
			s.QuotaRecoveryManifestComplete = !s.QuotaRecoveryManifestComplete
		},
		"root complete": func(s *juicefsRootRecoveryIncidentState) {
			s.RootTransportRecoveryManifestComplete = !s.RootTransportRecoveryManifestComplete
		},
		"git complete": func(s *juicefsRootRecoveryIncidentState) {
			s.GitQuotaRecoveryManifestComplete = !s.GitQuotaRecoveryManifestComplete
		},
		"quota count":  func(s *juicefsRootRecoveryIncidentState) { s.QuotaRecoveryCount++ },
		"root count":   func(s *juicefsRootRecoveryIncidentState) { s.RootTransportRecoveryCount++ },
		"git count":    func(s *juicefsRootRecoveryIncidentState) { s.GitQuotaRecoveryCount++ },
		"quota digest": func(s *juicefsRootRecoveryIncidentState) { s.QuotaRecoveryDigest = strings.Repeat("d", 64) },
		"root digest":  func(s *juicefsRootRecoveryIncidentState) { s.RootTransportRecoveryDigest = strings.Repeat("d", 64) },
		"git digest":   func(s *juicefsRootRecoveryIncidentState) { s.GitQuotaRecoveryDigest = strings.Repeat("d", 64) },
	} {
		t.Run(name, func(t *testing.T) {
			p, state := juicefsManualAckFixture(t)
			mutate(&state)
			path := juicefsRootRecoveryIncidentStatePath(p.IncidentID)
			if err := writeJuiceFSJSON(path, state); err != nil {
				t.Fatal(err)
			}
			before, _ := os.ReadFile(path)
			status, err := juicefsOperationStatusWithResume(p)
			if err != nil || status["state"] != "manual_required" || status["result"] != nil {
				t.Fatalf("unproven incident was acknowledged by status: %+v %v", status, err)
			}
			after, _ := os.ReadFile(path)
			if !bytes.Equal(before, after) {
				t.Fatal("read-only status mutated root incident state")
			}
		})
	}
}
