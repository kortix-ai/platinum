package main

import (
	"encoding/json"
	"errors"
	"os"
	"sync"
	"time"
)

var juicefsCreateExecutionLocks sync.Map
var errJuiceFSCreateCancelled = errors.New("JuiceFS original creation was permanently cancelled without materialized data")

func juicefsCreateExecutionLock(operationID string) *sync.Mutex {
	lock, _ := juicefsCreateExecutionLocks.LoadOrStore(operationID, &sync.Mutex{})
	return lock.(*sync.Mutex)
}

type juicefsCreateCancellationRuntime struct {
	namespace      func(juicefsVolumeRequest) (juicefsConfig, error)
	rootGeneration func(juicefsConfig) (string, error)
	fences         func(juicefsConfig, juicefsVolumeRequest) error
	absent         func(juicefsConfig, juicefsVolumeRequest) (bool, error)
	quotaAbsent    func(juicefsConfig, juicefsVolumeRequest) error
}

var juicefsCreateCancellationOperations = juicefsCreateCancellationRuntime{
	namespace:      func(p juicefsVolumeRequest) (juicefsConfig, error) { return juicefsDeleteNamespace(p, true) },
	rootGeneration: juicefsDeleteRootGeneration,
	fences: func(c juicefsConfig, p juicefsVolumeRequest) error {
		if juicefsVolumeHasAttachment(p.VolumeID) || juicefsVolumeHasPersistedAttachment(p.VolumeID) {
			return errors.New("unmaterialized create has local attachment evidence")
		}
		if present, err := juicefsVolumeHasWorkspaceMarker(c, p.OrganizationID, p.VolumeID); err != nil || present {
			return errors.New("unmaterialized create has workspace evidence")
		}
		// No self-reclaim here: this operation is a proof, never cleanup of a
		// partial create or a stale writer belonging to another lifecycle.
		if present, err := juicefsVolumeHasRWAttachmentMarker(c, p.OrganizationID, p.VolumeID, hostID, false); err != nil || present {
			return errors.New("unmaterialized create has writer evidence")
		}
		return nil
	},
	absent: func(c juicefsConfig, p juicefsVolumeRequest) (bool, error) {
		return juicefsCanonicalVolumeAbsent(c, p.OrganizationID, p.VolumeID)
	},
	quotaAbsent: func(c juicefsConfig, p juicefsVolumeRequest) error {
		// Include every generation/staging child, not just the live quota.
		return juicefsQuotaMetadataAbsence(c, "/orgs/"+p.OrganizationID+"/volumes/"+p.VolumeID)
	},
}

func juicefsCreateCancellationIdentity(r juicefsOperationReceipt, p juicefsOperationStatusRequest) bool {
	generation, err := juicefsCanonicalDecimal(p.VolumeGeneration)
	return err == nil && generation != "" && generation != "0" && p.NamespaceFingerprint != "" && r.OperationID == p.OperationID && r.Kind == "create" && r.CommandOp == "volume.juicefs_create" &&
		p.Kind == "create" && r.VolumeID == p.VolumeID && r.OrganizationID == p.OrganizationID &&
		r.VolumeGeneration == generation && r.NamespaceFingerprint == p.NamespaceFingerprint &&
		r.AttachmentID == "" && r.AttachEpoch == 0 && r.SnapshotID == "" && r.CheckpointLeaseID == "" && r.QuiesceOperationID == "" &&
		r.TargetVolumeID == "" && r.WorkspaceID == "" && r.ProjectID == "" && r.CheckpointID == "" && r.MergeID == "" && r.SandboxID == "" && p.AttachmentID == "" &&
		p.SnapshotID == "" && p.AttachEpoch == 0 && p.CheckpointLeaseID == "" && p.QuiesceOperationID == ""
}

func juicefsCreateCancellationResult(r juicefsOperationReceipt, p juicefsOperationStatusRequest) map[string]any {
	return map[string]any{
		"unmaterialized": true, "cancelled": true, "originalOperationId": r.OperationID,
		"volumeId": r.VolumeID, "organizationId": r.OrganizationID,
		"volumeGeneration": r.VolumeGeneration, "namespaceFingerprint": r.NamespaceFingerprint,
		"filesystemRecoveryIncidentId": p.FilesystemRecoveryIncidentID,
		"filesystemRecoveryLeaseId":    p.FilesystemRecoveryLeaseID,
	}
}

func juicefsCancelledCreateReceiptValid(r juicefsOperationReceipt) bool {
	if r.Kind != "create" || r.CommandOp != "volume.juicefs_create" || r.State != "cancelled" || r.Result == nil || r.Resolution != "" {
		return false
	}
	incidentID, incidentOK := r.Result["filesystemRecoveryIncidentId"].(string)
	leaseID, leaseOK := r.Result["filesystemRecoveryLeaseId"].(string)
	if !incidentOK || !leaseOK || validateSharedID("incident_id", incidentID) != nil || validateSharedID("lease_id", leaseID) != nil {
		return false
	}
	return r.Result["cancelled"] == true && r.Result["unmaterialized"] == true &&
		r.Result["originalOperationId"] == r.OperationID && r.Result["volumeId"] == r.VolumeID &&
		r.Result["organizationId"] == r.OrganizationID && r.Result["volumeGeneration"] == r.VolumeGeneration &&
		r.Result["namespaceFingerprint"] == r.NamespaceFingerprint
}

func juicefsCreateCancellationReceiptStateAllowed(r juicefsOperationReceipt) bool {
	switch r.State {
	case "started":
		return r.Result == nil && r.Resolution == ""
	case "manual_required":
		return r.Result == nil && r.Resolution != ""
	case "cancelled":
		return juicefsCancelledCreateReceiptValid(r)
	default:
		return false
	}
}

// A refused cancellation is not a new interpretation of the original create
// receipt. In particular, an old succeeded receipt stays immutable even though
// the answer to this distinct no-effect proof request is manual_required.
func juicefsCreateCancellationRefused(r juicefsOperationReceipt, phase string) (map[string]any, error) {
	juicefsLogManualRecoveryFailure(r.OperationID, "create", phase)
	return map[string]any{
		"operationId": r.OperationID, "kind": r.Kind, "commandOp": r.CommandOp,
		"state": "manual_required", "resolution": "namespace_mutation",
		"volumeId": r.VolumeID, "organizationId": r.OrganizationID,
		"volumeGeneration": r.VolumeGeneration, "namespaceFingerprint": r.NamespaceFingerprint,
	}, nil
}

// Cancellation does not mutate the shared namespace or infer that a failed
// create was empty. It proves CURRENT complete absence under a CP-validated
// filesystem recovery epoch, then permanently closes the original executor.
func juicefsCancelUnmaterializedCreate(p juicefsOperationStatusRequest) (map[string]any, error) {
	if !p.CancelUnmaterialized || p.ResumeManual || p.DeleteLeaseID != "" {
		return nil, errors.New("invalid unmaterialized-create cancellation request")
	}
	if err := validateJuiceFSIDs(map[string]string{
		"operation_id": p.OperationID, "volume_id": p.VolumeID, "organization_id": p.OrganizationID,
		"filesystem_recovery_incident_id": p.FilesystemRecoveryIncidentID,
		"filesystem_recovery_lease_id":    p.FilesystemRecoveryLeaseID,
	}); err != nil {
		return nil, err
	}
	lock := juicefsCreateExecutionLock(p.OperationID)
	if !lock.TryLock() {
		return nil, juicefsPostEffectUncertain("original create executor active", nil)
	}
	defer lock.Unlock()
	var r juicefsOperationReceipt
	if err := readJuiceFSJSON(juicefsOperationReceiptPath(p.OperationID), &r); err != nil || !juicefsCreateCancellationIdentity(r, p) {
		return nil, errors.New("original JuiceFS create receipt identity is unavailable")
	}
	if !juicefsCreateCancellationReceiptStateAllowed(r) {
		return juicefsCreateCancellationRefused(r, "create_cancel_receipt_state")
	}
	request := juicefsDeleteRequestFromReceipt(r)
	if err := request.validated(true); err != nil {
		return juicefsCreateCancellationRefused(r, "create_cancel_request_evidence")
	}
	ops := juicefsCreateCancellationOperations
	c, err := ops.namespace(request)
	if err != nil {
		return juicefsCreateCancellationRefused(r, "create_cancel_namespace")
	}
	generation, err := ops.rootGeneration(c)
	if err != nil || generation == "" {
		return juicefsCreateCancellationRefused(r, "create_cancel_root_probe")
	}
	if err := ops.fences(c, request); err != nil {
		return juicefsCreateCancellationRefused(r, "create_cancel_writer_fences")
	}
	if absent, err := ops.absent(c, request); err != nil || !absent {
		return juicefsCreateCancellationRefused(r, "create_cancel_directory_probe")
	}
	if err := ops.quotaAbsent(c, request); err != nil {
		return juicefsCreateCancellationRefused(r, "create_cancel_quota_inventory")
	}
	currentGeneration, err := ops.rootGeneration(c)
	if err != nil || currentGeneration != generation {
		return juicefsCreateCancellationRefused(r, "create_cancel_root_final")
	}
	result := juicefsCreateCancellationResult(r, p)
	// A status reconstructor can publish a create success concurrently. The
	// final CAS refuses that outcome; it never overwrites a success receipt.
	juicefsOperationReceiptMu.Lock()
	var current juicefsOperationReceipt
	readErr := readJuiceFSJSON(juicefsOperationReceiptPath(p.OperationID), &current)
	if readErr != nil || !juicefsCreateCancellationIdentity(current, p) || current.ProjectQuotaBytes != r.ProjectQuotaBytes || current.ProjectInodeQuota != r.ProjectInodeQuota ||
		!juicefsCreateCancellationReceiptStateAllowed(current) {
		juicefsOperationReceiptMu.Unlock()
		return juicefsCreateCancellationRefused(r, "create_cancel_receipt_changed")
	}
	if current.State != "cancelled" {
		current.State, current.Resolution, current.Result, current.UpdatedAt = "cancelled", "", result, time.Now().UTC()
		if err := writeJuiceFSJSON(juicefsOperationReceiptPath(p.OperationID), current); err != nil {
			juicefsOperationReceiptMu.Unlock()
			return nil, errors.New("original JuiceFS create cancellation was not durably recorded")
		}
	}
	juicefsOperationReceiptMu.Unlock()
	// On a later explicitly authorized epoch, the tombstone stays immutable
	// while this fresh physical proof is bound to the current response tuple.
	status, err := juicefsOperationStatus(p.OperationID)
	if err != nil {
		return nil, err
	}
	status["result"] = result
	return status, nil
}

func juicefsCreateAdmissionNotCancelled(operationID string) error {
	var receipt juicefsOperationReceipt
	err := readJuiceFSJSON(juicefsOperationReceiptPath(operationID), &receipt)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return errors.New("JuiceFS create cancellation state is unreadable")
	}
	if receipt.State == "cancelled" {
		return errJuiceFSCreateCancelled
	}
	return nil
}

func juicefsCreateCommandExecutionLock(commandOp string, payload json.RawMessage) func() {
	if commandOp != "volume.juicefs_create" {
		return func() {}
	}
	var identity struct {
		OperationID string `json:"operationId"`
	}
	if json.Unmarshal(payload, &identity) != nil || validateSharedID("operation_id", identity.OperationID) != nil {
		return func() {} // ordinary intent validation rejects the command
	}
	lock := juicefsCreateExecutionLock(identity.OperationID)
	lock.Lock()
	return lock.Unlock
}
