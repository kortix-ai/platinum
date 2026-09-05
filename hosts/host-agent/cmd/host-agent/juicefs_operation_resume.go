package main

import (
	"encoding/json"
	"errors"
)

type juicefsOperationStatusRequest struct {
	CancelUnmaterialized                  bool            `json:"cancelUnmaterialized"`
	FilesystemRecoveryIncidentID          string          `json:"filesystemRecoveryIncidentId"`
	FilesystemRecoveryLeaseID             string          `json:"filesystemRecoveryLeaseId"`
	OperationID                           string          `json:"operationId"`
	ResumeManual                          bool            `json:"resumeManual"`
	Kind                                  string          `json:"kind"`
	OrganizationID                        string          `json:"organizationId"`
	VolumeID                              string          `json:"volumeId"`
	VolumeGeneration                      json.RawMessage `json:"volumeGeneration"`
	NamespaceFingerprint                  string          `json:"namespaceFingerprint"`
	AttachmentID                          string          `json:"attachmentId"`
	AttachEpoch                           int64           `json:"attachEpoch"`
	CheckpointLeaseID                     string          `json:"checkpointLeaseId"`
	QuiesceOperationID                    string          `json:"quiesceOperationId"`
	SnapshotID                            string          `json:"snapshotId"`
	DeleteLeaseID                         string          `json:"deleteLeaseId"`
	QuotaRepairLeaseID                    string          `json:"quotaRepairLeaseId"`
	IncidentID                            string          `json:"incidentId"`
	PreviousRootGeneration                string          `json:"previousRootGeneration"`
	RootGeneration                        string          `json:"rootGeneration"`
	AgentGeneration                       string          `json:"agentGeneration"`
	QuotaRecoveryManifestComplete         *bool           `json:"quotaRecoveryManifestComplete"`
	RootTransportRecoveryManifestComplete *bool           `json:"rootTransportRecoveryManifestComplete"`
	GitQuotaRecoveryManifestComplete      *bool           `json:"gitQuotaRecoveryManifestComplete"`
	QuotaRecoveryCount                    *int64          `json:"quotaRecoveryCount"`
	RootTransportRecoveryCount            *int64          `json:"rootTransportRecoveryCount"`
	GitQuotaRecoveryCount                 *int64          `json:"gitQuotaRecoveryCount"`
	QuotaRecoveryDigest                   string          `json:"quotaRecoveryDigest"`
	RootTransportRecoveryDigest           string          `json:"rootTransportRecoveryDigest"`
	GitQuotaRecoveryDigest                string          `json:"gitQuotaRecoveryDigest"`
}

// Regular status never reopens a manual operation. An explicit CP recovery
// command may retry only the exact retained operation, under its existing
// host, namespace, volume generation, attachment epoch and checkpoint lease.
// The durable receipt is never reset or replaced by a new operation ID.
func juicefsOperationStatusWithResume(p juicefsOperationStatusRequest) (map[string]any, error) {
	if p.CancelUnmaterialized {
		return juicefsCancelUnmaterializedCreate(p)
	}
	if !p.ResumeManual {
		return juicefsOperationStatus(p.OperationID)
	}
	if p.Kind == "root_recovery_incident_ack" {
		return juicefsManualRootIncidentAckStatus(p)
	}
	if err := validateSharedID("operation_id", p.OperationID); err != nil {
		return nil, err
	}
	var r juicefsOperationReceipt
	if err := readJuiceFSJSON(juicefsOperationReceiptPath(p.OperationID), &r); err != nil {
		return nil, errors.New("JuiceFS manual recovery receipt is unavailable")
	}
	generation, err := juicefsCanonicalDecimal(p.VolumeGeneration)
	if err != nil || p.OperationID != r.OperationID || p.Kind == "" || p.Kind != r.Kind || p.OrganizationID == "" || p.OrganizationID != r.OrganizationID || p.VolumeID == "" || p.VolumeID != r.VolumeID || p.NamespaceFingerprint == "" || p.NamespaceFingerprint != r.NamespaceFingerprint || generation != r.VolumeGeneration || p.AttachmentID != r.AttachmentID || p.AttachEpoch != r.AttachEpoch || p.CheckpointLeaseID != r.CheckpointLeaseID || p.QuiesceOperationID != r.QuiesceOperationID || p.QuotaRepairLeaseID != r.QuotaRepairLeaseID || p.SnapshotID != r.SnapshotID {
		return nil, errors.New("JuiceFS manual recovery identity does not match its receipt")
	}
	if r.State != "manual_required" {
		return juicefsOperationStatus(p.OperationID)
	}
	switch r.CommandOp {
	case "volume.juicefs_detach", "volume.juicefs_quiesce", "volume.juicefs_delete", "volume.juicefs_snapshot_delete", "volume.juicefs_checkpoint_quiesce", "volume.juicefs_checkpoint_resume":
		// Each reconstructor owns its exact physical proof or bounded,
		// idempotent cleanup. Incomplete checkpoint quiesce stays held; it is
		// never restarted as a new freeze operation from a status request.
	default:
		return nil, errors.New("JuiceFS operation does not support manual status recovery")
	}
	var result map[string]any
	var reconstructErr error
	if r.CommandOp == "volume.juicefs_delete" && p.DeleteLeaseID != "" {
		result, reconstructErr = juicefsResumeManualVolumeDelete(r, p.DeleteLeaseID)
	} else {
		result, reconstructErr = juicefsStartedReceiptReconstructor(r)
	}
	if reconstructErr == nil {
		completed := r
		completed.State, completed.Result, completed.Resolution = "succeeded", result, ""
		if err := juicefsWriteOperationReceipt(completed); err != nil {
			return nil, errors.New("JuiceFS manual recovery completion receipt is unavailable")
		}
	} else {
		juicefsLogManualRecoveryFailure(r.OperationID, r.Kind, juicefsRecoveryFailurePhase(reconstructErr))
	}
	// A still-unproven effect retains the same manual state and lease. The
	// CP receives the bounded recovery taxonomy, never raw filesystem errors.
	return juicefsOperationStatus(p.OperationID)
}
