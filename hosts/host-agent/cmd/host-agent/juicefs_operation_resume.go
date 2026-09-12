package main

import (
	"encoding/json"
	"errors"
)

type juicefsOperationStatusRequest struct {
	Action                       string `json:"action"`
	CommandOp                    string `json:"commandOp"`
	OriginalOperationID          string `json:"originalOperationId"`
	ClosureID                    string `json:"closureId"`
	FleetDigest                  string `json:"fleetDigest"`
	ClosureProofDigest           string `json:"closureProofDigest"`
	FilesystemUUID               string `json:"filesystemUuid"`
	SourceHostID                 string `json:"sourceHostId"`
	RecoveryLeaseID              string `json:"recoveryLeaseId"`
	CheckpointProtocolVersion    int    `json:"checkpointProtocolVersion"`
	CancelUnmaterialized         bool   `json:"cancelUnmaterialized"`
	FilesystemRecoveryIncidentID string `json:"filesystemRecoveryIncidentId"`
	FilesystemRecoveryLeaseID    string `json:"filesystemRecoveryLeaseId"`
	OperationID                  string `json:"operationId"`
	ResumeManual                 bool   `json:"resumeManual"`
	// RetryConservativeInit is a deliberately narrow replay selector. Unlike
	// ordinary status it may only re-run the exact durable conservative-init
	// receipt after CP has re-admitted the original recovery lease.
	RetryConservativeInit    bool            `json:"retryConservativeInit"`
	Kind                     string          `json:"kind"`
	OrganizationID           string          `json:"organizationId"`
	VolumeID                 string          `json:"volumeId"`
	VolumeGeneration         json.RawMessage `json:"volumeGeneration"`
	NamespaceFingerprint     string          `json:"namespaceFingerprint"`
	AttachmentID             string          `json:"attachmentId"`
	AttachEpoch              int64           `json:"attachEpoch"`
	CheckpointLeaseID        string          `json:"checkpointLeaseId"`
	QuiesceOperationID       string          `json:"quiesceOperationId"`
	SnapshotID               string          `json:"snapshotId"`
	DeleteLeaseID            string          `json:"deleteLeaseId"`
	HistoricalTombstoneProof bool            `json:"historicalTombstoneProof"`
	QuotaRepairLeaseID       string          `json:"quotaRepairLeaseId"`
	QuotaBytes               int64           `json:"quotaBytes"`
	InodeQuota               int64           `json:"inodeQuota"`
	// Transport-closure commands use originalIncidentId so a status lookup
	// cannot accidentally borrow an unrelated generic incidentId field.
	OriginalIncidentID                    string `json:"originalIncidentId"`
	IncidentID                            string `json:"incidentId"`
	PreviousRootGeneration                string `json:"previousRootGeneration"`
	RootGeneration                        string `json:"rootGeneration"`
	AgentGeneration                       string `json:"agentGeneration"`
	QuotaRecoveryManifestComplete         *bool  `json:"quotaRecoveryManifestComplete"`
	RootTransportRecoveryManifestComplete *bool  `json:"rootTransportRecoveryManifestComplete"`
	GitQuotaRecoveryManifestComplete      *bool  `json:"gitQuotaRecoveryManifestComplete"`
	QuotaRecoveryCount                    *int64 `json:"quotaRecoveryCount"`
	RootTransportRecoveryCount            *int64 `json:"rootTransportRecoveryCount"`
	GitQuotaRecoveryCount                 *int64 `json:"gitQuotaRecoveryCount"`
	QuotaRecoveryDigest                   string `json:"quotaRecoveryDigest"`
	RootTransportRecoveryDigest           string `json:"rootTransportRecoveryDigest"`
	GitQuotaRecoveryDigest                string `json:"gitQuotaRecoveryDigest"`
	RecoveryRoundID                       string `json:"recoveryRoundId"`
	RecoveryAttempt                       string `json:"recoveryAttempt"`
}

func (p *juicefsOperationStatusRequest) normalizeTransportClosureIncident() error {
	// Keep the generic incidentId untouched for every other status kind.  The
	// closure-specific wire name is authoritative, while accepting the old
	// alias only when it is the same exact identity.
	if p.OriginalIncidentID != "" && p.IncidentID != "" && p.OriginalIncidentID != p.IncidentID {
		return errors.New("JuiceFS transport closure incident aliases conflict")
	}
	if p.OriginalIncidentID != "" {
		p.IncidentID = p.OriginalIncidentID
	}
	return nil
}

// Regular status never reopens a manual operation. An explicit CP recovery
// command may retry only the exact retained operation, under its existing
// host, namespace, volume generation, attachment epoch and checkpoint lease.
// The durable receipt is never reset or replaced by a new operation ID.
func juicefsOperationStatusWithResume(p juicefsOperationStatusRequest) (map[string]any, error) {
	if p.Kind == "juicefs_runtime_recover_abort" {
		// This selector reaches only the bounded abort-status validator. It is
		// deliberately not a retry capability: manual/cancellation flags cannot
		// create or advance an effect, and generic discovery remains default-off.
		if p.ResumeManual || p.CancelUnmaterialized {
			return nil, errors.New("JuiceFS runtime recovery abort status does not support mutation recovery")
		}
		return juicefsRuntimeRecoverAbortStatus(p.OperationID)
	}
	if p.Kind == "juicefs_recovery_absence" {
		return juicefsRecoveryAbsenceStatus(p.OperationID, p.RecoveryRoundID, p.RecoveryAttempt)
	}
	if p.Kind == "juicefs_transport_closure" {
		if err := p.normalizeTransportClosureIncident(); err != nil {
			return nil, err
		}
		return juicefsTransportClosureStatus(p)
	}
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
	if p.CheckpointProtocolVersion != r.CheckpointProtocolVersion {
		return nil, errors.New("JuiceFS manual recovery checkpoint protocol differs from its receipt")
	}
	if err != nil || p.OperationID != r.OperationID || p.Kind == "" || p.Kind != r.Kind || p.OrganizationID == "" || p.OrganizationID != r.OrganizationID || p.VolumeID == "" || p.VolumeID != r.VolumeID || p.NamespaceFingerprint == "" || p.NamespaceFingerprint != r.NamespaceFingerprint || generation != r.VolumeGeneration || p.AttachmentID != r.AttachmentID || p.AttachEpoch != r.AttachEpoch || p.CheckpointLeaseID != r.CheckpointLeaseID || p.QuiesceOperationID != r.QuiesceOperationID || p.QuotaRepairLeaseID != r.QuotaRepairLeaseID || p.SnapshotID != r.SnapshotID || (p.HistoricalTombstoneProof && p.DeleteLeaseID != "") {
		return nil, errors.New("JuiceFS manual recovery identity does not match its receipt")
	}
	if p.HistoricalTombstoneProof {
		if r.CommandOp != "volume.juicefs_delete" || r.Kind != "delete" {
			return nil, errors.New("JuiceFS historical delete proof receipt is not an exact unresolved delete")
		}
		if r.State == "succeeded" && juicefsHistoricalDeleteProofResultValid(r.Result, r) {
			return map[string]any{"operationId": r.OperationID, "kind": r.Kind, "state": r.State, "commandOp": r.CommandOp, "volumeId": r.VolumeID, "organizationId": r.OrganizationID, "volumeGeneration": r.VolumeGeneration, "namespaceFingerprint": r.NamespaceFingerprint, "result": r.Result}, nil
		}
		if (r.State != "started" && r.State != "manual_required") || (r.State == "manual_required" && r.Resolution != "attachment_transport" && r.Resolution != "namespace_mutation") || r.Result != nil {
			return nil, errors.New("JuiceFS historical delete proof receipt is not an exact unresolved delete")
		}
		result, reconstructErr := juicefsProveHistoricalTombstonedVolumeDelete(r)
		if reconstructErr == nil {
			completed := r
			completed.State, completed.Result, completed.Resolution = "succeeded", result, ""
			if err := juicefsWriteOperationReceipt(completed); err != nil {
				return nil, errors.New("JuiceFS manual recovery completion receipt is unavailable")
			}
		} else {
			juicefsLogManualRecoveryFailure(r.OperationID, r.Kind, juicefsRecoveryFailurePhase(reconstructErr))
		}
		// Generic status may reconstruct a started delete and has mutation
		// authority. This selector returns only its own durable proof receipt.
		current := r
		if reconstructErr == nil {
			current.State, current.Result, current.Resolution = "succeeded", result, ""
		}
		status := map[string]any{"operationId": current.OperationID, "kind": current.Kind, "state": current.State, "commandOp": current.CommandOp, "volumeId": current.VolumeID, "organizationId": current.OrganizationID, "volumeGeneration": current.VolumeGeneration, "namespaceFingerprint": current.NamespaceFingerprint}
		if current.State == "succeeded" {
			status["result"] = current.Result
		}
		if current.State == "manual_required" {
			status["resolution"] = current.Resolution
		}
		return status, nil
	}
	if p.RetryConservativeInit {
		// This is intentionally not a generic status resume. The original
		// started/manual receipt is the admission record; every recovery
		// identity field supplied by CP must match it before we construct the
		// initializer request from the receipt itself.
		receiptSucceeded := r.State == "succeeded" && r.Result != nil
		if r.CommandOp != "volume.juicefs_root_recovery_conservative_init" || r.Kind != "root_recovery_conservative_init" ||
			(!receiptSucceeded && r.State != "started" && r.State != "manual_required") ||
			(!receiptSucceeded && r.State == "manual_required" && r.Resolution != "namespace_mutation") ||
			(!receiptSucceeded && r.Result != nil) ||
			p.IncidentID == "" || p.IncidentID != r.QuotaRepairIncidentID ||
			p.PreviousRootGeneration == "" || p.PreviousRootGeneration != r.PreviousRootGeneration ||
			p.RootGeneration == "" || p.RootGeneration != r.RootGeneration ||
			p.AgentGeneration == "" || p.AgentGeneration != r.AgentGeneration ||
			p.QuotaRepairLeaseID == "" || p.QuotaRepairLeaseID != r.QuotaRepairLeaseID ||
			p.QuotaBytes != r.ProjectQuotaBytes || p.InodeQuota != r.ProjectInodeQuota {
			return nil, errors.New("JuiceFS conservative recovery retry does not match its receipt")
		}
		if receiptSucceeded {
			return juicefsOperationStatus(p.OperationID)
		}
		request := juicefsRootRecoveryConservativeInitRequest{
			OperationID: r.OperationID, IncidentID: r.QuotaRepairIncidentID,
			PreviousRootGeneration: r.PreviousRootGeneration, RootGeneration: r.RootGeneration,
			AgentGeneration: r.AgentGeneration, VolumeID: r.VolumeID, OrganizationID: r.OrganizationID,
			NamespaceFingerprint: r.NamespaceFingerprint, VolumeGeneration: r.VolumeGeneration,
			QuotaBytes: r.ProjectQuotaBytes, InodeQuota: r.ProjectInodeQuota,
			QuotaRepairLeaseID: r.QuotaRepairLeaseID,
		}
		result, retryErr := initializeJuiceFSRootRecoveryConservatively(request)
		if retryErr != nil {
			juicefsLogManualRecoveryFailure(r.OperationID, r.Kind, juicefsRecoveryFailurePhase(retryErr))
			return juicefsOperationStatus(p.OperationID)
		}
		completed := r
		completed.State, completed.Result, completed.Resolution = "succeeded", result, ""
		if err := juicefsWriteOperationReceipt(completed); err != nil {
			return nil, errors.New("JuiceFS conservative recovery completion receipt is unavailable")
		}
		return juicefsOperationStatus(p.OperationID)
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
