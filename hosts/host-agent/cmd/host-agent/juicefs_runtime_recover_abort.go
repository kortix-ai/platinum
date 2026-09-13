package main

// The recovery-abort bridge is an explicit CP command. Version-zero requests
// retain their conservative historical path; a request carrying frozen
// recovery-absence authority selects version zero or the version-one effect
// ledger from its exact durable frozen owner. Neither heartbeat nor ordinary
// generic status can execute this mutation.

import (
	"errors"
	"os"
	"strings"
	"sync"
	"time"
)

var juicefsRuntimeRecoverAbortStateRoot = "/var/lib/platinum/juicefs/runtime-recover-aborts"
var juicefsRuntimeRecoverAbortMu sync.Mutex
var juicefsRuntimeRecoverAbortTransportAbsent = juicefsProveAttachmentTransportAbsent
var juicefsRuntimeRecoverAbortConfig = juicefsConfigFromEnv
var juicefsRuntimeRecoverAbortNamespace = validateJuiceFSNamespace
var juicefsRuntimeRecoverAbortMountGeneration = juicefsRootMountGeneration
var juicefsRuntimeRecoverAbortClientProbe = juicefsRuntimeClientProbe
var juicefsRuntimeRecoverAbortWriteJSON = writeJuiceFSJSON

// These narrow status seams keep the lost-ack recovery test bound to the same
// private-runtime wire that production uses.  The status path is deliberately
// read-only: it may only promote an existing, exact runtime attestation.
var juicefsRuntimeRecoverAbortStatusConfig = juicefsConfigFromEnv
var juicefsRuntimeRecoverAbortStatusNamespace = validateJuiceFSNamespace
var juicefsRuntimeRecoverAbortStatusProbe = juicefsRuntimeClientProbe
var juicefsRuntimeRecoverAbortStatusNonce = juicefsRuntimeNonce
var juicefsRuntimeRecoverAbortStatusControl = juicefsCallRuntimeControl

type juicefsRuntimeRecoverAbortRequest struct {
	OperationID, VolumeID, OrganizationID, NamespaceFingerprint, VolumeGeneration string
	CheckpointLeaseID, ClientGeneration, PreviousClientGeneration, FilesystemUUID string
	RecoveryOperationID, RecoveryIncidentID, RecoveryLeaseID, RecoveryProofDigest string
	// RecoveryAbsence is an optional, separately frozen pre-repair authority.
	// It is deliberately an exact wire copy rather than a boolean: a runtime
	// abort may use it only after the host has durably frozen that exact round
	// tuple and then remeasured the same local machine under the admission fence.
	RecoveryAbsence *juicefsRecoveryAbsenceRequest `json:"recoveryAbsence,omitempty"`
}

type juicefsRuntimeRecoverAbortReceipt struct {
	Request juicefsRuntimeRecoverAbortRequest `json:"request"`
	State   string                            `json:"state"`
	// CheckpointAbortEffectVersion explicitly selects the frozen v1 effect
	// ledger for reconstructed status receipts. Unmarked receipts remain
	// historical only when their owning absence record is explicitly legacy;
	// they never downgrade a missing v1 effect into old authority.
	CheckpointAbortEffectVersion int `json:"checkpointAbortEffectVersion,omitempty"`
	// Issued is a receipt observation, not retry authority. The v1 durable
	// effect stage is the high-watermark: once issued there, any missing or
	// false receipt remains status-only because the runtime could have acted.
	Issued    bool      `json:"issued"`
	UpdatedAt time.Time `json:"updatedAt"`
}

type juicefsRuntimeRecoverAbortEvidence struct {
	Checkpoint            juicefsRuntimeCheckpointState
	Incident              juicefsRootRecoveryIncidentState
	RootFenced            bool
	TransportCount        int64
	TransportComplete     bool
	CurrentGeneration     string
	CurrentRootGeneration string
	FilesystemUUID        string
	// Set only by juicefsCurrentRootRecoveryWitness after it has bound both the
	// immutable incident and the live root/client. It prevents a caller from
	// using a changed current root as an unproven replacement incident.
	CurrentWitnessValidated bool
}

func (p juicefsRuntimeRecoverAbortRequest) validated() error {
	if validateJuiceFSIDs(map[string]string{
		"operation_id": p.OperationID, "volume_id": p.VolumeID, "organization_id": p.OrganizationID,
		"checkpoint_lease_id": p.CheckpointLeaseID, "recovery_operation_id": p.RecoveryOperationID,
		"incident_id": p.RecoveryIncidentID, "recovery_lease_id": p.RecoveryLeaseID,
	}) != nil || len(p.NamespaceFingerprint) != 64 || !juicefsRuntimeHex64(p.NamespaceFingerprint) ||
		!juicefsRuntimeUUID(p.ClientGeneration) || !juicefsRuntimeUUID(p.PreviousClientGeneration) ||
		!juicefsRuntimeUUID(p.FilesystemUUID) || !juicefsRuntimeHex64(p.RecoveryProofDigest) || p.VolumeGeneration == "" {
		return errors.New("invalid JuiceFS runtime recovery abort identity")
	}
	if p.RecoveryAbsence != nil {
		a := *p.RecoveryAbsence
		if a.Action != "freeze" || a.valid() != nil || a.LocalIncidentID != p.RecoveryIncidentID || a.RecoveryLeaseID != p.RecoveryLeaseID || a.FilesystemUUID != p.FilesystemUUID || a.NamespaceFingerprint != p.NamespaceFingerprint {
			return errors.New("invalid frozen JuiceFS recovery absence authority")
		}
	}
	return nil
}

func juicefsValidateFrozenRecoveryAbsence(c juicefsConfig, p juicefsRuntimeRecoverAbortRequest, v1 bool) error {
	if p.RecoveryAbsence == nil {
		return errors.New("frozen JuiceFS recovery absence authority is required")
	}
	a := *p.RecoveryAbsence
	juicefsRecoveryAbsenceMu.Lock()
	defer juicefsRecoveryAbsenceMu.Unlock()
	var s juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(a.RoundID, a.Attempt), &s); err != nil || s.State != "frozen" || !juicefsRecoveryAbsenceSameProofIntent(s.juicefsRecoveryAbsenceRequest, a) || s.FrozenAggregateDigest != a.FrozenAggregateDigest || s.FrozenAggregateDigest == "" || (s.CheckpointAbortEffectVersion != 0 && s.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion) || (s.CheckpointAbortEffectVersion == 0 && len(s.CheckpointAbortEffects) != 0) || (s.CheckpointAbortEffectVersion == juicefsRecoveryAbsenceCheckpointAbortEffectVersion && s.CheckpointAbortEffects == nil) || (v1 && s.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion) || (!v1 && s.CheckpointAbortEffectVersion != 0) {
		return errors.New("frozen JuiceFS recovery absence authority is unavailable")
	}
	if c.FilesystemUUID != a.FilesystemUUID || juicefsRuntimeRecoverAbortNamespace(c, a.NamespaceFingerprint) != nil || hostID == "" || hostID != a.ExecutingHostID {
		return errors.New("frozen JuiceFS recovery absence authority is for another host")
	}
	if owner, err := juicefsClosureAdmissionReadOwner(a.admissionOwner()); err != nil || owner.Token != a.admissionToken() {
		return errors.New("frozen JuiceFS recovery absence admission fence is not held")
	}
	boot, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil || strings.TrimSpace(string(boot)) != s.BootID || juicefsAgentRecoveryGeneration != s.CurrentAgentGeneration {
		return errors.New("frozen JuiceFS recovery absence boot or agent changed")
	}
	gen, err := juicefsRuntimeRecoverAbortMountGeneration(c)
	if err != nil || gen != s.CurrentRootGeneration {
		return errors.New("frozen JuiceFS recovery absence root changed")
	}
	probe, err := juicefsRuntimeRecoverAbortClientProbe(c)
	if err != nil || probe.ClientGeneration != s.CurrentClientGeneration || probe.ClientGeneration != p.ClientGeneration || probe.FilesystemUUID != p.FilesystemUUID {
		return errors.New("frozen JuiceFS recovery absence client changed")
	}
	if juicefsRecoveryAbsenceCurrentInventoryMatches(s) != nil || juicefsClosureInventory(c) != nil {
		return errors.New("frozen JuiceFS recovery absence inventory changed")
	}
	if err := juicefsRecoveryAbsenceFinalWitnessLocked(c, a, s); err != nil {
		return errors.New("frozen JuiceFS recovery absence witness changed during inventory")
	}
	return nil
}

func juicefsRuntimeRecoverAbortRequestMatches(a, b juicefsRuntimeRecoverAbortRequest) bool {
	aa, bb := a, b
	pa, pb := aa.RecoveryAbsence, bb.RecoveryAbsence
	aa.RecoveryAbsence, bb.RecoveryAbsence = nil, nil
	if aa != bb {
		return false
	}
	if pa == nil || pb == nil {
		return pa == nil && pb == nil
	}
	return *pa == *pb
}

// juicefsValidateRuntimeRecoverAbortAuthorization is intentionally pure.  The
// command has no caller-controlled `authorized` or `inventoryComplete` flag:
// its evidence is gathered from the existing root-recovery fence and durable
// local checkpoint journal immediately before the private runtime call.
func juicefsValidateRuntimeRecoverAbortAuthorization(p juicefsRuntimeRecoverAbortRequest, e juicefsRuntimeRecoverAbortEvidence) error {
	if err := p.validated(); err != nil {
		return err
	}
	s := e.Checkpoint
	// The immutable incident/root identity is bound to the checkpoint's old
	// client. `CurrentRootGeneration` instead comes from the separate witness
	// gathered under this active fence; requiring it to equal the historical
	// incident root would reject a legitimate client-only restart.
	if !e.RootFenced || e.Incident.IncidentID != p.RecoveryIncidentID || e.Incident.State != "required" || e.Incident.PreviousRootGeneration != s.RootGeneration || (!e.CurrentWitnessValidated && e.Incident.RootGeneration != e.CurrentRootGeneration) || p.PreviousClientGeneration == p.ClientGeneration ||
		!e.Incident.RootTransportRecoveryManifestComplete || !e.TransportComplete || e.TransportCount != 0 {
		return errors.New("JuiceFS runtime recovery abort is outside the active complete root recovery fence")
	}
	if s.Protocol != juicefsRuntimeCheckpointProtocol || s.CheckpointLeaseID != p.CheckpointLeaseID ||
		s.VolumeID != p.VolumeID || s.OrganizationID != p.OrganizationID || s.NamespaceFingerprint != p.NamespaceFingerprint ||
		s.VolumeGeneration != p.VolumeGeneration || s.ClientGeneration != p.PreviousClientGeneration ||
		(s.Phase != "preparing" && s.Phase != "sealed" && s.Phase != "cloned" && s.Phase != "published" && s.Phase != "releasing") ||
		e.CurrentGeneration != p.ClientGeneration || e.FilesystemUUID != p.FilesystemUUID {
		return errors.New("JuiceFS runtime recovery abort conflicts with durable client identity")
	}
	return nil
}

func juicefsRuntimeRecoverAbortReceiptPath(operation string) string {
	return juicefsStatePath(juicefsRuntimeRecoverAbortStateRoot, operation)
}

func juicefsReadRuntimeRecoverAbortReceipt(operation string) (juicefsRuntimeRecoverAbortReceipt, error) {
	var r juicefsRuntimeRecoverAbortReceipt
	if validateSharedID("operation_id", operation) != nil || readJuiceFSJSON(juicefsRuntimeRecoverAbortReceiptPath(operation), &r) != nil || r.Request.OperationID != operation || (r.State != "started" && r.State != "succeeded") || r.Request.validated() != nil {
		return r, errors.New("JuiceFS runtime recovery abort receipt is unavailable")
	}
	return r, nil
}

func juicefsSaveRuntimeRecoverAbortReceipt(r *juicefsRuntimeRecoverAbortReceipt) error {
	r.UpdatedAt = time.Now().UTC()
	return juicefsRuntimeRecoverAbortWriteJSON(juicefsRuntimeRecoverAbortReceiptPath(r.Request.OperationID), *r)
}

var juicefsRuntimeRecoverAbortBridge = func(c juicefsConfig, p juicefsRuntimeRecoverAbortRequest) (juicefsRuntimeControlResponse, error) {
	nonce, err := juicefsRuntimeNonce()
	if err != nil {
		return juicefsRuntimeControlResponse{}, err
	}
	return juicefsCallRuntimeControl(c, juicefsRuntimeControlRequest{ProtocolVersion: 1, Action: "recover_abort", Nonce: nonce, TimeoutMS: 30000,
		ClientGeneration: p.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID, PreviousClientGeneration: p.PreviousClientGeneration,
		FilesystemUUID:      p.FilesystemUUID,
		RecoveryOperationID: p.RecoveryOperationID, RecoveryIncidentID: p.RecoveryIncidentID, RecoveryLeaseID: p.RecoveryLeaseID, RecoveryProofDigest: p.RecoveryProofDigest})
}

func juicefsRuntimeRecoverAbort(p juicefsRuntimeRecoverAbortRequest) (map[string]any, error) {
	juicefsRuntimeRecoverAbortMu.Lock()
	defer juicefsRuntimeRecoverAbortMu.Unlock()
	juicefsRuntimeCheckpointMu.Lock()
	defer juicefsRuntimeCheckpointMu.Unlock()
	if err := p.validated(); err != nil {
		return nil, err
	}
	v1 := false
	juicefsRecoveryAbsenceMu.Lock()
	authority, found, discoveryErr := juicefsRecoveryAbsenceCheckpointAbortStatusDiscover(p.OperationID)
	juicefsRecoveryAbsenceMu.Unlock()
	if discoveryErr != nil {
		// Discovery never grants authority through an integrity error. Retain an
		// already-validated exact issued watermark only to classify this fresh
		// caller's result as uncertain; it must not fall through and admit a new
		// effect after another journal has made the state ambiguous.
		if found && juicefsRuntimeRecoverAbortRequestMatches(authority.Effect.Request, p) && (authority.Effect.Stage == "issued" || authority.Effect.Stage == "succeeded") {
			return nil, juicefsPostEffectUncertain("runtime recovery abort discovery", discoveryErr)
		}
		return nil, discoveryErr
	}
	if found {
		// An operation identity is bound before any receipt bit is examined.
		// In particular, an issued effect with a missing receipt is uncertain,
		// not a license to invoke recover_abort again.
		if !juicefsRuntimeRecoverAbortRequestMatches(authority.Effect.Request, p) {
			return nil, errors.New("JuiceFS runtime recovery abort conflicts with durable effect")
		}
		v1 = true
		if authority.Effect.Stage != "admitted" {
			result, statusErr := juicefsRuntimeRecoverAbortStatusLocked(p.OperationID)
			if statusErr != nil {
				return nil, juicefsPostEffectUncertain("runtime recovery abort issued status", statusErr)
			}
			return result, nil
		}
	} else if p.RecoveryAbsence != nil {
		version, versionErr := juicefsRuntimeRecoverAbortFrozenAuthorityVersion(*p.RecoveryAbsence)
		if versionErr != nil {
			return nil, versionErr
		}
		v1 = version == juicefsRecoveryAbsenceCheckpointAbortEffectVersion
		if v1 {
			if err := juicefsRuntimeRecoverAbortV1OperationAvailable(p.OperationID); err != nil {
				return nil, err
			}
		}
	}
	if !v1 {
		// Existing version-zero receipts retain their original compatibility
		// path. A v1 owner can never arrive here: its missing effect was
		// classified from the durable owner above rather than inferred legacy.
		if prior, err := juicefsReadRuntimeRecoverAbortReceipt(p.OperationID); err == nil {
			if !juicefsRuntimeRecoverAbortRequestMatches(prior.Request, p) {
				return nil, errors.New("JuiceFS runtime recovery abort conflicts with durable intent")
			}
			if prior.State == "succeeded" || prior.Issued {
				return juicefsRuntimeRecoverAbortStatusLocked(p.OperationID)
			}
		} else if _, statErr := os.Stat(juicefsRuntimeRecoverAbortReceiptPath(p.OperationID)); statErr != nil && !os.IsNotExist(statErr) {
			return nil, statErr
		} else if statErr == nil {
			return nil, err
		}
	}
	c, err := juicefsRuntimeRecoverAbortConfig()
	if err != nil || juicefsRuntimeRecoverAbortNamespace(c, p.NamespaceFingerprint) != nil {
		return nil, errors.New("JuiceFS runtime recovery abort host is not ready")
	}
	// Hold the existing global root-recovery admission fence across evidence
	// collection and the private mutation. A concurrent supervisor recovery
	// cannot swap the incident out from under an already-authorized abort.
	juicefsRootMountState.Lock()
	defer juicefsRootMountState.Unlock()
	rootFenced := juicefsRootMountState.fenced && !juicefsRootMountState.recovering
	if juicefsRootMountState.incidentID != p.RecoveryIncidentID {
		return nil, errors.New("JuiceFS runtime recovery abort is not admitted by the current root incident")
	}
	checkpoint, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		return nil, errors.New("JuiceFS runtime recovery abort checkpoint is unavailable")
	}
	var incident juicefsRootRecoveryIncidentState
	if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(p.RecoveryIncidentID), &incident); err != nil {
		return nil, errors.New("JuiceFS runtime recovery abort incident is unavailable")
	}
	count, _, complete := juicefsRootTransportRecoveryManifestForIncident(p.RecoveryIncidentID)
	var unpinAdmission func()
	if p.RecoveryAbsence != nil {
		var pinErr error
		unpinAdmission, pinErr = juicefsClosureAdmissionPin(p.RecoveryAbsence.admissionOwner(), p.RecoveryAbsence.admissionToken())
		if pinErr != nil {
			return nil, pinErr
		}
		defer unpinAdmission()
	}
	if p.RecoveryAbsence == nil {
		gitNeedsRecovery, _, gitInventoryComplete := juicefsGitWriterManifestNeedsRecovery(juicefsRootMountState.generation)
		if !incident.QuotaRecoveryManifestComplete || !incident.GitQuotaRecoveryManifestComplete || !juicefsAllRootTransportRecoveriesResolved() || !juicefsAllQuotaRecoveryFencesAcknowledged() || !juicefsAllGitQuotaRecoveryFencesAcknowledged() || gitNeedsRecovery || !gitInventoryComplete || juicefsRuntimeRecoverAbortMembersAbsent(checkpoint) != nil || juicefsRuntimeRecoverAbortOldAttachmentInventoryAbsent(checkpoint) != nil {
			return nil, errors.New("JuiceFS runtime recovery abort old transport inventory is not positively absent")
		}
	} else if err := juicefsValidateFrozenRecoveryAbsence(c, p, v1); err != nil {
		return nil, err
	}
	witness, err := juicefsCurrentRootRecoveryWitness(c, incident)
	if err != nil {
		return nil, errors.New("JuiceFS runtime recovery abort current witness is unavailable")
	}
	evidence := juicefsRuntimeRecoverAbortEvidence{Checkpoint: checkpoint, Incident: incident, RootFenced: rootFenced, TransportCount: count, TransportComplete: complete, CurrentGeneration: witness.CurrentClientGeneration, CurrentRootGeneration: witness.CurrentRootGeneration, FilesystemUUID: witness.FilesystemUUID, CurrentWitnessValidated: true}
	if p.RecoveryAbsence == nil {
		if err := juicefsValidateRuntimeRecoverAbortAuthorization(p, evidence); err != nil {
			return nil, err
		}
	} else if err := juicefsValidateRuntimeRecoverAbortPreRepairAuthorization(p, evidence); err != nil {
		return nil, err
	}
	if v1 {
		if err := juicefsRuntimeRecoverAbortV1AdmitAndIssueLocked(p); err != nil {
			return nil, err
		}
		// Recheck the full frozen tuple after the expensive typed-journal scans
		// and immediately before the private mutation. The issued watermark is
		// already durable; a failure here remains status-only.
		if err := juicefsValidateFrozenRecoveryAbsence(c, p, true); err != nil {
			return nil, juicefsPostEffectUncertain("runtime recovery abort final authority", err)
		}
	} else {
		// The absence remeasurement above intentionally precedes this intent: the
		// abort journal is itself a typed inventory entry, so writing it first would
		// make a freshly frozen inventory invalidate its own authorized consumer.
		if err := juicefsSaveRuntimeRecoverAbortReceipt(&juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started"}); err != nil {
			return nil, err
		}
		if err := juicefsSaveRuntimeRecoverAbortReceipt(&juicefsRuntimeRecoverAbortReceipt{Request: p, State: "started", Issued: true}); err != nil {
			return nil, err
		}
	}
	ack, err := juicefsRuntimeRecoverAbortBridge(c, p)
	if err != nil {
		return nil, juicefsPostEffectUncertain("runtime recovery abort", err)
	}
	if !juicefsRuntimeRecoverAbortMatches(p, ack.RecoveryAbort) {
		return nil, juicefsPostEffectUncertain("runtime recovery abort acknowledgement", errors.New("runtime recovery abort acknowledgement conflicts with durable request"))
	}
	// The runtime acknowledgement is validated by juicefsCallRuntimeControl. Do
	// not erase clone/publication evidence: it is still the only durable account
	// of effects from the old client.
	checkpoint.Phase, checkpoint.ClientReleased, checkpoint.Abort = "aborted", true, ack.RecoveryAbort
	if err := juicefsSaveRuntimeCheckpoint(&checkpoint); err != nil {
		return nil, juicefsPostEffectUncertain("runtime recovery abort durable evidence", err)
	}
	if v1 {
		if err := juicefsRuntimeRecoverAbortV1SucceedLocked(p); err != nil {
			return nil, juicefsPostEffectUncertain("runtime recovery abort durable effect", err)
		}
		result, statusErr := juicefsRuntimeRecoverAbortStatusLocked(p.OperationID)
		if statusErr != nil {
			return nil, juicefsPostEffectUncertain("runtime recovery abort succeeded status", statusErr)
		}
		return result, nil
	}
	return juicefsRuntimeRecoverAbortStatusLocked(p.OperationID)
}

// juicefsRuntimeRecoverAbortFrozenAuthorityVersion resolves the only durable
// compatibility selector for a request carrying recovery-absence evidence.
// A missing, malformed, or unknown owner is never silently treated as v0.
func juicefsRuntimeRecoverAbortFrozenAuthorityVersion(a juicefsRecoveryAbsenceRequest) (int, error) {
	juicefsRecoveryAbsenceMu.Lock()
	defer juicefsRecoveryAbsenceMu.Unlock()
	var s juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(a.RoundID, a.Attempt), &s); err != nil || s.State != "frozen" || !juicefsRecoveryAbsenceSameProofIntent(s.juicefsRecoveryAbsenceRequest, a) || s.FrozenAggregateDigest == "" || s.FrozenAggregateDigest != a.FrozenAggregateDigest {
		return 0, errors.New("frozen JuiceFS recovery absence authority is unavailable")
	}
	if s.CheckpointAbortEffectVersion == 0 && len(s.CheckpointAbortEffects) == 0 {
		return 0, nil
	}
	if s.CheckpointAbortEffectVersion == juicefsRecoveryAbsenceCheckpointAbortEffectVersion && s.CheckpointAbortEffects != nil {
		return s.CheckpointAbortEffectVersion, nil
	}
	return 0, errors.New("frozen JuiceFS recovery absence authority has an unknown effect version")
}

// juicefsRuntimeRecoverAbortV1OperationAvailable rejects every other durable
// operation kind before fresh effect admission. Shared operation IDs have no
// kind namespace; choosing a v1 effect in the presence of another receipt is
// therefore an ambiguity rather than a recoverable replay.
func juicefsRuntimeRecoverAbortV1OperationAvailable(operationID string) error {
	for _, other := range []struct {
		path string
		name string
	}{
		{juicefsRuntimeRecoverAbortReceiptPath(operationID), "runtime abort"},
		{juicefsOperationReceiptPath(operationID), "generic"},
		{juicefsRuntimeRecoverProbePath(operationID), "probe"},
		{juicefsQuotaHandoffOperationPath(operationID), "quota handoff"},
	} {
		info, err := os.Lstat(other.path)
		if err == nil {
			if !info.Mode().IsRegular() {
				return errors.New("JuiceFS runtime recovery abort " + other.name + " receipt is unavailable")
			}
			return errors.New("JuiceFS runtime recovery abort operation conflicts with " + other.name + " receipt")
		}
		if !os.IsNotExist(err) {
			return errors.New("JuiceFS runtime recovery abort " + other.name + " receipt is unavailable")
		}
	}
	return nil
}

// The v1 receipt is deliberately written through the reviewed status helper:
// it validates an exact reread of the owning effect and never creates one.
func juicefsRuntimeRecoverAbortV1ReceiptLocked(p juicefsRuntimeRecoverAbortRequest, state string, issued bool) error {
	juicefsRecoveryAbsenceMu.Lock()
	defer juicefsRecoveryAbsenceMu.Unlock()
	authority, found, err := juicefsRecoveryAbsenceCheckpointAbortStatusDiscover(p.OperationID)
	if err != nil || !found || !juicefsRuntimeRecoverAbortRequestMatches(authority.Effect.Request, p) {
		return errors.New("JuiceFS runtime recovery abort effect authority is unavailable")
	}
	if (authority.Effect.Stage == "admitted" && (state != "started" || issued)) ||
		(authority.Effect.Stage == "issued" && (state != "started" || !issued)) ||
		(authority.Effect.Stage == "succeeded" && (state != "succeeded" || !issued)) {
		return errors.New("JuiceFS runtime recovery abort receipt conflicts with durable effect stage")
	}
	_, err = juicefsRecoveryAbsenceCheckpointAbortStatusReceipt(authority, state, issued)
	return err
}

func juicefsRuntimeRecoverAbortV1AdmitAndIssueLocked(p juicefsRuntimeRecoverAbortRequest) error {
	if _, err := juicefsRecoveryAbsenceCheckpointAbortEffectTransition(p, "admitted"); err != nil {
		return err
	}
	if err := juicefsRuntimeRecoverAbortV1ReceiptLocked(p, "started", false); err != nil {
		return err
	}
	if _, err := juicefsRecoveryAbsenceCheckpointAbortEffectTransition(p, "issued"); err != nil {
		return juicefsPostEffectUncertain("runtime recovery abort issued effect", err)
	}
	if err := juicefsRuntimeRecoverAbortV1ReceiptLocked(p, "started", true); err != nil {
		return juicefsPostEffectUncertain("runtime recovery abort issued receipt", err)
	}
	return nil
}

func juicefsRuntimeRecoverAbortV1SucceedLocked(p juicefsRuntimeRecoverAbortRequest) error {
	if _, err := juicefsRecoveryAbsenceCheckpointAbortEffectTransition(p, "succeeded"); err != nil {
		return err
	}
	return juicefsRuntimeRecoverAbortV1ReceiptLocked(p, "succeeded", true)
}

// Pre-repair abort intentionally does not require quota/Git/transport ACKs:
// those are unresolved typed obligations captured by the frozen absence
// authority.  It still binds the private mutation to the active local root
// incident, checkpoint identity, and current runtime client.
func juicefsValidateRuntimeRecoverAbortPreRepairAuthorization(p juicefsRuntimeRecoverAbortRequest, e juicefsRuntimeRecoverAbortEvidence) error {
	if err := p.validated(); err != nil {
		return err
	}
	s := e.Checkpoint
	if !e.RootFenced || e.Incident.IncidentID != p.RecoveryIncidentID || e.Incident.State != "required" || e.Incident.PreviousRootGeneration != s.RootGeneration || (!e.CurrentWitnessValidated && e.Incident.RootGeneration != e.CurrentRootGeneration) || p.PreviousClientGeneration == p.ClientGeneration ||
		s.Protocol != juicefsRuntimeCheckpointProtocol || s.CheckpointLeaseID != p.CheckpointLeaseID || s.VolumeID != p.VolumeID || s.OrganizationID != p.OrganizationID || s.NamespaceFingerprint != p.NamespaceFingerprint || s.VolumeGeneration != p.VolumeGeneration || s.ClientGeneration != p.PreviousClientGeneration ||
		(s.Phase != "preparing" && s.Phase != "sealed" && s.Phase != "cloned" && s.Phase != "published" && s.Phase != "releasing") || e.CurrentGeneration != p.ClientGeneration || e.FilesystemUUID != p.FilesystemUUID {
		return errors.New("JuiceFS pre-repair runtime recovery abort conflicts with durable client identity")
	}
	return nil
}

func juicefsRuntimeRecoverAbortMembersAbsent(s juicefsRuntimeCheckpointState) error {
	for _, m := range s.Members {
		barrier, err := readJuiceFSCheckpointQuiesceState(m.AttachmentID)
		if err != nil || barrier.RuntimeFence == nil || barrier.OperationID != m.QuiesceOperationID {
			return errors.New("JuiceFS runtime recovery abort member inventory is unavailable")
		}
		a := barrier.RuntimeFence.Attachment.Meta
		if err := juicefsRuntimeRecoverAbortTransportAbsent(juicefsDetachRequest{juicefsVolumeRequest: juicefsVolumeRequest{VolumeID: a.VolumeID, OrganizationID: a.OrganizationID, NamespaceFingerprint: a.NamespaceFingerprint, VolumeGeneration: a.VolumeGeneration}, AttachmentID: a.AttachmentID, SandboxID: a.SandboxID, MountPath: a.MountPath, AttachEpoch: a.AttachEpoch}); err != nil {
			return err
		}
	}
	return nil
}

// The root incident manifest establishes that this scan is complete; the scan
// then positively proves every durable attachment from the dead root client is
// gone. Empty historical recovery children are never used as absence evidence.
func juicefsRuntimeRecoverAbortOldAttachmentInventoryAbsent(s juicefsRuntimeCheckpointState) error {
	states, err := juicefsPersistedAttachmentStates()
	if err != nil {
		return err
	}
	for _, a := range states {
		if a.RootMountGeneration != s.RootGeneration {
			continue
		}
		m := a.Meta
		if err := juicefsRuntimeRecoverAbortTransportAbsent(juicefsDetachRequest{juicefsVolumeRequest: juicefsVolumeRequest{VolumeID: m.VolumeID, OrganizationID: m.OrganizationID, NamespaceFingerprint: m.NamespaceFingerprint, VolumeGeneration: m.VolumeGeneration}, AttachmentID: m.AttachmentID, SandboxID: m.SandboxID, MountPath: m.MountPath, AttachEpoch: m.AttachEpoch}); err != nil {
			return err
		}
	}
	return nil
}

func juicefsRuntimeRecoverAbortStatus(operation string) (map[string]any, error) {
	result, found, err := juicefsRuntimeRecoverAbortStatusForOperation(operation)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, errors.New("JuiceFS runtime recovery abort receipt is unavailable")
	}
	return result, nil
}

// juicefsRuntimeRecoverAbortStatusForOperation is the public status dispatch
// seam. It distinguishes no abort evidence from a matching but unresolved v1
// effect so juicefsOperationStatus cannot fall through to a generic mutation
// reconstructor after recovery evidence has been found.
func juicefsRuntimeRecoverAbortStatusForOperation(operation string) (map[string]any, bool, error) {
	// Status can persist a lost-ACK abort proof. Serialize that read/validate/
	// write sequence with abort replay and checkpoint producers, in the same
	// abort -> checkpoint order as juicefsRuntimeRecoverAbort. In particular,
	// never let a status reader write its old checkpoint snapshot over a clone
	// or publication saved concurrently by a producer.
	juicefsRuntimeRecoverAbortMu.Lock()
	defer juicefsRuntimeRecoverAbortMu.Unlock()
	juicefsRuntimeCheckpointMu.Lock()
	defer juicefsRuntimeCheckpointMu.Unlock()
	return juicefsRuntimeRecoverAbortStatusForOperationLocked(operation)
}

// juicefsRuntimeRecoverAbortStatusLocked is for abort replay paths that
// already hold juicefsRuntimeRecoverAbortMu followed by
// juicefsRuntimeCheckpointMu. Callers that do not hold both locks must use
// juicefsRuntimeRecoverAbortStatus.
func juicefsRuntimeRecoverAbortStatusLocked(operation string) (map[string]any, error) {
	result, found, err := juicefsRuntimeRecoverAbortStatusForOperationLocked(operation)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, errors.New("JuiceFS runtime recovery abort receipt is unavailable")
	}
	return result, nil
}

// juicefsRuntimeRecoverAbortStatusForOperationLocked is called with abort ->
// checkpoint ownership. v1 discovery must run before the legacy status branch:
// the latter can save checkpoint evidence after a runtime attestation, which
// must never happen for a deleted or malformed v1 effect authority.
func juicefsRuntimeRecoverAbortStatusForOperationLocked(operation string) (map[string]any, bool, error) {
	if result, found, err := juicefsRecoveryAbsenceCheckpointAbortStatusLocked(operation); found || err != nil {
		return result, found, err
	}
	if info, err := os.Lstat(juicefsRuntimeRecoverAbortReceiptPath(operation)); err != nil {
		if os.IsNotExist(err) {
			return nil, false, nil
		}
		return nil, false, err
	} else if !info.Mode().IsRegular() {
		return nil, false, errors.New("JuiceFS runtime recovery abort receipt is unavailable")
	}
	result, err := juicefsRuntimeRecoverAbortStatusLegacyLocked(operation)
	return result, err == nil, err
}

func juicefsRuntimeRecoverAbortStatusLegacyLocked(operation string) (map[string]any, error) {
	r, err := juicefsReadRuntimeRecoverAbortReceipt(operation)
	if err != nil {
		return nil, err
	}
	s, err := juicefsReadRuntimeCheckpoint(r.Request.CheckpointLeaseID)
	if err == nil && s.Phase != "aborted" && juicefsRuntimeRecoverAbortCheckpointMatches(r.Request, s) {
		// A reply can be lost after the runtime durably aborts but before the host
		// journal fsync. Status only reads the private runtime's durable abort;
		// it never sends recover_abort or invents an authorization decision.
		c, configErr := juicefsRuntimeRecoverAbortStatusConfig()
		if configErr == nil && c.FilesystemUUID == r.Request.FilesystemUUID && juicefsRuntimeRecoverAbortStatusNamespace(c, r.Request.NamespaceFingerprint) == nil {
			probe, probeErr := juicefsRuntimeRecoverAbortStatusProbe(c)
			nonce, nonceErr := juicefsRuntimeRecoverAbortStatusNonce()
			if probeErr == nil && nonceErr == nil && probe.FilesystemUUID == r.Request.FilesystemUUID && juicefsRuntimeUUID(probe.ClientGeneration) {
				// The private runtime may have restarted again after durably writing
				// the abort attestation. Query its current generation, then require
				// the original immutable abort attestation below.
				ack, ackErr := juicefsRuntimeRecoverAbortStatusControl(c, juicefsRuntimeControlRequest{ProtocolVersion: 1, Action: "status", Nonce: nonce, TimeoutMS: 30000, ClientGeneration: probe.ClientGeneration, CheckpointLeaseID: r.Request.CheckpointLeaseID})
				if ackErr == nil && ack.State == "aborted" && ack.Aborted && juicefsRuntimeRecoverAbortMatches(r.Request, ack.RecoveryAbort) {
					s.Phase, s.ClientReleased, s.Abort = "aborted", true, ack.RecoveryAbort
					err = juicefsSaveRuntimeCheckpoint(&s)
				}
			}
		}
	}
	if err != nil || !juicefsRuntimeRecoverAbortCheckpointMatches(r.Request, s) || !juicefsRuntimeRecoverAbortMatches(r.Request, s.Abort) || s.Phase != "aborted" {
		return nil, errors.New("JuiceFS runtime recovery abort proof is unavailable")
	}
	if r.State == "started" {
		r.State = "succeeded"
		if err := juicefsSaveRuntimeRecoverAbortReceipt(&r); err != nil {
			return nil, err
		}
	}
	return map[string]any{"operationId": r.Request.OperationID, "organizationId": r.Request.OrganizationID, "volumeId": r.Request.VolumeID,
		"volumeGeneration": r.Request.VolumeGeneration, "namespaceFingerprint": r.Request.NamespaceFingerprint,
		"checkpointLeaseId": r.Request.CheckpointLeaseID, "clientGeneration": r.Request.ClientGeneration,
		"previousClientGeneration": r.Request.PreviousClientGeneration, "filesystemUuid": r.Request.FilesystemUUID,
		"recoveryOperationId": r.Request.RecoveryOperationID, "recoveryIncidentId": r.Request.RecoveryIncidentID,
		"recoveryLeaseId": r.Request.RecoveryLeaseID, "recoveryProofDigest": r.Request.RecoveryProofDigest, "aborted": true}, nil
}

func juicefsRuntimeRecoverAbortCheckpointMatches(p juicefsRuntimeRecoverAbortRequest, s juicefsRuntimeCheckpointState) bool {
	return s.Protocol == juicefsRuntimeCheckpointProtocol && s.CheckpointLeaseID == p.CheckpointLeaseID &&
		s.VolumeID == p.VolumeID && s.OrganizationID == p.OrganizationID &&
		s.NamespaceFingerprint == p.NamespaceFingerprint && s.VolumeGeneration == p.VolumeGeneration &&
		s.ClientGeneration == p.PreviousClientGeneration
}

func juicefsRuntimeRecoverAbortMatches(p juicefsRuntimeRecoverAbortRequest, a *juicefsRuntimeRecoveryAbort) bool {
	return a != nil && a.PreviousClientGeneration == p.PreviousClientGeneration && a.ClientGeneration == p.ClientGeneration && a.CheckpointLeaseID == p.CheckpointLeaseID && a.FilesystemUUID == p.FilesystemUUID && a.RecoveryOperationID == p.RecoveryOperationID && a.RecoveryIncidentID == p.RecoveryIncidentID && a.RecoveryLeaseID == p.RecoveryLeaseID && a.RecoveryProofDigest == p.RecoveryProofDigest
}
