package main

import "errors"

// A final filesystem ACK has no tenant/volume envelope. Its authority is the
// original incident plus every immutable generation and manifest field; absent
// zero-valued fields cannot silently become evidence through JSON defaults.
func juicefsManualRootIncidentAckRequest(p juicefsOperationStatusRequest) (juicefsRootRecoveryIncidentAckRequest, error) {
	if !p.ResumeManual || p.Kind != "root_recovery_incident_ack" || p.CancelUnmaterialized ||
		p.VolumeID != "" || p.OrganizationID != "" || p.NamespaceFingerprint != "" || len(p.VolumeGeneration) != 0 ||
		p.AttachmentID != "" || p.AttachEpoch != 0 || p.CheckpointLeaseID != "" || p.QuiesceOperationID != "" || p.SnapshotID != "" || p.DeleteLeaseID != "" || p.QuotaRepairLeaseID != "" ||
		p.QuotaRecoveryManifestComplete == nil || p.RootTransportRecoveryManifestComplete == nil || p.GitQuotaRecoveryManifestComplete == nil ||
		p.QuotaRecoveryCount == nil || p.RootTransportRecoveryCount == nil || p.GitQuotaRecoveryCount == nil {
		return juicefsRootRecoveryIncidentAckRequest{}, errors.New("JuiceFS manual incident acknowledgement lacks exact authority")
	}
	a := juicefsRootRecoveryIncidentAckRequest{
		OperationID: p.OperationID, IncidentID: p.IncidentID, PreviousRootGeneration: p.PreviousRootGeneration, RootGeneration: p.RootGeneration, AgentGeneration: p.AgentGeneration,
		QuotaRecoveryManifestComplete: *p.QuotaRecoveryManifestComplete, RootTransportRecoveryManifestComplete: *p.RootTransportRecoveryManifestComplete, GitQuotaRecoveryManifestComplete: *p.GitQuotaRecoveryManifestComplete,
		QuotaRecoveryCount: *p.QuotaRecoveryCount, RootTransportRecoveryCount: *p.RootTransportRecoveryCount, GitQuotaRecoveryCount: *p.GitQuotaRecoveryCount,
		QuotaRecoveryDigest: p.QuotaRecoveryDigest, RootTransportRecoveryDigest: p.RootTransportRecoveryDigest, GitQuotaRecoveryDigest: p.GitQuotaRecoveryDigest,
	}
	if err := a.validated(); err != nil || a.QuotaRecoveryCount > int64(juicefsMetricsMaxCounter) || a.RootTransportRecoveryCount > int64(juicefsMetricsMaxCounter) || a.GitQuotaRecoveryCount > int64(juicefsMetricsMaxCounter) {
		return juicefsRootRecoveryIncidentAckRequest{}, errors.New("JuiceFS manual incident acknowledgement has invalid manifest evidence")
	}
	return a, nil
}

func juicefsIncidentAckReceiptMatches(r juicefsOperationReceipt, p juicefsRootRecoveryIncidentAckRequest) bool {
	return r.OperationID == p.OperationID && r.Kind == "root_recovery_incident_ack" && r.CommandOp == "volume.juicefs_root_recovery_incident_ack" &&
		r.VolumeID == "" && r.OrganizationID == "" && (r.VolumeGeneration == "" || r.VolumeGeneration == "0") && r.NamespaceFingerprint == "" && r.AttachmentID == "" && r.ProjectID == "" && r.WorkspaceID == "" && r.SnapshotID == "" &&
		r.QuotaRepairIncidentID == p.IncidentID && r.PreviousRootGeneration == p.PreviousRootGeneration && r.RootGeneration == p.RootGeneration && r.AgentGeneration == p.AgentGeneration &&
		r.QuotaRecoveryManifestComplete == p.QuotaRecoveryManifestComplete && r.RootTransportRecoveryManifestComplete == p.RootTransportRecoveryManifestComplete && r.GitQuotaRecoveryManifestComplete == p.GitQuotaRecoveryManifestComplete &&
		r.QuotaRecoveryCount == p.QuotaRecoveryCount && r.RootTransportRecoveryCount == p.RootTransportRecoveryCount && r.GitQuotaRecoveryCount == p.GitQuotaRecoveryCount &&
		r.QuotaRecoveryDigest == p.QuotaRecoveryDigest && r.RootTransportRecoveryDigest == p.RootTransportRecoveryDigest && r.GitQuotaRecoveryDigest == p.GitQuotaRecoveryDigest
}

func juicefsManualRootIncidentAckStatus(p juicefsOperationStatusRequest) (map[string]any, error) {
	a, err := juicefsManualRootIncidentAckRequest(p)
	if err != nil {
		return nil, err
	}
	r, err := juicefsReadOperationReplayReceipt(a.OperationID)
	if err != nil || !juicefsIncidentAckReceiptMatches(r, a) {
		return nil, errors.New("JuiceFS manual incident acknowledgement does not match its original receipt")
	}
	if r.State != "manual_required" {
		return juicefsOperationStatus(a.OperationID)
	}
	// Deliberately use the acknowledged-state reconstructor, never the ACK
	// handler. A required/unproven incident must stay fenced; a status request
	// cannot record acknowledgement or invoke host capability unfencing.
	result, proofErr := juicefsReconstructStartedOperation(r)
	if proofErr != nil {
		juicefsLogManualRecoveryFailure(r.OperationID, r.Kind, "root_incident_ack_proof")
		return juicefsOperationStatus(a.OperationID)
	}
	r.State, r.Result, r.Resolution = "succeeded", result, ""
	if err := juicefsWriteOperationReceipt(r); err != nil {
		return nil, errors.New("JuiceFS manual incident acknowledgement completion was not durably recorded")
	}
	return juicefsOperationStatus(a.OperationID)
}
