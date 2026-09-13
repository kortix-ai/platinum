package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

var juicefsRuntimeCheckpointStateRoot = "/var/lib/platinum/juicefs/runtime-checkpoints"

// Lock order is client checkpoint -> one attachment -> root admission. No
// handler acquires another attachment lock while holding the first. Runtime
// sealing is client-global, so sequential attachment commands can safely join
// the same lease before CP has collected its complete all-writer barrier.
var juicefsRuntimeCheckpointMu sync.Mutex

type juicefsRuntimeCheckpointFence struct {
	Attachment       juicefsAttachmentState       `json:"attachment"`
	ControlGroup     string                       `json:"controlGroup"`
	RootGeneration   string                       `json:"rootGeneration"`
	ClientGeneration string                       `json:"clientGeneration"`
	ClientPID        int                          `json:"clientPid"`
	Nonce            string                       `json:"nonce"`
	Drain            *juicefsCheckpointDrainProof `json:"drain,omitempty"`
}

type juicefsRuntimeCheckpointMember struct {
	AttachmentID       string `json:"attachmentId"`
	QuiesceOperationID string `json:"quiesceOperationId"`
	ResumeOperationID  string `json:"resumeOperationId,omitempty"`
	Resumed            bool   `json:"resumed"`
}

type juicefsRuntimeCheckpointState struct {
	Protocol             string                               `json:"protocol"`
	CheckpointLeaseID    string                               `json:"checkpointLeaseId"`
	VolumeID             string                               `json:"volumeId"`
	OrganizationID       string                               `json:"organizationId"`
	NamespaceFingerprint string                               `json:"namespaceFingerprint"`
	VolumeGeneration     string                               `json:"volumeGeneration"`
	RootGeneration       string                               `json:"rootGeneration"`
	ClientGeneration     string                               `json:"clientGeneration"`
	ClientPID            int                                  `json:"clientPid"`
	Nonce                string                               `json:"nonce"`
	Phase                string                               `json:"phase"`
	ClientReleased       bool                                 `json:"clientReleased"`
	Members              []juicefsRuntimeCheckpointMember     `json:"members"`
	Clone                *juicefsRuntimeCheckpointClone       `json:"clone,omitempty"`
	Published            *juicefsRuntimeCheckpointPublication `json:"published,omitempty"`
	Abort                *juicefsRuntimeRecoveryAbort         `json:"abort,omitempty"`
	UpdatedAt            time.Time                            `json:"updatedAt"`
}

// This is written and fsynced locally before any later checkpoint resume can
// release the client seal.  It deliberately preserves the runtime's exact
// sealed-time summary, so a retry after release never reclones or compares a
// now-moving live source.
type juicefsRuntimeCheckpointClone struct {
	SnapshotID       string                    `json:"snapshotId"`
	OperationID      string                    `json:"operationId"`
	SourceGeneration int64                     `json:"sourceGeneration"`
	CompletedAt      time.Time                 `json:"completedAt"`
	Result           juicefsRuntimeCloneResult `json:"result"`
}

// Published is fsynced local evidence of an exact runtime publication. It
// prevents post-release retries from re-cloning or examining the mount.
type juicefsRuntimeCheckpointPublication struct {
	SnapshotID       string                      `json:"snapshotId"`
	OperationID      string                      `json:"operationId"`
	SourceGeneration int64                       `json:"sourceGeneration"`
	CompletedAt      time.Time                   `json:"completedAt"`
	Result           juicefsRuntimePublishResult `json:"result"`
}

type juicefsRuntimeCheckpointOps struct {
	config         func(juicefsVolumeRequest) (juicefsConfig, string, juicefsRuntimeControlResponse, error)
	control        func(juicefsConfig, juicefsRuntimeControlRequest) (juicefsRuntimeControlResponse, error)
	transport      func(juicefsAttachmentState) error
	scopePath      func(juicefsAttachmentState) (string, error)
	frozen         func(juicefsRuntimeCheckpointFence) (bool, error)
	freeze         func(juicefsRuntimeCheckpointFence, bool) error
	root           func(juicefsConfig, string) error
	writeAdmission func(juicefsConfig, string) (func(), error)
}

var juicefsRuntimeCheckpointIO = juicefsRuntimeCheckpointOps{
	config: func(p juicefsVolumeRequest) (juicefsConfig, string, juicefsRuntimeControlResponse, error) {
		c, err := juicefsConfigFromEnv()
		if err != nil || juicefsReady(c, p.NamespaceFingerprint) != nil {
			return c, "", juicefsRuntimeControlResponse{}, errors.New("JuiceFS checkpoint namespace is not ready")
		}
		generation, err := juicefsMountGenerationProbe(c)
		if err != nil {
			return c, "", juicefsRuntimeControlResponse{}, errors.New("JuiceFS checkpoint root generation is unavailable")
		}
		r, err := juicefsRuntimeClientProbe(c)
		return c, generation, r, err
	},
	control: juicefsCallRuntimeControl,
	transport: func(s juicefsAttachmentState) error {
		return juicefsProvePersistedAttachmentTransport(s, false, "active", "checkpoint_quiesced", "checkpoint_manual_required")
	},
	scopePath: juicefsRuntimeCheckpointScopePath,
	frozen:    juicefsRuntimeCheckpointScopeFrozen,
	freeze:    juicefsRuntimeCheckpointScopeFreeze,
	root:      juicefsRuntimeCheckpointRoot,
	writeAdmission: func(c juicefsConfig, generation string) (func(), error) {
		juicefsRootMountState.Lock()
		if err := juicefsRuntimeCheckpointRoot(c, generation); err != nil || juicefsRootMountState.generation != generation || juicefsRootMountState.fenced || juicefsRootMountState.recovering {
			juicefsRootMountState.Unlock()
			return nil, errors.New("JuiceFS checkpoint cannot release a changed or recovering root client")
		}
		return juicefsRootMountState.Unlock, nil
	},
}

func juicefsRuntimeCheckpointRoot(c juicefsConfig, expected string) error {
	actual, err := juicefsMountGenerationProbe(c)
	if err != nil || expected == "" || actual != expected {
		return errors.New("JuiceFS checkpoint root generation changed")
	}
	return nil
}

func juicefsRuntimeCheckpointPath(lease string) string {
	return juicefsStatePath(juicefsRuntimeCheckpointStateRoot, lease)
}

func juicefsReadRuntimeCheckpoint(lease string) (juicefsRuntimeCheckpointState, error) {
	var s juicefsRuntimeCheckpointState
	if validateSharedID("checkpoint_lease_id", lease) != nil {
		return s, errors.New("invalid JuiceFS runtime checkpoint lease")
	}
	if err := readJuiceFSJSON(juicefsRuntimeCheckpointPath(lease), &s); err != nil {
		return s, err
	}
	if err := juicefsValidateRuntimeCheckpointState(lease, s); err != nil {
		return s, err
	}
	return s, nil
}

// juicefsValidateRuntimeCheckpointState validates the durable envelope shared
// by normal checkpoint consumers and the recovery inventory.  It intentionally
// leaves phase-specific outcome validation to the checkpoint semantic reader:
// a journal can be captured between producer steps, but it must never lose its
// immutable client/member identity or claim an unsupported abort.
func juicefsValidateRuntimeCheckpointState(lease string, s juicefsRuntimeCheckpointState) error {
	if validateSharedID("checkpoint_lease_id", lease) != nil || s.Protocol != juicefsRuntimeCheckpointProtocol || s.CheckpointLeaseID != lease || s.RootGeneration == "" || !juicefsRuntimeUUID(s.ClientGeneration) || !juicefsRuntimeHex64(s.Nonce) || s.ClientPID <= 0 {
		return errors.New("JuiceFS runtime checkpoint identity is incomplete")
	}
	switch s.Phase {
	case "preparing", "sealed", "cloned", "published", "releasing", "released", "aborted":
	default:
		return errors.New("JuiceFS runtime checkpoint phase is invalid")
	}
	if s.Phase == "aborted" && (s.Abort == nil || !juicefsRuntimeUUID(s.Abort.PreviousClientGeneration) || !juicefsRuntimeUUID(s.Abort.ClientGeneration) || s.Abort.CheckpointLeaseID != s.CheckpointLeaseID || !juicefsRuntimeUUID(s.Abort.FilesystemUUID) || validateJuiceFSIDs(map[string]string{"recovery_operation_id": s.Abort.RecoveryOperationID, "incident_id": s.Abort.RecoveryIncidentID, "recovery_lease_id": s.Abort.RecoveryLeaseID}) != nil || !juicefsRuntimeHex64(s.Abort.RecoveryProofDigest)) {
		return errors.New("JuiceFS runtime checkpoint abort proof is invalid")
	}
	seen := map[string]bool{}
	for _, m := range s.Members {
		if validateSharedID("attachment_id", m.AttachmentID) != nil || validateSharedID("operation_id", m.QuiesceOperationID) != nil || seen[m.AttachmentID] || (m.Resumed && m.ResumeOperationID == "") {
			return errors.New("JuiceFS runtime checkpoint membership is invalid")
		}
		seen[m.AttachmentID] = true
	}
	return nil
}

func juicefsSaveRuntimeCheckpoint(s *juicefsRuntimeCheckpointState) error {
	s.UpdatedAt = time.Now().UTC()
	return juicefsRuntimeCheckpointWriteJSON(juicefsRuntimeCheckpointPath(s.CheckpointLeaseID), *s)
}

// Kept as a production-default seam so crash-boundary tests can distinguish a
// failed write from a rename that became durable before its directory sync
// reported an error. Callers must always reread the journal after an error.
var juicefsRuntimeCheckpointWriteJSON = writeJuiceFSJSON

func juicefsRuntimeCheckpointStateFor(p juicefsVolumeRequest, root string, probe juicefsRuntimeControlResponse, nonce string) juicefsRuntimeCheckpointState {
	return juicefsRuntimeCheckpointState{Protocol: juicefsRuntimeCheckpointProtocol, CheckpointLeaseID: p.CheckpointLeaseID,
		VolumeID: p.VolumeID, OrganizationID: p.OrganizationID, NamespaceFingerprint: p.NamespaceFingerprint, VolumeGeneration: p.VolumeGeneration,
		RootGeneration: root, ClientGeneration: probe.ClientGeneration, ClientPID: probe.ClientPID, Nonce: nonce, Phase: "preparing"}
}

func juicefsRuntimeCheckpointIdentity(s juicefsRuntimeCheckpointState, p juicefsVolumeRequest, root string, probe juicefsRuntimeControlResponse) bool {
	return s.CheckpointLeaseID == p.CheckpointLeaseID && s.VolumeID == p.VolumeID && s.OrganizationID == p.OrganizationID && s.NamespaceFingerprint == p.NamespaceFingerprint && s.VolumeGeneration == p.VolumeGeneration && s.RootGeneration == root && s.ClientGeneration == probe.ClientGeneration && s.ClientPID == probe.ClientPID
}

// A corrupt or incomplete client checkpoint is a write fence, not an empty
// inventory. This read-only admission is also used by transport startup while
// it holds an attachment lock, so it must never acquire the client mutex.
func juicefsRuntimeCheckpointAdmission(allowedLease string) error {
	entries, err := os.ReadDir(juicefsRuntimeCheckpointStateRoot)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil || len(entries) > 100000 {
		return errors.New("JuiceFS runtime checkpoint inventory is unavailable")
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		lease := strings.TrimSuffix(entry.Name(), ".json")
		s, err := juicefsReadRuntimeCheckpoint(lease)
		if err != nil {
			return errors.New("JuiceFS runtime checkpoint inventory is unreadable")
		}
		if s.Phase != "released" && s.Phase != "aborted" && lease != allowedLease {
			return errors.New("JuiceFS root client is held by another checkpoint lease")
		}
	}
	return nil
}

func juicefsRuntimeCheckpointControl(c juicefsConfig, s juicefsRuntimeCheckpointState, action, nonce string, ops juicefsRuntimeCheckpointOps) (juicefsRuntimeControlResponse, error) {
	return juicefsRuntimeCheckpointControlPaths(c, s, action, nonce, "", "", ops)
}

func juicefsRuntimeCheckpointControlPaths(c juicefsConfig, s juicefsRuntimeCheckpointState, action, nonce, source, destination string, ops juicefsRuntimeCheckpointOps) (juicefsRuntimeControlResponse, error) {
	r, err := ops.control(c, juicefsRuntimeControlRequest{ProtocolVersion: 1, Action: action, Nonce: nonce, TimeoutMS: 30000, ClientGeneration: s.ClientGeneration, CheckpointLeaseID: s.CheckpointLeaseID, SourcePath: source, DestinationPath: destination})
	if err != nil {
		return r, err
	}
	request := juicefsRuntimeControlRequest{Action: action, Nonce: nonce, ClientGeneration: s.ClientGeneration, CheckpointLeaseID: s.CheckpointLeaseID, SourcePath: source, DestinationPath: destination}
	if err := juicefsValidateRuntimeResponse(c, request, r); err != nil || r.ClientPID != s.ClientPID {
		return r, errors.New("JuiceFS checkpoint runtime generation acknowledgement is invalid")
	}
	if err := ops.root(c, s.RootGeneration); err != nil {
		return r, err
	}
	return r, nil
}

func juicefsRuntimeCheckpointPublishControl(c juicefsConfig, s juicefsRuntimeCheckpointState, p juicefsSnapshotRequest, clone juicefsRuntimeCheckpointClone, action string, ops juicefsRuntimeCheckpointOps) (juicefsRuntimeControlResponse, error) {
	request := juicefsRuntimeControlRequest{ProtocolVersion: 1, Action: action, Nonce: s.Nonce, TimeoutMS: 30000, ClientGeneration: s.ClientGeneration, CheckpointLeaseID: s.CheckpointLeaseID}
	if action == "publish" {
		request.SourcePath, request.DestinationPath = clone.Result.SourcePath, clone.Result.DestinationPath
		request.SnapshotID, request.OperationID, request.NamespaceFingerprint = p.SnapshotID, p.OperationID, p.NamespaceFingerprint
		request.SourceGeneration, request.QuotaBytes, request.InodeQuota = p.SourceGeneration, p.QuotaBytes, p.InodeQuota
	}
	r, err := ops.control(c, request)
	if err != nil {
		return r, err
	}
	if err := juicefsValidateRuntimeResponse(c, request, r); err != nil || r.ClientPID != s.ClientPID {
		return r, errors.New("JuiceFS checkpoint runtime publish acknowledgement is invalid")
	}
	if err := ops.root(c, s.RootGeneration); err != nil {
		return r, err
	}
	return r, nil
}

func juicefsRuntimeCheckpointCloneSnapshot(p juicefsSnapshotRequest) error {
	if err := p.juicefsVolumeRequest.validated(true); err != nil {
		return err
	}
	if p.CheckpointProtocolVersion != 2 || validateJuiceFSIDs(map[string]string{"snapshot_id": p.SnapshotID}) != nil ||
		p.CheckpointLeaseID == "" || validateSharedID("checkpoint_lease_id", p.CheckpointLeaseID) != nil ||
		p.VolumeGeneration != strconv.FormatInt(p.SourceGeneration, 10) {
		return errors.New("JuiceFS runtime checkpoint clone identity is invalid")
	}
	juicefsRuntimeCheckpointMu.Lock()
	defer juicefsRuntimeCheckpointMu.Unlock()
	c, root, probe, err := juicefsRuntimeCheckpointIO.config(p.juicefsVolumeRequest)
	if err != nil {
		return err
	}
	s, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil || !juicefsRuntimeCheckpointIdentity(s, p.juicefsVolumeRequest, root, probe) || (s.Phase != "sealed" && s.Phase != "cloned" && s.Phase != "published" && s.Phase != "released") {
		return errors.New("JuiceFS runtime checkpoint clone is not sealed by this client")
	}
	// These are comparisons against durable runtime evidence only; the host
	// never opens or mutates either FUSE path while the client is sealed.
	source := filepath.ToSlash(filepath.Join("orgs", p.OrganizationID, "volumes", p.VolumeID, "live"))
	stage := filepath.ToSlash(filepath.Join("orgs", p.OrganizationID, "volumes", p.VolumeID, "versions", ".staging-"+p.CheckpointLeaseID))
	if s.Phase == "released" || s.ClientReleased {
		if s.Clone == nil || s.Clone.SnapshotID != p.SnapshotID || s.Clone.OperationID != p.OperationID || s.Clone.SourceGeneration != p.SourceGeneration ||
			s.Clone.Result.SourcePath != source || s.Clone.Result.DestinationPath != stage || !s.Clone.Result.Completed {
			return errors.New("JuiceFS runtime checkpoint released replay lacks exact clone evidence")
		}
		return juicefsRuntimePublishCheckpointClone(c, p, &s, juicefsRuntimeCheckpointIO)
	}
	if !juicefsVolumeCheckpointRWAttachmentsQuiesced(p.VolumeID, p.CheckpointLeaseID) {
		return errors.New("JuiceFS runtime checkpoint requires every RW attachment to remain frozen")
	}
	for _, member := range s.Members {
		barrier, readErr := readJuiceFSCheckpointQuiesceState(member.AttachmentID)
		if readErr != nil || barrier.Protocol != juicefsRuntimeCheckpointProtocol || barrier.RuntimeFence == nil {
			return errors.New("JuiceFS runtime checkpoint member barrier is unavailable")
		}
		frozen, freezeErr := juicefsRuntimeCheckpointIO.frozen(*barrier.RuntimeFence)
		if freezeErr != nil || !frozen {
			return errors.New("JuiceFS runtime checkpoint member is no longer frozen")
		}
	}
	// The sealed runtime derives and creates this lease-confined destination;
	// the agent must not invent a snapshot/operation path while writes are held.
	// The private protocol is relative to the known JFS root. Never hand an
	// absolute host path to the runtime or accept one back from it.
	if s.Clone != nil {
		if s.Clone.SnapshotID != p.SnapshotID || s.Clone.OperationID != p.OperationID || s.Clone.SourceGeneration != p.SourceGeneration ||
			s.Clone.Result.SourcePath != source || s.Clone.Result.DestinationPath != stage || !s.Clone.Result.Completed {
			return errors.New("JuiceFS runtime checkpoint clone evidence conflicts with request")
		}
		return juicefsRuntimePublishCheckpointClone(c, p, &s, juicefsRuntimeCheckpointIO)
	}
	// The sealed runtime creates every confined parent.  Do not mkdir, clean a
	// stage, or otherwise probe/mutate the clone path from the agent first.
	ack, err := juicefsRuntimeCheckpointControlPaths(c, s, "clone", s.Nonce, source, stage, juicefsRuntimeCheckpointIO)
	if err != nil {
		return juicefsPostEffectUncertain("runtime checkpoint clone", err)
	}
	var result juicefsRuntimeCloneResult
	if err := json.Unmarshal(ack.Clone, &result); err != nil {
		return juicefsPostEffectUncertain("runtime checkpoint clone acknowledgement", err)
	}
	s.Clone = &juicefsRuntimeCheckpointClone{SnapshotID: p.SnapshotID, OperationID: p.OperationID, SourceGeneration: p.SourceGeneration, CompletedAt: time.Now().UTC(), Result: result}
	s.Phase = "cloned"
	// writeJuiceFSJSON fsyncs both file and state directory.  This must happen
	// before a later resume is allowed to release the client seal.
	if err := juicefsSaveRuntimeCheckpoint(&s); err != nil {
		return juicefsPostEffectUncertain("runtime checkpoint clone durable evidence", err)
	}
	return juicefsRuntimePublishCheckpointClone(c, p, &s, juicefsRuntimeCheckpointIO)
}

func juicefsRuntimePublishCheckpointClone(c juicefsConfig, p juicefsSnapshotRequest, s *juicefsRuntimeCheckpointState, ops juicefsRuntimeCheckpointOps) error {
	if s == nil || s.Clone == nil {
		return errors.New("JuiceFS runtime checkpoint publication has no clone receipt")
	}
	if s.Published != nil {
		return juicefsRuntimeCheckpointPublicationMatches(p, *s.Clone, s.Published)
	}
	// A released runtime cannot republish. Its status response carries the
	// immutable cached receipt, which is enough to repair a lost host reply.
	action := "publish"
	if s.Phase == "released" || s.ClientReleased {
		action = "status"
	}
	ack, err := juicefsRuntimeCheckpointPublishControl(c, *s, p, *s.Clone, action, ops)
	if err != nil {
		return juicefsPostEffectUncertain("runtime checkpoint publish", err)
	}
	var result juicefsRuntimePublishResult
	receipt := &juicefsRuntimeCheckpointPublication{SnapshotID: p.SnapshotID, OperationID: p.OperationID, SourceGeneration: p.SourceGeneration}
	if len(ack.Publish) == 0 || json.Unmarshal(ack.Publish, &result) != nil {
		return juicefsPostEffectUncertain("runtime checkpoint publish acknowledgement", errors.New("runtime publish receipt is malformed"))
	}
	receipt.Result = result
	if err := juicefsRuntimeCheckpointPublicationMatches(p, *s.Clone, receipt); err != nil {
		return juicefsPostEffectUncertain("runtime checkpoint publish acknowledgement", err)
	}
	receipt.CompletedAt = time.Now().UTC()
	previousPublished, previousPhase := s.Published, s.Phase
	s.Published = receipt
	if s.Phase != "released" {
		s.Phase = "published"
	}
	if err := juicefsSaveRuntimeCheckpoint(s); err != nil {
		s.Published, s.Phase = previousPublished, previousPhase
		return juicefsPostEffectUncertain("runtime checkpoint publish durable receipt", err)
	}
	return nil
}

func juicefsRuntimeCheckpointPublicationMatches(p juicefsSnapshotRequest, clone juicefsRuntimeCheckpointClone, published *juicefsRuntimeCheckpointPublication) error {
	if published == nil || published.SnapshotID != p.SnapshotID || published.OperationID != p.OperationID || published.SourceGeneration != p.SourceGeneration {
		return errors.New("JuiceFS runtime checkpoint publication identity conflicts")
	}
	r := published.Result
	if !r.Completed || r.SnapshotID != p.SnapshotID || r.OperationID != p.OperationID || r.SourceGeneration != p.SourceGeneration || r.QuotaBytes != p.QuotaBytes || r.InodeQuota != p.InodeQuota || r.FinalInode != clone.Result.DestinationInode || r.FinalSummary != clone.Result.DestinationSummary {
		return errors.New("JuiceFS runtime checkpoint publication receipt conflicts")
	}
	logical, inodes, err := juicefsRuntimeCheckpointLogicalUsage(clone.Result.SourceSummary)
	if err != nil || r.LogicalBytes != logical || r.Inodes != inodes {
		return errors.New("JuiceFS runtime checkpoint publication accounting conflicts")
	}
	return nil
}

// juicefsRuntimeCheckpointPublishedEvidence is the post-release completion
// authority for protocol v2. It reads only the fsynced local checkpoint record:
// after a runtime has been replaced, probing the new client or opening FUSE
// cannot disprove the exact publication completed by the sealed old client.
func juicefsRuntimeCheckpointPublishedEvidence(p juicefsSnapshotRequest) (map[string]any, error) {
	s, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil {
		return nil, errors.New("JuiceFS runtime checkpoint publication receipt is unavailable")
	}
	return juicefsRuntimeCheckpointPublishedEvidenceForState(&p, s)
}

// juicefsRuntimeCheckpointPublishedEvidenceForState is the pure form used by
// recovery inventory after it has parsed the exact durable producer state.
// It retains the same request, canonical-path, inode, summary and accounting
// checks as post-release publication completion.
func juicefsRuntimeCheckpointPublishedEvidenceForState(expected *juicefsSnapshotRequest, s juicefsRuntimeCheckpointState) (map[string]any, error) {
	if err := juicefsValidateRuntimeCheckpointState(s.CheckpointLeaseID, s); err != nil {
		return nil, errors.New("JuiceFS runtime checkpoint publication receipt is unavailable")
	}
	if expected != nil && (expected.juicefsVolumeRequest.validated(true) != nil || expected.CheckpointProtocolVersion != 2 ||
		validateJuiceFSIDs(map[string]string{"snapshot_id": expected.SnapshotID}) != nil ||
		validateSharedID("checkpoint_lease_id", expected.CheckpointLeaseID) != nil ||
		expected.SourceGeneration < 0 || expected.VolumeGeneration != strconv.FormatInt(expected.SourceGeneration, 10)) {
		return nil, errors.New("JuiceFS runtime checkpoint publication identity is invalid")
	}
	if (expected != nil && (s.CheckpointLeaseID != expected.CheckpointLeaseID || s.VolumeID != expected.VolumeID || s.OrganizationID != expected.OrganizationID ||
		s.NamespaceFingerprint != expected.NamespaceFingerprint || s.VolumeGeneration != expected.VolumeGeneration)) ||
		(s.Phase != "published" && s.Phase != "releasing" && s.Phase != "released" && s.Phase != "aborted") ||
		s.Clone == nil || s.Published == nil || (s.Phase == "aborted" && (s.Abort == nil ||
		s.Abort.PreviousClientGeneration != s.ClientGeneration || s.Abort.CheckpointLeaseID != s.CheckpointLeaseID)) {
		return nil, errors.New("JuiceFS runtime checkpoint publication receipt is unavailable")
	}
	source := filepath.ToSlash(filepath.Join("orgs", s.OrganizationID, "volumes", s.VolumeID, "live"))
	stage := filepath.ToSlash(filepath.Join("orgs", s.OrganizationID, "volumes", s.VolumeID, "versions", ".staging-"+s.CheckpointLeaseID))
	clone := *s.Clone
	if (expected != nil && (clone.SnapshotID != expected.SnapshotID || clone.OperationID != expected.OperationID || clone.SourceGeneration != expected.SourceGeneration)) ||
		!clone.Result.Completed || clone.Result.SourcePath != source || clone.Result.DestinationPath != stage ||
		clone.Result.SourceInode < 1 || clone.Result.DestinationInode < 1 {
		return nil, errors.New("JuiceFS runtime checkpoint clone receipt conflicts")
	}
	if expected != nil {
		if err := juicefsRuntimeCheckpointPublicationMatches(*expected, clone, s.Published); err != nil {
			return nil, err
		}
	} else {
		r := s.Published.Result
		if !r.Completed || s.Published.SnapshotID != clone.SnapshotID || s.Published.OperationID != clone.OperationID || s.Published.SourceGeneration != clone.SourceGeneration ||
			r.SnapshotID != clone.SnapshotID || r.OperationID != clone.OperationID || r.SourceGeneration != clone.SourceGeneration ||
			r.QuotaBytes < 1<<30 || r.QuotaBytes%(1<<30) != 0 || r.InodeQuota < 1 || r.FinalInode != clone.Result.DestinationInode || r.FinalSummary != clone.Result.DestinationSummary {
			return nil, errors.New("JuiceFS runtime checkpoint publication receipt conflicts")
		}
		logical, inodes, err := juicefsRuntimeCheckpointLogicalUsage(clone.Result.SourceSummary)
		if err != nil || r.LogicalBytes != logical || r.Inodes != inodes {
			return nil, errors.New("JuiceFS runtime checkpoint publication accounting conflicts")
		}
	}
	r := s.Published.Result
	return map[string]any{"volumeId": s.VolumeID, "snapshotId": clone.SnapshotID, "sourceGeneration": clone.SourceGeneration,
		"volumeGeneration": s.VolumeGeneration, "logicalBytes": r.LogicalBytes, "inodes": r.Inodes, "published": true}, nil
}

func juicefsRuntimeCheckpointLogicalUsage(summary juicefsRuntimeCloneSummary) (int64, int64, error) {
	if summary.Bytes < 0 || summary.Directories < juicefsSummaryRootInodes || summary.Files < 0 || summary.Directories > int64(^uint64(0)>>1)-summary.Files {
		return 0, 0, errors.New("JuiceFS runtime checkpoint summary overflows")
	}
	bytes := summary.Bytes - juicefsSummaryRootBytes
	if bytes < 0 {
		bytes = 0
	}
	return bytes, summary.Directories + summary.Files - juicefsSummaryRootInodes, nil
}

func juicefsRuntimeCheckpointMemberIndex(s juicefsRuntimeCheckpointState, attachmentID string) int {
	for i := range s.Members {
		if s.Members[i].AttachmentID == attachmentID {
			return i
		}
	}
	return -1
}

func juicefsRuntimeCheckpointResult(p juicefsCheckpointQuiesceRequest, state juicefsCheckpointQuiesceState, resumed bool) map[string]any {
	r := juicefsCheckpointQuiesceResult(p, resumed)
	r["checkpointProtocolVersion"] = 2
	if !resumed && state.RuntimeFence != nil && state.RuntimeFence.Drain != nil {
		r["checkpointDrain"] = *state.RuntimeFence.Drain
	}
	return r
}

func juicefsCheckpointQuiesceRuntime(p juicefsCheckpointQuiesceRequest, ops juicefsRuntimeCheckpointOps) (map[string]any, error) {
	if err := p.validated(); err != nil {
		return nil, err
	}
	if p.CheckpointProtocolVersion != 2 {
		return nil, errors.New("JuiceFS checkpoint requires runtime protocol v2")
	}
	juicefsRuntimeCheckpointMu.Lock()
	defer juicefsRuntimeCheckpointMu.Unlock()
	unlock := juicefsAttachmentLock(p.AttachmentID)
	defer unlock()
	prior, err := readJuiceFSCheckpointQuiesceState(p.AttachmentID)
	if err == nil {
		if !juicefsCheckpointTerminal(prior) {
			if !juicefsCheckpointQuiesceStateMatches(prior, p) {
				return nil, errors.New("JuiceFS runtime checkpoint conflicts with original quiesce")
			}
			return juicefsReproveRuntimeQuiesce(p, prior, ops)
		}
		if prior.CheckpointLeaseID == p.CheckpointLeaseID || prior.OperationID == p.OperationID {
			return nil, errors.New("JuiceFS runtime checkpoint was already released")
		}
	} else if !os.IsNotExist(err) {
		return nil, errors.New("JuiceFS checkpoint barrier is unreadable")
	}
	c, root, probe, err := ops.config(p.juicefsVolumeRequest)
	if err != nil {
		return nil, err
	}
	if err := juicefsRuntimeCheckpointAdmission(p.CheckpointLeaseID); err != nil {
		return nil, err
	}
	s, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if os.IsNotExist(err) {
		nonce, nonceErr := juicefsRuntimeNonce()
		if nonceErr != nil {
			return nil, nonceErr
		}
		s = juicefsRuntimeCheckpointStateFor(p.juicefsVolumeRequest, root, probe, nonce)
	} else if err != nil || !juicefsRuntimeCheckpointIdentity(s, p.juicefsVolumeRequest, root, probe) {
		return nil, errors.New("JuiceFS runtime checkpoint client identity conflicts")
	}
	if s.Phase != "preparing" && s.Phase != "sealed" {
		return nil, errors.New("JuiceFS runtime checkpoint is already cloning or releasing")
	}
	if juicefsRuntimeCheckpointMemberIndex(s, p.AttachmentID) >= 0 {
		return nil, juicefsPostEffectUncertain("runtime checkpoint missing member barrier", errors.New("checkpoint member already exists"))
	}
	attachment, err := readJuiceFSAttachmentState(p.AttachmentID)
	if err != nil || !juicefsCheckpointBarrierMatchesAttachmentState(juicefsCheckpointQuiesceStateFor(p, "freezing"), attachment) || attachment.RootMountGeneration != root || ops.transport(attachment) != nil {
		return nil, errors.New("JuiceFS runtime checkpoint requires exact live RW transport")
	}
	group, err := ops.scopePath(attachment)
	if err != nil {
		return nil, err
	}
	nonce, err := juicefsRuntimeNonce()
	if err != nil {
		return nil, err
	}
	fence := juicefsRuntimeCheckpointFence{Attachment: attachment, ControlGroup: group, RootGeneration: root, ClientGeneration: probe.ClientGeneration, ClientPID: probe.ClientPID, Nonce: nonce}
	if frozen, err := ops.frozen(fence); err != nil || frozen {
		return nil, errors.New("JuiceFS checkpoint scope is already frozen or unreadable")
	}
	barrier := juicefsCheckpointQuiesceStateFor(p, "freezing")
	barrier.Protocol, barrier.RuntimeFence = juicefsRuntimeCheckpointProtocol, &fence
	// Persist attachment intent before membership, and membership before any
	// scope freeze or seal. Cancellation handles either crash boundary.
	if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(p.AttachmentID), barrier); err != nil {
		return nil, juicefsPostEffectUncertain("runtime checkpoint attachment intent", err)
	}
	s.Members = append(s.Members, juicefsRuntimeCheckpointMember{AttachmentID: p.AttachmentID, QuiesceOperationID: p.OperationID})
	if err := juicefsSaveRuntimeCheckpoint(&s); err != nil {
		return nil, juicefsPostEffectUncertain("runtime checkpoint membership intent", err)
	}
	if err := ops.freeze(fence, true); err != nil {
		return nil, juicefsPostEffectUncertain("runtime checkpoint scope freeze", err)
	}
	ack, err := juicefsRuntimeCheckpointControl(c, s, "seal", nonce, ops)
	if err != nil {
		return nil, juicefsPostEffectUncertain("runtime checkpoint client seal", err)
	}
	if frozen, err := ops.frozen(fence); err != nil || !frozen || ops.transport(attachment) != nil {
		return nil, juicefsPostEffectUncertain("runtime checkpoint transport readback", errors.New("checkpoint scope freeze cannot be reproven"))
	}
	proof := juicefsRuntimeDrainProof(ack, root)
	barrier.RuntimeFence.Drain = &proof
	if err := juicefsCheckpointSave(&barrier, "quiesced"); err != nil {
		return nil, juicefsPostEffectUncertain("runtime checkpoint drain durable evidence", err)
	}
	s.Phase = "sealed"
	if err := juicefsSaveRuntimeCheckpoint(&s); err != nil {
		return nil, juicefsPostEffectUncertain("runtime checkpoint sealed membership", err)
	}
	return juicefsRuntimeCheckpointResult(p, barrier, false), nil
}

// Read-only reconstruction never repeats a seal or freeze. A timeout or lost
// response before the acknowledged durable barrier remains held for explicit
// exact cancellation; it cannot be converted into an unsafe successful clone.
func juicefsReproveRuntimeQuiesce(p juicefsCheckpointQuiesceRequest, barrier juicefsCheckpointQuiesceState, ops juicefsRuntimeCheckpointOps) (map[string]any, error) {
	if barrier.Protocol != juicefsRuntimeCheckpointProtocol || barrier.State != "quiesced" || barrier.RuntimeFence == nil || barrier.RuntimeFence.Drain == nil || !juicefsCheckpointQuiesceStateMatches(barrier, p) {
		return nil, errors.New("JuiceFS runtime checkpoint acknowledgement is incomplete")
	}
	c, root, probe, err := ops.config(p.juicefsVolumeRequest)
	if err != nil {
		return nil, err
	}
	s, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if err != nil || !juicefsRuntimeCheckpointIdentity(s, p.juicefsVolumeRequest, root, probe) || (s.Phase != "sealed" && s.Phase != "preparing" && s.Phase != "published") {
		return nil, errors.New("JuiceFS runtime checkpoint client cannot be reproven")
	}
	i := juicefsRuntimeCheckpointMemberIndex(s, p.AttachmentID)
	if i < 0 || s.Members[i].QuiesceOperationID != p.OperationID || s.Members[i].Resumed {
		return nil, errors.New("JuiceFS runtime checkpoint membership cannot be reproven")
	}
	fence := *barrier.RuntimeFence
	if fence.RootGeneration != root || fence.ClientGeneration != probe.ClientGeneration || fence.ClientPID != probe.ClientPID || !juicefsCheckpointBarrierMatchesAttachmentState(barrier, fence.Attachment) || ops.transport(fence.Attachment) != nil {
		return nil, errors.New("JuiceFS runtime checkpoint transport generation changed")
	}
	if frozen, err := ops.frozen(fence); err != nil || !frozen {
		return nil, errors.New("JuiceFS runtime checkpoint writer is not frozen")
	}
	ack, err := juicefsRuntimeCheckpointControl(c, s, "status", fence.Nonce, ops)
	if err != nil || ack.State != "sealed" || !ack.Sealed || !ack.Drained {
		return nil, errors.New("JuiceFS runtime checkpoint client is not sealed and drained")
	}
	if *fence.Drain != juicefsRuntimeDrainProof(ack, root) {
		return nil, errors.New("JuiceFS runtime checkpoint acknowledgement changed")
	}
	return juicefsRuntimeCheckpointResult(p, barrier, false), nil
}

func juicefsCheckpointResumeRuntimeV2(p juicefsCheckpointQuiesceRequest, ops juicefsRuntimeCheckpointOps) (map[string]any, error) {
	leaveAdmission, err := juicefsClosureAdmissionBegin()
	if err != nil {
		return nil, err
	}
	defer leaveAdmission()
	if err := p.validated(); err != nil {
		return nil, err
	}
	if p.CheckpointProtocolVersion != 2 || validateSharedID("quiesce_operation_id", p.QuiesceOperationID) != nil {
		return nil, errors.New("JuiceFS runtime resume lacks exact protocol and original quiesce")
	}
	juicefsRuntimeCheckpointMu.Lock()
	defer juicefsRuntimeCheckpointMu.Unlock()
	unlock := juicefsAttachmentLock(p.AttachmentID)
	defer unlock()
	barrier, err := readJuiceFSCheckpointQuiesceState(p.AttachmentID)
	if os.IsNotExist(err) {
		s, stateErr := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
		if stateErr != nil && !os.IsNotExist(stateErr) {
			return nil, errors.New("JuiceFS runtime cancellation membership is unreadable")
		}
		if juicefsRuntimeCheckpointMemberIndex(s, p.AttachmentID) >= 0 {
			return nil, errors.New("JuiceFS runtime cancellation lost its attachment barrier")
		}
		barrier = juicefsCheckpointQuiesceStateFor(p, "resumed")
		barrier.OperationID, barrier.ResumeOperationID, barrier.Protocol, barrier.NoFreeze = p.QuiesceOperationID, p.OperationID, juicefsRuntimeCheckpointProtocol, true
		if err := writeJuiceFSJSON(juicefsCheckpointQuiesceStatePath(p.AttachmentID), barrier); err != nil {
			return nil, juicefsPostEffectUncertain("runtime checkpoint no-effect cancellation", err)
		}
		return juicefsRuntimeCheckpointResult(p, barrier, true), nil
	}
	if err != nil || barrier.Protocol != juicefsRuntimeCheckpointProtocol || !juicefsCheckpointQuiesceIdentityMatches(barrier, p) || barrier.OperationID != p.QuiesceOperationID || (barrier.ResumeOperationID != "" && barrier.ResumeOperationID != p.OperationID) {
		return nil, errors.New("JuiceFS runtime resume conflicts with original barrier")
	}
	if barrier.NoFreeze && barrier.State == "resumed" {
		return juicefsRuntimeCheckpointResult(p, barrier, true), nil
	}
	if barrier.RuntimeFence == nil {
		return nil, errors.New("JuiceFS runtime resume transport identity is missing")
	}
	c, root, probe, err := ops.config(p.juicefsVolumeRequest)
	if err != nil {
		return nil, err
	}
	fence := *barrier.RuntimeFence
	if fence.RootGeneration != root || fence.ClientGeneration != probe.ClientGeneration || fence.ClientPID != probe.ClientPID || !juicefsCheckpointBarrierMatchesAttachmentState(barrier, fence.Attachment) || ops.transport(fence.Attachment) != nil {
		return nil, errors.New("JuiceFS runtime resume transport generation changed")
	}
	s, err := juicefsReadRuntimeCheckpoint(p.CheckpointLeaseID)
	if os.IsNotExist(err) {
		// Attachment intent precedes membership, which precedes freeze. If the
		// membership never committed, any observed frozen scope is not ours.
		if frozen, err := ops.frozen(fence); err != nil || frozen {
			return nil, errors.New("JuiceFS runtime incomplete intent cannot authorize thaw")
		}
		s = juicefsRuntimeCheckpointStateFor(p.juicefsVolumeRequest, root, probe, fence.Nonce)
	} else if err != nil || !juicefsRuntimeCheckpointIdentity(s, p.juicefsVolumeRequest, root, probe) {
		return nil, errors.New("JuiceFS runtime resume client identity conflicts")
	}
	i := juicefsRuntimeCheckpointMemberIndex(s, p.AttachmentID)
	if i < 0 {
		if frozen, err := ops.frozen(fence); err != nil || frozen {
			return nil, errors.New("JuiceFS runtime missing member cannot authorize thaw")
		}
		s.Members = append(s.Members, juicefsRuntimeCheckpointMember{AttachmentID: p.AttachmentID, QuiesceOperationID: p.QuiesceOperationID})
		i = len(s.Members) - 1
	}
	if s.Members[i].QuiesceOperationID != p.QuiesceOperationID || (s.Members[i].ResumeOperationID != "" && s.Members[i].ResumeOperationID != p.OperationID) {
		return nil, errors.New("JuiceFS runtime resume member identity conflicts")
	}
	releaseAdmission, err := ops.writeAdmission(c, root)
	if err != nil {
		return nil, err
	}
	defer releaseAdmission()
	barrier.ResumeOperationID = p.OperationID
	if err := juicefsCheckpointSave(&barrier, "resuming"); err != nil {
		return nil, juicefsPostEffectUncertain("runtime checkpoint resume intent", err)
	}
	s.Phase = "releasing"
	s.Members[i].ResumeOperationID = p.OperationID
	if err := juicefsSaveRuntimeCheckpoint(&s); err != nil {
		return nil, juicefsPostEffectUncertain("runtime checkpoint release membership", err)
	}
	if err := ops.freeze(fence, false); err != nil {
		return nil, juicefsPostEffectUncertain("runtime checkpoint scope thaw", err)
	}
	if frozen, err := ops.frozen(fence); err != nil || frozen || ops.transport(fence.Attachment) != nil {
		return nil, juicefsPostEffectUncertain("runtime checkpoint thaw readback", errors.New("checkpoint writer thaw is not proven"))
	}
	s.Members[i].Resumed = true
	allResumed := true
	for _, member := range s.Members {
		allResumed = allResumed && member.Resumed
	}
	if err := juicefsSaveRuntimeCheckpoint(&s); err != nil {
		return nil, juicefsPostEffectUncertain("runtime checkpoint thaw durable evidence", err)
	}
	if allResumed {
		if _, err := juicefsRuntimeCheckpointControl(c, s, "release", fence.Nonce, ops); err != nil {
			return nil, juicefsPostEffectUncertain("runtime checkpoint client release", err)
		}
		s.ClientReleased, s.Phase = true, "released"
		if err := juicefsSaveRuntimeCheckpoint(&s); err != nil {
			return nil, juicefsPostEffectUncertain("runtime checkpoint release durable evidence", err)
		}
	}
	if err := juicefsCheckpointSave(&barrier, "resumed"); err != nil {
		return nil, juicefsPostEffectUncertain("runtime checkpoint resumed barrier", err)
	}
	if err := writeJuiceFSAttachmentRecoveryState(fence.Attachment, "active"); err != nil {
		return nil, juicefsPostEffectUncertain("runtime checkpoint resumed transport", err)
	}
	juicefsCheckpointRestoreSupervision(p.AttachmentID)
	return juicefsRuntimeCheckpointResult(p, barrier, true), nil
}

func juicefsRuntimeCheckpointScopePath(attachment juicefsAttachmentState) (string, error) {
	scope := attachment.VirtiofsScope
	if !validSharedVolumeProcessScope(scope, "jfs") {
		return "", errors.New("JuiceFS checkpoint scope identity is invalid")
	}
	scopes, err := juicefsListAttachmentScopes(attachment.Meta.AttachmentID)
	if err != nil || len(scopes) != 1 || scopes[0] != scope {
		return "", errors.New("JuiceFS checkpoint scope generation inventory is not exact")
	}
	state, err := sharedVolumeSystemdScopeStateForStop(scope)
	if err != nil || state.LoadState != "loaded" || state.ActiveState != "active" ||
		!strings.HasPrefix(state.ControlGroup, "/pt-vms.slice/") || !strings.HasSuffix(state.ControlGroup, "/"+scope+".scope") || strings.Contains(state.ControlGroup, "..") {
		return "", errors.New("JuiceFS checkpoint scope cgroup is not live")
	}
	return state.ControlGroup, nil
}

func juicefsRuntimeCheckpointScopeFrozen(fence juicefsRuntimeCheckpointFence) (bool, error) {
	group, err := juicefsRuntimeCheckpointScopePath(fence.Attachment)
	if err != nil || group != fence.ControlGroup {
		return false, errors.New("JuiceFS checkpoint scope cgroup identity changed")
	}
	path := filepath.Join("/sys/fs/cgroup", strings.TrimPrefix(group, "/"), "cgroup.events")
	data, err := os.ReadFile(path)
	if err != nil {
		return false, errors.New("JuiceFS checkpoint freezer state is unreadable")
	}
	frozen, populated, seen := false, false, false
	for _, line := range strings.Split(string(data), "\n") {
		switch strings.TrimSpace(line) {
		case "populated 1":
			populated = true
		case "frozen 0":
			if seen {
				return false, errors.New("JuiceFS checkpoint freezer state is ambiguous")
			}
			seen = true
		case "frozen 1":
			if seen {
				return false, errors.New("JuiceFS checkpoint freezer state is ambiguous")
			}
			seen = true
			frozen = true
		}
	}
	if !seen || !populated {
		return false, errors.New("JuiceFS checkpoint scope lacks a live freezer")
	}
	return frozen, nil
}

func juicefsRuntimeCheckpointScopeFreeze(fence juicefsRuntimeCheckpointFence, freeze bool) error {
	if _, err := juicefsRuntimeCheckpointScopeFrozen(fence); err != nil {
		return err
	}
	value := "0"
	if freeze {
		value = "1"
	}
	path := filepath.Join("/sys/fs/cgroup", strings.TrimPrefix(fence.ControlGroup, "/"), "cgroup.freeze")
	if err := os.WriteFile(path, []byte(value), 0600); err != nil {
		return errors.New("JuiceFS checkpoint scope freeze transition failed")
	}
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		frozen, err := juicefsRuntimeCheckpointScopeFrozen(fence)
		if err != nil {
			return err
		}
		if frozen == freeze {
			return nil
		}
	}
	return errors.New("JuiceFS checkpoint scope freeze transition timed out")
}

// Agent restart may only adopt this exact daemon; it must not thaw, unplug,
// remount, or create a replacement. Partial intent stays partial for an
// operator-authorized cancellation, never becomes an inferred drain ACK.
func juicefsAdoptRuntimeCheckpointAttachment(attachment juicefsAttachmentState, barrier juicefsCheckpointQuiesceState, api, jail string, epoch uint64) error {
	if !juicefsCheckpointRecoverablePhase(barrier) || !juicefsCheckpointBarrierMatchesAttachmentState(barrier, attachment) || barrier.RuntimeFence == nil || api == "" || jail == "" {
		return errors.New("JuiceFS runtime checkpoint adoption identity is incomplete")
	}
	fence := *barrier.RuntimeFence
	if fence.Attachment.VirtiofsPID != attachment.VirtiofsPID || fence.Attachment.VirtiofsStart != attachment.VirtiofsStart || fence.Attachment.VirtiofsScope != attachment.VirtiofsScope || fence.RootGeneration != attachment.RootMountGeneration {
		return errors.New("JuiceFS runtime checkpoint adoption transport generation changed")
	}
	if err := juicefsRuntimeCheckpointIO.transport(attachment); err != nil {
		return err
	}
	frozen, err := juicefsRuntimeCheckpointIO.frozen(fence)
	if err != nil || (barrier.State == "quiesced" && !frozen) {
		return errors.New("JuiceFS runtime checkpoint adoption freezer cannot be proven")
	}
	m := &juicefsVolumeMount{meta: attachment.Meta, export: filepath.Join(juicefsAttachmentRoot, attachment.Meta.AttachmentID, "export"),
		socket: filepath.Join(jail, "juicefs-"+sharedVolumeTag(attachment.Meta.AttachmentID)+".sock"), epoch: epoch,
		generation: attachment.Generation, rootMountGeneration: attachment.RootMountGeneration, pid: attachment.VirtiofsPID, start: attachment.VirtiofsStart, scope: attachment.VirtiofsScope, done: make(chan struct{})}
	if existing, loaded := juicefsVolumes.LoadOrStore(attachment.Meta.AttachmentID, m); loaded && !juicefsAttachmentIdentityMatches(existing.(*juicefsVolumeMount).meta, attachment.Meta) {
		return errors.New("JuiceFS runtime checkpoint adoption conflicts with active transport")
	}
	return writeJuiceFSAttachmentRecoveryState(attachment, "checkpoint_quiesced")
}
