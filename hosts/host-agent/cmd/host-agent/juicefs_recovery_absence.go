package main

// Pre-repair physical absence is intentionally not transport closure.  It
// records the local measurement needed to admit recovery work, but never
// releases an attachment or declares final filesystem closure.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

var juicefsRecoveryAbsenceRoot = "/var/lib/platinum/juicefs/recovery-absence"
var juicefsRecoveryAbsenceMu sync.Mutex
var juicefsRecoveryAbsencePreflightCheck = juicefsRecoveryAbsencePreflight
var juicefsRecoveryAbsenceWriteJSON = writeJuiceFSJSON

// Test seams retain real host I/O defaults; only focused unit fixtures replace
// them while exercising the public prove/freeze path.
var juicefsRecoveryAbsenceConfig = juicefsConfigFromEnv
var juicefsRecoveryAbsenceNamespace = validateJuiceFSNamespace
var juicefsRecoveryAbsenceClientProbe = juicefsRuntimeClientProbe
var juicefsRecoveryAbsenceRootGeneration = juicefsRootMountGeneration

type juicefsRecoveryAbsenceRequest struct {
	Action                 string `json:"action"`
	OperationID            string `json:"operationId"`
	Attempt                string `json:"attempt"`
	RoundID                string `json:"roundId"`
	FleetDigest            string `json:"fleetDigest"`
	ParticipantDigest      string `json:"participantDigest"`
	ObligationDigest       string `json:"obligationDigest"`
	FrozenAggregateDigest  string `json:"frozenAggregateDigest,omitempty"`
	GlobalIncidentID       string `json:"globalIncidentId"`
	LocalIncidentID        string `json:"localIncidentId"`
	SourceHostID           string `json:"sourceHostId"`
	RecoveryLeaseID        string `json:"recoveryLeaseId"`
	ExecutingHostID        string `json:"executingHostId"`
	PreviousRootGeneration string `json:"previousRootGeneration"`
	RootGeneration         string `json:"rootGeneration"`
	AgentGeneration        string `json:"agentGeneration"`
	NamespaceFingerprint   string `json:"namespaceFingerprint"`
	FilesystemUUID         string `json:"filesystemUuid"`
}
type juicefsRecoveryAbsenceState struct {
	juicefsRecoveryAbsenceRequest
	State                   string                                        `json:"state"`
	BootID                  string                                        `json:"bootId"`
	CurrentAgentGeneration  string                                        `json:"currentAgentGeneration"`
	CurrentRootGeneration   string                                        `json:"currentRootGeneration"`
	CurrentClientGeneration string                                        `json:"currentClientGeneration"`
	InventoryDigest         string                                        `json:"inventoryDigest"`
	InventoryCounts         map[string]int                                `json:"inventoryCounts"`
	InventoryEntries        []string                                      `json:"inventoryEntries"`
	CheckpointDeclarations  []juicefsRecoveryAbsenceCheckpointDeclaration `json:"checkpointDeclarations,omitempty"`
	QuotaDeclarationVersion int                                           `json:"quotaDeclarationVersion,omitempty"`
	QuotaDeclarations       []juicefsRecoveryAbsenceQuotaDeclaration      `json:"quotaDeclarations,omitempty"`
	// Private durable source bytes; never included in the public receipt.
	QuotaDeclarationBaselines  map[string][]byte                           `json:"quotaDeclarationBaselines,omitempty"`
	GitQuotaDeclarationVersion int                                         `json:"gitQuotaDeclarationVersion,omitempty"`
	GitQuotaDeclarations       []juicefsRecoveryAbsenceGitQuotaDeclaration `json:"gitQuotaDeclarations,omitempty"`
	// Private durable source bytes; never included in the public receipt.
	GitQuotaDeclarationBaselines    map[string][]byte                                `json:"gitQuotaDeclarationBaselines,omitempty"`
	RootTransportDeclarationVersion int                                              `json:"rootTransportDeclarationVersion,omitempty"`
	RootTransportDeclarations       []juicefsRecoveryAbsenceRootTransportDeclaration `json:"rootTransportDeclarations,omitempty"`
	// Private durable source bytes; never included in the public receipt.
	RootTransportDeclarationBaselines map[string][]byte `json:"rootTransportDeclarationBaselines,omitempty"`
	PerHostProofDigest                string            `json:"perHostProofDigest"`
	FrozenAt                          time.Time         `json:"frozenAt,omitempty"`
	// Cancelled records retain every original proof byte, but are historical
	// tombstones only. CancelledFrom makes the retained proved proof auditable
	// without allowing a later prove/freeze to promote this attempt again.
	CancelledFrom string    `json:"cancelledFrom,omitempty"`
	CancelledAt   time.Time `json:"cancelledAt,omitempty"`
	// CheckpointAbortEffectVersion gates the post-freeze abort ledger. Old
	// records remain readable historical proof but are never authority for a
	// new effect until a new freeze explicitly records this version and baseline.
	CheckpointAbortEffectVersion int                                          `json:"checkpointAbortEffectVersion,omitempty"`
	BaselineAbortReceipts        []juicefsRecoveryAbsenceAbortBaseline        `json:"baselineAbortReceipts,omitempty"`
	CheckpointAbortEffects       map[string]juicefsRecoveryAbsenceAbortEffect `json:"checkpointAbortEffects"`
	UpdatedAt                    time.Time                                    `json:"updatedAt"`
}

const juicefsRecoveryAbsenceCheckpointAbortEffectVersion = 1

// Historical discovery reads at most this many bounded absence records. The
// admission guard below reserves the terminal frozen/effect shape before any
// record can become proved, so later monotonic status promotion cannot make a
// discoverable record exceed this byte bound.
const juicefsRecoveryAbsenceMaxSerializedRecordBytes = 1 << 20
const juicefsRecoveryAbsenceMaxRecords = 128

type juicefsRecoveryAbsenceAbortBaseline struct {
	OperationID string                            `json:"operationId"`
	Raw         []byte                            `json:"raw"`
	Request     juicefsRuntimeRecoverAbortRequest `json:"request"`
	State       string                            `json:"state"`
	Issued      bool                              `json:"issued"`
	Fingerprint string                            `json:"fingerprint"`
}

type juicefsRecoveryAbsenceAbortEffect struct {
	Request               juicefsRuntimeRecoverAbortRequest `json:"request"`
	CheckpointFingerprint string                            `json:"checkpointFingerprint"`
	FrozenAggregateDigest string                            `json:"frozenAggregateDigest"`
	PerHostProofDigest    string                            `json:"perHostProofDigest"`
	Stage                 string                            `json:"stage"`
}

// juicefsRecoveryAbsenceCheckpointAbortEffectCurrent is the complete typed
// remeasurement passed to the pure comparator.  Keeping the inventory proof
// alongside declarations and receipts prevents a caller from presenting an
// unbound subset of journals as the post-freeze world.
type juicefsRecoveryAbsenceCheckpointAbortEffectCurrent struct {
	CheckpointDeclarations            []juicefsRecoveryAbsenceCheckpointDeclaration
	AbortReceipts                     map[string][]byte
	InventoryCounts                   map[string]int
	InventoryEntries                  []string
	InventoryDigest                   string
	GitQuotaDeclarationVersion        int
	GitQuotaDeclarations              []juicefsRecoveryAbsenceGitQuotaDeclaration
	GitQuotaDeclarationBaselines      map[string][]byte
	QuotaDeclarationVersion           int
	QuotaDeclarations                 []juicefsRecoveryAbsenceQuotaDeclaration
	QuotaDeclarationBaselines         map[string][]byte
	RootTransportDeclarationVersion   int
	RootTransportDeclarations         []juicefsRecoveryAbsenceRootTransportDeclaration
	RootTransportDeclarationBaselines map[string][]byte
}

func (e juicefsRecoveryAbsenceAbortEffect) valid() error {
	if e.Request.validated() != nil || e.Request.OperationID != e.Request.RecoveryOperationID || !juicefsRuntimeHex64(e.CheckpointFingerprint) || !juicefsRecoveryDigestValid(e.FrozenAggregateDigest) || !juicefsRuntimeHex64(e.PerHostProofDigest) || (e.Stage != "admitted" && e.Stage != "issued" && e.Stage != "succeeded") {
		return errors.New("invalid checkpoint abort effect")
	}
	return nil
}

type juicefsRecoveryAbsenceCheckpointDeclaration struct {
	Protocol             string                                           `json:"protocol"`
	CheckpointLeaseID    string                                           `json:"checkpointLeaseId"`
	VolumeID             string                                           `json:"volumeId"`
	OrganizationID       string                                           `json:"organizationId"`
	NamespaceFingerprint string                                           `json:"namespaceFingerprint"`
	VolumeGeneration     string                                           `json:"volumeGeneration"`
	RootGeneration       string                                           `json:"rootGeneration"`
	ClientGeneration     string                                           `json:"clientGeneration"`
	LocalIdentityDigest  string                                           `json:"localIdentityDigest"`
	Members              []juicefsRecoveryAbsenceCheckpointMemberIdentity `json:"members"`
	Clone                *juicefsRuntimeCheckpointClone                   `json:"clone,omitempty"`
	Published            *juicefsRuntimeCheckpointPublication             `json:"published,omitempty"`
	Abort                *juicefsRuntimeRecoveryAbort                     `json:"abort,omitempty"`
}

// Members are declared before a freeze. Resume operations are deliberately
// progress, not identity: a retry may add a resume receipt without introducing
// a second checkpoint obligation under the already-frozen attempt.
type juicefsRecoveryAbsenceCheckpointMemberIdentity struct {
	AttachmentID       string `json:"attachmentId"`
	QuiesceOperationID string `json:"quiesceOperationId"`
}

func juicefsRecoveryAbsenceRuntimeCheckpointDeclaration(b []byte, name string) (juicefsRecoveryAbsenceCheckpointDeclaration, error) {
	var s juicefsRuntimeCheckpointState
	if err := json.Unmarshal(b, &s); err != nil || juicefsValidateRuntimeCheckpointState(name, s) != nil || len(s.Members) == 0 {
		return juicefsRecoveryAbsenceCheckpointDeclaration{}, errors.New("invalid runtime checkpoint declaration")
	}
	if validateJuiceFSIDs(map[string]string{"volume_id": s.VolumeID, "organization_id": s.OrganizationID}) != nil ||
		len(s.NamespaceFingerprint) != 64 || !juicefsRuntimeHex64(s.NamespaceFingerprint) || s.VolumeGeneration == "" {
		return juicefsRecoveryAbsenceCheckpointDeclaration{}, errors.New("invalid runtime checkpoint resource identity")
	}
	d := juicefsRecoveryAbsenceCheckpointDeclaration{Protocol: s.Protocol, CheckpointLeaseID: s.CheckpointLeaseID, VolumeID: s.VolumeID, OrganizationID: s.OrganizationID, NamespaceFingerprint: s.NamespaceFingerprint, VolumeGeneration: s.VolumeGeneration, RootGeneration: s.RootGeneration, ClientGeneration: s.ClientGeneration, LocalIdentityDigest: juicefsRecoveryAbsenceCheckpointLocalIdentityDigest(s)}
	hasResume := false
	for _, m := range s.Members {
		if m.ResumeOperationID != "" && validateSharedID("operation_id", m.ResumeOperationID) != nil {
			return juicefsRecoveryAbsenceCheckpointDeclaration{}, errors.New("invalid checkpoint resume progress")
		}
		hasResume = hasResume || m.ResumeOperationID != "" || m.Resumed
		d.Members = append(d.Members, juicefsRecoveryAbsenceCheckpointMemberIdentity{AttachmentID: m.AttachmentID, QuiesceOperationID: m.QuiesceOperationID})
	}
	if hasResume && s.Phase != "releasing" && s.Phase != "released" && s.Phase != "aborted" {
		return juicefsRecoveryAbsenceCheckpointDeclaration{}, errors.New("checkpoint resume progress has an unsupported phase")
	}
	if s.Phase == "released" {
		if !s.ClientReleased {
			return juicefsRecoveryAbsenceCheckpointDeclaration{}, errors.New("released checkpoint lacks client release")
		}
		for _, m := range s.Members {
			if !m.Resumed {
				return juicefsRecoveryAbsenceCheckpointDeclaration{}, errors.New("released checkpoint has an unresumed member")
			}
		}
	}
	if s.Phase == "aborted" && !s.ClientReleased {
		return juicefsRecoveryAbsenceCheckpointDeclaration{}, errors.New("aborted checkpoint lacks client release")
	}
	if s.ClientReleased && s.Phase != "releasing" && s.Phase != "released" && s.Phase != "aborted" {
		return juicefsRecoveryAbsenceCheckpointDeclaration{}, errors.New("checkpoint client release has an unsupported phase")
	}
	// A releasing record with a released client is only the retry boundary
	// produced after every member's resume was already durably recorded. Abort
	// is different: recover_abort may terminalize a still-frozen member.
	if s.Phase == "releasing" && s.ClientReleased {
		for _, m := range s.Members {
			if !m.Resumed {
				return juicefsRecoveryAbsenceCheckpointDeclaration{}, errors.New("releasing checkpoint has an unresumed released-client member")
			}
		}
	}
	if s.Abort != nil && (s.Abort.PreviousClientGeneration != s.ClientGeneration || s.Phase != "aborted") {
		return juicefsRecoveryAbsenceCheckpointDeclaration{}, errors.New("invalid checkpoint abort progress")
	}
	if s.Abort != nil {
		abort := *s.Abort
		d.Abort = &abort
	}
	if (s.Phase == "preparing" || s.Phase == "sealed") && (s.Clone != nil || s.Published != nil) ||
		(s.Phase == "cloned" && (s.Clone == nil || s.Published != nil)) ||
		(s.Phase == "published" && (s.Clone == nil || s.Published == nil)) {
		return juicefsRecoveryAbsenceCheckpointDeclaration{}, errors.New("invalid checkpoint phase evidence")
	}
	if s.Clone != nil {
		if s.Clone.CompletedAt.IsZero() || s.Clone.SourceGeneration < 0 || s.VolumeGeneration != strconv.FormatInt(s.Clone.SourceGeneration, 10) {
			return juicefsRecoveryAbsenceCheckpointDeclaration{}, errors.New("invalid checkpoint clone generation")
		}
		if validateJuiceFSIDs(map[string]string{"snapshot_id": s.Clone.SnapshotID, "operation_id": s.Clone.OperationID}) != nil {
			return juicefsRecoveryAbsenceCheckpointDeclaration{}, errors.New("invalid checkpoint clone identity")
		}
		source := filepath.ToSlash(filepath.Join("orgs", s.OrganizationID, "volumes", s.VolumeID, "live"))
		stage := filepath.ToSlash(filepath.Join("orgs", s.OrganizationID, "volumes", s.VolumeID, "versions", ".staging-"+s.CheckpointLeaseID))
		if err := juicefsRuntimeCloneMatches(source, stage, s.Clone.Result); err != nil {
			return juicefsRecoveryAbsenceCheckpointDeclaration{}, err
		}
		clone := *s.Clone
		d.Clone = &clone
	}
	if s.Published != nil {
		if s.Clone == nil || s.Published.CompletedAt.IsZero() || s.Published.Result.QuotaBytes < 0 || s.Published.Result.InodeQuota < 0 {
			return juicefsRecoveryAbsenceCheckpointDeclaration{}, errors.New("invalid checkpoint publication evidence")
		}
		// This journal retains only the runtime's observed quota receipt, not
		// the original CP snapshot request. The nil-expectation form validates
		// all local clone/publication/accounting links without pretending that
		// receipt quotas independently authorize the requested quota.
		if _, err := juicefsRuntimeCheckpointPublishedEvidenceForState(nil, s); err != nil {
			return juicefsRecoveryAbsenceCheckpointDeclaration{}, err
		}
		published := *s.Published
		d.Published = &published
	}
	return d, nil
}

// The declaration set binds producer-established checkpoint identity, original
// member ownership, and every clone/publication/abort receipt observed at
// freeze time. Only phase and member-resume progress are projected out. A later
// outcome addition is conservative: it changes the frozen digest until a
// dedicated monotonic effect ledger can authorize it; no existing outcome can
// be removed or rewritten under the same authority.
func juicefsRecoveryAbsenceCheckpointDeclarationFingerprint(b []byte) (string, error) {
	d, err := juicefsRecoveryAbsenceRuntimeCheckpointDeclaration(b, checkpointLeaseFromRuntimeCheckpointJSON(b))
	if err != nil {
		return "", err
	}
	return juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(d), nil
}

func juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(d juicefsRecoveryAbsenceCheckpointDeclaration) string {
	canonical, _ := json.Marshal(d)
	h := sha256.Sum256(canonical)
	return hex.EncodeToString(h[:])
}

// juicefsRecoveryAbsenceCheckpointAbortEffectDigest is deliberately distinct
// from the legacy CP digest. It is the exact compact UTF-8 JSON string array
// consumed by the bounded host-only abort-effect ledger.
func juicefsRecoveryAbsenceCheckpointAbortEffectDigest(s juicefsRecoveryAbsenceState, checkpointFingerprint, operationID string) (string, error) {
	if s.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion || !juicefsRecoveryDigestValid(s.FrozenAggregateDigest) || !juicefsRuntimeHex64(s.PerHostProofDigest) || !juicefsRuntimeHex64(checkpointFingerprint) || validateSharedID("operation_id", operationID) != nil {
		return "", errors.New("checkpoint abort effect authority is incomplete")
	}
	b, err := json.Marshal([]string{"platinum-checkpoint-abort-effect-v1", s.FrozenAggregateDigest, s.PerHostProofDigest, checkpointFingerprint, operationID})
	if err != nil {
		return "", err
	}
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:]), nil
}

// juicefsRecoveryAbsenceTerminalProjection retains all captured bytes and
// reserves the largest monotonic shape a proved record can later reach. It is
// deliberately a projection for admission only: durable requests are never
// replaced, truncated, or normalized by this calculation.
func juicefsRecoveryAbsenceTerminalProjection(s juicefsRecoveryAbsenceState) (juicefsRecoveryAbsenceState, error) {
	b, err := json.Marshal(s)
	if err != nil {
		return juicefsRecoveryAbsenceState{}, err
	}
	var projected juicefsRecoveryAbsenceState
	if err := json.Unmarshal(b, &projected); err != nil {
		return juicefsRecoveryAbsenceState{}, err
	}
	const maxOperationIDBytes = 128
	maxDigest := strings.Repeat("f", 64)
	maxOperationID := strings.Repeat("o", maxOperationIDBytes)
	maxTimestamp := time.Date(9999, time.December, 31, 23, 59, 59, 999999999, time.UTC)
	projected.State, projected.FrozenAggregateDigest = "frozen", maxDigest
	projected.FrozenAt, projected.UpdatedAt = maxTimestamp, maxTimestamp
	// Legacy records can freeze but can never acquire v1 effects. Do not turn a
	// historical freeze into a fictitious v1 ledger while sizing it.
	if projected.CheckpointAbortEffectVersion == juicefsRecoveryAbsenceCheckpointAbortEffectVersion {
		if projected.CheckpointAbortEffects == nil {
			projected.CheckpointAbortEffects = map[string]juicefsRecoveryAbsenceAbortEffect{}
		}
		for key, effect := range projected.CheckpointAbortEffects {
			effect.Stage = "succeeded"
			projected.CheckpointAbortEffects[key] = effect
		}
		for _, declaration := range projected.CheckpointDeclarations {
			if declaration.Abort != nil {
				continue
			}
			key := declaration.CheckpointLeaseID + "\x00" + declaration.ClientGeneration
			if _, exists := projected.CheckpointAbortEffects[key]; exists {
				continue // preserve the actual durable request already captured.
			}
			authority := projected.juicefsRecoveryAbsenceRequest
			authority.Action, authority.FrozenAggregateDigest = "freeze", maxDigest
			request := juicefsRuntimeRecoverAbortRequest{
				OperationID: maxOperationID, VolumeID: declaration.VolumeID, OrganizationID: declaration.OrganizationID, NamespaceFingerprint: declaration.NamespaceFingerprint, VolumeGeneration: declaration.VolumeGeneration,
				CheckpointLeaseID: declaration.CheckpointLeaseID, ClientGeneration: projected.CurrentClientGeneration, PreviousClientGeneration: declaration.ClientGeneration, FilesystemUUID: projected.FilesystemUUID,
				RecoveryOperationID: maxOperationID, RecoveryIncidentID: projected.LocalIncidentID, RecoveryLeaseID: projected.RecoveryLeaseID, RecoveryProofDigest: maxDigest, RecoveryAbsence: &authority,
			}
			projected.CheckpointAbortEffects[key] = juicefsRecoveryAbsenceAbortEffect{Request: request, CheckpointFingerprint: maxDigest, FrozenAggregateDigest: maxDigest, PerHostProofDigest: maxDigest, Stage: "succeeded"}
		}
	}
	return projected, nil
}

func juicefsRecoveryAbsenceTerminalProjectionFits(s juicefsRecoveryAbsenceState) error {
	projected, err := juicefsRecoveryAbsenceTerminalProjection(s)
	if err != nil {
		return errors.New("recovery absence terminal projection is unavailable")
	}
	b, err := json.Marshal(projected)
	if err != nil || len(b) > juicefsRecoveryAbsenceMaxSerializedRecordBytes {
		return errors.New("recovery absence terminal projection exceeds historical record bound")
	}
	if err := juicefsRecoveryAbsenceCancellationProjectionFits(s); err != nil {
		return err
	}
	return nil
}

// Reserve the separate terminal cancellation form too. A proof that fits only
// while frozen is not admissible if its durable cancelled tombstone would
// exceed bounded historical discovery.
func juicefsRecoveryAbsenceCancellationProjectionFits(s juicefsRecoveryAbsenceState) error {
	b, err := json.Marshal(s)
	if err != nil {
		return errors.New("recovery absence cancellation projection is unavailable")
	}
	var projected juicefsRecoveryAbsenceState
	if err := json.Unmarshal(b, &projected); err != nil {
		return errors.New("recovery absence cancellation projection is unavailable")
	}
	maxTimestamp := time.Date(9999, time.December, 31, 23, 59, 59, 999999999, time.UTC)
	projected.State, projected.CancelledFrom = "cancelled", "proved"
	projected.CancelledAt, projected.UpdatedAt = maxTimestamp, maxTimestamp
	b, err = json.Marshal(projected)
	if err != nil || len(b) > juicefsRecoveryAbsenceMaxSerializedRecordBytes {
		return errors.New("recovery absence cancellation projection exceeds historical record bound")
	}
	return nil
}

// Called with recoveryAbsenceMu held, immediately before creating a new
// durable attempt. Replays of an existing path reserve no additional slot.
func juicefsRecoveryAbsenceReserveRecord() error {
	entries, err := os.ReadDir(juicefsRecoveryAbsenceRoot)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return errors.New("recovery absence record directory is unavailable")
	}
	if len(entries) >= juicefsRecoveryAbsenceMaxRecords {
		return errors.New("recovery absence record limit reached")
	}
	return nil
}

// juicefsRecoveryAbsenceCheckpointAbortEffectTransition is deliberately not a
// runtime caller.  It durably advances only the small absence ledger after
// rereading its current file under absenceMu.  A future abort path must retain
// its abort/checkpoint/root locks around the corresponding checkpoint and
// receipt writes; this helper never creates a runtime side effect.
func juicefsRecoveryAbsenceCheckpointAbortEffectTransition(p juicefsRuntimeRecoverAbortRequest, stage string) (juicefsRecoveryAbsenceState, error) {
	if p.validated() != nil || p.RecoveryAbsence == nil || (stage != "admitted" && stage != "issued" && stage != "succeeded") {
		return juicefsRecoveryAbsenceState{}, errors.New("invalid checkpoint abort effect transition")
	}
	a := *p.RecoveryAbsence
	juicefsRecoveryAbsenceMu.Lock()
	defer juicefsRecoveryAbsenceMu.Unlock()
	path := juicefsRecoveryAbsencePath(a.RoundID, a.Attempt)
	var s juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(path, &s); err != nil {
		return juicefsRecoveryAbsenceState{}, errors.New("checkpoint abort effect authority is unavailable")
	}
	// Copy through JSON so the map cannot alias the transition candidate below.
	// The on-disk representation is JSON as well, making this an exact stale
	// authority comparison rather than a best-effort shallow struct copy.
	originalJSON, err := json.Marshal(s)
	if err != nil {
		return juicefsRecoveryAbsenceState{}, err
	}
	var original juicefsRecoveryAbsenceState
	if err := json.Unmarshal(originalJSON, &original); err != nil {
		return juicefsRecoveryAbsenceState{}, err
	}
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectAdvance(&s, p, stage); err != nil {
		return juicefsRecoveryAbsenceState{}, err
	}
	// Verify the whole durable, typed remeasurement before each map update. It
	// binds the declaration and all receipts to the same current inventory;
	// callers cannot smuggle a stale declaration through an argument.
	if err := juicefsRecoveryAbsenceValidateQuotaDeclarationBaseline(s); err != nil {
		return juicefsRecoveryAbsenceState{}, err
	}
	if err := juicefsRecoveryAbsenceValidateGitQuotaDeclarationBaseline(s); err != nil {
		return juicefsRecoveryAbsenceState{}, err
	}
	if err := juicefsRecoveryAbsenceValidateRootTransportDeclarationBaseline(s); err != nil {
		return juicefsRecoveryAbsenceState{}, err
	}
	current, err := juicefsRecoveryAbsenceCheckpointAbortEffectCurrentInventory(s.QuotaDeclarationVersion, s.GitQuotaDeclarationVersion, s.RootTransportDeclarationVersion)
	if err != nil {
		return juicefsRecoveryAbsenceState{}, err
	}
	if err := juicefsRecoveryAbsenceCheckpointAbortEffectComparator(s, current); err != nil {
		return juicefsRecoveryAbsenceState{}, err
	}
	// Re-read after the inventory scan.  The map must never be saved from a
	// stale pre-scan copy, even though this helper itself serializes absence
	// writers.  Any interleaving durable change is rejected rather than merged.
	var reread juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(path, &reread); err != nil || !reflect.DeepEqual(reread, original) {
		return juicefsRecoveryAbsenceState{}, errors.New("checkpoint abort effect authority changed during remeasurement")
	}
	if err := juicefsRecoveryAbsenceTerminalProjectionFits(s); err != nil {
		return juicefsRecoveryAbsenceState{}, err
	}
	if err := juicefsRecoveryAbsenceWriteJSON(path, s); err != nil {
		// A directory-sync error may follow a successful rename. Re-read while
		// still serialized so the durable high-watermark is never overwritten by
		// a caller retrying from an old in-memory copy.
		var durable juicefsRecoveryAbsenceState
		if readErr := readJuiceFSJSON(path, &durable); readErr == nil {
			return durable, err
		}
		return juicefsRecoveryAbsenceState{}, err
	}
	return s, nil
}

func juicefsRecoveryAbsenceCheckpointAbortEffectAdvance(s *juicefsRecoveryAbsenceState, p juicefsRuntimeRecoverAbortRequest, stage string) error {
	if s.State != "frozen" || s.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion || s.CheckpointAbortEffects == nil || p.validated() != nil || p.OperationID != p.RecoveryOperationID || p.RecoveryAbsence == nil || !juicefsRecoveryAbsenceSameProofIntent(s.juicefsRecoveryAbsenceRequest, *p.RecoveryAbsence) || p.RecoveryAbsence.FrozenAggregateDigest != s.FrozenAggregateDigest || p.ClientGeneration != s.CurrentClientGeneration {
		return errors.New("checkpoint abort effect authority is incomplete")
	}
	key := p.CheckpointLeaseID + "\x00" + p.PreviousClientGeneration
	var frozen *juicefsRecoveryAbsenceCheckpointDeclaration
	for i := range s.CheckpointDeclarations {
		d := &s.CheckpointDeclarations[i]
		if d.CheckpointLeaseID == p.CheckpointLeaseID && d.ClientGeneration == p.PreviousClientGeneration {
			if frozen != nil {
				return errors.New("duplicate frozen checkpoint effect identity")
			}
			frozen = d
		}
	}
	if frozen == nil || frozen.Abort != nil || !juicefsRecoveryAbsenceAbortBindsFrozenDeclaration(p, s.CheckpointDeclarations) {
		return errors.New("checkpoint abort effect does not match frozen declaration")
	}
	fingerprint := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(*frozen)
	digest, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(*s, fingerprint, p.OperationID)
	if err != nil || p.RecoveryProofDigest != digest {
		return errors.New("checkpoint abort effect digest does not match frozen authority")
	}
	for otherKey, other := range s.CheckpointAbortEffects {
		if other.Request.OperationID == p.OperationID && otherKey != key {
			return errors.New("checkpoint abort effect operation aliases another checkpoint")
		}
		if otherKey == key && !juicefsRuntimeRecoverAbortRequestMatches(other.Request, p) {
			return errors.New("checkpoint abort effect conflicts with durable request")
		}
	}
	wantRank := juicefsRecoveryAbsenceCheckpointAbortEffectStageRank(stage)
	if existing, ok := s.CheckpointAbortEffects[key]; ok {
		if existing.valid() != nil || existing.CheckpointFingerprint != fingerprint || existing.FrozenAggregateDigest != s.FrozenAggregateDigest || existing.PerHostProofDigest != s.PerHostProofDigest || !juicefsRuntimeRecoverAbortRequestMatches(existing.Request, p) {
			return errors.New("checkpoint abort effect durable record is malformed")
		}
		haveRank := juicefsRecoveryAbsenceCheckpointAbortEffectStageRank(existing.Stage)
		if wantRank < haveRank {
			return errors.New("checkpoint abort effect transition regressed")
		}
		if wantRank == haveRank {
			return nil
		}
		if wantRank != haveRank+1 {
			return errors.New("checkpoint abort effect transition skipped a durable stage")
		}
		existing.Stage = stage
		s.CheckpointAbortEffects[key] = existing
		return nil
	}
	if stage != "admitted" {
		return errors.New("checkpoint abort effect must be admitted before transition")
	}
	s.CheckpointAbortEffects[key] = juicefsRecoveryAbsenceAbortEffect{Request: p, CheckpointFingerprint: fingerprint, FrozenAggregateDigest: s.FrozenAggregateDigest, PerHostProofDigest: s.PerHostProofDigest, Stage: "admitted"}
	return nil
}

func juicefsRecoveryAbsenceCheckpointAbortEffectStageRank(stage string) int {
	switch stage {
	case "admitted":
		return 1
	case "issued":
		return 2
	case "succeeded":
		return 3
	default:
		return 0
	}
}

// juicefsRecoveryAbsenceCheckpointAbortEffectComparator is pure: effects may
// only add a matching abort to a declaration that had none at freeze. Clone,
// publication, member and local identity evidence are never normalized.
func juicefsRecoveryAbsenceCheckpointAbortEffectComparator(authority juicefsRecoveryAbsenceState, current juicefsRecoveryAbsenceCheckpointAbortEffectCurrent) error {
	if authority.State != "frozen" || authority.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion || authority.CheckpointAbortEffects == nil || !juicefsRecoveryDigestValid(authority.FrozenAggregateDigest) || !juicefsRuntimeHex64(authority.PerHostProofDigest) {
		return errors.New("checkpoint abort effect authority is incomplete")
	}
	if err := juicefsRecoveryAbsenceValidateInventory(authority.InventoryCounts, authority.InventoryEntries, authority.InventoryDigest); err != nil {
		return errors.New("frozen checkpoint abort inventory is invalid")
	}
	if err := juicefsRecoveryAbsenceValidateInventory(current.InventoryCounts, current.InventoryEntries, current.InventoryDigest); err != nil {
		return errors.New("current checkpoint abort inventory is invalid")
	}
	currentGit := juicefsRecoveryAbsenceState{State: "started", InventoryCounts: current.InventoryCounts, InventoryEntries: current.InventoryEntries, InventoryDigest: current.InventoryDigest, QuotaDeclarationVersion: current.QuotaDeclarationVersion, QuotaDeclarations: current.QuotaDeclarations, QuotaDeclarationBaselines: current.QuotaDeclarationBaselines, GitQuotaDeclarationVersion: current.GitQuotaDeclarationVersion, GitQuotaDeclarations: current.GitQuotaDeclarations, GitQuotaDeclarationBaselines: current.GitQuotaDeclarationBaselines, RootTransportDeclarationVersion: current.RootTransportDeclarationVersion, RootTransportDeclarations: current.RootTransportDeclarations, RootTransportDeclarationBaselines: current.RootTransportDeclarationBaselines}
	if err := juicefsRecoveryAbsenceValidateQuotaDeclarationBaseline(currentGit); err != nil {
		return errors.New("current quota declaration baseline is invalid")
	}
	if err := juicefsRecoveryAbsenceValidateGitQuotaDeclarationBaseline(currentGit); err != nil {
		return errors.New("current Git quota declaration baseline is invalid")
	}
	if err := juicefsRecoveryAbsenceValidateRootTransportDeclarationBaseline(currentGit); err != nil {
		return errors.New("current root transport declaration baseline is invalid")
	}
	frozen := authority.CheckpointDeclarations
	if authority.InventoryCounts["runtime_checkpoints"] != len(frozen) || current.InventoryCounts["runtime_checkpoints"] != len(current.CheckpointDeclarations) || current.InventoryCounts["runtime_aborts"] != len(current.AbortReceipts) {
		return errors.New("checkpoint abort inventory is not bijective")
	}
	if !juicefsRecoveryAbsenceImmutableInventoryMatches(authority.InventoryEntries, current.InventoryEntries) {
		return errors.New("checkpoint abort changed an unrelated inventory entry")
	}
	baselines := map[string]juicefsRecoveryAbsenceAbortBaseline{}
	baselineCheckpoints := map[string]bool{}
	for _, b := range authority.BaselineAbortReceipts {
		var parsed juicefsRuntimeRecoverAbortReceipt
		checkpointKey := b.Request.CheckpointLeaseID + "\x00" + b.Request.PreviousClientGeneration
		if b.OperationID == "" || baselines[b.OperationID].OperationID != "" || baselineCheckpoints[checkpointKey] || len(b.Raw) == 0 || b.Fingerprint != juicefsRecoveryAbsenceDeclarationFingerprint(b.Raw) || !containsRecoveryAbsenceEntry(authority.InventoryEntries, "runtime_aborts/"+b.OperationID+".json/"+b.Fingerprint) || json.Unmarshal(b.Raw, &parsed) != nil || parsed.Request.OperationID != b.OperationID || parsed.Request.validated() != nil || (parsed.State != "started" && parsed.State != "succeeded") || parsed.State != b.State || parsed.Issued != b.Issued || !juicefsRuntimeRecoverAbortRequestMatches(parsed.Request, b.Request) || !juicefsRecoveryAbsenceAbortBindsFrozenDeclaration(b.Request, frozen) {
			return errors.New("checkpoint abort baseline is invalid")
		}
		baselines[b.OperationID] = b
		baselineCheckpoints[checkpointKey] = true
	}
	if authority.InventoryCounts["runtime_aborts"] != len(baselines) {
		return errors.New("frozen checkpoint abort baseline is not bijective")
	}
	newReceipts := map[string]juicefsRuntimeRecoverAbortReceipt{}
	for id, raw := range current.AbortReceipts {
		var r juicefsRuntimeRecoverAbortReceipt
		if json.Unmarshal(raw, &r) != nil || r.Request.OperationID != id || r.Request.validated() != nil || (r.State != "started" && r.State != "succeeded") {
			return errors.New("current checkpoint abort receipt is malformed")
		}
		if !containsRecoveryAbsenceEntry(current.InventoryEntries, "runtime_aborts/"+id+".json/"+juicefsRecoveryAbsenceDeclarationFingerprint(raw)) {
			return errors.New("current checkpoint abort receipt is not bound to inventory")
		}
		if b, ok := baselines[id]; ok {
			if !juicefsRuntimeRecoverAbortRequestMatches(b.Request, r.Request) || (b.Issued && !r.Issued) || (b.State == "succeeded" && r.State != "succeeded") || (b.State == "started" && r.State != "started" && r.State != "succeeded") {
				return errors.New("frozen checkpoint abort receipt regressed")
			}
		}
		if _, baseline := baselines[id]; !baseline {
			matched := false
			for _, effect := range authority.CheckpointAbortEffects {
				if juicefsRuntimeRecoverAbortRequestMatches(effect.Request, r.Request) {
					if r.Issued && effect.Stage == "admitted" {
						return errors.New("checkpoint abort receipt exceeds admitted effect")
					}
					matched = true
				}
			}
			if !matched {
				return errors.New("current checkpoint abort receipt has no baseline or effect")
			}
			newReceipts[id] = r
		}
	}
	for id := range baselines {
		if _, ok := current.AbortReceipts[id]; !ok {
			return errors.New("frozen checkpoint abort receipt is missing")
		}
	}
	if len(frozen) != len(current.CheckpointDeclarations) {
		return errors.New("checkpoint declaration set changed")
	}
	byLease := make(map[string]juicefsRecoveryAbsenceCheckpointDeclaration, len(current.CheckpointDeclarations))
	frozenByKey := make(map[string]juicefsRecoveryAbsenceCheckpointDeclaration, len(frozen))
	for _, d := range current.CheckpointDeclarations {
		if _, duplicate := byLease[d.CheckpointLeaseID]; duplicate {
			return errors.New("duplicate checkpoint declaration")
		}
		if !containsRecoveryAbsenceEntry(current.InventoryEntries, "runtime_checkpoints/"+d.CheckpointLeaseID+".json/"+juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(d)) {
			return errors.New("current checkpoint declaration is not bound to inventory")
		}
		byLease[d.CheckpointLeaseID] = d
	}
	for _, before := range frozen {
		key := before.CheckpointLeaseID + "\x00" + before.ClientGeneration
		if _, duplicate := frozenByKey[key]; duplicate {
			return errors.New("duplicate frozen checkpoint identity")
		}
		if !containsRecoveryAbsenceEntry(authority.InventoryEntries, "runtime_checkpoints/"+before.CheckpointLeaseID+".json/"+juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(before)) {
			return errors.New("frozen checkpoint declaration is not bound to inventory")
		}
		frozenByKey[key] = before
	}
	seenOperationID := map[string]bool{}
	effectsByOperation := map[string]juicefsRecoveryAbsenceAbortEffect{}
	for key, effect := range authority.CheckpointAbortEffects {
		before, ok := frozenByKey[key]
		fingerprint := juicefsRecoveryAbsenceCheckpointDeclarationFingerprintFor(before)
		derived, derivedErr := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(authority, fingerprint, effect.Request.OperationID)
		if !ok || seenOperationID[effect.Request.OperationID] || baselines[effect.Request.OperationID].OperationID != "" || baselineCheckpoints[key] || effect.valid() != nil || effect.FrozenAggregateDigest != authority.FrozenAggregateDigest || effect.PerHostProofDigest != authority.PerHostProofDigest || effect.Request.ClientGeneration != authority.CurrentClientGeneration || effect.CheckpointFingerprint != fingerprint || derivedErr != nil || effect.Request.RecoveryProofDigest != derived || effect.Request.RecoveryAbsence == nil || !juicefsRecoveryAbsenceSameProofIntent(authority.juicefsRecoveryAbsenceRequest, *effect.Request.RecoveryAbsence) || effect.Request.RecoveryAbsence.FrozenAggregateDigest != authority.FrozenAggregateDigest || effect.Request.CheckpointLeaseID != before.CheckpointLeaseID || effect.Request.PreviousClientGeneration != before.ClientGeneration || effect.Request.VolumeID != before.VolumeID || effect.Request.OrganizationID != before.OrganizationID || effect.Request.NamespaceFingerprint != before.NamespaceFingerprint || effect.Request.VolumeGeneration != before.VolumeGeneration {
			return errors.New("checkpoint abort effect map is foreign or malformed")
		}
		seenOperationID[effect.Request.OperationID] = true
		effectsByOperation[effect.Request.OperationID] = effect
	}
	for id, receipt := range newReceipts {
		effect, ok := effectsByOperation[id]
		if !ok || (receipt.Issued && effect.Stage == "admitted") {
			return errors.New("checkpoint abort receipt exceeds admitted effect")
		}
		if receipt.State == "succeeded" {
			after, exists := byLease[effect.Request.CheckpointLeaseID]
			if !receipt.Issued || !exists || (effect.Stage != "issued" && effect.Stage != "succeeded") || !juicefsRuntimeRecoverAbortMatches(effect.Request, after.Abort) {
				return errors.New("succeeded checkpoint abort receipt lacks exact abort")
			}
		}
	}
	for _, effect := range authority.CheckpointAbortEffects {
		if effect.Stage == "succeeded" {
			after, exists := byLease[effect.Request.CheckpointLeaseID]
			if !exists || !juicefsRuntimeRecoverAbortMatches(effect.Request, after.Abort) {
				return errors.New("succeeded checkpoint abort effect lacks exact abort")
			}
		}
	}
	for _, before := range frozen {
		after, ok := byLease[before.CheckpointLeaseID]
		if !ok || before.Protocol != after.Protocol || before.VolumeID != after.VolumeID || before.OrganizationID != after.OrganizationID || before.NamespaceFingerprint != after.NamespaceFingerprint || before.VolumeGeneration != after.VolumeGeneration || before.RootGeneration != after.RootGeneration || before.ClientGeneration != after.ClientGeneration || before.LocalIdentityDigest != after.LocalIdentityDigest || !reflect.DeepEqual(before.Members, after.Members) || !reflect.DeepEqual(before.Clone, after.Clone) || !reflect.DeepEqual(before.Published, after.Published) {
			return errors.New("checkpoint immutable outcome changed")
		}
		if reflect.DeepEqual(before.Abort, after.Abort) {
			key := before.CheckpointLeaseID + "\x00" + before.ClientGeneration
			if effect, ok := authority.CheckpointAbortEffects[key]; ok && effect.Stage == "succeeded" {
				return errors.New("succeeded checkpoint abort effect lacks abort proof")
			}
			continue
		}
		if before.Abort != nil || after.Abort == nil {
			return errors.New("checkpoint abort changed without effect")
		}
		key := before.CheckpointLeaseID + "\x00" + before.ClientGeneration
		effect, ok := authority.CheckpointAbortEffects[key]
		// A receipt already present at freeze may finish status reconciliation and
		// reveal its exact existing abort proof.  That is historical progress,
		// not permission to admit a new effect.
		historicalAbort := false
		for _, baseline := range baselines {
			if raw, receiptOK := current.AbortReceipts[baseline.OperationID]; receiptOK {
				var receipt juicefsRuntimeRecoverAbortReceipt
				if json.Unmarshal(raw, &receipt) == nil && receipt.State == "succeeded" && juicefsRuntimeRecoverAbortRequestMatches(baseline.Request, receipt.Request) && juicefsRuntimeRecoverAbortMatches(baseline.Request, after.Abort) {
					historicalAbort = true
					break
				}
			}
		}
		if historicalAbort {
			continue
		}
		raw, receiptOK := current.AbortReceipts[effect.Request.OperationID]
		var receipt juicefsRuntimeRecoverAbortReceipt
		if !ok || (effect.Stage != "issued" && effect.Stage != "succeeded") || !receiptOK || json.Unmarshal(raw, &receipt) != nil || !receipt.Issued || !juicefsRuntimeRecoverAbortRequestMatches(effect.Request, receipt.Request) || !juicefsRuntimeRecoverAbortMatches(effect.Request, after.Abort) {
			return errors.New("checkpoint abort lacks exact admitted effect")
		}
	}
	// Every succeeded historical receipt, including one that was already
	// succeeded at freeze, needs the exact retained abort. Old journals may be
	// unissued: that legacy evidence remains status-readable, while new v1
	// effect receipts above require the issued high-watermark.
	for id, baseline := range baselines {
		var receipt juicefsRuntimeRecoverAbortReceipt
		if json.Unmarshal(current.AbortReceipts[id], &receipt) != nil || receipt.State != "succeeded" {
			continue
		}
		matched := false
		for _, declaration := range current.CheckpointDeclarations {
			matched = matched || juicefsRuntimeRecoverAbortMatches(baseline.Request, declaration.Abort)
		}
		if !matched {
			return errors.New("baseline checkpoint abort receipt succeeded without exact abort")
		}
	}
	return nil
}

func juicefsRecoveryAbsenceValidateInventory(counts map[string]int, entries []string, digest string) error {
	if counts == nil || digest == "" {
		return errors.New("inventory is incomplete")
	}
	seenNames := map[string]bool{}
	gotCounts := map[string]int{}
	knownKinds := map[string]bool{"attachments": true, "checkpoint_barriers": true, "runtime_checkpoints": true, "runtime_aborts": true, "quota_recovery": true, "git_recovery": true, "git_writers": true, "root_recovery": true, "operations": true, "incidents": true}
	for _, entry := range entries {
		parts := strings.Split(entry, "/")
		if len(parts) != 3 {
			return errors.New("inventory entry is malformed")
		}
		nameKey := parts[0] + "\x00" + parts[1]
		if !knownKinds[parts[0]] || !strings.HasSuffix(parts[1], ".json") || !juicefsRuntimeHex64(parts[2]) || seenNames[nameKey] {
			return errors.New("inventory entry is malformed")
		}
		seenNames[nameKey] = true
		gotCounts[parts[0]]++
	}
	if !reflect.DeepEqual(counts, gotCounts) {
		return errors.New("inventory counts do not match entries")
	}
	ordered := append([]string(nil), entries...)
	sort.Strings(ordered)
	h := sha256.Sum256([]byte(strings.Join(ordered, "\n")))
	if digest != hex.EncodeToString(h[:]) {
		return errors.New("inventory digest does not match entries")
	}
	return nil
}

func juicefsRecoveryAbsenceImmutableInventoryMatches(before, after []string) bool {
	filter := func(entries []string) map[string]bool {
		out := map[string]bool{}
		for _, entry := range entries {
			if !strings.HasPrefix(entry, "runtime_checkpoints/") && !strings.HasPrefix(entry, "runtime_aborts/") {
				out[entry] = true
			}
		}
		return out
	}
	return reflect.DeepEqual(filter(before), filter(after))
}

// A recover-abort attestation intentionally omits volume resource fields, so
// a frozen receipt needs this separate complete binding before it can be
// treated as historical checkpoint progress.
func juicefsRecoveryAbsenceAbortBindsFrozenDeclaration(p juicefsRuntimeRecoverAbortRequest, declarations []juicefsRecoveryAbsenceCheckpointDeclaration) bool {
	matched := false
	for _, d := range declarations {
		if p.CheckpointLeaseID == d.CheckpointLeaseID && p.PreviousClientGeneration == d.ClientGeneration && p.VolumeID == d.VolumeID && p.OrganizationID == d.OrganizationID && p.NamespaceFingerprint == d.NamespaceFingerprint && p.VolumeGeneration == d.VolumeGeneration {
			if matched {
				return false
			}
			matched = true
		}
	}
	return matched
}

func containsRecoveryAbsenceEntry(entries []string, want string) bool {
	for _, entry := range entries {
		if entry == want {
			return true
		}
	}
	return false
}

// The runtime PID and nonce are host-local control-socket witnesses. CP gets
// only this deterministic binding, which still makes a local PID/nonce rewrite
// change the declaration hash without exporting either private value.
func juicefsRecoveryAbsenceCheckpointLocalIdentityDigest(s juicefsRuntimeCheckpointState) string {
	h := sha256.Sum256([]byte(strings.Join([]string{s.Protocol, s.CheckpointLeaseID, s.RootGeneration, s.ClientGeneration, strconv.Itoa(s.ClientPID), s.Nonce}, "\x00")))
	return hex.EncodeToString(h[:])
}

func checkpointLeaseFromRuntimeCheckpointJSON(b []byte) string {
	var raw struct {
		CheckpointLeaseID string `json:"checkpointLeaseId"`
	}
	_ = json.Unmarshal(b, &raw)
	return raw.CheckpointLeaseID
}

func (p juicefsRecoveryAbsenceRequest) valid() error {
	if p.Action != "prove" && p.Action != "freeze" && p.Action != "cancel" {
		return errors.New("invalid recovery absence action")
	}
	for _, v := range []string{p.OperationID, p.Attempt, p.RoundID, p.FleetDigest, p.ParticipantDigest, p.ObligationDigest, p.GlobalIncidentID, p.LocalIncidentID, p.SourceHostID, p.RecoveryLeaseID, p.ExecutingHostID, p.PreviousRootGeneration, p.RootGeneration, p.AgentGeneration, p.NamespaceFingerprint, p.FilesystemUUID} {
		if validateSharedID("recovery absence identity", v) != nil {
			return errors.New("invalid recovery absence identity")
		}
	}
	if p.Action == "freeze" && (!juicefsRecoveryDigestValid(p.FrozenAggregateDigest)) {
		return errors.New("invalid frozen recovery aggregate")
	}
	if p.Action == "cancel" && p.FrozenAggregateDigest != "" {
		return errors.New("invalid cancelled recovery aggregate")
	}
	return nil
}
func juicefsRecoveryAbsencePath(round, attempt string) string {
	return juicefsStatePath(juicefsRecoveryAbsenceRoot, round+"-"+attempt)
}

func juicefsRecoveryAbsenceSameProofIntent(a, b juicefsRecoveryAbsenceRequest) bool {
	a.Action, b.Action = "prove", "prove"
	a.FrozenAggregateDigest, b.FrozenAggregateDigest = "", ""
	return a == b
}

// Cancellation carries the same public tuple as prove, but the persisted
// request must remain the original prove request. It never accepts a frozen
// aggregate as an implicit request to retire live authority.
func juicefsRecoveryAbsenceSameCancellationIntent(stored, cancel juicefsRecoveryAbsenceRequest) bool {
	if cancel.Action != "cancel" || cancel.FrozenAggregateDigest != "" || stored.Action != "prove" || stored.FrozenAggregateDigest != "" {
		return false
	}
	cancel.Action = "prove"
	return stored == cancel
}

func juicefsRecoveryAbsenceUnconsumedStateValid(s juicefsRecoveryAbsenceState) error {
	if (s.State != "started" && s.State != "proved") || s.UpdatedAt.IsZero() || !s.FrozenAt.IsZero() || s.FrozenAggregateDigest != "" || len(s.CheckpointAbortEffects) != 0 || s.juicefsRecoveryAbsenceRequest.Action != "prove" || s.juicefsRecoveryAbsenceRequest.valid() != nil {
		return errors.New("recovery absence unconsumed state is invalid")
	}
	if s.State == "started" {
		if s.PerHostProofDigest != "" || s.BootID != "" || s.CurrentAgentGeneration != "" || s.CurrentRootGeneration != "" || s.CurrentClientGeneration != "" || s.InventoryDigest != "" || len(s.InventoryCounts) != 0 || len(s.InventoryEntries) != 0 || len(s.CheckpointDeclarations) != 0 || len(s.BaselineAbortReceipts) != 0 || s.QuotaDeclarationVersion != 0 || len(s.QuotaDeclarations) != 0 || len(s.QuotaDeclarationBaselines) != 0 || s.GitQuotaDeclarationVersion != 0 || len(s.GitQuotaDeclarations) != 0 || len(s.GitQuotaDeclarationBaselines) != 0 || s.RootTransportDeclarationVersion != 0 || len(s.RootTransportDeclarations) != 0 || len(s.RootTransportDeclarationBaselines) != 0 || s.CheckpointAbortEffectVersion != 0 {
			return errors.New("recovery absence started state retained proof")
		}
		return nil
	}
	if s.CheckpointAbortEffectVersion != juicefsRecoveryAbsenceCheckpointAbortEffectVersion || s.BootID == "" || s.CurrentAgentGeneration == "" || s.CurrentRootGeneration == "" || s.CurrentClientGeneration == "" || s.PerHostProofDigest == "" || s.PerHostProofDigest != juicefsRecoveryAbsencePerHostProofDigest(s.juicefsRecoveryAbsenceRequest, s.BootID, s.CurrentAgentGeneration, s.CurrentRootGeneration, s.CurrentClientGeneration, s.InventoryDigest) {
		return errors.New("recovery absence cancelled proved tombstone is invalid")
	}
	if err := juicefsRecoveryAbsenceValidateQuotaDeclarationBaseline(s); err != nil {
		return err
	}
	if err := juicefsRecoveryAbsenceValidateGitQuotaDeclarationBaseline(s); err != nil {
		return err
	}
	if err := juicefsRecoveryAbsenceValidateRootTransportDeclarationBaseline(s); err != nil {
		return err
	}
	if err := juicefsRecoveryAbsenceValidateInventory(s.InventoryCounts, s.InventoryEntries, s.InventoryDigest); err != nil {
		return err
	}
	return nil
}

func juicefsRecoveryAbsenceCancelledStateValid(s juicefsRecoveryAbsenceState) error {
	if s.State != "cancelled" || s.UpdatedAt.IsZero() || (s.CancelledFrom != "started" && s.CancelledFrom != "proved") || s.CancelledAt.IsZero() {
		return errors.New("recovery absence cancelled tombstone is invalid")
	}
	retained := s
	retained.State, retained.CancelledFrom, retained.CancelledAt = s.CancelledFrom, "", time.Time{}
	if err := juicefsRecoveryAbsenceUnconsumedStateValid(retained); err != nil {
		return errors.New("recovery absence cancelled tombstone is invalid")
	}
	return nil
}

// juicefsRecoveryAbsenceStoredOwners is a bounded historical lookup used only
// to validate baseline receipts retained by a proved tombstone. It performs no
// root/client/config measurement, and never grants the tombstone authority.
func juicefsRecoveryAbsenceStoredOwners() (map[string]juicefsRecoveryAbsenceState, error) {
	entries, err := os.ReadDir(juicefsRecoveryAbsenceRoot)
	if err != nil || len(entries) > juicefsRecoveryAbsenceMaxRecords {
		return nil, errors.New("recovery absence historical records are unavailable")
	}
	owners := make(map[string]juicefsRecoveryAbsenceState, len(entries))
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".json") {
			return nil, errors.New("recovery absence historical record is malformed")
		}
		path := filepath.Join(juicefsRecoveryAbsenceRoot, entry.Name())
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 || info.Size() < 1 || info.Size() > juicefsRecoveryAbsenceMaxSerializedRecordBytes {
			return nil, errors.New("recovery absence historical record is malformed")
		}
		var state juicefsRecoveryAbsenceState
		if err := readJuiceFSJSON(path, &state); err != nil || filepath.Clean(path) != filepath.Clean(juicefsRecoveryAbsencePath(state.RoundID, state.Attempt)) {
			return nil, errors.New("recovery absence historical record is malformed")
		}
		key := state.RoundID + "\x00" + state.Attempt
		if _, exists := owners[key]; exists {
			return nil, errors.New("recovery absence historical record aliases another attempt")
		}
		owners[key] = state
	}
	return owners, nil
}

func juicefsRecoveryAbsenceUnconsumedStateWithOwnersValid(s juicefsRecoveryAbsenceState, owners map[string]juicefsRecoveryAbsenceState) error {
	if err := juicefsRecoveryAbsenceUnconsumedStateValid(s); err != nil {
		return err
	}
	if s.State != "proved" {
		return nil
	}
	if owners == nil {
		return errors.New("recovery absence historical owners are unavailable")
	}
	// Reuse the complete historical checkpoint/baseline validator with a
	// synthetic frozen shape. The synthetic aggregate is not persisted and
	// cannot create effects; it only lets the existing typed declaration and
	// referenced-owner checks validate every retained proved byte.
	proof := s
	proof.State, proof.FrozenAggregateDigest = "frozen", strings.Repeat("f", 64)
	proof.CheckpointAbortEffects = map[string]juicefsRecoveryAbsenceAbortEffect{}
	proofOwners := make(map[string]juicefsRecoveryAbsenceState, len(owners))
	for key, owner := range owners {
		proofOwners[key] = owner
	}
	proofOwners[proof.RoundID+"\x00"+proof.Attempt] = proof
	visits := juicefsCheckpointAbortStatusMaxVisits
	_, _, _, err := juicefsRecoveryAbsenceCheckpointAbortStatusValidateStored(proof, proofOwners, map[string]bool{}, map[string]juicefsCheckpointAbortStatusStoredValidation{}, &visits)
	if err != nil {
		return errors.New("recovery absence proved tombstone proof is invalid")
	}
	return nil
}

func juicefsRecoveryAbsenceCancelledStateWithOwnersValid(s juicefsRecoveryAbsenceState, owners map[string]juicefsRecoveryAbsenceState) error {
	if err := juicefsRecoveryAbsenceCancelledStateValid(s); err != nil {
		return err
	}
	if s.CancelledFrom != "proved" {
		return nil
	}
	retained := s
	retained.State, retained.CancelledFrom, retained.CancelledAt = "proved", "", time.Time{}
	return juicefsRecoveryAbsenceUnconsumedStateWithOwnersValid(retained, owners)
}
func (p juicefsRecoveryAbsenceRequest) admissionOwner() string {
	return "absence_" + p.RoundID + "_" + p.Attempt
}
func (p juicefsRecoveryAbsenceRequest) admissionToken() string {
	h := sha256.Sum256([]byte(strings.Join([]string{p.OperationID, p.Attempt, p.RoundID, p.FleetDigest, p.ParticipantDigest, p.ObligationDigest, p.GlobalIncidentID, p.LocalIncidentID, p.SourceHostID, p.RecoveryLeaseID, p.ExecutingHostID, p.PreviousRootGeneration, p.RootGeneration, p.AgentGeneration, p.NamespaceFingerprint, p.FilesystemUUID}, "\x00")))
	return hex.EncodeToString(h[:])
}

// juicefsRecoveryAbsencePerHostProofDigest is the immutable per-host half of
// a proved absence record. Historical status reuses this exact construction:
// it must validate stored authority without measuring a potentially restarted
// machine, but it may not trust a claimed digest beside mutable fields.
func juicefsRecoveryAbsencePerHostProofDigest(p juicefsRecoveryAbsenceRequest, bootID, agentGeneration, rootGeneration, clientGeneration, inventoryDigest string) string {
	h := sha256.Sum256([]byte(strings.Join([]string{p.RoundID, p.FleetDigest, p.ParticipantDigest, p.ObligationDigest, p.OperationID, p.Attempt, bootID, agentGeneration, rootGeneration, clientGeneration, inventoryDigest}, "\x00")))
	return hex.EncodeToString(h[:])
}

// Preflight is side-effect free so a stale host/namespace/local incident never
// closes the global admission fence. It is repeated after drain because the
// current root/client authority is volatile.
func juicefsRecoveryAbsencePreflight(p juicefsRecoveryAbsenceRequest) (juicefsConfig, error) {
	c, err := juicefsRecoveryAbsenceConfig()
	if err != nil || c.FilesystemUUID != p.FilesystemUUID || juicefsRecoveryAbsenceNamespace(c, p.NamespaceFingerprint) != nil {
		return juicefsConfig{}, errors.New("recovery absence namespace unavailable")
	}
	if hostID == "" || hostID != p.ExecutingHostID {
		return juicefsConfig{}, errors.New("recovery absence executing host mismatch")
	}
	var incident juicefsRootRecoveryIncidentState
	if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(p.LocalIncidentID), &incident); err != nil || !juicefsRecoveryAbsenceLiveIncidentMatches(p, incident) {
		return juicefsConfig{}, errors.New("recovery absence local incident mismatch")
	}
	return c, nil
}

// Requests carry public mount IDs while incidents retain root-only raw
// mountinfo tuples. Project the durable historical fields once, reject an
// unavailable projection, then compare the public tuple. Current-root witness
// checks below remain raw and exact.
func juicefsRecoveryAbsenceLiveIncidentMatches(p juicefsRecoveryAbsenceRequest, incident juicefsRootRecoveryIncidentState) bool {
	previous, root := juicefsPublicRootGeneration(incident.PreviousRootGeneration), juicefsPublicRootGeneration(incident.RootGeneration)
	return previous != "0" && root != "0" && incident.IncidentID == p.LocalIncidentID && incident.State == "required" && previous == p.PreviousRootGeneration && root == p.RootGeneration && incident.AgentGeneration == p.AgentGeneration
}

func juicefsRecoveryAbsenceMeasurementCurrent(p juicefsRecoveryAbsenceRequest, s juicefsRecoveryAbsenceState) error {
	c, err := juicefsRecoveryAbsencePreflight(p)
	if err != nil {
		return err
	}
	owner, err := juicefsClosureAdmissionReadOwner(p.admissionOwner())
	if err != nil || owner.Token != p.admissionToken() {
		return errors.New("recovery absence admission fence is not durably held")
	}
	boot, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil || strings.TrimSpace(string(boot)) != s.BootID || juicefsAgentRecoveryGeneration != s.CurrentAgentGeneration {
		return errors.New("recovery absence boot or agent changed")
	}
	gen, err := juicefsRecoveryAbsenceRootGeneration(c)
	if err != nil || gen != s.CurrentRootGeneration {
		return errors.New("recovery absence root changed")
	}
	probe, err := juicefsRecoveryAbsenceClientProbe(c)
	if err != nil || probe.ClientGeneration != s.CurrentClientGeneration || probe.FilesystemUUID != s.FilesystemUUID {
		return errors.New("recovery absence client changed")
	}
	if juicefsRecoveryAbsenceCurrentInventoryMatches(s) != nil || juicefsClosureInventory(c) != nil {
		return errors.New("recovery absence inventory changed")
	}
	return juicefsRecoveryAbsenceFinalWitnessLocked(c, p, s)
}

// juicefsRecoveryAbsenceCurrentInventoryMatches is the shared version-aware
// remeasurement selector. Only a frozen v1 owner may normalize the validated
// effect ledger; proved and v0 records retain byte-hash equality. Unknown
// versions or an effect map outside its permitted lifecycle are corruption,
// not a reason to fall back to a weaker comparison.
func juicefsRecoveryAbsenceCurrentInventoryMatches(s juicefsRecoveryAbsenceState) error {
	if s.State == "cancelled" {
		if err := juicefsRecoveryAbsenceCancelledStateValid(s); err != nil {
			return errors.New("recovery absence cancelled tombstone is invalid")
		}
		return errors.New("recovery absence cancelled tombstone is not authority")
	}
	if err := juicefsRecoveryAbsenceValidateQuotaDeclarationBaseline(s); err != nil {
		return errors.New("recovery absence quota declaration baseline changed")
	}
	if err := juicefsRecoveryAbsenceValidateGitQuotaDeclarationBaseline(s); err != nil {
		return errors.New("recovery absence Git quota declaration baseline changed")
	}
	if err := juicefsRecoveryAbsenceValidateRootTransportDeclarationBaseline(s); err != nil {
		return errors.New("recovery absence root transport declaration baseline changed")
	}
	switch s.CheckpointAbortEffectVersion {
	case 0:
		if len(s.CheckpointAbortEffects) != 0 {
			return errors.New("recovery absence v0 effect map is malformed")
		}
		_, _, digest, err := juicefsRecoveryAbsenceInventory()
		if err != nil || digest != s.InventoryDigest {
			return errors.New("recovery absence inventory changed")
		}
		return nil
	case juicefsRecoveryAbsenceCheckpointAbortEffectVersion:
		if s.State != "frozen" {
			if len(s.CheckpointAbortEffects) != 0 {
				return errors.New("recovery absence in-progress effect map is malformed")
			}
			var digest string
			var err error
			if s.QuotaDeclarationVersion == 0 && s.GitQuotaDeclarationVersion == 0 && s.RootTransportDeclarationVersion == 0 {
				_, _, digest, err = juicefsRecoveryAbsenceInventory()
			} else if s.QuotaDeclarationVersion == 1 && s.GitQuotaDeclarationVersion == 0 && s.RootTransportDeclarationVersion == 0 {
				_, _, _, _, _, _, digest, err = juicefsRecoveryAbsenceInventoryWithQuotaDeclarations()
			} else if s.QuotaDeclarationVersion == 1 && s.GitQuotaDeclarationVersion == 1 && s.RootTransportDeclarationVersion == 0 {
				_, _, _, _, _, _, _, _, digest, err = juicefsRecoveryAbsenceInventoryWithQuotaAndGitDeclarations()
			} else if s.QuotaDeclarationVersion == 1 && s.GitQuotaDeclarationVersion == 1 && s.RootTransportDeclarationVersion == 1 {
				_, _, _, _, _, _, _, _, _, _, digest, err = juicefsRecoveryAbsenceInventoryWithQuotaGitAndRootTransportDeclarations()
			} else {
				return errors.New("recovery absence declaration version combination is unknown")
			}
			if err != nil || digest != s.InventoryDigest {
				return errors.New("recovery absence inventory changed")
			}
			return nil
		}
		if s.CheckpointAbortEffects == nil {
			return errors.New("recovery absence v1 effect map is unavailable")
		}
		current, err := juicefsRecoveryAbsenceCheckpointAbortEffectCurrentInventory(s.QuotaDeclarationVersion, s.GitQuotaDeclarationVersion, s.RootTransportDeclarationVersion)
		if err != nil || juicefsRecoveryAbsenceCheckpointAbortEffectComparator(s, current) != nil {
			return errors.New("recovery absence inventory changed")
		}
		return nil
	default:
		return errors.New("recovery absence effect version is unknown")
	}
}

// juicefsRecoveryAbsenceFinalWitnessLocked is the last check after an
// expensive journal/physical scan and immediately before a frozen authority
// can be consumed. Callers hold juicefsRootMountState: freeze takes it before
// juicefsRecoveryAbsenceMu, and abort already holds it across its private
// mutation. Taking root after absence would invert abort's root -> absence
// ordering and can deadlock a concurrent abort/freeze.
func juicefsRecoveryAbsenceFinalWitnessLocked(c juicefsConfig, p juicefsRecoveryAbsenceRequest, s juicefsRecoveryAbsenceState) error {
	if !juicefsRootMountState.fenced || juicefsRootMountState.recovering || juicefsRootMountState.incidentID != p.LocalIncidentID || juicefsRootMountState.generation != s.CurrentRootGeneration {
		return errors.New("recovery absence active root fence changed during inventory")
	}
	var incident juicefsRootRecoveryIncidentState
	if err := readJuiceFSJSON(juicefsRootRecoveryIncidentStatePath(p.LocalIncidentID), &incident); err != nil || !juicefsRecoveryAbsenceLiveIncidentMatches(p, incident) {
		return errors.New("recovery absence incident changed")
	}
	witness, err := juicefsCurrentRootRecoveryWitness(c, incident)
	if err != nil || witness.CurrentRootGeneration != s.CurrentRootGeneration || witness.CurrentClientGeneration != s.CurrentClientGeneration {
		return errors.New("recovery absence witness changed during inventory")
	}
	return nil
}

// Read every known local recovery journal as typed JSON inventory. Presence is
// allowed (old checkpoint/quota work is an obligation), but unreadable and
// unknown entries fail closed. Physical actors are separately scanned below.
func juicefsRecoveryAbsenceInventory() (map[string]int, []string, string, error) {
	counts, entries, _, _, digest, err := juicefsRecoveryAbsenceInventoryWithCheckpointDeclarationsAndAbortBaselines()
	return counts, entries, digest, err
}

// The digest binds every observed checkpoint outcome, including abort. Phase
// and member-resume progress are the only normalized fields. New outcome
// evidence is conservative until a dedicated effect ledger can authorize it.
// Semantic declarations are emitted alongside the digest for CP cross-links.
func juicefsRecoveryAbsenceInventoryWithCheckpointDeclarations() (map[string]int, []string, []juicefsRecoveryAbsenceCheckpointDeclaration, string, error) {
	counts, entries, declarations, _, digest, err := juicefsRecoveryAbsenceInventoryWithCheckpointDeclarationsAndAbortBaselines()
	return counts, entries, declarations, digest, err
}

// juicefsRecoveryAbsenceInventoryWithCheckpointDeclarationsAndAbortBaselines
// captures every abort baseline from the same raw bytes used for its inventory
// line.  A later effect ledger therefore cannot assert a snapshot that was
// independently reconstructed from mutable JSON fields.
func juicefsRecoveryAbsenceInventoryWithCheckpointDeclarationsAndAbortBaselinesCore(captureQuota, captureGitQuota, captureRootTransport bool) (map[string]int, []string, []juicefsRecoveryAbsenceCheckpointDeclaration, []juicefsRecoveryAbsenceAbortBaseline, []juicefsRecoveryAbsenceQuotaDeclaration, map[string][]byte, []juicefsRecoveryAbsenceGitQuotaDeclaration, map[string][]byte, []juicefsRecoveryAbsenceRootTransportDeclaration, map[string][]byte, string, error) {
	roots := map[string]string{
		"attachments":         juicefsAttachmentRoot,
		"checkpoint_barriers": juicefsCheckpointQuiesceStateRoot,
		"runtime_checkpoints": juicefsRuntimeCheckpointStateRoot,
		"runtime_aborts":      juicefsRuntimeRecoverAbortStateRoot,
		"quota_recovery":      juicefsQuotaRecoveryStateRoot,
		"git_recovery":        juicefsGitQuotaRecoveryStateRoot,
		"git_writers":         juicefsGitWriterManifestRoot,
		"root_recovery":       juicefsRootRecoveryStateRoot,
		"operations":          juicefsOperationStateRoot,
		"incidents":           juicefsRootRecoveryIncidentStateRoot,
	}
	counts := map[string]int{}
	lines := []string{}
	declarations := []juicefsRecoveryAbsenceCheckpointDeclaration{}
	quotaDeclarations := []juicefsRecoveryAbsenceQuotaDeclaration{}
	quotaBaselines := map[string][]byte{}
	gitQuotaDeclarations := []juicefsRecoveryAbsenceGitQuotaDeclaration{}
	gitQuotaBaselines := map[string][]byte{}
	rootTransportDeclarations := []juicefsRecoveryAbsenceRootTransportDeclaration{}
	rootTransportBaselines := map[string][]byte{}
	quotaBaselineTotal := 0
	baselines := []juicefsRecoveryAbsenceAbortBaseline{}
	for kind, root := range roots {
		es, err := os.ReadDir(root)
		if err != nil {
			return nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, "", errors.New("recovery absence journal unreadable")
		}
		for _, e := range es {
			if kind == "attachments" && e.IsDir() {
				continue // checked against its paired typed receipt below.
			}
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
				return nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, "", errors.New("recovery absence journal malformed")
			}
			path := filepath.Join(root, e.Name())
			var b []byte
			if (captureQuota && kind == "quota_recovery") || (captureGitQuota && kind == "git_recovery") || (captureRootTransport && kind == "root_recovery") {
				b, err = juicefsRecoveryAbsenceReadQuotaBaseline(path)
			} else {
				b, err = os.ReadFile(path)
			}
			if err != nil {
				return nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, "", errors.New("recovery absence journal unreadable")
			}
			if !((captureQuota && kind == "quota_recovery") || (captureGitQuota && kind == "git_recovery") || (captureRootTransport && kind == "root_recovery")) {
				if err := juicefsRecoveryAbsenceTypedJournal(kind, strings.TrimSuffix(e.Name(), ".json"), b); err != nil {
					return nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, "", errors.New("recovery absence journal malformed")
				}
			}
			counts[kind]++
			fingerprint := juicefsRecoveryAbsenceDeclarationFingerprint(b)
			if kind == "runtime_checkpoints" {
				declaration, declarationErr := juicefsRecoveryAbsenceRuntimeCheckpointDeclaration(b, strings.TrimSuffix(e.Name(), ".json"))
				if declarationErr != nil {
					return nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, "", declarationErr
				}
				declarations = append(declarations, declaration)
				fingerprint, declarationErr = juicefsRecoveryAbsenceCheckpointDeclarationFingerprint(b)
				if declarationErr != nil {
					return nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, "", declarationErr
				}
			}
			if captureQuota && kind == "quota_recovery" {
				quotaBaselineTotal += len(b)
				if len(quotaDeclarations) >= juicefsRecoveryAbsenceMaxQuotaDeclarations || len(b) == 0 || len(b) > juicefsRecoveryAbsenceMaxQuotaBaselineBytes || quotaBaselineTotal > juicefsRecoveryAbsenceMaxQuotaBaselineTotal {
					return nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, "", errors.New("quota declaration baseline exceeds bounds")
				}
				declaration, declarationErr := juicefsRecoveryAbsenceQuotaDeclarationFromRaw(b, strings.TrimSuffix(e.Name(), ".json"))
				if declarationErr != nil {
					return nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, "", declarationErr
				}
				quotaDeclarations = append(quotaDeclarations, declaration)
				quotaBaselines[e.Name()] = append([]byte(nil), b...)
			}
			if captureGitQuota && kind == "git_recovery" {
				quotaBaselineTotal += len(b)
				if len(gitQuotaDeclarations) >= juicefsRecoveryAbsenceMaxGitQuotaDeclarations || len(b) == 0 || len(b) > juicefsRecoveryAbsenceMaxQuotaBaselineBytes || quotaBaselineTotal > juicefsRecoveryAbsenceMaxQuotaBaselineTotal {
					return nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, "", errors.New("Git quota declaration baseline exceeds bounds")
				}
				declaration, declarationErr := juicefsRecoveryAbsenceGitQuotaDeclarationFromRaw(b, strings.TrimSuffix(e.Name(), ".json"))
				if declarationErr != nil {
					return nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, "", declarationErr
				}
				gitQuotaDeclarations = append(gitQuotaDeclarations, declaration)
				gitQuotaBaselines[e.Name()] = append([]byte(nil), b...)
			}
			if captureRootTransport && kind == "root_recovery" {
				quotaBaselineTotal += len(b)
				if len(rootTransportDeclarations) >= juicefsRecoveryAbsenceMaxRootTransportDeclarations || len(b) == 0 || len(b) > juicefsRecoveryAbsenceMaxQuotaBaselineBytes || quotaBaselineTotal > juicefsRecoveryAbsenceMaxQuotaBaselineTotal {
					return nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, "", errors.New("root transport declaration baseline exceeds bounds")
				}
				declaration, declarationErr := juicefsRecoveryAbsenceRootTransportDeclarationFromRaw(b, strings.TrimSuffix(e.Name(), ".json"))
				if declarationErr != nil {
					return nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, "", declarationErr
				}
				rootTransportDeclarations = append(rootTransportDeclarations, declaration)
				rootTransportBaselines[e.Name()] = append([]byte(nil), b...)
			}
			if kind == "runtime_aborts" {
				var receipt juicefsRuntimeRecoverAbortReceipt
				if err := json.Unmarshal(b, &receipt); err != nil || receipt.Request.validated() != nil || (receipt.State != "started" && receipt.State != "succeeded") {
					return nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, "", errors.New("recovery absence abort baseline malformed")
				}
				baselines = append(baselines, juicefsRecoveryAbsenceAbortBaseline{OperationID: receipt.Request.OperationID, Raw: append([]byte(nil), b...), Request: receipt.Request, State: receipt.State, Issued: receipt.Issued, Fingerprint: juicefsRecoveryAbsenceDeclarationFingerprint(b)})
			}
			lines = append(lines, kind+"/"+e.Name()+"/"+fingerprint)
		}
		if kind == "attachments" {
			// This canonical reader validates filename identity, symlink safety,
			// paired export directories, and the permitted virtiofsd log sibling.
			// Do not reimplement that plumbing policy here.
			if _, err := juicefsPersistedAttachmentStates(); err != nil {
				return nil, nil, nil, nil, nil, nil, nil, nil, nil, nil, "", err
			}
		}
	}
	sort.Strings(lines)
	h := sha256.Sum256([]byte(strings.Join(lines, "\n")))
	return counts, lines, declarations, baselines, quotaDeclarations, quotaBaselines, gitQuotaDeclarations, gitQuotaBaselines, rootTransportDeclarations, rootTransportBaselines, hex.EncodeToString(h[:]), nil
}

func juicefsRecoveryAbsenceReadQuotaBaseline(path string) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.Size() <= 0 || info.Size() > juicefsRecoveryAbsenceMaxQuotaBaselineBytes {
		return nil, errors.New("quota declaration baseline exceeds bounds")
	}
	b, err := io.ReadAll(io.LimitReader(f, juicefsRecoveryAbsenceMaxQuotaBaselineBytes+1))
	if err != nil || len(b) == 0 || len(b) > juicefsRecoveryAbsenceMaxQuotaBaselineBytes {
		return nil, errors.New("quota declaration baseline exceeds bounds")
	}
	return b, nil
}

// Legacy callers retain the exact checkpoint/baseline shape and digest.
func juicefsRecoveryAbsenceInventoryWithCheckpointDeclarationsAndAbortBaselines() (map[string]int, []string, []juicefsRecoveryAbsenceCheckpointDeclaration, []juicefsRecoveryAbsenceAbortBaseline, string, error) {
	counts, entries, checkpoints, baselines, _, _, _, _, _, _, digest, err := juicefsRecoveryAbsenceInventoryWithCheckpointDeclarationsAndAbortBaselinesCore(false, false, false)
	return counts, entries, checkpoints, baselines, digest, err
}

// New callers receive declarations parsed from the same bytes that produced
// InventoryEntries and InventoryDigest; no second live journal read occurs.
func juicefsRecoveryAbsenceInventoryWithQuotaDeclarations() (map[string]int, []string, []juicefsRecoveryAbsenceCheckpointDeclaration, []juicefsRecoveryAbsenceAbortBaseline, []juicefsRecoveryAbsenceQuotaDeclaration, map[string][]byte, string, error) {
	counts, entries, checkpoints, aborts, quotas, quotaBaselines, _, _, _, _, digest, err := juicefsRecoveryAbsenceInventoryWithCheckpointDeclarationsAndAbortBaselinesCore(true, false, false)
	return counts, entries, checkpoints, aborts, quotas, quotaBaselines, digest, err
}

// Git declarations use the same bounded inventory pass as volume declarations.
// The aggregate raw capture ceiling is shared between both resource kinds.
func juicefsRecoveryAbsenceInventoryWithQuotaAndGitDeclarations() (map[string]int, []string, []juicefsRecoveryAbsenceCheckpointDeclaration, []juicefsRecoveryAbsenceAbortBaseline, []juicefsRecoveryAbsenceQuotaDeclaration, map[string][]byte, []juicefsRecoveryAbsenceGitQuotaDeclaration, map[string][]byte, string, error) {
	counts, entries, checkpoints, aborts, quotas, quotaBaselines, gitQuotas, gitBaselines, _, _, digest, err := juicefsRecoveryAbsenceInventoryWithCheckpointDeclarationsAndAbortBaselinesCore(true, true, false)
	return counts, entries, checkpoints, aborts, quotas, quotaBaselines, gitQuotas, gitBaselines, digest, err
}

// Root transport declarations are captured from the exact same bounded read as
// every other inventory line and raw baseline. They are supplementary semantic
// evidence only; this capture does not change manifest completeness or ACKs.
func juicefsRecoveryAbsenceInventoryWithQuotaGitAndRootTransportDeclarations() (map[string]int, []string, []juicefsRecoveryAbsenceCheckpointDeclaration, []juicefsRecoveryAbsenceAbortBaseline, []juicefsRecoveryAbsenceQuotaDeclaration, map[string][]byte, []juicefsRecoveryAbsenceGitQuotaDeclaration, map[string][]byte, []juicefsRecoveryAbsenceRootTransportDeclaration, map[string][]byte, string, error) {
	return juicefsRecoveryAbsenceInventoryWithCheckpointDeclarationsAndAbortBaselinesCore(true, true, true)
}

// juicefsRecoveryAbsenceCheckpointAbortEffectCurrentInventory derives the
// typed comparator input from one inventory read. The declaration and raw
// receipt bytes therefore cannot be spliced from separate observations.
// It deliberately acquires no checkpoint or absence lock; callers establish
// their lock ordering before asking it to inspect durable journals.
func juicefsRecoveryAbsenceCheckpointAbortEffectCurrentInventory(declarationVersions ...int) (juicefsRecoveryAbsenceCheckpointAbortEffectCurrent, error) {
	quotaDeclarationVersion := 0
	gitQuotaDeclarationVersion := 0
	rootTransportDeclarationVersion := 0
	if len(declarationVersions) >= 1 {
		quotaDeclarationVersion = declarationVersions[0]
	}
	if len(declarationVersions) >= 2 {
		gitQuotaDeclarationVersion = declarationVersions[1]
	}
	if len(declarationVersions) == 3 {
		rootTransportDeclarationVersion = declarationVersions[2]
	}
	if len(declarationVersions) > 3 {
		return juicefsRecoveryAbsenceCheckpointAbortEffectCurrent{}, errors.New("invalid declaration version selector")
	}
	var counts map[string]int
	var entries []string
	var declarations []juicefsRecoveryAbsenceCheckpointDeclaration
	var baselines []juicefsRecoveryAbsenceAbortBaseline
	var gitDeclarations []juicefsRecoveryAbsenceGitQuotaDeclaration
	var gitBaselines map[string][]byte
	var quotaDeclarations []juicefsRecoveryAbsenceQuotaDeclaration
	var quotaBaselines map[string][]byte
	var rootTransportDeclarations []juicefsRecoveryAbsenceRootTransportDeclaration
	var rootTransportBaselines map[string][]byte
	var digest string
	var err error
	if quotaDeclarationVersion == 0 && gitQuotaDeclarationVersion == 0 && rootTransportDeclarationVersion == 0 {
		counts, entries, declarations, baselines, digest, err = juicefsRecoveryAbsenceInventoryWithCheckpointDeclarationsAndAbortBaselines()
	} else if quotaDeclarationVersion == 1 && gitQuotaDeclarationVersion == 0 && rootTransportDeclarationVersion == 0 {
		counts, entries, declarations, baselines, quotaDeclarations, quotaBaselines, digest, err = juicefsRecoveryAbsenceInventoryWithQuotaDeclarations()
	} else if quotaDeclarationVersion == 1 && gitQuotaDeclarationVersion == 1 {
		if rootTransportDeclarationVersion == 0 {
			counts, entries, declarations, baselines, quotaDeclarations, quotaBaselines, gitDeclarations, gitBaselines, digest, err = juicefsRecoveryAbsenceInventoryWithQuotaAndGitDeclarations()
		} else if rootTransportDeclarationVersion == 1 {
			counts, entries, declarations, baselines, quotaDeclarations, quotaBaselines, gitDeclarations, gitBaselines, rootTransportDeclarations, rootTransportBaselines, digest, err = juicefsRecoveryAbsenceInventoryWithQuotaGitAndRootTransportDeclarations()
		} else {
			return juicefsRecoveryAbsenceCheckpointAbortEffectCurrent{}, errors.New("unknown declaration version combination")
		}
	} else {
		return juicefsRecoveryAbsenceCheckpointAbortEffectCurrent{}, errors.New("unknown declaration version combination")
	}
	if err != nil {
		return juicefsRecoveryAbsenceCheckpointAbortEffectCurrent{}, err
	}
	receipts := make(map[string][]byte, len(baselines))
	for _, baseline := range baselines {
		if _, exists := receipts[baseline.OperationID]; exists {
			return juicefsRecoveryAbsenceCheckpointAbortEffectCurrent{}, errors.New("duplicate current checkpoint abort receipt")
		}
		receipts[baseline.OperationID] = baseline.Raw
	}
	return juicefsRecoveryAbsenceCheckpointAbortEffectCurrent{CheckpointDeclarations: declarations, AbortReceipts: receipts, InventoryCounts: counts, InventoryEntries: entries, InventoryDigest: digest, QuotaDeclarationVersion: quotaDeclarationVersion, QuotaDeclarations: quotaDeclarations, QuotaDeclarationBaselines: quotaBaselines, GitQuotaDeclarationVersion: gitQuotaDeclarationVersion, GitQuotaDeclarations: gitDeclarations, GitQuotaDeclarationBaselines: gitBaselines, RootTransportDeclarationVersion: rootTransportDeclarationVersion, RootTransportDeclarations: rootTransportDeclarations, RootTransportDeclarationBaselines: rootTransportBaselines}, nil
}

// Typed quota, Git quota, and root-transport declarations are supplementary
// immutable projections. Inventory still hashes every complete durable journal
// byte sequence, so later producer progress fails closed rather than silently
// dropping a field. Runtime checkpoints are the sole bounded exception above:
// their typed declaration and effects are explicitly normalized by the actual
// checkpoint producer invariants.
func juicefsRecoveryAbsenceDeclarationFingerprint(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// The inventory deliberately records unresolved history, including an old
// checkpoint or quota recovery.  It is not a terminal-journal validator: a
// later CP phase decides which typed obligations are dischargeable.  We do
// however reject an unreadable, anonymous, or malformed entry so absence is
// never inferred from a partial local view.
func juicefsRecoveryAbsenceTypedJournal(kind, name string, b []byte) error {
	switch kind {
	case "attachments":
		var s juicefsAttachmentState
		if err := json.Unmarshal(b, &s); err != nil || s.Meta.AttachmentID != name || s.Meta.VolumeID == "" || s.Meta.OrganizationID == "" {
			return errors.New("invalid attachment journal")
		}
	case "checkpoint_barriers":
		var s juicefsCheckpointQuiesceState
		if err := json.Unmarshal(b, &s); err != nil || s.AttachmentID != name || s.OperationID == "" || s.CheckpointLeaseID == "" {
			return errors.New("invalid checkpoint journal")
		}
	case "runtime_checkpoints":
		var s juicefsRuntimeCheckpointState
		if err := json.Unmarshal(b, &s); err != nil || s.CheckpointLeaseID != name || s.VolumeID == "" || s.ClientGeneration == "" {
			return errors.New("invalid runtime checkpoint journal")
		}
	case "runtime_aborts":
		var s juicefsRuntimeRecoverAbortReceipt
		if err := json.Unmarshal(b, &s); err != nil || s.Request.OperationID != name || (s.State != "started" && s.State != "succeeded") || s.Request.validated() != nil {
			return errors.New("invalid runtime abort journal")
		}
	case "quota_recovery":
		var s juicefsQuotaRecoveryState
		if err := json.Unmarshal(b, &s); err != nil || s.VolumeID != name || s.OrganizationID == "" || !juicefsRecoveryAbsenceKnownState(kind, s.State) {
			return errors.New("invalid quota recovery journal")
		}
	case "git_recovery":
		var s juicefsGitQuotaRecoveryState
		if err := json.Unmarshal(b, &s); err != nil || s.ProjectID != name || s.OrganizationID == "" || !juicefsRecoveryAbsenceKnownState(kind, s.State) {
			return errors.New("invalid Git recovery journal")
		}
	case "git_writers":
		var s juicefsGitWriterManifest
		if err := json.Unmarshal(b, &s); err != nil || s.ProjectID != name || s.OrganizationID == "" || s.RootGeneration == "" {
			return errors.New("invalid Git writer journal")
		}
	case "root_recovery":
		var s juicefsRootRecoveryState
		if err := json.Unmarshal(b, &s); err != nil || s.PreviousRootGeneration == "" || s.RootGeneration == "" || !juicefsRecoveryAbsenceKnownState(kind, s.State) {
			return errors.New("invalid root recovery journal")
		}
	case "incidents":
		var s juicefsRootRecoveryIncidentState
		if err := json.Unmarshal(b, &s); err != nil || s.IncidentID != name || s.PreviousRootGeneration == "" || s.RootGeneration == "" || !juicefsRecoveryAbsenceKnownState(kind, s.State) {
			return errors.New("invalid incident journal")
		}
	case "operations":
		var s juicefsOperationReceipt
		if err := json.Unmarshal(b, &s); err != nil || juicefsOperationReceiptStateValid(s, name) != nil {
			return errors.New("invalid operation journal")
		}
	default:
		return errors.New("unknown recovery journal")
	}
	return nil
}

func juicefsRecoveryAbsenceKnownState(kind, state string) bool {
	switch kind {
	case "quota_recovery", "git_recovery":
		return state == "required" || state == "acknowledged"
	case "root_recovery", "incidents":
		return state == "required" || state == "acknowledged"
	case "operations":
		return state == "started" || state == "succeeded" || state == "manual_required"
	}
	return false
}
func juicefsRecoveryAbsence(p juicefsRecoveryAbsenceRequest) (map[string]any, error) {
	if err := p.valid(); err != nil {
		return nil, err
	}
	// Abort holds root before it pins/uses absence authority. Freeze must take
	// the same root -> absence order before its final post-scan CAS.
	if p.Action == "freeze" {
		juicefsRootMountState.Lock()
		defer juicefsRootMountState.Unlock()
	}
	juicefsRecoveryAbsenceMu.Lock()
	absenceLocked := true
	defer func() {
		if absenceLocked {
			juicefsRecoveryAbsenceMu.Unlock()
		}
	}()
	path := juicefsRecoveryAbsencePath(p.RoundID, p.Attempt)
	var prior juicefsRecoveryAbsenceState
	priorErr := readJuiceFSJSON(path, &prior)
	if p.Action == "cancel" {
		// Cancellation intentionally does not remeasure the root, client,
		// namespace, or incident. It authenticates this host and the exact
		// original tuple, then retires only an unconsumed local intent.
		if hostID == "" || hostID != p.ExecutingHostID || priorErr != nil || !juicefsRecoveryAbsenceSameCancellationIntent(prior.juicefsRecoveryAbsenceRequest, p) {
			return nil, errors.New("recovery absence cancellation does not match durable intent")
		}
		if prior.State == "cancelled" {
			if err := juicefsRecoveryAbsenceCancelledStateValid(prior); err != nil {
				return nil, err
			}
			if prior.CancelledFrom == "proved" {
				owners, err := juicefsRecoveryAbsenceStoredOwners()
				if err != nil || juicefsRecoveryAbsenceCancelledStateWithOwnersValid(prior, owners) != nil {
					return nil, errors.New("recovery absence cancelled proof is invalid")
				}
			}
			// A visible tombstone after a rename/directory-sync error is not a
			// completed cancellation. Re-write the unchanged record so an exact
			// retry repeats the record's own durable directory barrier before it
			// can retire or release any admission owner.
			if err := juicefsRecoveryAbsenceWriteJSON(path, prior); err != nil {
				return nil, err
			}
		} else {
			if err := juicefsRecoveryAbsenceUnconsumedStateValid(prior); err != nil {
				return nil, errors.New("recovery absence cancellation is not unconsumed")
			}
			if prior.State == "proved" {
				owners, err := juicefsRecoveryAbsenceStoredOwners()
				if err != nil || juicefsRecoveryAbsenceUnconsumedStateWithOwnersValid(prior, owners) != nil {
					return nil, errors.New("recovery absence cancellation proof is invalid")
				}
			}
			prior.State, prior.CancelledFrom = "cancelled", prior.State
			prior.CancelledAt, prior.UpdatedAt = time.Now().UTC(), time.Now().UTC()
			if err := juicefsRecoveryAbsenceCancellationProjectionFits(prior); err != nil {
				return nil, err
			}
			// Do not infer this write's durability from a readback after an error.
			// A retry will re-enter the exact tombstone path and finish retirement.
			if err := juicefsRecoveryAbsenceWriteJSON(path, prior); err != nil {
				return nil, err
			}
		}
		juicefsRecoveryAbsenceMu.Unlock()
		absenceLocked = false
		if err := juicefsRetireClosureAdmissionOwner(p.admissionOwner(), p.admissionToken()); err != nil {
			return nil, err
		}
		r, err := juicefsRecoveryAbsenceCheckedReceipt(prior, false)
		if err != nil {
			return nil, err
		}
		r["liveAuthority"], r["cleanupPending"] = false, false
		return r, nil
	}
	if p.Action == "freeze" {
		if priorErr != nil || !juicefsRecoveryAbsenceSameProofIntent(prior.juicefsRecoveryAbsenceRequest, p) || prior.FrozenAggregateDigest != "" && prior.FrozenAggregateDigest != p.FrozenAggregateDigest {
			return nil, errors.New("recovery absence freeze does not match durable proof")
		}
		if prior.State == "frozen" {
			return juicefsRecoveryAbsenceCheckedReceipt(prior, false)
		}
		if prior.State != "proved" {
			return nil, errors.New("recovery absence freeze does not match durable proof")
		}
		unpin, err := juicefsClosureAdmissionPin(p.admissionOwner(), p.admissionToken())
		if err != nil {
			return nil, err
		}
		defer unpin()
		if err := juicefsRecoveryAbsenceMeasurementCurrent(prior.juicefsRecoveryAbsenceRequest, prior); err != nil {
			return nil, err
		}
		prior.FrozenAggregateDigest = p.FrozenAggregateDigest
		prior.State = "frozen"
		prior.FrozenAt = time.Now().UTC()
		prior.UpdatedAt = prior.FrozenAt
		if err := juicefsRecoveryAbsenceTerminalProjectionFits(prior); err != nil {
			return nil, err
		}
		if err := juicefsRecoveryAbsenceWriteJSON(path, prior); err != nil {
			return nil, err
		}
		return juicefsRecoveryAbsenceCheckedReceipt(prior, true)
	}
	if priorErr == nil {
		if prior.State == "frozen" && juicefsRecoveryAbsenceSameProofIntent(prior.juicefsRecoveryAbsenceRequest, p) {
			return juicefsRecoveryAbsenceCheckedReceipt(prior, false)
		}
		if prior.State == "proved" && juicefsRecoveryAbsenceSameProofIntent(prior.juicefsRecoveryAbsenceRequest, p) {
			return juicefsRecoveryAbsenceCheckedReceipt(prior, false)
		}
		if prior.State != "started" || !juicefsRecoveryAbsenceSameProofIntent(prior.juicefsRecoveryAbsenceRequest, p) {
			return nil, errors.New("recovery absence durable intent conflicts")
		}
	} else if !os.IsNotExist(priorErr) {
		return nil, errors.New("recovery absence receipt unreadable")
	}
	c, err := juicefsRecoveryAbsencePreflightCheck(p)
	if err != nil {
		return nil, err
	}
	if priorErr != nil {
		if err := juicefsRecoveryAbsenceReserveRecord(); err != nil {
			return nil, err
		}
		started := juicefsRecoveryAbsenceState{juicefsRecoveryAbsenceRequest: p, State: "started", UpdatedAt: time.Now().UTC()}
		if err := juicefsRecoveryAbsenceWriteJSON(path, started); err != nil {
			return nil, err
		}
	}
	// Do not hold absenceMu while the owner close drains existing admissions.
	// An already admitted path may need the root fence before it can leave;
	// freeze intentionally takes root -> absence, so retaining absence here
	// would turn that ordinary drain into a root/absence cycle.
	juicefsRecoveryAbsenceMu.Unlock()
	absenceLocked = false
	if err := juicefsCloseClosureAdmissionOwner(p.admissionOwner(), p.admissionToken()); err != nil {
		return nil, err
	}
	juicefsRecoveryAbsenceMu.Lock()
	absenceLocked = true
	if err := readJuiceFSJSON(path, &prior); err != nil || !juicefsRecoveryAbsenceSameProofIntent(prior.juicefsRecoveryAbsenceRequest, p) {
		return nil, errors.New("recovery absence durable intent changed while closing admission")
	}
	if prior.State == "frozen" || prior.State == "proved" {
		return juicefsRecoveryAbsenceCheckedReceipt(prior, false)
	}
	if prior.State != "started" {
		return nil, errors.New("recovery absence durable intent changed while closing admission")
	}
	c, err = juicefsRecoveryAbsencePreflightCheck(p)
	if err != nil {
		return nil, err
	}
	counts, entries, checkpointDeclarations, baselineAbortReceipts, quotaDeclarations, quotaBaselines, gitQuotaDeclarations, gitQuotaBaselines, rootTransportDeclarations, rootTransportBaselines, inv, err := juicefsRecoveryAbsenceInventoryWithQuotaGitAndRootTransportDeclarations()
	if err != nil {
		return nil, err
	}
	if err := juicefsClosureInventory(c); err != nil {
		return nil, err
	}
	boot, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return nil, errors.New("recovery absence boot unavailable")
	}
	probe, err := juicefsRecoveryAbsenceClientProbe(c)
	if err != nil {
		return nil, errors.New("recovery absence current client unavailable")
	}
	gen, err := juicefsRecoveryAbsenceRootGeneration(c)
	if err != nil {
		return nil, err
	}
	// This is the only version-1 admission point. Existing proved/frozen
	// records are never upgraded: a replay keeps their historical version and
	// therefore cannot gain post-freeze effect authority.
	s := juicefsRecoveryAbsenceState{juicefsRecoveryAbsenceRequest: p, State: "proved", BootID: strings.TrimSpace(string(boot)), CurrentAgentGeneration: juicefsAgentRecoveryGeneration, CurrentRootGeneration: gen, CurrentClientGeneration: probe.ClientGeneration, InventoryDigest: inv, InventoryCounts: counts, InventoryEntries: entries, CheckpointDeclarations: checkpointDeclarations, QuotaDeclarationVersion: 1, QuotaDeclarations: quotaDeclarations, QuotaDeclarationBaselines: quotaBaselines, GitQuotaDeclarationVersion: 1, GitQuotaDeclarations: gitQuotaDeclarations, GitQuotaDeclarationBaselines: gitQuotaBaselines, RootTransportDeclarationVersion: 1, RootTransportDeclarations: rootTransportDeclarations, RootTransportDeclarationBaselines: rootTransportBaselines, PerHostProofDigest: juicefsRecoveryAbsencePerHostProofDigest(p, strings.TrimSpace(string(boot)), juicefsAgentRecoveryGeneration, gen, probe.ClientGeneration, inv), CheckpointAbortEffectVersion: juicefsRecoveryAbsenceCheckpointAbortEffectVersion, BaselineAbortReceipts: baselineAbortReceipts, CheckpointAbortEffects: map[string]juicefsRecoveryAbsenceAbortEffect{}, UpdatedAt: time.Now().UTC()}
	if err := juicefsRecoveryAbsenceValidateQuotaDeclarationBaseline(s); err != nil {
		return nil, err
	}
	if err := juicefsRecoveryAbsenceValidateGitQuotaDeclarationBaseline(s); err != nil {
		return nil, err
	}
	if err := juicefsRecoveryAbsenceValidateRootTransportDeclarationBaseline(s); err != nil {
		return nil, err
	}
	if err := juicefsRecoveryAbsenceTerminalProjectionFits(s); err != nil {
		return nil, err
	}
	if err := juicefsRecoveryAbsenceWriteJSON(path, s); err != nil {
		return nil, err
	}
	return juicefsRecoveryAbsenceCheckedReceipt(s, true)
}

// Status never measures the machine and never reopens an authority.  A host
// that rebooted after freezing returns the historical receipt only; a new
// prove/freeze tuple is required before pre-repair work can use it.
func juicefsRecoveryAbsenceStatus(operationID, roundID, attempt string) (map[string]any, error) {
	if validateSharedID("operation_id", operationID) != nil || validateSharedID("round_id", roundID) != nil || validateSharedID("attempt", attempt) != nil {
		return nil, errors.New("invalid recovery absence status identity")
	}
	juicefsRecoveryAbsenceMu.Lock()
	defer juicefsRecoveryAbsenceMu.Unlock()
	var s juicefsRecoveryAbsenceState
	if err := readJuiceFSJSON(juicefsRecoveryAbsencePath(roundID, attempt), &s); err != nil || s.OperationID != operationID || s.Attempt != attempt || (s.State != "started" && s.State != "proved" && s.State != "frozen" && s.State != "cancelled") || s.juicefsRecoveryAbsenceRequest.valid() != nil {
		return nil, errors.New("recovery absence receipt is unavailable")
	}
	if s.State == "cancelled" {
		if err := juicefsRecoveryAbsenceCancelledStateValid(s); err != nil {
			return nil, errors.New("recovery absence receipt is unavailable")
		}
		if s.CancelledFrom == "proved" {
			owners, err := juicefsRecoveryAbsenceStoredOwners()
			if err != nil || juicefsRecoveryAbsenceCancelledStateWithOwnersValid(s, owners) != nil {
				return nil, errors.New("recovery absence receipt is unavailable")
			}
		}
		pending, err := juicefsClosureAdmissionCancellationCleanupPending(s.admissionOwner(), s.admissionToken())
		if err != nil {
			return nil, errors.New("recovery absence receipt is unavailable")
		}
		r, err := juicefsRecoveryAbsenceCheckedReceipt(s, false)
		if err != nil {
			return nil, errors.New("recovery absence receipt is unavailable")
		}
		r["liveAuthority"], r["cleanupPending"] = false, pending
		return r, nil
	}
	r, err := juicefsRecoveryAbsenceCheckedReceipt(s, false)
	if err != nil {
		return nil, errors.New("recovery absence receipt is unavailable")
	}
	r["liveAuthority"] = false
	if s.State == "started" {
		r["needsReproof"] = true
	}
	return r, nil
}
func juicefsRecoveryAbsenceReceipt(s juicefsRecoveryAbsenceState, active bool) map[string]any {
	r := map[string]any{"kind": "juicefs_recovery_absence", "state": s.State, "operationId": s.OperationID, "attempt": s.Attempt, "roundId": s.RoundID, "fleetDigest": s.FleetDigest, "participantDigest": s.ParticipantDigest, "obligationDigest": s.ObligationDigest, "globalIncidentId": s.GlobalIncidentID, "localIncidentId": s.LocalIncidentID, "sourceHostId": s.SourceHostID, "recoveryLeaseId": s.RecoveryLeaseID, "executingHostId": s.ExecutingHostID, "previousRootGeneration": s.PreviousRootGeneration, "rootGeneration": s.RootGeneration, "agentGeneration": s.AgentGeneration, "namespaceFingerprint": s.NamespaceFingerprint, "filesystemUuid": s.FilesystemUUID, "bootId": s.BootID, "currentAgentGeneration": s.CurrentAgentGeneration, "currentRootGeneration": s.CurrentRootGeneration, "currentClientGeneration": s.CurrentClientGeneration, "inventoryDigest": s.InventoryDigest, "inventoryCounts": s.InventoryCounts, "inventoryEntries": s.InventoryEntries, "checkpointDeclarationSchemaVersion": 1, "checkpointDeclarations": s.CheckpointDeclarations, "perHostProofDigest": s.PerHostProofDigest, "frozenAggregateDigest": s.FrozenAggregateDigest, "activeFence": active}
	if s.State == "cancelled" {
		r["cancelledFrom"], r["cancelledAt"] = s.CancelledFrom, s.CancelledAt
	}
	if s.QuotaDeclarationVersion == 1 {
		declarations := s.QuotaDeclarations
		if declarations == nil {
			declarations = []juicefsRecoveryAbsenceQuotaDeclaration{}
		}
		r["quotaDeclarationSchemaVersion"], r["quotaDeclarations"] = 1, declarations
	}
	if s.GitQuotaDeclarationVersion == 1 {
		declarations := s.GitQuotaDeclarations
		if declarations == nil {
			declarations = []juicefsRecoveryAbsenceGitQuotaDeclaration{}
		}
		r["gitQuotaDeclarationSchemaVersion"], r["gitQuotaDeclarations"] = 1, declarations
	}
	if s.RootTransportDeclarationVersion == 1 {
		declarations := s.RootTransportDeclarations
		if declarations == nil {
			declarations = []juicefsRecoveryAbsenceRootTransportDeclaration{}
		}
		r["rootTransportDeclarationSchemaVersion"], r["rootTransportDeclarations"] = 1, declarations
	}
	return r
}

func juicefsRecoveryAbsenceCheckedReceipt(s juicefsRecoveryAbsenceState, active bool) (map[string]any, error) {
	if s.State == "cancelled" {
		if err := juicefsRecoveryAbsenceCancelledStateValid(s); err != nil {
			return nil, err
		}
	}
	if err := juicefsRecoveryAbsenceValidateQuotaDeclarationBaseline(s); err != nil {
		return nil, err
	}
	if err := juicefsRecoveryAbsenceValidateGitQuotaDeclarationBaseline(s); err != nil {
		return nil, err
	}
	if err := juicefsRecoveryAbsenceValidateRootTransportDeclarationBaseline(s); err != nil {
		return nil, err
	}
	return juicefsRecoveryAbsenceReceipt(s, active), nil
}
