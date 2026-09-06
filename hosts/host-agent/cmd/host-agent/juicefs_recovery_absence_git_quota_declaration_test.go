package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"testing"
)

func TestJuicefsRecoveryAbsenceGitQuotaDeclarationProducerAndBaseline(t *testing.T) {
	state := juicefsGitQuotaRecoveryState{ProjectID: "project_declaration", OrganizationID: "org_declaration", NamespaceFingerprint: strings.Repeat("a", 64), ProjectQuotaBytes: 2 << 30, ProjectInodeQuota: 19, QuotaRepairIncidentID: "incident_declaration", QuotaRepairLeaseID: "lease_declaration", AgentGeneration: "42", PreviousRootGeneration: "9\x00private", RootGeneration: "10\x00private", OperationID: "repair_declaration", State: "ready", LogicalBytes: 1, LogicalInodes: 1}
	raw, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	d, err := juicefsRecoveryAbsenceGitQuotaDeclarationFromRaw(raw, state.ProjectID)
	if err != nil || d.ProjectID != state.ProjectID || d.ProjectQuotaBytes != state.ProjectQuotaBytes || d.RootGeneration != "10" || d.RawRootGeneration != state.RootGeneration {
		t.Fatalf("declaration=%#v err=%v", d, err)
	}
	if public, err := json.Marshal(d); err != nil || strings.Contains(string(public), "private") {
		t.Fatalf("private root escaped: %s %v", public, err)
	}
	entry := "git_recovery/" + state.ProjectID + ".json/" + d.SourceFingerprint
	h := sha256.Sum256([]byte(entry))
	s := juicefsRecoveryAbsenceState{State: "started", GitQuotaDeclarationVersion: 1, GitQuotaDeclarations: []juicefsRecoveryAbsenceGitQuotaDeclaration{d}, GitQuotaDeclarationBaselines: map[string][]byte{state.ProjectID + ".json": raw}, InventoryCounts: map[string]int{"git_recovery": 1}, InventoryEntries: []string{entry}, InventoryDigest: hex.EncodeToString(h[:])}
	if err := juicefsRecoveryAbsenceValidateGitQuotaDeclarationBaseline(s); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsRecoveryAbsenceCheckedReceipt(s, false); err != nil {
		t.Fatal(err)
	}
	for _, mutate := range []func(*juicefsRecoveryAbsenceState){
		func(x *juicefsRecoveryAbsenceState) { x.GitQuotaDeclarationBaselines[state.ProjectID+".json"][0] ^= 1 },
		func(x *juicefsRecoveryAbsenceState) { x.GitQuotaDeclarations[0].ProjectQuotaBytes++ },
		func(x *juicefsRecoveryAbsenceState) {
			x.InventoryEntries[0] = "git_recovery/other.json/" + d.SourceFingerprint
		},
	} {
		bad := s
		bad.GitQuotaDeclarations = append([]juicefsRecoveryAbsenceGitQuotaDeclaration(nil), s.GitQuotaDeclarations...)
		bad.GitQuotaDeclarationBaselines = map[string][]byte{state.ProjectID + ".json": append([]byte(nil), raw...)}
		mutate(&bad)
		if err := juicefsRecoveryAbsenceValidateGitQuotaDeclarationBaseline(bad); err == nil {
			t.Fatal("accepted tampered Git baseline")
		}
	}
	legacy := s
	legacy.GitQuotaDeclarationVersion, legacy.GitQuotaDeclarations, legacy.GitQuotaDeclarationBaselines = 0, nil, nil
	if err := juicefsRecoveryAbsenceValidateGitQuotaDeclarationBaseline(legacy); err != nil {
		t.Fatalf("legacy Git selector changed: %v", err)
	}
}

func TestJuicefsRecoveryAbsenceGitQuotaDeclarationRejectsProducerProgressDrift(t *testing.T) {
	base := juicefsGitQuotaRecoveryState{ProjectID: "project_progress", OrganizationID: "org_progress", NamespaceFingerprint: strings.Repeat("b", 64), ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 1, QuotaRepairIncidentID: "incident_progress", QuotaRepairLeaseID: "lease_progress", AgentGeneration: "7", PreviousRootGeneration: "1", RootGeneration: "2", OperationID: "repair_progress", State: "ready"}
	for _, state := range []juicefsGitQuotaRecoveryState{base, func() juicefsGitQuotaRecoveryState {
		x := base
		x.State, x.AckOperationID = "acknowledged", "ack_progress"
		return x
	}()} {
		raw := mustJSON(t, state)
		if _, err := juicefsRecoveryAbsenceGitQuotaDeclarationFromRaw(raw, state.ProjectID); err != nil {
			t.Fatalf("producer phase %s rejected: %v", state.State, err)
		}
	}
	bad := base
	bad.LogicalBytes = bad.ProjectQuotaBytes + 1
	if _, err := juicefsRecoveryAbsenceGitQuotaDeclarationFromRaw(mustJSON(t, bad), bad.ProjectID); err == nil {
		t.Fatal("accepted ready usage above project quota")
	}
}

func TestJuicefsRecoveryAbsenceGitQuotaDeclarationActualRequiredProducers(t *testing.T) {
	oldManifest, oldRecovery, oldOps := juicefsGitWriterManifestRoot, juicefsGitQuotaRecoveryStateRoot, juicefsOperationStateRoot
	juicefsGitWriterManifestRoot, juicefsGitQuotaRecoveryStateRoot, juicefsOperationStateRoot = t.TempDir(), t.TempDir(), t.TempDir()
	t.Cleanup(func() {
		juicefsGitWriterManifestRoot, juicefsGitQuotaRecoveryStateRoot, juicefsOperationStateRoot = oldManifest, oldRecovery, oldOps
	})
	request := juicefsGitRequest{ProjectID: "project_manifest", OrganizationID: "org_manifest", NamespaceFingerprint: strings.Repeat("c", 64), ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 7}
	if err := juicefsGitRecordRootWriterIntent(request); err != nil {
		t.Fatal(err)
	}
	if complete, err := juicefsMarkGitProjectQuotaRecoveryRequiredForIncident("incident_manifest", "1", "2"); err != nil || !complete {
		t.Fatalf("manifest producer complete=%v err=%v", complete, err)
	}
	state, err := juicefsReadGitQuotaRecoveryState(request.ProjectID)
	if err != nil || state.State != "required" {
		t.Fatalf("manifest required state=%#v err=%v", state, err)
	}
	if _, err := juicefsRecoveryAbsenceGitQuotaDeclarationFromRaw(mustJSON(t, state), request.ProjectID); err != nil {
		t.Fatalf("manifest producer declaration: %v", err)
	}

	init := juicefsRootRecoveryConservativeInitRequest{ProjectID: "project_conservative", OrganizationID: "org_manifest", NamespaceFingerprint: strings.Repeat("d", 64), ProjectQuotaBytes: 1 << 30, ProjectInodeQuota: 7, IncidentID: "incident_conservative", QuotaRepairLeaseID: "lease_conservative", AgentGeneration: "8", PreviousRootGeneration: "1", RootGeneration: "2"}
	if _, err := juicefsConservativeInitProject(init); err != nil {
		t.Fatal(err)
	}
	state, err = juicefsReadGitQuotaRecoveryState(init.ProjectID)
	if err != nil || state.State != "required" {
		t.Fatalf("conservative required state=%#v err=%v", state, err)
	}
	if _, err := juicefsRecoveryAbsenceGitQuotaDeclarationFromRaw(mustJSON(t, state), init.ProjectID); err != nil {
		t.Fatalf("conservative producer declaration: %v", err)
	}
}
