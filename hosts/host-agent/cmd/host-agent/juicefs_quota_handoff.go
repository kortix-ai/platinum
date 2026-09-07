package main

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// A lease retirement is permanent. It is not quota repair or an ACK, and does
// not clear any writer/root fence. The CP must collect it from every enrolled
// participant before binding the successor lease.
type juicefsQuotaHandoffRequest struct {
	juicefsVolumeRequest
	PreviousIncidentID          string `json:"previousIncidentId"`
	PreviousQuotaRepairLeaseID  string `json:"previousQuotaRepairLeaseId"`
	PreviousRecoveryOperationID string `json:"previousRecoveryOperationId"`
	NextIncidentID              string `json:"nextIncidentId"`
	NextQuotaRepairLeaseID      string `json:"nextQuotaRepairLeaseId"`
	NextSourceHostID            string `json:"nextSourceHostId"`
	NextPreviousRootGeneration  string `json:"nextPreviousRootGeneration"`
	NextRootGeneration          string `json:"nextRootGeneration"`
	NextAgentGeneration         string `json:"nextAgentGeneration"`
	AttachmentManifestDigest    string `json:"attachmentManifestDigest"`
}

func (p *juicefsQuotaHandoffRequest) UnmarshalJSON(data []byte) error {
	// Explicitly decode both parts: the embedded request has its own decoder.
	var base juicefsVolumeRequest
	if err := json.Unmarshal(data, &base); err != nil {
		return err
	}
	var extra struct {
		PreviousIncidentID, PreviousQuotaRepairLeaseID, PreviousRecoveryOperationID string
		NextIncidentID, NextQuotaRepairLeaseID, NextSourceHostID                    string
		NextPreviousRootGeneration, NextRootGeneration, NextAgentGeneration         string
		AttachmentManifestDigest                                                    string
	}
	if err := json.Unmarshal(data, &extra); err != nil {
		return err
	}
	*p = juicefsQuotaHandoffRequest{juicefsVolumeRequest: base,
		PreviousIncidentID: extra.PreviousIncidentID, PreviousQuotaRepairLeaseID: extra.PreviousQuotaRepairLeaseID,
		PreviousRecoveryOperationID: extra.PreviousRecoveryOperationID, NextIncidentID: extra.NextIncidentID,
		NextQuotaRepairLeaseID: extra.NextQuotaRepairLeaseID, NextSourceHostID: extra.NextSourceHostID,
		NextPreviousRootGeneration: extra.NextPreviousRootGeneration, NextRootGeneration: extra.NextRootGeneration,
		NextAgentGeneration: extra.NextAgentGeneration, AttachmentManifestDigest: extra.AttachmentManifestDigest}
	return nil
}

func (p juicefsQuotaHandoffRequest) validated() error {
	if err := p.juicefsVolumeRequest.validated(true); err != nil {
		return err
	}
	for _, v := range []string{p.PreviousIncidentID, p.PreviousQuotaRepairLeaseID, p.PreviousRecoveryOperationID,
		p.NextIncidentID, p.NextQuotaRepairLeaseID, p.NextSourceHostID} {
		if v == "" || validateSharedID("handoff_identity", v) != nil {
			return errors.New("invalid JuiceFS handoff identity")
		}
	}
	if p.PreviousIncidentID == p.NextIncidentID || p.PreviousQuotaRepairLeaseID == p.NextQuotaRepairLeaseID ||
		p.OperationID == p.PreviousRecoveryOperationID || p.CheckpointLeaseID != "" || p.DeleteLeaseID != "" {
		return errors.New("JuiceFS handoff requires distinct predecessor and successor authority")
	}
	for _, v := range []string{p.NextPreviousRootGeneration, p.NextRootGeneration, p.NextAgentGeneration} {
		canonical, err := juicefsCanonicalDecimal(json.RawMessage(`"` + v + `"`))
		if err != nil || canonical == "" || canonical == "0" {
			return errors.New("invalid JuiceFS handoff successor generation")
		}
	}
	if len(p.AttachmentManifestDigest) != 64 {
		return errors.New("invalid JuiceFS handoff manifest")
	}
	if _, err := hex.DecodeString(p.AttachmentManifestDigest); err != nil || strings.ToLower(p.AttachmentManifestDigest) != p.AttachmentManifestDigest {
		return errors.New("invalid JuiceFS handoff manifest")
	}
	return nil
}

type juicefsQuotaHandoffJournal struct {
	Request  juicefsQuotaHandoffRequest `json:"request"`
	Complete bool                       `json:"complete"`
}

func juicefsQuotaHandoffOperationPath(operation string) string {
	return juicefsStatePath(juicefsQuotaRecoveryStateRoot+"-handoff-operations", operation)
}
func juicefsQuotaHandoffLeasePath(volume, lease string) string {
	digest := sha256.Sum256([]byte(volume + "\x00" + lease))
	return juicefsStatePath(juicefsQuotaRecoveryStateRoot+"-retired-leases", hex.EncodeToString(digest[:]))
}

func juicefsQuotaLeaseNotRetired(volume, lease string) error {
	if volume == "" || lease == "" {
		return nil
	}
	var journal juicefsQuotaHandoffJournal
	err := readJuiceFSJSON(juicefsQuotaHandoffLeasePath(volume, lease), &journal)
	if os.IsNotExist(err) {
		return nil
	}
	// Even an interrupted/corrupt retirement is a fence, never permission to
	// replay the old executor. A later exact handoff can repair its own journal.
	return errors.New("JuiceFS predecessor quota lease is retired or its retirement is uncertain")
}

// Serializes old executor intent, effects AND receipt replay with retirement.
// This remains the outer command lock. The handoff itself takes the leaf only
// for its final quota-state transaction, after absence proof.
func juicefsQuotaCommandExecutionLock(command string, payload json.RawMessage) func() {
	if !strings.HasPrefix(command, "volume.juicefs_") {
		return func() {}
	}
	var p struct{ VolumeID, OperationID string }
	if json.Unmarshal(payload, &p) != nil {
		return func() {}
	}
	if p.VolumeID == "" && command == "volume.juicefs_status" {
		if r, err := juicefsReadOperationReplayReceipt(p.OperationID); err == nil {
			p.VolumeID = r.VolumeID
		}
		if p.VolumeID == "" {
			var j juicefsQuotaHandoffJournal
			if readJuiceFSJSON(juicefsQuotaHandoffOperationPath(p.OperationID), &j) == nil {
				p.VolumeID = j.Request.VolumeID
			}
		}
	}
	if p.VolumeID == "" || validateSharedID("volume_id", p.VolumeID) != nil {
		return func() {}
	}
	return juicefsAttachmentLock("quota-volume:" + p.VolumeID)
}

// juicefsQuotaCommandExecutionTryLock joins the same per-volume command lock
// used by intent, handlers, completion and status. Closure proof must never
// wait behind that executor while holding its own mutex.
func juicefsQuotaCommandExecutionTryLock(volumeID string) (func(), bool) {
	if volumeID == "" || validateSharedID("volume_id", volumeID) != nil {
		return nil, false
	}
	key := "quota-volume:" + volumeID
	juicefsAttachmentLocksMu.Lock()
	g := juicefsAttachmentLocks[key]
	if g == nil {
		g = &juicefsAttachmentGuard{}
		juicefsAttachmentLocks[key] = g
	}
	g.refs++
	juicefsAttachmentLocksMu.Unlock()
	if !g.mu.TryLock() {
		juicefsAttachmentLocksMu.Lock()
		g.refs--
		if g.refs == 0 && juicefsAttachmentLocks[key] == g {
			delete(juicefsAttachmentLocks, key)
		}
		juicefsAttachmentLocksMu.Unlock()
		return nil, false
	}
	return func() {
		g.mu.Unlock()
		juicefsAttachmentLocksMu.Lock()
		g.refs--
		if g.refs == 0 && juicefsAttachmentLocks[key] == g {
			delete(juicefsAttachmentLocks, key)
		}
		juicefsAttachmentLocksMu.Unlock()
	}, true
}

func juicefsQuotaCommandRetirementGuard(command string, payload json.RawMessage) error {
	if !strings.HasPrefix(command, "volume.juicefs_") {
		return nil
	}
	var p struct{ VolumeID, OperationID, QuotaRepairLeaseID string }
	if err := json.Unmarshal(payload, &p); err != nil {
		return err
	}
	if command == "volume.juicefs_status" {
		if r, err := juicefsReadOperationReplayReceipt(p.OperationID); err == nil {
			p.VolumeID, p.QuotaRepairLeaseID = r.VolumeID, r.QuotaRepairLeaseID
		}
	}
	return juicefsQuotaLeaseNotRetired(p.VolumeID, p.QuotaRepairLeaseID)
}

var juicefsQuotaHandoffAbsence = func(p juicefsQuotaHandoffRequest) error {
	c, err := juicefsDeleteNamespace(p.juicefsVolumeRequest, true)
	if err != nil {
		return err
	}
	if juicefsVolumeHasAttachment(p.VolumeID) || juicefsVolumeHasPersistedAttachment(p.VolumeID) {
		return errors.New("JuiceFS handoff requires all local exports absent")
	}
	if present, err := juicefsVolumeHasWorkspaceMarker(c, p.OrganizationID, p.VolumeID); err != nil || present {
		return errors.New("JuiceFS handoff has an active or uncertain workspace")
	}
	if present, err := juicefsVolumeHasRWAttachmentMarker(c, p.OrganizationID, p.VolumeID, hostID, false); err != nil || present {
		return errors.New("JuiceFS handoff has active or uncertain shared writer evidence")
	}
	return juicefsQuotaHandoffMountAbsence(p.OrganizationID, p.VolumeID)
}

func juicefsQuotaHandoffResult(p juicefsQuotaHandoffRequest) map[string]any {
	return map[string]any{"operationId": p.OperationID, "organizationId": p.OrganizationID, "volumeId": p.VolumeID,
		"volumeGeneration": p.VolumeGeneration, "namespaceFingerprint": p.NamespaceFingerprint, "quotaBytes": p.QuotaBytes, "inodeQuota": p.InodeQuota,
		"previousIncidentId": p.PreviousIncidentID, "previousQuotaRepairLeaseId": p.PreviousQuotaRepairLeaseID,
		"previousRecoveryOperationId": p.PreviousRecoveryOperationID, "nextIncidentId": p.NextIncidentID,
		"nextQuotaRepairLeaseId": p.NextQuotaRepairLeaseID, "nextSourceHostId": p.NextSourceHostID,
		"nextPreviousRootGeneration": p.NextPreviousRootGeneration, "nextRootGeneration": p.NextRootGeneration, "nextAgentGeneration": p.NextAgentGeneration,
		"attachmentManifestDigest": p.AttachmentManifestDigest, "previousLeaseRetired": true, "noWriters": true, "handoffComplete": true}
}

func handoffJuiceFSQuotaRecovery(p juicefsQuotaHandoffRequest, resume bool) (map[string]any, error) {
	if err := p.validated(); err != nil {
		return nil, err
	}
	operationPath, leasePath := juicefsQuotaHandoffOperationPath(p.OperationID), juicefsQuotaHandoffLeasePath(p.VolumeID, p.PreviousQuotaRepairLeaseID)
	interrupted := false
	for _, path := range []string{operationPath, leasePath} {
		var prior juicefsQuotaHandoffJournal
		if err := readJuiceFSJSON(path, &prior); err == nil {
			if prior.Request != p {
				return nil, errors.New("JuiceFS handoff conflicts with durable predecessor/successor identity")
			}
			if prior.Complete && path == leasePath {
				return juicefsQuotaHandoffResult(p), nil
			}
			interrupted = true
		} else if !os.IsNotExist(err) {
			return nil, errors.New("JuiceFS handoff journal is unreadable")
		}
	}
	if interrupted && !resume {
		return nil, errors.New("JuiceFS interrupted handoff requires exact manual resume")
	}
	journal := juicefsQuotaHandoffJournal{Request: p}
	if err := writeJuiceFSJSON(operationPath, journal); err != nil {
		return nil, err
	}
	if err := juicefsQuotaHandoffAbsence(p); err != nil {
		return nil, err
	}
	// Absence proof deliberately precedes the leaf. Once acquired, it spans
	// exact-state read, permanent predecessor tombstone, unlink+directory fsync,
	// and complete journals. A concurrent new incident can therefore never be
	// mistaken for the retired predecessor or removed by this handoff.
	unlock := juicefsQuotaRecoveryLeafLock(p.VolumeID)
	defer unlock()
	state, stateErr := juicefsReadQuotaRecoveryState(p.VolumeID)
	if stateErr == nil {
		if state.OrganizationID != p.OrganizationID || state.NamespaceFingerprint != p.NamespaceFingerprint ||
			state.VolumeGeneration != p.VolumeGeneration || state.QuotaBytes != p.QuotaBytes || state.InodeQuota != p.InodeQuota ||
			state.QuotaRepairIncidentID != p.PreviousIncidentID || state.QuotaRepairLeaseID != p.PreviousQuotaRepairLeaseID ||
			state.OperationID != "" || state.AckOperationID != "" || state.State != "required" {
			return nil, errors.New("JuiceFS handoff cannot retire executed or foreign quota recovery")
		}
	} else if !os.IsNotExist(stateErr) {
		return nil, errors.New("JuiceFS handoff quota state is unreadable")
	}
	// Fence old execution BEFORE removing any prior record. Crash recovery
	// repeats only this immutable handoff; no successor is authorized yet.
	if err := writeJuiceFSJSON(leasePath, journal); err != nil {
		return nil, err
	}
	if stateErr == nil {
		if err := os.Remove(juicefsQuotaRecoveryStatePath(p.VolumeID)); err != nil {
			return nil, err
		}
		parent, err := os.Open(filepath.Dir(juicefsQuotaRecoveryStatePath(p.VolumeID)))
		if err != nil {
			return nil, err
		}
		err = parent.Sync()
		_ = parent.Close()
		if err != nil {
			return nil, err
		}
	}
	journal.Complete = true
	if err := writeJuiceFSJSON(leasePath, journal); err != nil {
		return nil, err
	}
	if err := writeJuiceFSJSON(operationPath, journal); err != nil {
		return nil, err
	}
	return juicefsQuotaHandoffResult(p), nil
}

// Status is read-only and can recover a lost final operation-journal fsync
// from its exact complete permanent lease tombstone.
func juicefsQuotaHandoffStatus(operation string) (map[string]any, bool, error) {
	if validateSharedID("operation_id", operation) != nil {
		return nil, false, nil
	}
	var j juicefsQuotaHandoffJournal
	if err := readJuiceFSJSON(juicefsQuotaHandoffOperationPath(operation), &j); err != nil {
		if os.IsNotExist(err) {
			return nil, false, nil
		}
		return nil, true, errors.New("JuiceFS handoff status is unreadable")
	}
	p := j.Request
	if p.OperationID != operation || p.validated() != nil {
		return nil, true, errors.New("JuiceFS handoff status identity is invalid")
	}
	var retired juicefsQuotaHandoffJournal
	complete := readJuiceFSJSON(juicefsQuotaHandoffLeasePath(p.VolumeID, p.PreviousQuotaRepairLeaseID), &retired) == nil && retired.Request == p && retired.Complete
	state := "manual_required"
	if complete {
		state = "succeeded"
	}
	result := map[string]any{"operationId": operation, "kind": "quota_recovery_handoff", "commandOp": "volume.juicefs_quota_recovery_handoff",
		"volumeId": p.VolumeID, "organizationId": p.OrganizationID, "namespaceFingerprint": p.NamespaceFingerprint, "volumeGeneration": p.VolumeGeneration, "state": state}
	if complete {
		result["result"] = juicefsQuotaHandoffResult(p)
	}
	if !complete {
		result["resolution"] = "namespace_mutation"
	}
	return result, true, nil
}

func juicefsQuotaHandoffCommand(command string, payload json.RawMessage) (map[string]any, bool, error) {
	var status struct {
		Kind         string
		ResumeManual bool
	}
	if command == "volume.juicefs_status" {
		if json.Unmarshal(payload, &status) != nil || status.Kind != "quota_recovery_handoff" {
			return nil, false, nil
		}
	} else if command != "volume.juicefs_quota_recovery_handoff" {
		return nil, false, nil
	}
	var p juicefsQuotaHandoffRequest
	if json.Unmarshal(payload, &p) != nil || p.validated() != nil {
		return nil, true, errors.New("invalid JuiceFS quota handoff payload")
	}
	if command == "volume.juicefs_status" {
		var prior juicefsQuotaHandoffJournal
		if readJuiceFSJSON(juicefsQuotaHandoffOperationPath(p.OperationID), &prior) != nil || prior.Request != p {
			return nil, true, errors.New("JuiceFS quota handoff status authority mismatch")
		}
		if status.ResumeManual {
			if _, err := handoffJuiceFSQuotaRecovery(p, true); err != nil {
				return nil, true, juicefsPostEffectUncertain("quota handoff resume", err)
			}
		}
		return juicefsQuotaHandoffStatus(p.OperationID)
	}
	r, err := handoffJuiceFSQuotaRecovery(p, false)
	if err != nil {
		return nil, true, juicefsPostEffectUncertain("quota handoff", err)
	}
	return r, true, nil
}
