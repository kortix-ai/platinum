package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

const juicefsRecoveryAbsenceMaxGitQuotaDeclarations = 1024

// juicefsRecoveryAbsenceGitQuotaDeclaration is the public, non-progress
// projection of an immutable Git project quota journal.  Git projects have
// their own hard quotas; they are not volume generations in disguise.
type juicefsRecoveryAbsenceGitQuotaDeclaration struct {
	Version                   int    `json:"version"`
	ProjectID                 string `json:"projectId"`
	OrganizationID            string `json:"organizationId"`
	NamespaceFingerprint      string `json:"namespaceFingerprint"`
	ProjectQuotaBytes         int64  `json:"projectQuotaBytes"`
	ProjectInodeQuota         int64  `json:"projectInodeQuota"`
	IncidentID                string `json:"incidentId"`
	QuotaRepairLeaseID        string `json:"quotaRepairLeaseId"`
	AgentGeneration           string `json:"agentGeneration"`
	PreviousRootGeneration    string `json:"previousRootGeneration"`
	RootGeneration            string `json:"rootGeneration"`
	RawPreviousRootGeneration string `json:"-"`
	RawRootGeneration         string `json:"-"`
	OperationID               string `json:"operationId,omitempty"`
	AckOperationID            string `json:"ackOperationId,omitempty"`
	State                     string `json:"state"`
	LogicalBytes              int64  `json:"logicalBytes"`
	LogicalInodes             int64  `json:"logicalInodes"`
	SourceFingerprint         string `json:"sourceFingerprint"`
}

func juicefsRecoveryAbsenceGitQuotaDeclarationFromRaw(raw []byte, filename string) (juicefsRecoveryAbsenceGitQuotaDeclaration, error) {
	var state juicefsGitQuotaRecoveryState
	if err := json.Unmarshal(raw, &state); err != nil {
		return juicefsRecoveryAbsenceGitQuotaDeclaration{}, errors.New("invalid Git quota declaration JSON")
	}
	if state.ProjectID != filename || validateSharedID("project_id", state.ProjectID) != nil || validateSharedID("organization_id", state.OrganizationID) != nil || !juicefsRuntimeHex64(state.NamespaceFingerprint) {
		return juicefsRecoveryAbsenceGitQuotaDeclaration{}, errors.New("invalid Git quota declaration identity")
	}
	if juicefsGitValidateProjectQuota(juicefsGitRequest{ProjectQuotaBytes: state.ProjectQuotaBytes, ProjectInodeQuota: state.ProjectInodeQuota}) != nil || state.LogicalBytes < 0 || state.LogicalInodes < 0 || state.LogicalBytes > 9007199254740991 || state.LogicalInodes > 9007199254740991 {
		return juicefsRecoveryAbsenceGitQuotaDeclaration{}, errors.New("invalid Git quota declaration quota")
	}
	if state.State != "required" && state.State != "repairing" && state.State != "ready" && state.State != "acknowledged" && state.State != "manual_required" {
		return juicefsRecoveryAbsenceGitQuotaDeclaration{}, errors.New("invalid Git quota declaration state")
	}
	for _, item := range []struct{ name, value string }{{"quota_repair_incident_id", state.QuotaRepairIncidentID}, {"quota_repair_lease_id", state.QuotaRepairLeaseID}, {"operation_id", state.OperationID}, {"ack_operation_id", state.AckOperationID}} {
		if item.value != "" && validateSharedID(item.name, item.value) != nil {
			return juicefsRecoveryAbsenceGitQuotaDeclaration{}, errors.New("invalid Git quota declaration recovery identity")
		}
	}
	if state.AgentGeneration != "" && !juicefsRecoveryAbsenceDecimalGeneration(state.AgentGeneration) || !juicefsRecoveryAbsenceValidRootGeneration(state.PreviousRootGeneration) || !juicefsRecoveryAbsenceValidRootGeneration(state.RootGeneration) {
		return juicefsRecoveryAbsenceGitQuotaDeclaration{}, errors.New("invalid Git quota declaration generation")
	}
	strictTuple := state.State == "repairing" || state.State == "ready" || state.State == "acknowledged"
	if strictTuple && (validateSharedID("quota_repair_incident_id", state.QuotaRepairIncidentID) != nil || validateSharedID("quota_repair_lease_id", state.QuotaRepairLeaseID) != nil || !juicefsRecoveryAbsenceDecimalGeneration(state.AgentGeneration)) {
		return juicefsRecoveryAbsenceGitQuotaDeclaration{}, errors.New("invalid Git quota declaration recovery tuple")
	}
	if (state.State == "repairing" || state.State == "ready") && (state.OperationID == "" || state.AckOperationID != "") || state.State != "acknowledged" && state.AckOperationID != "" || state.State == "acknowledged" && (state.OperationID == "" || state.AckOperationID == "" || state.OperationID == state.AckOperationID) {
		return juicefsRecoveryAbsenceGitQuotaDeclaration{}, errors.New("invalid Git quota declaration operations")
	}
	if (state.State == "ready" || state.State == "acknowledged") && (state.LogicalBytes > state.ProjectQuotaBytes || state.LogicalInodes > state.ProjectInodeQuota) {
		return juicefsRecoveryAbsenceGitQuotaDeclaration{}, errors.New("invalid Git quota declaration accounting")
	}
	fingerprint := sha256.Sum256(raw)
	return juicefsRecoveryAbsenceGitQuotaDeclaration{Version: 1, ProjectID: state.ProjectID, OrganizationID: state.OrganizationID, NamespaceFingerprint: state.NamespaceFingerprint, ProjectQuotaBytes: state.ProjectQuotaBytes, ProjectInodeQuota: state.ProjectInodeQuota, IncidentID: state.QuotaRepairIncidentID, QuotaRepairLeaseID: state.QuotaRepairLeaseID, AgentGeneration: state.AgentGeneration, PreviousRootGeneration: juicefsPublicRootGeneration(state.PreviousRootGeneration), RootGeneration: juicefsPublicRootGeneration(state.RootGeneration), RawPreviousRootGeneration: state.PreviousRootGeneration, RawRootGeneration: state.RootGeneration, OperationID: state.OperationID, AckOperationID: state.AckOperationID, State: state.State, LogicalBytes: state.LogicalBytes, LogicalInodes: state.LogicalInodes, SourceFingerprint: fmt.Sprintf("%x", fingerprint[:])}, nil
}

func juicefsRecoveryAbsenceValidateGitQuotaDeclarationBaseline(s juicefsRecoveryAbsenceState) error {
	if s.GitQuotaDeclarationVersion == 0 {
		if len(s.GitQuotaDeclarations) != 0 || len(s.GitQuotaDeclarationBaselines) != 0 {
			return errors.New("legacy Git quota declaration fields are malformed")
		}
		return nil
	}
	gitCount := s.InventoryCounts["git_recovery"]
	if s.GitQuotaDeclarationVersion != 1 || (s.GitQuotaDeclarationBaselines == nil && gitCount != 0) || len(s.GitQuotaDeclarations) != len(s.GitQuotaDeclarationBaselines) || len(s.GitQuotaDeclarations) > juicefsRecoveryAbsenceMaxGitQuotaDeclarations || gitCount != len(s.GitQuotaDeclarations) || juicefsRecoveryAbsenceValidateInventory(s.InventoryCounts, s.InventoryEntries, s.InventoryDigest) != nil {
		return errors.New("Git quota declaration baseline is incomplete")
	}
	if (s.State == "proved" || s.State == "frozen") && s.PerHostProofDigest != juicefsRecoveryAbsencePerHostProofDigest(s.juicefsRecoveryAbsenceRequest, s.BootID, s.CurrentAgentGeneration, s.CurrentRootGeneration, s.CurrentClientGeneration, s.InventoryDigest) {
		return errors.New("Git quota declaration proof digest is invalid")
	}
	declared := map[string]juicefsRecoveryAbsenceGitQuotaDeclaration{}
	for _, d := range s.GitQuotaDeclarations {
		if d.Version != 1 || d.ProjectID == "" || declared[d.ProjectID].ProjectID != "" {
			return errors.New("Git quota declaration is not bijective")
		}
		declared[d.ProjectID] = d
	}
	entries := map[string]string{}
	for _, entry := range s.InventoryEntries {
		if !strings.HasPrefix(entry, "git_recovery/") {
			continue
		}
		parts := strings.Split(strings.TrimPrefix(entry, "git_recovery/"), "/")
		if len(parts) != 2 || !strings.HasSuffix(parts[0], ".json") || parts[1] == "" || entries[parts[0]] != "" {
			return errors.New("Git quota declaration inventory is malformed")
		}
		entries[parts[0]] = parts[1]
	}
	if len(entries) != len(s.GitQuotaDeclarationBaselines) || len(entries) != gitCount {
		return errors.New("Git quota declaration inventory is not bijective")
	}
	total := 0
	for _, raw := range s.QuotaDeclarationBaselines {
		total += len(raw)
	}
	for filename, raw := range s.GitQuotaDeclarationBaselines {
		total += len(raw)
		if !strings.HasSuffix(filename, ".json") || len(raw) == 0 || len(raw) > juicefsRecoveryAbsenceMaxQuotaBaselineBytes || total > juicefsRecoveryAbsenceMaxQuotaBaselineTotal {
			return errors.New("Git quota declaration baseline is malformed")
		}
		name := strings.TrimSuffix(filename, ".json")
		d, err := juicefsRecoveryAbsenceGitQuotaDeclarationFromRaw(raw, name)
		if err != nil || entries[filename] != d.SourceFingerprint || !juicefsRecoveryAbsenceGitQuotaDeclarationEqual(d, declared[name]) {
			return errors.New("Git quota declaration baseline does not bind inventory")
		}
	}
	return nil
}

func juicefsRecoveryAbsenceGitQuotaDeclarationEqual(a, b juicefsRecoveryAbsenceGitQuotaDeclaration) bool {
	a.RawPreviousRootGeneration, a.RawRootGeneration = "", ""
	b.RawPreviousRootGeneration, b.RawRootGeneration = "", ""
	return a == b
}
