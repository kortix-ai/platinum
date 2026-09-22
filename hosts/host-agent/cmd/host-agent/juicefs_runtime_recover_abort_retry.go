package main

// Explicit same-witness retry for a recover_abort that crossed the durable
// issued boundary. This is intentionally not a fresh admission path: it
// neither creates effects nor changes their request, operation identity, or
// watermark. A caller must deliberately select this command after an uncertain
// issued operation; ordinary replay and status remain non-mutating.

import "errors"

var juicefsRuntimeRecoverAbortRetryStatusControl = juicefsCallRuntimeRecoveryStatus

// juicefsRuntimeRecoverAbortRetryPendingStatus is intentionally stricter than
// historical reconciliation. The latter preserves compatibility by allowing a
// missing runtime attestation to be reported as pending; this explicit mutator
// needs a new, validated healthy status acknowledgement before it may bridge.
func juicefsRuntimeRecoverAbortRetryPendingStatus(p juicefsRuntimeRecoverAbortRequest) (juicefsConfig, error) {
	c, err := juicefsRuntimeRecoverAbortConfig()
	if err != nil || c.FilesystemUUID != p.FilesystemUUID || juicefsRuntimeRecoverAbortNamespace(c, p.NamespaceFingerprint) != nil {
		return juicefsConfig{}, errors.New("JuiceFS runtime recovery abort retry status host is not ready")
	}
	probe, err := juicefsRuntimeRecoverAbortStatusProbe(c)
	if err != nil || probe.FilesystemUUID != p.FilesystemUUID || probe.ClientGeneration != p.ClientGeneration || !juicefsRuntimeUUID(probe.ClientGeneration) || probe.RuntimeABI != juicefsRuntimeControlABI || probe.ClientPID <= 0 {
		return juicefsConfig{}, errors.New("JuiceFS runtime recovery abort retry status probe is unavailable")
	}
	nonce, err := juicefsRuntimeRecoverAbortStatusNonce()
	if err != nil {
		return juicefsConfig{}, errors.New("JuiceFS runtime recovery abort retry status nonce is unavailable")
	}
	request := juicefsRuntimeControlRequest{ProtocolVersion: 1, Action: "status", Nonce: nonce, TimeoutMS: 30000, ClientGeneration: probe.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID}
	ack, err := juicefsRuntimeRecoverAbortRetryStatusControl(c, request)
	// A retry can only resume the same crashed lease. The patched runtime
	// reports that as sealing + sealed + recoveryRequired, not as ordinary open
	// status. Keep this deliberately exact rather than reusing the compatibility
	// status validator, which permits historical pending observations.
	if err != nil || juicefsValidateRuntimeRecoveryStatusResponse(c, request, ack) != nil || ack.ClientPID != probe.ClientPID {
		return juicefsConfig{}, errors.New("JuiceFS runtime recovery abort retry status is not a healthy pending outcome")
	}
	return c, nil
}

func juicefsRuntimeRecoverAbortRetry(p juicefsRuntimeRecoverAbortRequest) (map[string]any, error) {
	juicefsRuntimeRecoverAbortMu.Lock()
	defer juicefsRuntimeRecoverAbortMu.Unlock()
	juicefsRuntimeCheckpointMu.Lock()
	defer juicefsRuntimeCheckpointMu.Unlock()

	// Bind the whole incoming request before status can repair a missing
	// receipt. In particular, never use an operation ID to substitute a stored
	// request supplied by a different caller.
	if err := p.validated(); err != nil {
		return nil, err
	}
	juicefsRecoveryAbsenceMu.Lock()
	authority, found, discoveryErr := juicefsRecoveryAbsenceCheckpointAbortStatusDiscover(p.OperationID)
	juicefsRecoveryAbsenceMu.Unlock()
	if discoveryErr != nil {
		if found && juicefsRuntimeRecoverAbortRequestMatches(authority.Effect.Request, p) && (authority.Effect.Stage == "issued" || authority.Effect.Stage == "succeeded") {
			return nil, juicefsPostEffectUncertain("runtime recovery abort retry discovery", discoveryErr)
		}
		return nil, discoveryErr
	}
	if !found || !juicefsRuntimeRecoverAbortRequestMatches(authority.Effect.Request, p) ||
		(authority.Effect.Stage != "issued" && authority.Effect.Stage != "succeeded") {
		return nil, errors.New("JuiceFS runtime recovery abort retry lacks an issued exact effect")
	}

	// From here the operation might already have reached the runtime. Every
	// refusal is deliberately labelled uncertain, rather than implying that a
	// retry is safe to replace or forget.
	uncertain := func(stage string, err error) (map[string]any, error) {
		return nil, juicefsPostEffectUncertain(stage, err)
	}
	status, statusErr := juicefsRuntimeRecoverAbortStatusLocked(p.OperationID)
	if statusErr != nil {
		return uncertain("runtime recovery abort retry status", statusErr)
	}
	if status["aborted"] == true {
		return status, nil
	}
	if status["state"] != "started" || status["issued"] != true || status["aborted"] != false {
		return uncertain("runtime recovery abort retry status", errors.New("runtime recovery abort retry status is not an unresolved issued operation"))
	}

	c, err := juicefsRuntimeRecoverAbortRetryPendingStatus(p)
	if err != nil {
		return uncertain("runtime recovery abort retry strict status", err)
	}

	// Keep the root fence and the same admission owner pinned through the one
	// bridge call. The final frozen validation takes absenceMu only after root,
	// preserving abort -> checkpoint -> root -> absence lock order.
	juicefsRootMountState.Lock()
	defer juicefsRootMountState.Unlock()
	if !juicefsRootMountState.fenced || juicefsRootMountState.recovering || juicefsRootMountState.incidentID != p.RecoveryIncidentID {
		return uncertain("runtime recovery abort retry root fence", errors.New("JuiceFS runtime recovery abort retry is not admitted by the current root incident"))
	}
	unpinAdmission, pinErr := juicefsClosureAdmissionPin(p.RecoveryAbsence.admissionOwner(), p.RecoveryAbsence.admissionToken())
	if pinErr != nil {
		return uncertain("runtime recovery abort retry admission owner", pinErr)
	}
	defer unpinAdmission()

	// Re-read the authority while holding root. A concurrent status repair may
	// have completed it between the first status query and this explicit retry.
	juicefsRecoveryAbsenceMu.Lock()
	current, currentFound, currentErr := juicefsRecoveryAbsenceCheckpointAbortStatusDiscover(p.OperationID)
	juicefsRecoveryAbsenceMu.Unlock()
	if currentErr != nil || !currentFound || !juicefsRuntimeRecoverAbortRequestMatches(current.Effect.Request, p) || current.Effect.Stage != "issued" {
		if currentErr == nil {
			currentErr = errors.New("JuiceFS runtime recovery abort retry effect changed")
		}
		return uncertain("runtime recovery abort retry effect", currentErr)
	}
	checkpoint, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		return uncertain("runtime recovery abort retry checkpoint", err)
	}
	var incident juicefsRootRecoveryIncidentState
	if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(p.RecoveryIncidentID), &incident); err != nil {
		return uncertain("runtime recovery abort retry incident", err)
	}
	count, _, complete := juicefsRootTransportRecoveryManifestForIncident(p.RecoveryIncidentID)
	if err := juicefsValidateFrozenRecoveryAbsence(c, p, true); err != nil {
		return uncertain("runtime recovery abort retry frozen authority", err)
	}
	witness, err := juicefsCurrentRootRecoveryWitness(c, incident)
	if err != nil {
		return uncertain("runtime recovery abort retry witness", err)
	}
	evidence := juicefsRuntimeRecoverAbortEvidence{Checkpoint: checkpoint, Incident: incident, RootFenced: true, TransportCount: count, TransportComplete: complete, CurrentGeneration: witness.CurrentClientGeneration, CurrentRootGeneration: witness.CurrentRootGeneration, FilesystemUUID: witness.FilesystemUUID, CurrentWitnessValidated: true}
	if err := juicefsValidateRuntimeRecoverAbortPreRepairAuthorization(p, evidence); err != nil {
		return uncertain("runtime recovery abort retry authorization", err)
	}
	// Expensive witness and inventory reads are complete; prove the exact frozen
	// tuple one last time immediately before the sole retry bridge call.
	if err := juicefsValidateFrozenRecoveryAbsence(c, p, true); err != nil {
		return uncertain("runtime recovery abort retry final authority", err)
	}

	ack, err := juicefsRuntimeRecoverAbortBridge(c, p)
	if err != nil {
		return uncertain("runtime recovery abort retry", err)
	}
	if !juicefsRuntimeRecoverAbortMatches(p, ack.RecoveryAbort) {
		return uncertain("runtime recovery abort retry acknowledgement", errors.New("runtime recovery abort retry acknowledgement conflicts with durable request"))
	}
	// Preserve existing clone/publication evidence while recording only the
	// exact runtime attestation for this unchanged operation.
	checkpoint.Phase, checkpoint.ClientReleased, checkpoint.Abort = "aborted", true, ack.RecoveryAbort
	if err := juicefsSaveRuntimeCheckpoint(&checkpoint); err != nil {
		return uncertain("runtime recovery abort retry durable evidence", err)
	}
	if err := juicefsRuntimeRecoverAbortV1SucceedLocked(p); err != nil {
		return uncertain("runtime recovery abort retry durable effect", err)
	}
	result, statusErr := juicefsRuntimeRecoverAbortStatusLocked(p.OperationID)
	if statusErr != nil {
		return uncertain("runtime recovery abort retry succeeded status", statusErr)
	}
	return result, nil
}
