package main

// Historical checkpoint-abort status is deliberately separate from admission.
// It validates a stored, frozen v1 authority and may reconstruct only the
// receipt progress already represented by that authority. It never measures
// live absence, creates an effect, or sends recover_abort to the runtime.

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
)

const (
	juicefsCheckpointAbortStatusMaxRecords = juicefsRecoveryAbsenceMaxRecords
	juicefsCheckpointAbortStatusMaxBytes   = juicefsRecoveryAbsenceMaxSerializedRecordBytes
	juicefsCheckpointAbortStatusMaxVisits  = juicefsCheckpointAbortStatusMaxRecords * juicefsCheckpointAbortStatusMaxRecords
)

var (
	juicefsCheckpointAbortStatusReadDir  = os.ReadDir
	juicefsCheckpointAbortStatusLstat    = os.Lstat
	juicefsCheckpointAbortStatusReadFile = os.ReadFile
	// Default-off while shared operation IDs have no durable kind index. When
	// enabled, generic status scans the bounded absence directory first and
	// deliberately fails closed on malformed/colliding recovery evidence.
	// Explicit runtime-abort status always performs this discovery.
	juicefsCheckpointAbortStatusAutomaticDiscovery bool
)

type juicefsCheckpointAbortStatusAuthority struct {
	Path         string
	State        juicefsRecoveryAbsenceState
	Effect       juicefsRecoveryAbsenceAbortEffect
	Declaration  juicefsRecoveryAbsenceCheckpointDeclaration
	Receipt      *juicefsRuntimeRecoverAbortReceipt
	BaselineByID map[string]juicefsRecoveryAbsenceAbortBaseline
}

type juicefsCheckpointAbortStatusStoredValidation struct {
	Declarations map[string]juicefsRecoveryAbsenceCheckpointDeclaration
	Baselines    map[string]juicefsRecoveryAbsenceAbortBaseline
	Effects      map[string]juicefsRecoveryAbsenceAbortEffect
}

// juicefsRecoveryAbsencePerHostProofDigest is checked here rather than merely
// trusting the stored digest. Keep its inputs exactly the proof strings used
// at prove time; effect-map fields are intentionally not part of this proof.
func juicefsRecoveryAbsenceCheckpointAbortStatusValidateStored(s juicefsRecoveryAbsenceState, owners map[string]juicefsRecoveryAbsenceState, visiting map[string]bool, memo map[string]juicefsCheckpointAbortStatusStoredValidation, visits *int) (map[string]juicefsRecoveryAbsenceCheckpointDeclaration, map[string]juicefsRecoveryAbsenceAbortBaseline, map[string]juicefsRecoveryAbsenceAbortEffect, error) {
	if visits == nil || *visits <= 0 {
		return nil, nil, nil, errors.New("checkpoint abort historical authority exceeded validation bound")
	}
	ownerKey := s.RoundID + "\x00" + s.Attempt
	owner, exists := owners[ownerKey]
	if !exists || !reflect.DeepEqual(owner, s) {
		return nil, nil, nil, errors.New("checkpoint abort historical authority owner is unavailable")
	}
	if prior, ok := memo[ownerKey]; ok {
		return prior.Declarations, prior.Baselines, prior.Effects, nil
	}
	if visiting[ownerKey] {
		return nil, nil, nil, errors.New("checkpoint abort historical authority aliases another record")
	}
	*visits = *visits - 1
	visiting[ownerKey] = true
	defer delete(visiting, ownerKey)
	if s.State != "frozen" || s.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion || s.CheckpointAbortEffects == nil || s.juicefsRecoveryAbsenceRequest.valid() != nil || !juicefsRecoveryDigestValid(s.FrozenAggregateDigest) || s.PerHostProofDigest != juicefsRecoveryAbsencePerHostProofDigest(s.juicefsRecoveryAbsenceRequest, s.BootID, s.CurrentAgentGeneration, s.CurrentRootGeneration, s.CurrentClientGeneration, s.InventoryDigest) {
		return nil, nil, nil, errors.New("checkpoint abort historical authority is incomplete")
	}
	if err := juicefsRecoveryAbsenceValidateQuotaDeclarationBaseline(s); err != nil {
		return nil, nil, nil, errors.New("checkpoint abort historical quota baseline is invalid")
	}
	if err := juicefsRecoveryAbsenceValidateGitQuotaDeclarationBaseline(s); err != nil {
		return nil, nil, nil, errors.New("checkpoint abort historical Git quota baseline is invalid")
	}
	if err := juicefsRecoveryAbsenceValidateRootTransportDeclarationBaseline(s); err != nil {
		return nil, nil, nil, errors.New("checkpoint abort historical root transport baseline is invalid")
	}
	if err := juicefsRecoveryAbsenceValidateInventory(s.InventoryCounts, s.InventoryEntries, s.InventoryDigest); err != nil || s.InventoryCounts["runtime_checkpoints"] != len(s.CheckpointDeclarations) {
		return nil, nil, nil, errors.New("checkpoint abort historical inventory is invalid")
	}
	declarations := make(map[string]juicefsRecoveryAbsenceCheckpointDeclaration, len(s.CheckpointDeclarations))
	for _, d := range s.CheckpointDeclarations {
		key := d.CheckpointLeaseID + "\x00" + d.ClientGeneration
		if d.Protocol != juicefsRuntimeCheckpointProtocol || validateJuiceFSIDs(map[string]string{"checkpoint_lease_id": d.CheckpointLeaseID, "volume_id": d.VolumeID, "organization_id": d.OrganizationID}) != nil || d.RootGeneration == "" || d.VolumeGeneration == "" || !juicefsRuntimeHex64(d.NamespaceFingerprint) || !juicefsRuntimeUUID(d.ClientGeneration) || !juicefsRuntimeHex64(d.LocalIdentityDigest) || len(d.Members) == 0 || declarations[key].CheckpointLeaseID != "" || !containsRecoveryAbsenceEntry(s.InventoryEntries, "runtime_checkpoints/"+d.CheckpointLeaseID+".json/"+juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(d)) {
			return nil, nil, nil, errors.New("checkpoint abort historical declaration is invalid")
		}
		members := map[string]bool{}
		for _, m := range d.Members {
			memberKey := m.AttachmentID + "\x00" + m.QuiesceOperationID
			if validateJuiceFSIDs(map[string]string{"attachment_id": m.AttachmentID, "quiesce_operation_id": m.QuiesceOperationID}) != nil || members[memberKey] {
				return nil, nil, nil, errors.New("checkpoint abort historical member is invalid")
			}
			members[memberKey] = true
		}
		declarations[key] = d
	}
	if s.InventoryCounts["runtime_aborts"] != len(s.BaselineAbortReceipts) {
		return nil, nil, nil, errors.New("checkpoint abort historical baseline is not bijective")
	}
	baselines := map[string]juicefsRecoveryAbsenceAbortBaseline{}
	checkpointOwners := map[string]bool{}
	for _, b := range s.BaselineAbortReceipts {
		var parsed juicefsRuntimeRecoverAbortReceipt
		checkpointKey := b.Request.CheckpointLeaseID + "\x00" + b.Request.PreviousClientGeneration
		if validateSharedID("operation_id", b.OperationID) != nil || baselines[b.OperationID].OperationID != "" || checkpointOwners[checkpointKey] || len(b.Raw) == 0 || b.Fingerprint != juicefsRecoveryAbsenceDeclarationFingerprint(b.Raw) || !containsRecoveryAbsenceEntry(s.InventoryEntries, "runtime_aborts/"+b.OperationID+".json/"+b.Fingerprint) || json.Unmarshal(b.Raw, &parsed) != nil || (parsed.CheckpointAbortEffectVersion != 0 && parsed.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion) || parsed.Request.OperationID != b.OperationID || parsed.Request.validated() != nil || (parsed.State != "started" && parsed.State != "succeeded") || parsed.State != b.State || parsed.Issued != b.Issued || !juicefsRuntimeRecoverAbortRequestMatches(parsed.Request, b.Request) || !juicefsRecoveryAbsenceAbortBindsFrozenDeclaration(b.Request, s.CheckpointDeclarations) {
			return nil, nil, nil, errors.New("checkpoint abort historical baseline is invalid")
		}
		if parsed.State == "succeeded" {
			matchedAbort := false
			for _, declaration := range s.CheckpointDeclarations {
				matchedAbort = matchedAbort || juicefsRuntimeRecoverAbortMatches(parsed.Request, declaration.Abort)
			}
			if !matchedAbort || (parsed.CheckpointAbortEffectVersion == juicefsRecoveryAbsenceCheckpointAbortEffectVersion && !parsed.Issued) {
				return nil, nil, nil, errors.New("checkpoint abort historical baseline success lacks exact proof")
			}
		}
		if parsed.Request.RecoveryAbsence != nil {
			owner := parsed.Request.RecoveryAbsence
			prior, ok := owners[owner.RoundID+"\x00"+owner.Attempt]
			if !ok || prior.State != "frozen" || !juicefsRecoveryDigestValid(prior.FrozenAggregateDigest) || prior.FrozenAggregateDigest != owner.FrozenAggregateDigest || !juicefsRecoveryAbsenceSameProofIntent(prior.juicefsRecoveryAbsenceRequest, *owner) {
				return nil, nil, nil, errors.New("checkpoint abort historical baseline owner is unavailable")
			}
			if prior.CheckpointAbortEffectVersion == juicefsRecoveryAbsenceCheckpointAbortEffectVersion {
				_, _, priorEffects, priorErr := juicefsRecoveryAbsenceCheckpointAbortStatusValidateStored(prior, owners, visiting, memo, visits)
				priorEffect, effectOK := priorEffects[parsed.Request.OperationID]
				pendingAdmitted := priorEffect.Stage == "admitted" && parsed.State == "started" && !parsed.Issued
				issuedAuthority := priorEffect.Stage == "issued" || priorEffect.Stage == "succeeded"
				if priorErr != nil || !effectOK || !juicefsRuntimeRecoverAbortRequestMatches(priorEffect.Request, parsed.Request) || (!pendingAdmitted && !issuedAuthority) || ((parsed.Issued || parsed.State == "succeeded") && !issuedAuthority) {
					return nil, nil, nil, errors.New("checkpoint abort historical v1 baseline effect is unavailable")
				}
			} else if parsed.CheckpointAbortEffectVersion == juicefsRecoveryAbsenceCheckpointAbortEffectVersion {
				return nil, nil, nil, errors.New("checkpoint abort historical v1 baseline owner is unavailable")
			}
		} else if parsed.CheckpointAbortEffectVersion == juicefsRecoveryAbsenceCheckpointAbortEffectVersion {
			return nil, nil, nil, errors.New("checkpoint abort historical v1 baseline lacks owner")
		}
		baselines[b.OperationID] = b
		checkpointOwners[checkpointKey] = true
	}
	effects := map[string]juicefsRecoveryAbsenceAbortEffect{}
	operations := map[string]bool{}
	for key, e := range s.CheckpointAbortEffects {
		d, ok := declarations[key]
		fingerprint := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(d)
		derived, digestErr := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(s, fingerprint, e.Request.OperationID)
		if !ok || d.Abort != nil || e.valid() != nil || e.Request.OperationID != e.Request.RecoveryOperationID || operations[e.Request.OperationID] || baselines[e.Request.OperationID].OperationID != "" || checkpointOwners[key] || key != e.Request.CheckpointLeaseID+"\x00"+e.Request.PreviousClientGeneration || e.FrozenAggregateDigest != s.FrozenAggregateDigest || e.PerHostProofDigest != s.PerHostProofDigest || e.Request.ClientGeneration != s.CurrentClientGeneration || e.CheckpointFingerprint != fingerprint || digestErr != nil || e.Request.RecoveryProofDigest != derived || e.Request.RecoveryAbsence == nil || !juicefsRecoveryAbsenceSameProofIntent(s.juicefsRecoveryAbsenceRequest, *e.Request.RecoveryAbsence) || e.Request.RecoveryAbsence.FrozenAggregateDigest != s.FrozenAggregateDigest || !juicefsRecoveryAbsenceAbortBindsFrozenDeclaration(e.Request, s.CheckpointDeclarations) {
			return nil, nil, nil, errors.New("checkpoint abort historical effect is invalid")
		}
		operations[e.Request.OperationID] = true
		effects[e.Request.OperationID] = e
	}
	memo[ownerKey] = juicefsCheckpointAbortStatusStoredValidation{Declarations: declarations, Baselines: baselines, Effects: effects}
	return declarations, baselines, effects, nil
}

func juicefsRecoveryAbsenceCheckpointAbortStatusEnvelope(path string, raw []byte) (juicefsRecoveryAbsenceState, error) {
	var s juicefsRecoveryAbsenceState
	if json.Unmarshal(raw, &s) != nil || s.juicefsRecoveryAbsenceRequest.valid() != nil || (s.State != "started" && s.State != "proved" && s.State != "frozen" && s.State != "cancelled") || filepath.Clean(path) != filepath.Clean(juicefsRecoveryAbsencePath(s.RoundID, s.Attempt)) || s.CheckpointAbortEffectVersion < 0 || s.CheckpointAbortEffectVersion > juicefsRecoveryAbsenceCheckpointAbortEffectVersion {
		return s, errors.New("recovery absence status record is malformed")
	}
	// Prove records receive the v1 schema before freeze, but only frozen v1
	// records can own effects. Version-zero and in-progress records remain
	// ordinary historical records; an effect map on either is corrupt.
	if (s.State != "frozen" || s.CheckpointAbortEffectVersion == 0) && len(s.CheckpointAbortEffects) != 0 {
		return s, errors.New("recovery absence status effect map is unavailable")
	}
	// Cancelled attempts are never authority, but discovery still validates
	// them. Otherwise a corrupt tombstone could be silently skipped while a
	// neighbouring frozen owner was selected for historical abort status.
	if s.State == "cancelled" && juicefsRecoveryAbsenceCancelledStateValid(s) != nil {
		return s, errors.New("recovery absence cancelled status record is malformed")
	}
	return s, nil
}

// juicefsRecoveryAbsenceCheckpointAbortStatusDiscover performs the bounded
// directory walk required before generic operation status. An existing root is
// intentionally fail-closed on malformed records: shared operation IDs have no
// authoritative kind discriminator, so silently skipping a corrupt effect
// record could bypass recovery evidence. An absent root remains ordinary "not
// found" compatibility.
func juicefsRecoveryAbsenceCheckpointAbortStatusDiscover(operationID string) (juicefsCheckpointAbortStatusAuthority, bool, error) {
	if validateSharedID("operation_id", operationID) != nil {
		return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("invalid checkpoint abort status identity")
	}
	rootInfo, err := juicefsCheckpointAbortStatusLstat(juicefsRecoveryAbsenceRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return juicefsRecoveryAbsenceCheckpointAbortStatusNoOwnerReceipt(operationID)
		}
		return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("recovery absence status directory is unavailable")
	}
	if !rootInfo.IsDir() {
		return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("recovery absence status directory is malformed")
	}
	entries, err := juicefsCheckpointAbortStatusReadDir(juicefsRecoveryAbsenceRoot)
	if err != nil || len(entries) > juicefsCheckpointAbortStatusMaxRecords {
		return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("recovery absence status directory is unavailable")
	}
	states := map[string]juicefsRecoveryAbsenceState{}
	paths := map[string]string{}
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".json") {
			return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("recovery absence status record is malformed")
		}
		path := filepath.Join(juicefsRecoveryAbsenceRoot, entry.Name())
		info, statErr := juicefsCheckpointAbortStatusLstat(path)
		if statErr != nil || !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > juicefsCheckpointAbortStatusMaxBytes {
			return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("recovery absence status record is malformed")
		}
		raw, readErr := juicefsCheckpointAbortStatusReadFile(path)
		if readErr != nil || int64(len(raw)) != info.Size() {
			return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("recovery absence status record is unavailable")
		}
		s, envelopeErr := juicefsRecoveryAbsenceCheckpointAbortStatusEnvelope(path, raw)
		if envelopeErr != nil {
			return juicefsCheckpointAbortStatusAuthority{}, false, envelopeErr
		}
		stateKey := s.RoundID + "\x00" + s.Attempt
		if _, duplicate := states[stateKey]; duplicate {
			return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("recovery absence status record aliases another attempt")
		}
		states[stateKey] = s
		paths[stateKey] = path
	}
	var matched *juicefsCheckpointAbortStatusAuthority
	visits := juicefsCheckpointAbortStatusMaxVisits
	memo := map[string]juicefsCheckpointAbortStatusStoredValidation{}
	for stateKey, s := range states {
		if s.State == "cancelled" && juicefsRecoveryAbsenceCancelledStateWithOwnersValid(s, states) != nil {
			return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("recovery absence cancelled status record is malformed")
		}
		if s.State != "frozen" || s.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion {
			continue
		}
		declarations, baselines, effects, validErr := juicefsRecoveryAbsenceCheckpointAbortStatusValidateStored(s, states, map[string]bool{}, memo, &visits)
		if validErr != nil {
			// A previously validated exact effect is not authority through this
			// error, but callers need to retain its issued high-watermark when
			// classifying the outcome as uncertain. Do not silently erase that
			// fact merely because a later record is malformed.
			if matched != nil {
				return *matched, true, validErr
			}
			return juicefsCheckpointAbortStatusAuthority{}, false, validErr
		}
		effect, ok := effects[operationID]
		if !ok {
			continue
		}
		key := effect.Request.CheckpointLeaseID + "\x00" + effect.Request.PreviousClientGeneration
		candidate := juicefsCheckpointAbortStatusAuthority{Path: paths[stateKey], State: s, Effect: effect, Declaration: declarations[key], BaselineByID: baselines}
		if matched != nil {
			return *matched, true, errors.New("checkpoint abort status operation aliases another effect")
		}
		matched = &candidate
	}
	if matched == nil {
		path := juicefsRuntimeRecoverAbortReceiptPath(operationID)
		info, statErr := juicefsCheckpointAbortStatusLstat(path)
		if statErr != nil {
			if os.IsNotExist(statErr) {
				return juicefsCheckpointAbortStatusAuthority{}, false, nil
			}
			return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("checkpoint abort status receipt is unavailable")
		}
		if !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > juicefsCheckpointAbortStatusMaxBytes {
			return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("checkpoint abort status receipt is malformed")
		}
		var receipt juicefsRuntimeRecoverAbortReceipt
		if err := readJuiceFSJSON(path, &receipt); err != nil || receipt.Request.OperationID != operationID || receipt.Request.validated() != nil || (receipt.State != "started" && receipt.State != "succeeded") || (receipt.CheckpointAbortEffectVersion != 0 && receipt.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion) {
			return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("checkpoint abort status receipt is malformed")
		}
		if receipt.CheckpointAbortEffectVersion == juicefsRecoveryAbsenceCheckpointAbortEffectVersion {
			// A v1 marker is never self-authorizing. A missing map entry must not
			// become legacy just because its receipt survived a partial rollback.
			return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("checkpoint abort status v1 receipt lacks effect")
		}
		if receipt.Request.RecoveryAbsence != nil {
			owner := receipt.Request.RecoveryAbsence
			s, ok := states[owner.RoundID+"\x00"+owner.Attempt]
			if !ok || s.State != "frozen" || !juicefsRecoveryDigestValid(s.FrozenAggregateDigest) || owner.FrozenAggregateDigest != s.FrozenAggregateDigest || !juicefsRecoveryAbsenceSameProofIntent(s.juicefsRecoveryAbsenceRequest, *owner) {
				return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("checkpoint abort status receipt owner is unavailable")
			}
			if s.CheckpointAbortEffectVersion == juicefsRecoveryAbsenceCheckpointAbortEffectVersion {
				return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("checkpoint abort status v1 owner lacks effect")
			}
		}
		return juicefsCheckpointAbortStatusAuthority{}, false, nil
	}
	// A generic operation receipt under the same arbitrary ID is an ambiguity,
	// not a fallback. Never select a recovery effect by timestamp or path order.
	for _, other := range []struct {
		path string
		name string
	}{{juicefsOperationReceiptPath(operationID), "generic"}, {juicefsRuntimeRecoverProbePath(operationID), "probe"}, {juicefsQuotaHandoffOperationPath(operationID), "quota handoff"}} {
		if info, statErr := juicefsCheckpointAbortStatusLstat(other.path); statErr == nil {
			if !info.Mode().IsRegular() {
				return *matched, true, errors.New("checkpoint abort status conflicts with " + other.name + " receipt")
			}
			return *matched, true, errors.New("checkpoint abort status operation conflicts with " + other.name + " receipt")
		} else if !os.IsNotExist(statErr) {
			return *matched, true, errors.New("checkpoint abort status " + other.name + " receipt is unavailable")
		}
	}
	path := juicefsRuntimeRecoverAbortReceiptPath(operationID)
	info, statErr := juicefsCheckpointAbortStatusLstat(path)
	if statErr != nil {
		if os.IsNotExist(statErr) {
			return *matched, true, nil
		}
		return *matched, true, errors.New("checkpoint abort status receipt is unavailable")
	}
	if !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > juicefsCheckpointAbortStatusMaxBytes {
		return *matched, true, errors.New("checkpoint abort status receipt is malformed")
	}
	var receipt juicefsRuntimeRecoverAbortReceipt
	if err := readJuiceFSJSON(path, &receipt); err != nil || receipt.Request.OperationID != operationID || receipt.Request.validated() != nil || (receipt.State != "started" && receipt.State != "succeeded") || (receipt.CheckpointAbortEffectVersion != 0 && receipt.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion) || (receipt.CheckpointAbortEffectVersion == juicefsRecoveryAbsenceCheckpointAbortEffectVersion && receipt.State == "succeeded" && !receipt.Issued) || !juicefsRuntimeRecoverAbortRequestMatches(receipt.Request, matched.Effect.Request) {
		return *matched, true, errors.New("checkpoint abort status receipt conflicts with effect")
	}
	matched.Receipt = &receipt
	return *matched, true, nil
}

// A receipt carrying RecoveryAbsence cannot be treated as legacy if the
// referenced owner has disappeared. This also handles a v1 receipt when the
// entire absence directory was lost: neither case supplies old authority.
func juicefsRecoveryAbsenceCheckpointAbortStatusNoOwnerReceipt(operationID string) (juicefsCheckpointAbortStatusAuthority, bool, error) {
	path := juicefsRuntimeRecoverAbortReceiptPath(operationID)
	info, err := juicefsCheckpointAbortStatusLstat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return juicefsCheckpointAbortStatusAuthority{}, false, nil
		}
		return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("checkpoint abort status receipt is unavailable")
	}
	if !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > juicefsCheckpointAbortStatusMaxBytes {
		return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("checkpoint abort status receipt is malformed")
	}
	var receipt juicefsRuntimeRecoverAbortReceipt
	if err := readJuiceFSJSON(path, &receipt); err != nil || receipt.Request.OperationID != operationID || receipt.Request.validated() != nil || (receipt.State != "started" && receipt.State != "succeeded") {
		return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("checkpoint abort status receipt is malformed")
	}
	if receipt.CheckpointAbortEffectVersion == juicefsRecoveryAbsenceCheckpointAbortEffectVersion || receipt.Request.RecoveryAbsence != nil {
		return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("checkpoint abort status receipt owner is unavailable")
	}
	if receipt.CheckpointAbortEffectVersion != 0 {
		return juicefsCheckpointAbortStatusAuthority{}, false, errors.New("checkpoint abort status receipt is malformed")
	}
	return juicefsCheckpointAbortStatusAuthority{}, false, nil
}

func juicefsRecoveryAbsenceCheckpointAbortStatusCurrentAuthority(a juicefsCheckpointAbortStatusAuthority) (juicefsCheckpointAbortStatusAuthority, error) {
	current, found, err := juicefsRecoveryAbsenceCheckpointAbortStatusDiscover(a.Effect.Request.OperationID)
	if err != nil || !found || current.Path != a.Path || !reflect.DeepEqual(current.State.juicefsRecoveryAbsenceRequest, a.State.juicefsRecoveryAbsenceRequest) || !juicefsRuntimeRecoverAbortRequestMatches(current.Effect.Request, a.Effect.Request) {
		return juicefsCheckpointAbortStatusAuthority{}, errors.New("checkpoint abort historical authority changed")
	}
	return current, nil
}

func juicefsRecoveryAbsenceCheckpointAbortStatusCheckpoint(a juicefsCheckpointAbortStatusAuthority) (juicefsRuntimeCheckpointState, bool, error) {
	p := a.Effect.Request
	s, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil || !juicefsRuntimeRecoverAbortCheckpointMatches(p, s) {
		return juicefsRuntimeCheckpointState{}, false, errors.New("checkpoint abort historical checkpoint is unavailable")
	}
	raw, err := json.Marshal(s)
	if err != nil {
		return juicefsRuntimeCheckpointState{}, false, err
	}
	current, err := juicefsRecoveryAbsenceRuntimeCheckpointDeclaration(raw, s.CheckpointLeaseID)
	if err != nil {
		return juicefsRuntimeCheckpointState{}, false, errors.New("checkpoint abort historical checkpoint is malformed")
	}
	before, after := a.Declaration, current
	before.Abort, after.Abort = nil, nil
	if !reflect.DeepEqual(before, after) {
		return juicefsRuntimeCheckpointState{}, false, errors.New("checkpoint abort historical checkpoint identity changed")
	}
	if current.Abort != nil && !juicefsRuntimeRecoverAbortMatches(p, current.Abort) {
		return juicefsRuntimeCheckpointState{}, false, errors.New("checkpoint abort historical checkpoint conflicts with effect")
	}
	return s, juicefsRuntimeRecoverAbortMatches(p, current.Abort), nil
}

func juicefsRecoveryAbsenceCheckpointAbortStatusRuntimeAttestation(p juicefsRuntimeRecoverAbortRequest) (*juicefsRuntimeRecoveryAbort, error) {
	c, err := juicefsRuntimeRecoverAbortStatusConfig()
	if err != nil || c.FilesystemUUID != p.FilesystemUUID || juicefsRuntimeRecoverAbortStatusNamespace(c, p.NamespaceFingerprint) != nil {
		return nil, errors.New("checkpoint abort runtime status is unavailable")
	}
	probe, err := juicefsRuntimeRecoverAbortStatusProbe(c)
	if err != nil || probe.FilesystemUUID != p.FilesystemUUID || !juicefsRuntimeUUID(probe.ClientGeneration) {
		return nil, errors.New("checkpoint abort runtime status is unavailable")
	}
	nonce, err := juicefsRuntimeRecoverAbortStatusNonce()
	if err != nil {
		return nil, errors.New("checkpoint abort runtime status is unavailable")
	}
	ack, err := juicefsRuntimeRecoverAbortStatusControl(c, juicefsRuntimeControlRequest{ProtocolVersion: 1, Action: "status", Nonce: nonce, TimeoutMS: 30000, ClientGeneration: probe.ClientGeneration, CheckpointLeaseID: p.CheckpointLeaseID})
	if err != nil || ack.State != "aborted" || !ack.Aborted || !juicefsRuntimeRecoverAbortMatches(p, ack.RecoveryAbort) {
		return nil, errors.New("checkpoint abort runtime attestation is unavailable")
	}
	return ack.RecoveryAbort, nil
}

func juicefsRecoveryAbsenceCheckpointAbortStatusReceipt(a juicefsCheckpointAbortStatusAuthority, state string, issued bool) (juicefsRuntimeRecoverAbortReceipt, error) {
	if state != "started" && state != "succeeded" {
		return juicefsRuntimeRecoverAbortReceipt{}, errors.New("checkpoint abort status receipt state is invalid")
	}
	path := juicefsRuntimeRecoverAbortReceiptPath(a.Effect.Request.OperationID)
	var r juicefsRuntimeRecoverAbortReceipt
	if err := readJuiceFSJSON(path, &r); err != nil {
		if !os.IsNotExist(err) {
			return r, errors.New("checkpoint abort status receipt is unavailable")
		}
		r = juicefsRuntimeRecoverAbortReceipt{Request: a.Effect.Request, State: state, Issued: issued, CheckpointAbortEffectVersion: juicefsRecoveryAbsenceCheckpointAbortEffectVersion}
		if err := juicefsSaveRuntimeRecoverAbortReceipt(&r); err != nil {
			return r, err
		}
		return r, nil
	}
	if (r.CheckpointAbortEffectVersion != 0 && r.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion) || !juicefsRuntimeRecoverAbortRequestMatches(r.Request, a.Effect.Request) || (r.State != "started" && r.State != "succeeded") || (r.Issued && !issued) || (r.State == "succeeded" && state != "succeeded") {
		return r, errors.New("checkpoint abort status receipt conflicts with effect")
	}
	if r.Issued == issued && r.State == state && r.CheckpointAbortEffectVersion == juicefsRecoveryAbsenceCheckpointAbortEffectVersion {
		return r, nil
	}
	if (state == "started" && r.State != "started") || (state == "succeeded" && !issued) {
		return r, errors.New("checkpoint abort status receipt regressed")
	}
	r.Issued, r.State, r.CheckpointAbortEffectVersion = issued, state, juicefsRecoveryAbsenceCheckpointAbortEffectVersion
	if err := juicefsSaveRuntimeRecoverAbortReceipt(&r); err != nil {
		return r, err
	}
	return r, nil
}

func juicefsRecoveryAbsenceCheckpointAbortStatusResult(r juicefsRuntimeRecoverAbortReceipt, aborted bool) map[string]any {
	p := r.Request
	return map[string]any{"operationId": p.OperationID, "organizationId": p.OrganizationID, "volumeId": p.VolumeID,
		"volumeGeneration": p.VolumeGeneration, "namespaceFingerprint": p.NamespaceFingerprint,
		"checkpointLeaseId": p.CheckpointLeaseID, "clientGeneration": p.ClientGeneration,
		"previousClientGeneration": p.PreviousClientGeneration, "filesystemUuid": p.FilesystemUUID,
		"recoveryOperationId": p.RecoveryOperationID, "recoveryIncidentId": p.RecoveryIncidentID,
		"recoveryLeaseId": p.RecoveryLeaseID, "recoveryProofDigest": p.RecoveryProofDigest,
		"state": r.State, "issued": r.Issued, "aborted": aborted}
}

// juicefsRecoveryAbsenceCheckpointAbortStatusLocked runs with abort then
// checkpoint mutexes held. It intentionally takes absenceMu only around
// durable authority reads/writes; the external runtime status query never
// holds absenceMu, avoiding an absence-to-checkpoint lock inversion.
func juicefsRecoveryAbsenceCheckpointAbortStatusLocked(operationID string) (map[string]any, bool, error) {
	juicefsRecoveryAbsenceMu.Lock()
	authority, found, err := juicefsRecoveryAbsenceCheckpointAbortStatusDiscover(operationID)
	juicefsRecoveryAbsenceMu.Unlock()
	if err != nil || !found {
		return nil, found, err
	}
	if authority.Effect.Stage == "admitted" {
		if _, aborted, checkpointErr := juicefsRecoveryAbsenceCheckpointAbortStatusCheckpoint(authority); checkpointErr != nil || aborted {
			return nil, true, errors.New("checkpoint abort admitted status lacks unchanged checkpoint evidence")
		}
		juicefsRecoveryAbsenceMu.Lock()
		current, currentErr := juicefsRecoveryAbsenceCheckpointAbortStatusCurrentAuthority(authority)
		if currentErr == nil {
			if current.Effect.Stage != "admitted" {
				currentErr = errors.New("checkpoint abort historical effect advanced during status")
			} else {
				r, receiptErr := juicefsRecoveryAbsenceCheckpointAbortStatusReceipt(current, "started", false)
				if receiptErr != nil {
					currentErr = receiptErr
				} else {
					juicefsRecoveryAbsenceMu.Unlock()
					return juicefsRecoveryAbsenceCheckpointAbortStatusResult(r, false), true, nil
				}
			}
		}
		juicefsRecoveryAbsenceMu.Unlock()
		return nil, true, currentErr
	}

	checkpoint, aborted, checkpointErr := juicefsRecoveryAbsenceCheckpointAbortStatusCheckpoint(authority)
	var attestation *juicefsRuntimeRecoveryAbort
	if checkpointErr != nil {
		return nil, true, checkpointErr
	}
	if !aborted {
		// Issued is explicitly status-only. An unavailable attestation is not a
		// reason to repeat recover_abort; preserve the started/issued boundary.
		attestation, _ = juicefsRecoveryAbsenceCheckpointAbortStatusRuntimeAttestation(authority.Effect.Request)
	}
	if !aborted && attestation == nil && authority.Effect.Stage == "succeeded" {
		return nil, true, errors.New("succeeded checkpoint abort effect lacks exact proof")
	}
	juicefsRecoveryAbsenceMu.Lock()
	defer juicefsRecoveryAbsenceMu.Unlock()
	current, err := juicefsRecoveryAbsenceCheckpointAbortStatusCurrentAuthority(authority)
	if err != nil {
		return nil, true, err
	}
	if juicefsRecoveryAbsenceCheckpointAbortEffectStageRank(current.Effect.Stage) < juicefsRecoveryAbsenceCheckpointAbortEffectStageRank(authority.Effect.Stage) {
		return nil, true, errors.New("checkpoint abort historical effect regressed during status")
	}
	if !aborted && attestation != nil {
		// Re-read authority before writing the checkpoint evidence, then persist
		// checkpoint abort -> succeeded watermark -> succeeded receipt in order.
		checkpoint.Phase, checkpoint.ClientReleased, checkpoint.Abort = "aborted", true, attestation
		if err := juicefsSaveRuntimeCheckpoint(&checkpoint); err != nil {
			return nil, true, err
		}
		if err := juicefsRecoveryAbsenceCheckpointAbortEffectAdvance(&current.State, current.Effect.Request, "succeeded"); err != nil {
			return nil, true, err
		}
		if err := juicefsRecoveryAbsenceTerminalProjectionFits(current.State); err != nil {
			return nil, true, err
		}
		if err := juicefsRecoveryAbsenceWriteJSON(current.Path, current.State); err != nil {
			return nil, true, err
		}
		current.Effect = current.State.CheckpointAbortEffects[current.Effect.Request.CheckpointLeaseID+"\x00"+current.Effect.Request.PreviousClientGeneration]
		aborted = true
	}
	if aborted {
		if current.Effect.Stage == "issued" {
			if err := juicefsRecoveryAbsenceCheckpointAbortEffectAdvance(&current.State, current.Effect.Request, "succeeded"); err != nil {
				return nil, true, err
			}
			if err := juicefsRecoveryAbsenceTerminalProjectionFits(current.State); err != nil {
				return nil, true, err
			}
			if err := juicefsRecoveryAbsenceWriteJSON(current.Path, current.State); err != nil {
				return nil, true, err
			}
			current.Effect = current.State.CheckpointAbortEffects[current.Effect.Request.CheckpointLeaseID+"\x00"+current.Effect.Request.PreviousClientGeneration]
		}
		if current.Effect.Stage != "succeeded" {
			return nil, true, errors.New("checkpoint abort historical effect is incomplete")
		}
		r, err := juicefsRecoveryAbsenceCheckpointAbortStatusReceipt(current, "succeeded", true)
		if err != nil {
			return nil, true, err
		}
		return juicefsRecoveryAbsenceCheckpointAbortStatusResult(r, true), true, nil
	}
	r, err := juicefsRecoveryAbsenceCheckpointAbortStatusReceipt(current, "started", true)
	if err != nil {
		return nil, true, err
	}
	return juicefsRecoveryAbsenceCheckpointAbortStatusResult(r, false), true, nil
}
