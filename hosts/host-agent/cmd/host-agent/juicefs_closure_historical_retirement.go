package main

// Historical executor retirement is deliberately reachable only while the
// source host proves an already-admitted transport closure. It records why an
// old executor can never resume; it does not claim that executor completed.

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"sync"
	"time"
)

// Bootstrap, join and ordinary attach can publish or consume transport state
// after their intent was fsynced. One narrow process-local exclusion spans
// replay, intent, side effect and receipt completion for those commands. The
// source closure only TryLocks it, so proving never waits while holding the
// closure mutex.
var juicefsClosureHistoricalExecutorMu sync.Mutex
var juicefsClosureHistoricalWriteJSON = writeJuiceFSJSON
var juicefsClosureHistoricalConfig = juicefsConfigFromEnv
var juicefsClosureHistoricalRootGeneration = juicefsRootMountGeneration

func juicefsClosureHistoricalAdmissionClosed() bool {
	juicefsClosureAdmission.Lock()
	defer juicefsClosureAdmission.Unlock()
	return juicefsClosureAdmission.closed
}

func juicefsClosureHistoricalExecutorLock(commandOp string) func() {
	switch commandOp {
	case "volume.juicefs_bootstrap", "volume.juicefs_join", "volume.juicefs_attach":
		juicefsClosureHistoricalExecutorMu.Lock()
		return juicefsClosureHistoricalExecutorMu.Unlock
	default:
		return func() {}
	}
}

type juicefsClosureBootstrapSuccess struct {
	OperationID, LeaseID, FilesystemUUID, BootstrapFingerprint, ConfigFingerprint, ProofDigest string
}

func juicefsClosureCurrentBootstrapSuccess(c juicefsConfig, p juicefsTransportClosureRequest) (juicefsClosureBootstrapSuccess, error) {
	var journal juicefsBootstrapCommandState
	if err := readJuiceFSJSON(juicefsBootstrapCommandPath(), &journal); err != nil || journal.State != "ready" || journal.OperationID == "" || journal.LeaseID == "" || journal.Fingerprint == "" || journal.UUID != c.FilesystemUUID {
		return juicefsClosureBootstrapSuccess{}, errors.New("JuiceFS closure current bootstrap journal is not ready")
	}
	receipt, err := juicefsReadOperationReplayReceipt(journal.OperationID)
	if err != nil || receipt.State != "succeeded" || receipt.Kind != "bootstrap" || receipt.CommandOp != "volume.juicefs_bootstrap" || receipt.LeaseID != journal.LeaseID || receipt.BootstrapFingerprint != journal.Fingerprint || receipt.Result == nil {
		return juicefsClosureBootstrapSuccess{}, errors.New("JuiceFS closure current bootstrap receipt is not succeeded")
	}
	resultUUID, uuidOK := receipt.Result["filesystemUuid"].(string)
	resultBootstrap, bootstrapOK := receipt.Result["bootstrapConfigFingerprint"].(string)
	resultConfig, configOK := receipt.Result["configFingerprint"].(string)
	configFingerprint, err := juicefsConfigFingerprint(c)
	canonicalBootstrap, bootstrapErr := juicefsBootstrapFingerprint(c)
	if err != nil || bootstrapErr != nil || !uuidOK || !bootstrapOK || !configOK || resultUUID != c.FilesystemUUID || journal.Fingerprint != canonicalBootstrap || receipt.BootstrapFingerprint != canonicalBootstrap || resultBootstrap != canonicalBootstrap || resultConfig != configFingerprint || configFingerprint != p.NamespaceFingerprint || c.FilesystemUUID != p.FilesystemUUID || !juicefsRuntimeHex64(resultBootstrap) || !juicefsRuntimeHex64(resultConfig) {
		return juicefsClosureBootstrapSuccess{}, errors.New("JuiceFS closure current bootstrap identity differs from canonical configuration")
	}
	h := sha256.Sum256([]byte(p.ClosureID + "\x00" + p.IncidentID + "\x00" + journal.OperationID + "\x00" + journal.LeaseID + "\x00" + resultUUID + "\x00" + resultBootstrap + "\x00" + resultConfig))
	return juicefsClosureBootstrapSuccess{OperationID: journal.OperationID, LeaseID: journal.LeaseID, FilesystemUUID: resultUUID, BootstrapFingerprint: resultBootstrap, ConfigFingerprint: resultConfig, ProofDigest: hex.EncodeToString(h[:])}, nil
}

func juicefsClosureSupersession(p juicefsTransportClosureRequest, successor juicefsClosureBootstrapSuccess, prior juicefsOperationReceipt) *juicefsOperationSupersession {
	return &juicefsOperationSupersession{
		Reason: "source_transport_closure", PriorState: prior.State, PriorResolution: prior.Resolution,
		ClosureID: p.ClosureID, IncidentID: p.IncidentID, SourceHostID: p.SourceHostID, RecoveryLeaseID: p.RecoveryLeaseID,
		NamespaceFingerprint: p.NamespaceFingerprint, FilesystemUUID: p.FilesystemUUID,
		PreviousRootGeneration: p.PreviousRootGeneration, RootGeneration: p.RootGeneration, AgentGeneration: p.AgentGeneration,
		SuccessorOperationID: successor.OperationID, SuccessorLeaseID: successor.LeaseID,
		SuccessorFilesystemUUID: successor.FilesystemUUID, SuccessorBootstrapFP: successor.BootstrapFingerprint,
		SuccessorConfigFP: successor.ConfigFingerprint, ProofDigest: successor.ProofDigest, RetiredAt: time.Now().UTC(),
	}
}

func juicefsClosureSupersessionOwnProofValid(s *juicefsOperationSupersession) bool {
	if s == nil || !juicefsRuntimeHex64(s.ProofDigest) {
		return false
	}
	h := sha256.Sum256([]byte(s.ClosureID + "\x00" + s.IncidentID + "\x00" + s.SuccessorOperationID + "\x00" + s.SuccessorLeaseID + "\x00" + s.SuccessorFilesystemUUID + "\x00" + s.SuccessorBootstrapFP + "\x00" + s.SuccessorConfigFP))
	if hex.EncodeToString(h[:]) != s.ProofDigest {
		return false
	}
	var closure juicefsTransportClosureState
	if err := readJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, s.ClosureID), &closure); err != nil {
		return false
	}
	return (closure.State == "proved" || closure.State == "released") && closure.DurableGlobalAdmissionFence && closure.FullPhysicalEmptyInventory &&
		closure.ClosureID == s.ClosureID && closure.IncidentID == s.IncidentID && closure.SourceHostID == s.SourceHostID && closure.RecoveryLeaseID == s.RecoveryLeaseID &&
		closure.NamespaceFingerprint == s.NamespaceFingerprint && closure.FilesystemUUID == s.FilesystemUUID && closure.PreviousRootGeneration == s.PreviousRootGeneration && closure.RootGeneration == s.RootGeneration && closure.AgentGeneration == s.AgentGeneration
}

func juicefsClosureSupersessionCurrentStartedProofValid(s *juicefsOperationSupersession, p juicefsTransportClosureRequest, successor juicefsClosureBootstrapSuccess) bool {
	if s == nil || s.ClosureID != p.ClosureID || s.IncidentID != p.IncidentID || s.SourceHostID != p.SourceHostID || s.RecoveryLeaseID != p.RecoveryLeaseID || s.NamespaceFingerprint != p.NamespaceFingerprint || s.FilesystemUUID != p.FilesystemUUID || s.PreviousRootGeneration != p.PreviousRootGeneration || s.RootGeneration != p.RootGeneration || s.AgentGeneration != p.AgentGeneration || s.SuccessorOperationID != successor.OperationID || s.SuccessorLeaseID != successor.LeaseID || s.SuccessorFilesystemUUID != successor.FilesystemUUID || s.SuccessorBootstrapFP != successor.BootstrapFingerprint || s.SuccessorConfigFP != successor.ConfigFingerprint || s.ProofDigest != successor.ProofDigest {
		return false
	}
	var closure juicefsTransportClosureState
	if err := readJuiceFSJSON(juicefsStatePath(juicefsTransportClosureStateRoot, p.ClosureID), &closure); err != nil || closure.State != "started" || !closure.identity().matches(p) || closure.OperationID != p.OperationID {
		return false
	}
	owner, err := juicefsClosureAdmissionReadOwner(p.admissionOwner())
	return err == nil && owner.Token == p.admissionToken() && juicefsClosureHistoricalAdmissionClosed()
}

func juicefsClosureHistoricalAttachEligible(r juicefsOperationReceipt) error {
	if r.AttachmentID == "" {
		return errors.New("JuiceFS closure attachment receipt has no attachment identity")
	}
	var state juicefsAttachmentState
	if err := readJuiceFSJSON(filepath.Join(juicefsAttachmentRoot, r.AttachmentID+".json"), &state); err != nil || state.Meta.OperationID != r.OperationID || state.Meta.AttachmentID != r.AttachmentID || state.Meta.VolumeID != r.VolumeID || state.Meta.OrganizationID != r.OrganizationID || state.Meta.SandboxID != r.SandboxID || state.Meta.MountPath != r.MountPath || state.Meta.Subpath != r.Subpath || state.Meta.Mode != r.Mode || state.Meta.QuotaBytes != r.ProjectQuotaBytes || state.Meta.InodeQuota != r.ProjectInodeQuota || state.Meta.AttachEpoch != r.AttachEpoch || state.Meta.VolumeGeneration != r.VolumeGeneration || state.Meta.NamespaceFingerprint != r.NamespaceFingerprint {
		return errors.New("JuiceFS closure attachment receipt has no exact terminal journal")
	}
	return juicefsClosureTerminalAttachment(state, r.AttachmentID)
}

func juicefsClosureHistoricalCandidate(r juicefsOperationReceipt, successor juicefsClosureBootstrapSuccess) error {
	if r.State != "started" && r.State != "manual_required" {
		return errors.New("JuiceFS closure historical receipt is not an eligible unresolved state")
	}
	switch r.CommandOp {
	case "volume.juicefs_bootstrap", "volume.juicefs_join":
		if r.Kind != juicefsCommandKind(r.CommandOp) || validateSharedID("operation_id", r.OperationID) != nil || !juicefsRuntimeHex64(r.BootstrapFingerprint) {
			return errors.New("JuiceFS closure historical root receipt kind differs")
		}
		if r.CommandOp == "volume.juicefs_bootstrap" && validateSharedID("lease_id", r.LeaseID) != nil {
			return errors.New("JuiceFS closure historical bootstrap receipt identity differs")
		}
		if r.CommandOp == "volume.juicefs_join" && (r.FilesystemUUID == "" || !juicefsRuntimeHex64(r.ConfigFingerprint)) {
			return errors.New("JuiceFS closure historical join receipt identity differs")
		}
		if r.OperationID == successor.OperationID {
			return errors.New("JuiceFS closure current bootstrap owner is not terminal")
		}
		return nil
	case "volume.juicefs_attach":
		if r.Kind != "attach" {
			return errors.New("JuiceFS closure historical attachment receipt kind differs")
		}
		return juicefsClosureHistoricalAttachEligible(r)
	default:
		return errors.New("JuiceFS closure has unsupported unresolved historical operation")
	}
}

// juicefsClosureHistoricalProofStable requires the full physical-empty
// witness before a permanent retirement and repeats it immediately before
// every durable transition. A subsequent closure journal/readback cannot turn
// an earlier, stale inventory into a retirement authority.
func juicefsClosureHistoricalProofStable(c juicefsConfig, p juicefsTransportClosureRequest, expectedRoot string) (string, error) {
	fresh, err := juicefsClosureHistoricalConfig()
	if err != nil || fresh.FilesystemUUID != p.FilesystemUUID || validateJuiceFSNamespace(fresh, p.NamespaceFingerprint) != nil {
		return "", errors.New("JuiceFS closure canonical configuration changed during retirement")
	}
	root, err := juicefsClosureHistoricalRootGeneration(fresh)
	if err != nil || root == "" || (expectedRoot != "" && root != expectedRoot) {
		return "", errors.New("JuiceFS closure root mount changed during retirement")
	}
	if err := juicefsClosureInventory(fresh); err != nil {
		return "", err
	}
	after, err := juicefsClosureHistoricalConfig()
	if err != nil || after.FilesystemUUID != fresh.FilesystemUUID || validateJuiceFSNamespace(after, p.NamespaceFingerprint) != nil {
		return "", errors.New("JuiceFS closure canonical configuration changed during retirement")
	}
	finalRoot, err := juicefsClosureHistoricalRootGeneration(after)
	if err != nil || finalRoot != root || (expectedRoot != "" && finalRoot != expectedRoot) {
		return "", errors.New("JuiceFS closure root mount changed during retirement")
	}
	return root, nil
}

// juicefsRetireClosureHistoricalExecutors scans all operation journals while
// command execution is excluded. The caller is already under the source
// closure mutex, so this function must never block acquiring that exclusion.
func juicefsRetireClosureHistoricalExecutors(c juicefsConfig, p juicefsTransportClosureRequest) error {
	if !juicefsClosureHistoricalExecutorMu.TryLock() {
		return errors.New("JuiceFS closure historical executor is active")
	}
	defer juicefsClosureHistoricalExecutorMu.Unlock()
	successor, err := juicefsClosureCurrentBootstrapSuccess(c, p)
	if err != nil {
		return err
	}
	stableRoot, err := juicefsClosureHistoricalProofStable(c, p, "")
	if err != nil {
		return err
	}
	entries, err := os.ReadDir(juicefsOperationStateRoot)
	if err != nil {
		return errors.New("JuiceFS closure operation journal is unreadable")
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	type candidate struct {
		path    string
		receipt juicefsOperationReceipt
	}
	candidates := make([]candidate, 0)
	retired := make([]candidate, 0)
	for _, entry := range entries {
		if juicefsClosureWriterScratch(entry) {
			continue
		}
		if entry.IsDir() || filepath.Ext(entry.Name()) != ".json" {
			return errors.New("JuiceFS closure operation journal is malformed")
		}
		operationID := entry.Name()[:len(entry.Name())-len(".json")]
		var receipt juicefsOperationReceipt
		if err := readJuiceFSJSON(filepath.Join(juicefsOperationStateRoot, entry.Name()), &receipt); err != nil || juicefsOperationReceiptStateValid(receipt, operationID) != nil {
			return errors.New("JuiceFS closure operation journal is invalid")
		}
		switch receipt.State {
		case "started", "manual_required":
			// This is a reader-side exclusion, never a retirement.  It is
			// deliberately evaluated while the same per-volume executor lock
			// is held as the local-journal reader, before unsupported receipts
			// are classified as historical candidates.
			if juicefsClosureExcludeUnrelatedConservativeInit(p, receipt) {
				continue
			}
			// A retained no-freeze cancellation is already durably completed;
			// recognize its original manual quiesce before classifying unknown
			// historical commands as unsupported executors.
			if juicefsClosureRetainedCheckpointReceipt(receipt) {
				continue
			}
			if err := juicefsClosureHistoricalCandidate(receipt, successor); err != nil {
				return err
			}
			candidates = append(candidates, candidate{path: filepath.Join(juicefsOperationStateRoot, entry.Name()), receipt: receipt})
		case "superseded":
			if !juicefsClosureSupersessionOwnProofValid(receipt.Supersession) && !juicefsClosureSupersessionCurrentStartedProofValid(receipt.Supersession, p, successor) {
				return errors.New("JuiceFS closure historical supersession has no durable prior proof")
			}
			retired = append(retired, candidate{path: filepath.Join(juicefsOperationStateRoot, entry.Name()), receipt: receipt})
		}
	}
	// All candidates and the successor are now validated. Each write is a
	// compare-and-persist under the receipt mutex; do not call the public
	// completion writer here because it deliberately acquires this mutex too.
	for _, candidate := range append(retired, candidates...) {
		juicefsOperationReceiptMu.Lock()
		var current juicefsOperationReceipt
		readErr := readJuiceFSJSON(candidate.path, &current)
		if readErr != nil || !reflect.DeepEqual(current, candidate.receipt) {
			juicefsOperationReceiptMu.Unlock()
			return errors.New("JuiceFS closure historical receipt changed during retirement")
		}
		if _, err := juicefsClosureHistoricalProofStable(c, p, stableRoot); err != nil {
			juicefsOperationReceiptMu.Unlock()
			return err
		}
		if current.State == "superseded" {
			if (!juicefsClosureSupersessionOwnProofValid(current.Supersession) && !juicefsClosureSupersessionCurrentStartedProofValid(current.Supersession, p, successor)) || writeJuiceFSJSON(candidate.path, current) != nil {
				juicefsOperationReceiptMu.Unlock()
				return errors.New("JuiceFS closure historical retirement persistence is unavailable")
			}
			juicefsOperationReceiptMu.Unlock()
			continue
		}
		if err := juicefsClosureHistoricalCandidate(current, successor); err != nil {
			juicefsOperationReceiptMu.Unlock()
			return err
		}
		current.Supersession = juicefsClosureSupersession(p, successor, current)
		current.State, current.Result, current.Resolution, current.UpdatedAt = "superseded", nil, "closure_historical_executor", time.Now().UTC()
		if err := juicefsClosureHistoricalWriteJSON(candidate.path, current); err != nil {
			juicefsOperationReceiptMu.Unlock()
			return errors.New("JuiceFS closure historical retirement was not durably recorded")
		}
		juicefsOperationReceiptMu.Unlock()
	}
	return nil
}
