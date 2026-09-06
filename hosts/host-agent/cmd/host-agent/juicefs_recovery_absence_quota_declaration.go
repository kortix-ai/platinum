package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

const juicefsRecoveryAbsenceMaxQuotaDeclarations = 1024
const juicefsRecoveryAbsenceMaxQuotaBaselineBytes = 64 << 10
const juicefsRecoveryAbsenceMaxQuotaBaselineTotal = 8 << 20

// juicefsRecoveryAbsenceQuotaDeclaration is supplementary semantic inventory.
// The raw journal fingerprint remains the authority for old inventory/proof
// comparisons; this declaration is intentionally not a progress projection.
type juicefsRecoveryAbsenceQuotaDeclaration struct {
	Version                int    `json:"version"`
	VolumeID               string `json:"volumeId"`
	OrganizationID         string `json:"organizationId"`
	NamespaceFingerprint   string `json:"namespaceFingerprint"`
	VolumeGeneration       string `json:"volumeGeneration"`
	QuotaBytes             int64  `json:"quotaBytes"`
	InodeQuota             int64  `json:"inodeQuota"`
	IncidentID             string `json:"incidentId"`
	QuotaRepairLeaseID     string `json:"quotaRepairLeaseId"`
	AgentGeneration        string `json:"agentGeneration"`
	PreviousRootGeneration string `json:"previousRootGeneration"`
	RootGeneration         string `json:"rootGeneration"`
	// Raw roots are parser-only: public inventory must never reveal their
	// private suffixes. SourceFingerprint binds the original bytes instead.
	RawPreviousRootGeneration string `json:"-"`
	RawRootGeneration         string `json:"-"`
	OperationID               string `json:"operationId,omitempty"`
	AckOperationID            string `json:"ackOperationId,omitempty"`
	State                     string `json:"state"`
	LogicalBytes              int64  `json:"logicalBytes"`
	LogicalInodes             int64  `json:"logicalInodes"`
	SourceFingerprint         string `json:"sourceFingerprint"`
}

func juicefsRecoveryAbsenceQuotaDeclarationFromRaw(raw []byte, filename string) (juicefsRecoveryAbsenceQuotaDeclaration, error) {
	var state juicefsQuotaRecoveryState
	if err := json.Unmarshal(raw, &state); err != nil {
		return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration JSON")
	}
	if state.VolumeID != filename || validateSharedID("volume_id", state.VolumeID) != nil || validateSharedID("organization_id", state.OrganizationID) != nil {
		return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration identity")
	}
	if len(state.NamespaceFingerprint) != 64 {
		return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration namespace")
	}
	for _, c := range state.NamespaceFingerprint {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration namespace")
		}
	}
	if state.State != "required" && state.State != "repairing" && state.State != "ready" && state.State != "acknowledged" && state.State != "manual_required" {
		return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration state")
	}
	const maxJSONSafe = int64(9007199254740991)
	if state.QuotaBytes < 1<<30 || state.QuotaBytes%(1<<30) != 0 || state.InodeQuota < 1 || state.LogicalBytes < 0 || state.LogicalInodes < 0 || state.QuotaBytes > maxJSONSafe || state.InodeQuota > maxJSONSafe || state.LogicalBytes > maxJSONSafe || state.LogicalInodes > maxJSONSafe {
		return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration quota")
	}
	if state.VolumeGeneration == "" || len(state.VolumeGeneration) > 19 || (len(state.VolumeGeneration) > 1 && state.VolumeGeneration[0] == '0') {
		return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration generation")
	}
	for _, c := range state.VolumeGeneration {
		if c < '0' || c > '9' {
			return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration generation")
		}
	}
	if _, err := strconv.ParseUint(state.VolumeGeneration, 10, 64); err != nil {
		return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration generation")
	}
	// A newly persisted required fence is intentionally observable before CP
	// admission assigns its lease/operation tuple. It is declarable history,
	// but the CP binder will not count the missing tuple as coverage.
	// The conservative initial and manual fences are deliberately allowed to
	// predate CP admission.  Once repair starts, however, every durable tuple
	// must be present and the acknowledgement must name a distinct operation.
	for _, item := range []struct{ name, value string }{{"quota_repair_incident_id", state.QuotaRepairIncidentID}, {"quota_repair_lease_id", state.QuotaRepairLeaseID}, {"operation_id", state.OperationID}, {"ack_operation_id", state.AckOperationID}} {
		if item.value != "" && validateSharedID(item.name, item.value) != nil {
			return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration recovery identity")
		}
	}
	if state.AgentGeneration != "" && !juicefsRecoveryAbsenceDecimalGeneration(state.AgentGeneration) {
		return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration agent generation")
	}
	if !juicefsRecoveryAbsenceValidRootGeneration(state.PreviousRootGeneration) || !juicefsRecoveryAbsenceValidRootGeneration(state.RootGeneration) {
		return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration root generation")
	}
	strictTuple := state.State == "repairing" || state.State == "ready" || state.State == "acknowledged"
	if strictTuple && (validateSharedID("quota_repair_incident_id", state.QuotaRepairIncidentID) != nil || validateSharedID("quota_repair_lease_id", state.QuotaRepairLeaseID) != nil || !juicefsRecoveryAbsenceDecimalGeneration(state.AgentGeneration)) {
		return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration recovery tuple")
	}
	if (state.State == "repairing" || state.State == "ready") && state.OperationID == "" {
		return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration repair operation")
	}
	if (state.State == "repairing" || state.State == "ready") && state.AckOperationID != "" {
		return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration premature acknowledgement")
	}
	if state.State != "acknowledged" && state.AckOperationID != "" {
		return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration acknowledgement state")
	}
	if state.State == "acknowledged" && (state.OperationID == "" || state.AckOperationID == "" || state.OperationID == state.AckOperationID) {
		return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration operations")
	}
	if (state.State == "ready" || state.State == "acknowledged") && (state.LogicalBytes > state.QuotaBytes || state.LogicalInodes > state.InodeQuota) {
		return juicefsRecoveryAbsenceQuotaDeclaration{}, errors.New("invalid quota declaration accounting")
	}
	fingerprint := sha256.Sum256(raw)
	return juicefsRecoveryAbsenceQuotaDeclaration{Version: 1, VolumeID: state.VolumeID, OrganizationID: state.OrganizationID, NamespaceFingerprint: state.NamespaceFingerprint, VolumeGeneration: state.VolumeGeneration, QuotaBytes: state.QuotaBytes, InodeQuota: state.InodeQuota, IncidentID: state.QuotaRepairIncidentID, QuotaRepairLeaseID: state.QuotaRepairLeaseID, AgentGeneration: state.AgentGeneration, PreviousRootGeneration: juicefsPublicRootGeneration(state.PreviousRootGeneration), RootGeneration: juicefsPublicRootGeneration(state.RootGeneration), RawPreviousRootGeneration: state.PreviousRootGeneration, RawRootGeneration: state.RootGeneration, OperationID: state.OperationID, AckOperationID: state.AckOperationID, State: state.State, LogicalBytes: state.LogicalBytes, LogicalInodes: state.LogicalInodes, SourceFingerprint: fmt.Sprintf("%x", fingerprint[:])}, nil
}

func juicefsRecoveryAbsenceDecimalGeneration(value string) bool {
	if value == "" || len(value) > 19 || (len(value) > 1 && value[0] == '0') {
		return false
	}
	for _, c := range value {
		if c < '0' || c > '9' {
			return false
		}
	}
	_, err := strconv.ParseUint(value, 10, 64)
	return err == nil
}

func juicefsRecoveryAbsenceValidRootGeneration(raw string) bool {
	if raw == "" || raw == "0" {
		return true
	}
	public := juicefsPublicRootGeneration(raw)
	return public != "0" && juicefsRecoveryAbsenceDecimalGeneration(public)
}

// juicefsRecoveryAbsenceValidateQuotaDeclarationBaseline makes the public
// semantic slice a checked projection of immutable private bytes.  Baseline
// keys are exact journal filenames, so neither a renamed file nor an extra
// quota journal can be hidden behind an otherwise matching volume id.
func juicefsRecoveryAbsenceValidateQuotaDeclarationBaseline(s juicefsRecoveryAbsenceState) error {
	if s.QuotaDeclarationVersion == 0 {
		if len(s.QuotaDeclarations) != 0 || len(s.QuotaDeclarationBaselines) != 0 {
			return errors.New("legacy quota declaration fields are malformed")
		}
		return nil
	}
	quotaCount := s.InventoryCounts["quota_recovery"]
	// JSON omits an empty map/slice on a zero-quota v1 proof.  That canonical
	// empty representation is safe; a nonempty inventory still requires the
	// exact raw baseline map and can never fall through this normalization.
	if s.QuotaDeclarationVersion != 1 || (s.QuotaDeclarationBaselines == nil && quotaCount != 0) || len(s.QuotaDeclarations) != len(s.QuotaDeclarationBaselines) || len(s.QuotaDeclarations) > juicefsRecoveryAbsenceMaxQuotaDeclarations || quotaCount != len(s.QuotaDeclarations) || juicefsRecoveryAbsenceValidateInventory(s.InventoryCounts, s.InventoryEntries, s.InventoryDigest) != nil {
		return errors.New("quota declaration baseline is incomplete")
	}
	if (s.State == "proved" || s.State == "frozen") && s.PerHostProofDigest != juicefsRecoveryAbsencePerHostProofDigest(s.juicefsRecoveryAbsenceRequest, s.BootID, s.CurrentAgentGeneration, s.CurrentRootGeneration, s.CurrentClientGeneration, s.InventoryDigest) {
		return errors.New("quota declaration proof digest is invalid")
	}
	declared := map[string]juicefsRecoveryAbsenceQuotaDeclaration{}
	for _, d := range s.QuotaDeclarations {
		if d.Version != 1 || d.VolumeID == "" || declared[d.VolumeID].VolumeID != "" {
			return errors.New("quota declaration is not bijective")
		}
		declared[d.VolumeID] = d
	}
	entries := map[string]string{}
	for _, entry := range s.InventoryEntries {
		if !strings.HasPrefix(entry, "quota_recovery/") {
			continue
		}
		parts := strings.Split(strings.TrimPrefix(entry, "quota_recovery/"), "/")
		if len(parts) != 2 || !strings.HasSuffix(parts[0], ".json") || parts[1] == "" || entries[parts[0]] != "" {
			return errors.New("quota declaration inventory is malformed")
		}
		entries[parts[0]] = parts[1]
	}
	if len(entries) != len(s.QuotaDeclarationBaselines) || len(entries) != s.InventoryCounts["quota_recovery"] {
		return errors.New("quota declaration inventory is not bijective")
	}
	total := 0
	for filename, raw := range s.QuotaDeclarationBaselines {
		total += len(raw)
		if !strings.HasSuffix(filename, ".json") || len(raw) == 0 || len(raw) > juicefsRecoveryAbsenceMaxQuotaBaselineBytes || total > juicefsRecoveryAbsenceMaxQuotaBaselineTotal {
			return errors.New("quota declaration baseline is malformed")
		}
		name := strings.TrimSuffix(filename, ".json")
		d, err := juicefsRecoveryAbsenceQuotaDeclarationFromRaw(raw, name)
		if err != nil || entries[filename] != d.SourceFingerprint || !juicefsRecoveryAbsenceQuotaDeclarationEqual(d, declared[name]) {
			return errors.New("quota declaration baseline does not bind inventory")
		}
	}
	return nil
}

func juicefsRecoveryAbsenceQuotaDeclarationEqual(a, b juicefsRecoveryAbsenceQuotaDeclaration) bool {
	// Raw root strings are deliberately non-persisted and therefore excluded.
	a.RawPreviousRootGeneration, a.RawRootGeneration = "", ""
	b.RawPreviousRootGeneration, b.RawRootGeneration = "", ""
	return a == b
}
