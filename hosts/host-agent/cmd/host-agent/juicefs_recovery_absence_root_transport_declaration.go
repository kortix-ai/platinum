package main

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

const juicefsRecoveryAbsenceMaxRootTransportDeclarations = 1024

// juicefsRecoveryAbsenceRootTransportDeclaration is the public, immutable
// projection of an RO transport-recovery journal. The journal does not carry
// the participant host, attachment mode, or recovery lease; those are trusted
// contextual facts owned by the control plane and must never be invented here.
//
// Raw root strings remain parser-only. SourceFingerprint binds their original
// durable bytes while the public projection exposes numeric roots only.
type juicefsRecoveryAbsenceRootTransportDeclaration struct {
	Version                   int    `json:"version"`
	AttachmentID              string `json:"attachmentId"`
	VolumeID                  string `json:"volumeId"`
	OrganizationID            string `json:"organizationId"`
	NamespaceFingerprint      string `json:"namespaceFingerprint"`
	VolumeGeneration          string `json:"volumeGeneration"`
	IncidentID                string `json:"incidentId"`
	AgentGeneration           string `json:"agentGeneration"`
	PreviousRootGeneration    string `json:"previousRootGeneration"`
	RootGeneration            string `json:"rootGeneration"`
	RawPreviousRootGeneration string `json:"-"`
	RawRootGeneration         string `json:"-"`
	AttachEpoch               int64  `json:"attachEpoch"`
	AckOperationID            string `json:"ackOperationId,omitempty"`
	NewAttachEpoch            int64  `json:"newAttachEpoch,omitempty"`
	State                     string `json:"state"`
	SourceFingerprint         string `json:"sourceFingerprint"`
}

func juicefsRecoveryAbsenceRootTransportDeclarationFromRaw(raw []byte, filename string) (juicefsRecoveryAbsenceRootTransportDeclaration, error) {
	var state juicefsRootRecoveryState
	if err := json.Unmarshal(raw, &state); err != nil {
		return juicefsRecoveryAbsenceRootTransportDeclaration{}, errors.New("invalid root transport declaration JSON")
	}
	if state.AttachmentID != filename || validateSharedID("attachment_id", state.AttachmentID) != nil || validateSharedID("volume_id", state.VolumeID) != nil || validateSharedID("organization_id", state.OrganizationID) != nil || validateSharedID("incident_id", state.IncidentID) != nil || !juicefsRuntimeHex64(state.NamespaceFingerprint) {
		return juicefsRecoveryAbsenceRootTransportDeclaration{}, errors.New("invalid root transport declaration identity")
	}
	if !juicefsRecoveryAbsenceDecimalGeneration(state.VolumeGeneration) || !juicefsRecoveryAbsenceDecimalGeneration(state.AgentGeneration) || !juicefsRecoveryAbsenceValidRootGeneration(state.PreviousRootGeneration) || !juicefsRecoveryAbsenceValidRootGeneration(state.RootGeneration) {
		return juicefsRecoveryAbsenceRootTransportDeclaration{}, errors.New("invalid root transport declaration generation")
	}
	if state.AttachEpoch < 1 || state.AttachEpoch > int64(juicefsMetricsMaxCounter) {
		return juicefsRecoveryAbsenceRootTransportDeclaration{}, errors.New("invalid root transport declaration attachment epoch")
	}
	switch state.State {
	case "transport_required":
		if state.AckOperationID != "" || state.NewAttachEpoch != 0 {
			return juicefsRecoveryAbsenceRootTransportDeclaration{}, errors.New("invalid root transport declaration pending acknowledgement")
		}
	case "acknowledged":
		if validateSharedID("ack_operation_id", state.AckOperationID) != nil || state.NewAttachEpoch <= state.AttachEpoch || state.NewAttachEpoch > int64(juicefsMetricsMaxCounter) {
			return juicefsRecoveryAbsenceRootTransportDeclaration{}, errors.New("invalid root transport declaration acknowledgement")
		}
	default:
		return juicefsRecoveryAbsenceRootTransportDeclaration{}, errors.New("invalid root transport declaration state")
	}
	fingerprint := sha256.Sum256(raw)
	return juicefsRecoveryAbsenceRootTransportDeclaration{
		Version: 1, AttachmentID: state.AttachmentID, VolumeID: state.VolumeID,
		OrganizationID: state.OrganizationID, NamespaceFingerprint: state.NamespaceFingerprint,
		VolumeGeneration: state.VolumeGeneration, IncidentID: state.IncidentID,
		AgentGeneration:           state.AgentGeneration,
		PreviousRootGeneration:    juicefsPublicRootGeneration(state.PreviousRootGeneration),
		RootGeneration:            juicefsPublicRootGeneration(state.RootGeneration),
		RawPreviousRootGeneration: state.PreviousRootGeneration, RawRootGeneration: state.RootGeneration,
		AttachEpoch: state.AttachEpoch, AckOperationID: state.AckOperationID,
		NewAttachEpoch: state.NewAttachEpoch, State: state.State,
		SourceFingerprint: fmt.Sprintf("%x", fingerprint[:]),
	}, nil
}

// juicefsRecoveryAbsenceValidateRootTransportDeclarationBaseline binds every
// public declaration to one exact root_recovery journal filename and raw hash.
// The aggregate private-byte ceiling is shared with volume and Git declarations
// so adding this semantic view cannot evade the existing absence-record bound.
func juicefsRecoveryAbsenceValidateRootTransportDeclarationBaseline(s juicefsRecoveryAbsenceState) error {
	if s.RootTransportDeclarationVersion == 0 {
		if len(s.RootTransportDeclarations) != 0 || len(s.RootTransportDeclarationBaselines) != 0 {
			return errors.New("legacy root transport declaration fields are malformed")
		}
		return nil
	}
	rootCount := s.InventoryCounts["root_recovery"]
	if s.RootTransportDeclarationVersion != 1 || (s.RootTransportDeclarationBaselines == nil && rootCount != 0) || len(s.RootTransportDeclarations) != len(s.RootTransportDeclarationBaselines) || len(s.RootTransportDeclarations) > juicefsRecoveryAbsenceMaxRootTransportDeclarations || rootCount != len(s.RootTransportDeclarations) || juicefsRecoveryAbsenceValidateInventory(s.InventoryCounts, s.InventoryEntries, s.InventoryDigest) != nil {
		return errors.New("root transport declaration baseline is incomplete")
	}
	if (s.State == "proved" || s.State == "frozen") && s.PerHostProofDigest != juicefsRecoveryAbsencePerHostProofDigest(s.juicefsRecoveryAbsenceRequest, s.BootID, s.CurrentAgentGeneration, s.CurrentRootGeneration, s.CurrentClientGeneration, s.InventoryDigest) {
		return errors.New("root transport declaration proof digest is invalid")
	}
	declared := map[string]juicefsRecoveryAbsenceRootTransportDeclaration{}
	for _, d := range s.RootTransportDeclarations {
		if d.Version != 1 || d.AttachmentID == "" || declared[d.AttachmentID].AttachmentID != "" {
			return errors.New("root transport declaration is not bijective")
		}
		declared[d.AttachmentID] = d
	}
	entries := map[string]string{}
	for _, entry := range s.InventoryEntries {
		if !strings.HasPrefix(entry, "root_recovery/") {
			continue
		}
		parts := strings.Split(strings.TrimPrefix(entry, "root_recovery/"), "/")
		if len(parts) != 2 || !strings.HasSuffix(parts[0], ".json") || parts[1] == "" || entries[parts[0]] != "" {
			return errors.New("root transport declaration inventory is malformed")
		}
		entries[parts[0]] = parts[1]
	}
	if len(entries) != len(s.RootTransportDeclarationBaselines) || len(entries) != rootCount {
		return errors.New("root transport declaration inventory is not bijective")
	}
	total := 0
	for _, baselines := range []map[string][]byte{s.QuotaDeclarationBaselines, s.GitQuotaDeclarationBaselines, s.RootTransportDeclarationBaselines} {
		for _, raw := range baselines {
			total += len(raw)
			if len(raw) == 0 || len(raw) > juicefsRecoveryAbsenceMaxQuotaBaselineBytes || total > juicefsRecoveryAbsenceMaxQuotaBaselineTotal {
				return errors.New("root transport declaration baseline exceeds bounds")
			}
		}
	}
	for filename, raw := range s.RootTransportDeclarationBaselines {
		if !strings.HasSuffix(filename, ".json") {
			return errors.New("root transport declaration baseline is malformed")
		}
		name := strings.TrimSuffix(filename, ".json")
		d, err := juicefsRecoveryAbsenceRootTransportDeclarationFromRaw(raw, name)
		if err != nil || entries[filename] != d.SourceFingerprint || !juicefsRecoveryAbsenceRootTransportDeclarationEqual(d, declared[name]) {
			return errors.New("root transport declaration baseline does not bind inventory")
		}
	}
	return nil
}

func juicefsRecoveryAbsenceRootTransportDeclarationEqual(a, b juicefsRecoveryAbsenceRootTransportDeclaration) bool {
	a.RawPreviousRootGeneration, a.RawRootGeneration = "", ""
	b.RawPreviousRootGeneration, b.RawRootGeneration = "", ""
	return a == b
}
